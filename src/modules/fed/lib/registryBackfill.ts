/**
 * amalit-server#8930 (S6) — the backfill: brings a server's existing names into the registry. It can stop and resume, and a second run claims nothing twice.
 *
 * Each run reads the ids of everything still to claim (`readClaimWork`: nothing that has a receipt or an open claim), SHUFFLES THE WHOLE LIST (Fisher–Yates over
 * `crypto.randomInt`) and claims in that order, one at a time. The registry sees the order of the claims and must never learn when a name was taken, so no
 * run goes by `id` or `createdAt`, and a second run shuffles only what is left. A claim is the claim wrapper of S3a (`withClaimedRoot`): reserve; in one local
 * transaction confirm as the last statement, write the claim row and set `users.identity_id`; then report (the receipt is stored, the claim row deleted).
 * A principal with an OPEN claim only has it reported (`reportOpenClaim`).
 *
 * Stops cleanly, with the number left: at the day's claim limit (`ClaimLimitReached`), when the registry cannot be reached (`RegistryUnavailable`), and at
 * `limit`. A name taken since the preflight is skipped and listed. An account deleted after the server joined has a released principal: it is not read as work
 * and not counted as left, and no release reason is written for it (QAIV). Nothing here logs a name or a reservation token.
 */
import { randomInt } from 'node:crypto';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';
import { ensureUserHandle } from '../../auth/lib/userHandle.js';
import { ensureOrgPrincipal, RootNameInvalidError, RootNameTakenError } from '../../auth/lib/principal/mintPrincipal.js';
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';
import { reserveRootClaim, withClaimedRoot } from '../../auth/lib/registry/claimedRoot.js';
import { ClaimLimitReached } from './registryClient.js';
import { Pacer, realClock, type PaceClock } from './registryPace.js';
import { claimsLeft, readClaimWork, type ClaimWork } from './registryClaimWork.js';
import { preflightOf, type PreflightDeps } from './registryPreflight.js';
import { reportOpenClaim } from './reportOpenClaim.js';

export const CLAIMS_PER_MINUTE = 100;

export class BackfillRefused extends Error {
  constructor(readonly why: 'island' | 'preflight', readonly refusedCount = 0) {
    super(why === 'island' ? 'This server has not joined a registry: there is nothing to claim.' : `The preflight still lists ${refusedCount} refused name(s): fix them first.`);
    this.name = 'BackfillRefused';
  }
}

/** The thing to claim was gone or already claimed when the claim reached it (the owner was deleted, a concurrent run got there first). */
class NotToClaim extends Error {}

export type StopReason = 'done' | 'limit' | 'claim-limit' | 'unavailable';

export interface BackfillSummary {
  claimed: number;
  /** Open claims the run reported (a claim whose report had not got through). */
  reportedOpen: number;
  /** Names that were taken or refused since the preflight: skipped. Exit code 1. */
  skipped: Array<{ name: string; reason: 'taken' | 'invalid' }>;
  stopped: StopReason;
  /** What is still to finish, read after the run: names to claim and open claims that did not report. */
  left: number;
}

export interface BackfillOptions extends PreflightDeps {
  /** Stop after this many claims. */
  limit?: number;
  /** The order of the claims: a test injects one; the default is a Fisher–Yates shuffle with `crypto.randomInt`. */
  shuffle?: <T>(items: T[]) => T[];
  onProgress?: (claimed: number) => void;
  /** A seam for a test: runs before each claim, after the work was read (a deletion that lands in that window). */
  beforeClaim?: () => Promise<void>;
}

export function shuffled<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

type Item =
  | { t: 'principal'; principalId: string; name: string; kind: 'user' | 'org'; ownerId: string }
  | { t: 'user'; userId: string }
  | { t: 'org'; orgId: string; name: string };

const itemsOf = (work: ClaimWork): Item[] => [
  ...work.principals.map((p): Item => ({ t: 'principal', principalId: p.principalId, name: p.name, kind: p.kind, ownerId: p.ownerId })),
  ...work.users.map((u): Item => ({ t: 'user', userId: u.userId })),
  ...work.orgs.map((o): Item => ({ t: 'org', orgId: o.orgId, name: o.name })),
];

/** Reports every open claim once (step 4: nothing else is done for them). */
async function settleOpenClaims(db: PrismaClient): Promise<number> {
  let n = 0;
  for (const claim of await db.registryClaim.findMany({ where: { stuckAt: null }, orderBy: { createdAt: 'asc' } })) {
    if ((await reportOpenClaim(db, claim)) === 'reported') n++;
  }
  return n;
}

/** A principal that already exists: reserve its name, confirm in the transaction that locks its owner, report. */
async function claimExisting(db: PrismaClient, item: Extract<Item, { t: 'principal' }>): Promise<boolean> {
  const claim = await reserveRootClaim(item.name);
  try {
    await withClaimedRoot(db, claim, async (tx) => {
      const owner = item.kind === 'user'
        ? await tx.$queryRaw<unknown[]>`SELECT id FROM users WHERE id = ${item.ownerId} AND principal_id = ${item.principalId} AND deleted_at IS NULL FOR UPDATE`
        : await tx.$queryRaw<unknown[]>`SELECT id FROM organizations WHERE id = ${item.ownerId} AND principal_id = ${item.principalId} AND deleted_at IS NULL FOR UPDATE`;
      const principal = await tx.principal.findUnique({ where: { id: item.principalId }, select: { status: true, name: true } });
      const taken = (await tx.registryReceipt.findUnique({ where: { principalId: item.principalId }, select: { principalId: true } }))
        || (await tx.registryClaim.findFirst({ where: { principalId: item.principalId }, select: { id: true } }));
      if (owner.length !== 1 || principal?.status !== 'active' || principal.name !== item.name || taken) throw new NotToClaim();
      return { value: undefined, minted: item.kind === 'user' ? { kind: 'user' as const, userId: item.ownerId, principalId: item.principalId } : { kind: 'org' as const, principalId: item.principalId } };
    });
    return true;
  } catch (err) {
    if (!(err instanceof NotToClaim)) throw err;
    return false;
  }
}

/** A live organization with no principal row: gives it one and claims it in the same step (the wrapper of S3c around `ensureOrgPrincipal`). */
async function claimOrgWithoutPrincipal(db: PrismaClient, item: Extract<Item, { t: 'org' }>): Promise<boolean> {
  const claim = await reserveRootClaim(item.name);
  try {
    await withClaimedRoot(db, claim, async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string; urn: string }>>`SELECT id, urn FROM organizations WHERE id = ${item.orgId} AND principal_id IS NULL AND deleted_at IS NULL FOR UPDATE`;
      if (rows.length !== 1 || rows[0]!.urn.toLowerCase() !== item.name) throw new NotToClaim();
      await ensureOrgPrincipal(tx, { id: item.orgId, urn: rows[0]!.urn, principalId: null });
      const org = await tx.organization.findUniqueOrThrow({ where: { id: item.orgId }, select: { principalId: true } });
      return { value: undefined, minted: { kind: 'org' as const, principalId: org.principalId! } };
    });
    return true;
  } catch (err) {
    if (!(err instanceof NotToClaim)) throw err;
    return false;
  }
}

/** The thing to claim has a receipt or an open claim now (a concurrent run got there first), or its account is gone. */
async function claimedMeanwhile(db: PrismaClient, item: Item): Promise<boolean> {
  if (item.t === 'principal') {
    return (await db.registryReceipt.count({ where: { principalId: item.principalId } })) + (await db.registryClaim.count({ where: { principalId: item.principalId } })) > 0;
  }
  if (item.t === 'user') return (await db.user.count({ where: { id: item.userId, principalId: null, deletedAt: null } })) === 0;
  return (await db.organization.count({ where: { id: item.orgId, principalId: null, deletedAt: null } })) === 0;
}

/** One claim. `true` when something was claimed, `false` when there was nothing to claim any more. Throws `ClaimLimitReached`, `RegistryUnavailable`, `RootNameTakenError`, `RootNameInvalidError`. */
async function claimOne(db: PrismaClient, item: Item): Promise<boolean> {
  if (item.t === 'principal') return claimExisting(db, item);
  if (item.t === 'org') return claimOrgWithoutPrincipal(db, item);
  // The path of S3c: a user with a handle gets its principal and claims it in one step; a stored handle that is not URN-legal gets a generated one.
  const user = await db.user.findFirst({ where: { id: item.userId, principalId: null, deletedAt: null }, select: { id: true } });
  if (!user) return false;
  await ensureUserHandle(db, item.userId);
  return true;
}

export async function runRegistryBackfill(db: PrismaClient, opts: BackfillOptions = {}): Promise<BackfillSummary> {
  if (!activeRegistryConfig()) throw new BackfillRefused('island');
  const work = await readClaimWork(db);
  let report;
  try {
    report = await preflightOf(work, opts);
  } catch (err) {
    if (!(err instanceof RegistryUnavailable)) throw err;
    return { claimed: 0, reportedOpen: 0, skipped: [], stopped: err instanceof ClaimLimitReached ? 'claim-limit' : 'unavailable', left: claimsLeft(work) };
  }
  if (report.refused.length > 0) throw new BackfillRefused('preflight', report.refused.length);

  // An open claim is not work (it has its name already): `readClaimWork` leaves it out, and it is reported at the end of the run.
  const items = (opts.shuffle ?? shuffled)(itemsOf(work));
  const pacer = new Pacer(CLAIMS_PER_MINUTE, opts.clock ?? realClock);
  const skipped: BackfillSummary['skipped'] = [];
  let claimed = 0;
  let stopped: StopReason = 'done';
  for (const item of items) {
    if (opts.limit !== undefined && claimed >= opts.limit) {
      stopped = 'limit';
      break;
    }
    await pacer.turn();
    await opts.beforeClaim?.();
    try {
      if (await claimOne(db, item)) {
        claimed++;
        if (claimed % 100 === 0) opts.onProgress?.(claimed);
      }
    } catch (err) {
      if (err instanceof ClaimLimitReached) {
        stopped = 'claim-limit';
        break;
      }
      if (err instanceof RegistryUnavailable) {
        stopped = 'unavailable';
        break;
      }
      if (err instanceof RootNameTakenError || err instanceof RootNameInvalidError) {
        // Another run of this script (there is no run lock: a claim is judged by its own transaction) may have claimed it between the read and now: that is no refusal.
        if (await claimedMeanwhile(db, item)) continue;
        skipped.push({ name: err.rootName ?? '', reason: err instanceof RootNameTakenError ? 'taken' : 'invalid' });
        continue;
      }
      throw err;
    }
  }
  const reportedOpen = await settleOpenClaims(db);
  // What is left is what a run has not finished: names still to claim AND open claims that did not report (an open claim has its name but no receipt yet).
  const after = await readClaimWork(db);
  return { claimed, reportedOpen, skipped, stopped, left: claimsLeft(after) + after.counts.openClaims };
}

/** What a run would claim, with no call to the registry and no write. */
export async function planRegistryBackfill(db: PrismaClient): Promise<{ names: string[]; usersWithoutPrincipal: number; orgsWithoutPrincipal: number; openClaims: number }> {
  if (!activeRegistryConfig()) throw new BackfillRefused('island');
  const work = await readClaimWork(db);
  return {
    names: [...work.principals.map((p) => p.name), ...work.users.map((u) => u.name ?? '(a generated handle)'), ...work.orgs.map((o) => o.name)],
    usersWithoutPrincipal: work.users.length,
    orgsWithoutPrincipal: work.orgs.length,
    openClaims: work.counts.openClaims,
  };
}
