/**
 * amalit-server#8932 (S8a, plan A6, D-2026-12-25-003, -004, -007, -010): the first half of accepting a link on the receiving server. The
 * person arrives at `/auth/link#<token>`; the page posts the token here. This server stores the link's id as pending, fetches the
 * directory, runs the package's eight checks (`verifyLink`, which asks the registry's prefix query after checks 1 to 6), and checks its
 * own pool of names, IN THAT ORDER. Nothing here creates an account (S8b, #8933) and nothing tells the registry about one (D-003).
 *
 * - The pending row is written once checks 1 to 6 have passed, at the start of `fetchBlocked`, before the prefix query leaves
 *   (amalit-server#9908 item 1, Victor's reading of #8932's order rule): a suspension from before the query is in its answer, and one
 *   from after it is pushed and flags the row (S9, `applyChange.ts`). A forged or refused link never writes one, so it cannot hold off
 *   a merge (`registrySourceUnlinked`). A start removes only the row it wrote itself. The 300-second cap on `expires_at` and the sweep
 *   (S2a) bound it.
 * - The directory is one fetched at most {@link LINK_DIRECTORY_FRESH_SECONDS} seconds ago (#9908 item 2); an older one is fetched again.
 * - The token is never stored and never logged: only its SHA-256 (`link_hash`). The person's browser gets a ceremony secret, once;
 *   only its SHA-256 is stored (`ceremony_hash`), and the later steps compare hashes in constant time.
 * - The registry hears a directory fetch and one prefix query of at most `prefixLength` characters: never a name, never a whole id
 *   (plan B11). A link that fails checks 1 to 6 sends nothing but the directory fetch.
 * - It writes `registry_pending_links`, so it follows the rule for such a writer (amalit-server#9595, `registrySourceUnlinked.ts`):
 *   the row is keyed by the receipt's identity id, and each write that adds or removes a row first locks, `FOR UPDATE` in the same
 *   transaction, the account of this server that holds that id, if there is one.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  bindClaimSchema, linkClaimsSchema, receiptClaimsSchema, RegistryClientError, verifyLink,
  type BindMethod, type Directory, type VerifiedLink,
} from '@amalit/registry-client';
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { log } from '../../../shared/lib/log/index.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';
import { isAppleConfigured } from '../../auth/auth/apple.js';
import { isEmailSenderConfigured } from '../../auth/auth/email.js';
import { isGoogleConfigured } from '../../auth/auth/google.js';
import { isGitHubConfigured } from '../../auth/auth/signInProviders.js';
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';
import { CopiesStale, refreshDirectory, storedDirectoryWithAge } from './directoryCopy.js';
import { ensureFeedCursor } from './feedCursor.js';
import { appleTeam } from './linkOptions.js';
import { callRegistry } from './registryClient.js';
import { readRegistryState, registryStateAges, setPrefixLength } from './registryState.js';

/**
 * The codes a person's browser may see. **Choice (not in the plan).** `LINK_REFUSED` is one answer for every failed check, a malformed
 * token and an island alike: the person never learns which check failed (the server's log does).
 */
export type AcceptLinkCode = 'LINK_REFUSED' | 'LINK_HANDLE_TAKEN_HERE' | 'REGISTRY_UNAVAILABLE';

export class AcceptLinkRefused extends Error {
  constructor(readonly code: AcceptLinkCode) {
    super(`The link was refused (${code}).`);
    this.name = 'AcceptLinkRefused';
  }
}

export interface AcceptLinkStarted {
  /** A secret for this browser, 32 random bytes in base64url. Returned once; only its SHA-256 is stored. */
  ceremony: string;
  /** The receipt's name. */
  handle: string;
  /** The link's issuing server, with its address from the directory fetched for this link. */
  issuer: { id: string; url: string };
  /** The one proof the link carries (`bind.m`): what S8b asks the person for. */
  proof: BindMethod;
  /** When the pending row ends: the link's `exp`, or 300 seconds from now if that is sooner. */
  expiresAt: Date;
}

/** Longer than any link a verifier accepts (8 hops of compact tokens); a longer body is refused before any work. */
export const MAX_LINK_TOKEN_LENGTH = 32_768;
/** The cap on a pending row's life, in seconds, whatever `exp` the unverified token names (the plan's 300). */
export const PENDING_LINK_MAX_SECONDS = 300;

const COMPACT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/** A server id as the registry writes one: only such a string from an unverified token goes into a log line. */
const SERVER_ID = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;

export const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function payloadOf(compact: string): unknown {
  return JSON.parse(Buffer.from(compact.split('.')[1]!, 'base64url').toString('utf8'));
}

interface LinkShape {
  jti: string;
  exp: number;
  iss: string;
  sub: string;
  method: BindMethod;
}

/**
 * Step 2: the token's shape, read WITHOUT trusting it, with the package's own schemas (the link's, the receipt's, and the `bind`
 * claim's). Null for anything that does not parse: a receipt of kind `org` has no `sub` to key a pending row by, so it ends here too.
 */
export function readLinkShape(token: unknown): LinkShape | null {
  if (typeof token !== 'string' || token.length > MAX_LINK_TOKEN_LENGTH || !COMPACT.test(token)) return null;
  try {
    const link = linkClaimsSchema.safeParse(payloadOf(token));
    if (!link.success || !COMPACT.test(link.data.receipt)) return null;
    const bind = bindClaimSchema.safeParse(link.data.bind);
    const receipt = receiptClaimsSchema.safeParse(payloadOf(link.data.receipt));
    if (!bind.success || !receipt.success || receipt.data.kind !== 'user') return null;
    return { jti: link.data.jti, exp: link.data.exp, iss: link.data.iss, sub: receipt.data.sub, method: bind.data.m };
  } catch {
    // Not base64url JSON: the same answer as any other token that does not parse.
    return null;
  }
}

/** Check 8's `accepts`, from this server's configuration. */
export function acceptedProofs(): { google: boolean; github: boolean; email: boolean; appleTeam?: string } {
  const team = isAppleConfigured() ? appleTeam() : undefined;
  return { google: isGoogleConfigured(), github: isGitHubConfigured(), email: isEmailSenderConfigured(), ...(team ? { appleTeam: team } : {}) };
}

/** Rule 2 of #9595: the account of this server that holds `identityId`, if any, locked before a pending row is added or removed. */
async function lockIdentityAccount(tx: Prisma.TransactionClient, identityId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM users WHERE identity_id = ${identityId} FOR UPDATE`;
}

async function deletePending(db: PrismaClient, jti: string, identityId: string): Promise<void> {
  await db.$transaction(async (tx) => {
    await lockIdentityAccount(tx, identityId);
    await tx.registryPendingLink.deleteMany({ where: { jti, identityId } });
  });
}

/** `registry_state.prefix_length`, read from `GET /v1/info` first when it is empty. Called only from the prefix query. */
async function prefixLength(db: PrismaClient): Promise<number> {
  const stored = (await readRegistryState(db))?.prefixLength;
  if (stored != null) return stored;
  const info = await callRegistry((c) => c.info());
  await setPrefixLength(db, info.prefixLength);
  return info.prefixLength;
}

/**
 * When the directory just fetched was fetched, by the clock that stamped it (a 304 renews it; a shared in-flight fetch is older).
 * No stored age means no stamp to trust: the link cannot be checked against a directory of known age, so it is refused as for a
 * registry that is down, never handed to the verifier as an invalid date (BLIND F1).
 */
export function fetchedAtFromAge(directoryAgeSeconds: number | null, now: number): Date {
  if (directoryAgeSeconds == null || !Number.isFinite(directoryAgeSeconds)) throw new RegistryUnavailable();
  return new Date(now - directoryAgeSeconds * 1000);
}

async function fetchedAt(db: PrismaClient): Promise<Date> {
  return fetchedAtFromAge((await registryStateAges(db)).directoryAgeSeconds, Date.now());
}

/**
 * amalit-server#9908 item 2: how old a directory may be and still count as fresh for a link (#8932's "a fresh directory for each link",
 * read as "at most this old", Victor 8269889756). It keeps #8932's acceptance (a server revoked or suspended a minute ago is refused)
 * inside the verifier's own 60 seconds; above 60 it would be Holger's question.
 */
export const LINK_DIRECTORY_FRESH_SECONDS = 10;

/** The one age check and fetch of step 5 running in this process, shared by every start that arrives while it runs. */
let linkDirectoryInFlight: Promise<{ directory: Directory; fetchedAt: Date }> | null = null;

/**
 * Step 5: the directory for this link and when it was fetched. The stored copy when its last successful fetch (this path's, a push's or
 * the background loop's) is at most {@link LINK_DIRECTORY_FRESH_SECONDS} old; otherwise a fetch. Never a refusal of its own: a copy too
 * old is fetched, and a failed fetch is what it was before (the registry is down). The date is the copy's real one, read in the same
 * statement as the copy, so the verifier judges its true age.
 *
 * The age check and the fetch run as ONE shared flight (BLIND P2 1 on #9968): a start that arrives while another start's check or fetch
 * runs takes its answer, and a start that arrives after it re-reads the age, which that fetch has just renewed. Checking the age first and
 * sharing only the fetch would let a start that read the old copy before another's fetch ended fetch a second time.
 */
export function linkDirectory(db: PrismaClient): Promise<{ directory: Directory; fetchedAt: Date }> {
  if (!linkDirectoryInFlight) {
    linkDirectoryInFlight = (async () => {
      const held = await storedDirectoryWithAge(db);
      if (held && held.ageSeconds <= LINK_DIRECTORY_FRESH_SECONDS) {
        return { directory: held.directory, fetchedAt: fetchedAtFromAge(held.ageSeconds, Date.now()) };
      }
      const directory = await refreshDirectory(db);
      return { directory, fetchedAt: await fetchedAt(db) };
    })().finally(() => { linkDirectoryInFlight = null; });
  }
  return linkDirectoryInFlight;
}

/** Step 8: the name in this server's own pool. Null when the person may go on; otherwise the log event that says why not. */
async function poolRefusal(db: PrismaClient, name: string, sub: string): Promise<string | null> {
  const principal = await db.principal.findUnique({
    where: { name },
    select: { status: true, releaseReason: true, user: { select: { identityId: true, deletedAt: true } } },
  });
  if (!principal) return null;
  if (principal.status === 'released') {
    // QAIL = yes, QAIV = yes (Holger, 2026-12-27), as revised 2026-12-29: only a release by the DELETION of an account that had a
    // stored receipt (#8936 writes `deletion` only then) comes back to the person whose receipt names it. A rename's release stays
    // retired; a release with no reason (before the registry, an open claim, the account merge) and a displacement refuse.
    if (principal.releaseReason === 'deletion') return null;
    return principal.releaseReason === 'rename' ? 'fed.link.handle_released_by_rename' : 'fed.link.handle_released_here';
  }
  // The account here that already holds this person's id: the existing-account case, S8b's to take.
  if (principal.user && principal.user.deletedAt === null && principal.user.identityId === sub) return null;
  return 'fed.link.handle_taken_here';
}

/**
 * Steps 1 to 9 of #8932 item 1, in this order (step 4, the pending row, runs inside check 7 since #9908). Throws
 * {@link AcceptLinkRefused}; any other error is this server's own fault and passes (the route answers it as an internal fault), after
 * the pending row this start wrote, if it wrote one, is removed.
 */
export async function acceptLinkStart(db: PrismaClient, linkToken: unknown): Promise<AcceptLinkStarted> {
  // 1. An island accepts no link and makes no call.
  const config = activeRegistryConfig();
  if (!config) throw new AcceptLinkRefused('LINK_REFUSED');

  // 2. The shape, untrusted.
  const shape = readLinkShape(linkToken);
  if (!shape) {
    // Before any check, so no check number; the admin still learns that a link was refused (Victor's FIT note 3). Nothing of the
    // token is written: an unparsable one has no trustworthy field.
    log.info({ event: 'fed.link.refused_early', reason: 'shape' });
    throw new AcceptLinkRefused('LINK_REFUSED');
  }
  const token = linkToken as string;

  // 3. The feed cursor. Set at boot by the feed loop's first pass; this calls the feed only when that pass has not run yet.
  try {
    await ensureFeedCursor(db);
  } catch (error) {
    if (error instanceof RegistryUnavailable) throw new AcceptLinkRefused('REGISTRY_UNAVAILABLE');
    throw error;
  }

  const ceremony = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Math.min(shape.exp * 1000, Date.now() + PENDING_LINK_MAX_SECONDS * 1000));
  const issuerForLog = SERVER_ID.test(shape.iss) ? shape.iss : null;
  /** The identity id of the pending row THIS start wrote, or null: a start removes only its own row (#9908's trap). */
  let written: string | null = null;

  /**
   * 4. The link's id, pending (#9908 item 1): called once checks 1 to 6 have passed, before the prefix query leaves, keyed by the
   * verified `sub`, under the account lock of #9595. A row already there (a concurrent start of the same link) or an insert that fails
   * refuses the link, and the query is never sent.
   */
  const storePending = async (identityId: string): Promise<void> => {
    let count: number;
    try {
      // Through the client, not raw SQL: `expires_at` is a TIMESTAMP without a zone, read as UTC everywhere (the client, the sweep). A
      // raw parameter is converted by the session's time zone, so a database not on UTC would store it shifted (train 460). The
      // client writes UTC; `skipDuplicates` is `ON CONFLICT DO NOTHING`.
      ({ count } = await db.$transaction(async (tx) => {
        await lockIdentityAccount(tx, identityId);
        return tx.registryPendingLink.createMany({
          data: [{ jti: shape.jti, identityId, expiresAt, linkHash: sha256Hex(token), ceremonyHash: sha256Hex(ceremony), proofMethod: shape.method }],
          skipDuplicates: true,
        });
      }));
    } catch (error) {
      // Any failure of the insert: the link cannot be guarded against a suspension, so it is not checked further (gate, 8269937273). Its
      // id is used up (check 2 ran), so the person needs a new link. If the insert committed and only its answer was lost, the row stays
      // until the sweep at its `expires_at` (at most 300 s): this start cannot tell it wrote it, so it does not remove it.
      log.error({ event: 'fed.link.pending_store_failed', error: error instanceof Error ? error.name : 'unknown' });
      throw new AcceptLinkRefused('LINK_REFUSED');
    }
    if (count !== 1) {
      // Another start of this link holds the row; it is that start's, so this one leaves it (and, having written nothing, removes nothing).
      // Its own event, with no check number: this start passed check 2 (BLIND P3 4 on #9968).
      log.info({ event: 'fed.link.refused_pending', issuer: issuerForLog });
      throw new AcceptLinkRefused('LINK_REFUSED');
    }
    written = identityId;
  };

  let verified: VerifiedLink;
  let directory: Directory;
  try {
    // 5. The directory for this link: one fetched at most 10 seconds ago, or fetched now (#9908 item 2). The pending row does not exist
    // yet and need not: it guards against a suspension of the person, which only the prefix query asks, and that leaves after the row.
    // A server revoked or suspended is in any directory fetched since, and `directoryFetchedAt` says how old the one used is.
    let directoryFetchedAt: Date;
    try {
      ({ directory, fetchedAt: directoryFetchedAt } = await linkDirectory(db));
    } catch (error) {
      if (error instanceof RegistryUnavailable || error instanceof CopiesStale) throw new AcceptLinkRefused('REGISTRY_UNAVAILABLE');
      throw error;
    }
    // 6. The eight checks. `claimJti` records the id as used (check 2), so a second start of a link fails there; `fetchBlocked` stores
    // the pending row (step 4) and then asks the prefix query (check 7).
    try {
      verified = await verifyLink(token, {
        self: config.serverId,
        // Choice (not in the plan): the receipt's `iss` must equal the registry's own name for itself; this server's `REGISTRY_URL` is it.
        registry: config.url,
        directory,
        directoryFetchedAt,
        now: new Date(),
        claimJti: async (jti, exp) => {
          // Through the client for the same reason as the pending row: the stored time is UTC whatever the session's zone.
          const { count } = await db.registryUsedLinkId.createMany({ data: [{ jti, expiresAt: new Date(exp * 1000) }], skipDuplicates: true });
          return count === 1;
        },
        fetchBlocked: async (id) => {
          // `id` is the receipt's `sub`, verified by checks 3 to 5.
          await storePending(id);
          const length = await prefixLength(db);
          try {
            return (await callRegistry((c) => c.suspended(id.slice(0, length)))).ids;
          } catch (error) {
            if (!(error instanceof RegistryClientError && error.code === 'PREFIX_TOO_LONG')) throw error;
          }
          // This server's `prefix_length` is longer than the registry's now (the stored one is behind; the job reads it once a day).
          // Read it again, store it, and ask once more with it (Victor's FIT note 2). If that fails too, the link cannot be checked
          // for suspensions, so it is refused as for a registry that is down.
          const info = await callRegistry((c) => c.info());
          await setPrefixLength(db, info.prefixLength);
          try {
            return (await callRegistry((c) => c.suspended(id.slice(0, info.prefixLength)))).ids;
          } catch (error) {
            if (error instanceof RegistryClientError && error.code === 'PREFIX_TOO_LONG') throw new RegistryUnavailable();
            throw error;
          }
        },
        accepts: acceptedProofs(),
      });
    } catch (error) {
      if (error instanceof RegistryUnavailable) throw new AcceptLinkRefused('REGISTRY_UNAVAILABLE');
      if (error instanceof RegistryClientError && error.code === 'COPIES_STALE') throw new AcceptLinkRefused('REGISTRY_UNAVAILABLE');
      if (error instanceof RegistryClientError && error.code === 'LINK_INVALID') {
        // 7. One line: the check and the issuer's id. Before check 1 passed the issuer is unverified, so only a well-formed id is written.
        log.info({ event: 'fed.link.refused', check: error.check ?? null, issuer: issuerForLog });
        throw new AcceptLinkRefused('LINK_REFUSED');
      }
      throw error;
    }
    // 8. This server's own pool of names.
    const refusal = await poolRefusal(db, verified.claims.name, verified.claims.sub!);
    if (refusal) {
      // The admin's line: the issuer, never the handle (U5).
      log.error({ event: refusal, issuer: verified.issuer });
      throw new AcceptLinkRefused('LINK_HANDLE_TAKEN_HERE');
    }
    // The whole acceptance finishes before the link's `exp`: a start that ran past it (a slow registry) is refused, not summarized.
    if (Date.now() >= verified.exp * 1000) throw new AcceptLinkRefused('LINK_REFUSED');
  } catch (error) {
    // A refused link leaves no pending row of its own; its used `jti` stays until `exp`. Only the row this start wrote is removed: a
    // row of the same `jti` that another start wrote is that start's (#9908's trap).
    // The original refusal is what the caller gets, even if the cleanup fails (BLIND F3); the row then ends with the sweep at its
    // `expires_at`, at most 300 seconds on.
    if (written !== null) {
      await deletePending(db, shape.jti, written).catch((cleanup: unknown) => {
        log.error({ event: 'fed.link.pending_cleanup_failed', error: cleanup instanceof Error ? cleanup.name : 'unknown' });
      });
    }
    throw error;
  }

  // 9. The summary.
  const issuer = directory.servers.find((s) => s.id === verified.issuer);
  return {
    ceremony,
    handle: verified.claims.name,
    issuer: { id: verified.issuer, url: issuer?.url ?? '' },
    proof: verified.bind.m,
    expiresAt,
  };
}

/** Constant-time equality of two hex digests of the same length. */
function sameDigest(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/**
 * `POST /auth/link/cancel`: removes the pending row when both the link's and the ceremony's hashes match. Says nothing either way: the
 * route answers 204 always. The used `jti`, if any, stays.
 */
export async function cancelLinkStart(db: PrismaClient, linkToken: unknown, ceremony: unknown): Promise<void> {
  if (!activeRegistryConfig() || typeof ceremony !== 'string' || ceremony.length === 0 || ceremony.length > 128) return;
  const shape = readLinkShape(linkToken);
  if (!shape) return;
  const row = await db.registryPendingLink.findUnique({ where: { jti: shape.jti }, select: { identityId: true, linkHash: true, ceremonyHash: true } });
  if (!row || !sameDigest(row.linkHash, sha256Hex(linkToken as string)) || !sameDigest(row.ceremonyHash, sha256Hex(ceremony))) return;
  await deletePending(db, shape.jti, row.identityId);
}

/**
 * amalit-server#8933 (S8b): the pending row of a link for `POST /auth/link/proof`, when the link's and the ceremony's hashes both match,
 * it has not expired and it is not flagged. With the method and Apple team the link's `bind` carries, and the ceremony's hash. Null
 * otherwise, and on an island.
 */
export async function findPendingForCeremony(
  db: PrismaClient,
  linkToken: unknown,
  ceremony: unknown,
): Promise<{ method: BindMethod; team: string | undefined; ceremonyHash: string } | null> {
  if (!activeRegistryConfig() || typeof ceremony !== 'string' || ceremony.length === 0 || ceremony.length > 128) return null;
  const shape = readLinkShape(linkToken);
  if (!shape) return null;
  const row = await db.registryPendingLink.findUnique({
    where: { jti: shape.jti },
    select: { identityId: true, linkHash: true, ceremonyHash: true, expiresAt: true, flaggedAt: true, proofMethod: true },
  });
  const ceremonyHash = sha256Hex(ceremony);
  if (!row || row.identityId !== shape.sub || !sameDigest(row.linkHash, sha256Hex(linkToken as string))
    || !sameDigest(row.ceremonyHash, ceremonyHash) || row.expiresAt.getTime() <= Date.now() || row.flaggedAt !== null
    || Date.now() >= shape.exp * 1000 || row.proofMethod !== shape.method) return null;
  // safeParse: a body that fails the schema refuses like any other mismatch, never a fault (#10110 BLIND F5).
  const claims = linkClaimsSchema.safeParse(payloadOf(linkToken as string));
  if (!claims.success) return null;
  const bind = bindClaimSchema.safeParse(claims.data.bind);
  return { method: shape.method, team: bind.success ? bind.data.team : undefined, ceremonyHash };
}
