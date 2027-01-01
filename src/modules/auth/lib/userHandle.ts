import { authNeeds } from '../needs.js';
import { NeedsNotComposedError } from '../../../shared/lib/needs.js';
/**
 * User-handle normalization (issue #325).
 *
 * A handle is the slug of the `hrn:user:<handle>` URN (spec cor:urn:010:01), so
 * it must be URN-atom-legal AND lowercase-canonical: handles are stored and
 * compared in lowercase, giving case-insensitive uniqueness (enforced by the
 * `users (lower(handle))` unique index) and predictable URNs. New / changed
 * handles go through here on write; legacy rows are grandfathered (see #325).
 */

import { randomBytes } from 'crypto';
import type { Prisma, PrismaClient } from '../../../generated/prisma/client.js';
import { validateUserSlug, validateUserHandle, validateOrgSlug, formatUrn, UrnParseError } from '../../../shared/lib/urn.js';
import { checkRootAvailable, ensureUserPrincipal, isTmpRoot, RootNameTakenError } from './principal/mintPrincipal.js';
import { validateKeepingHeldTmp } from './principal/heldTmpRoot.js';
import type { MintedRoot, RootClaim } from './registry/claimedRoot.js';
// claimedRoot.ts imports this file (handleCandidates), so its functions are loaded on use, not at load (a static import is a cycle).
const claimed = () => import('./registry/claimedRoot.js');

/**
 * The canonical `hrn:user:<handle>` URN for a handle, or `null` when the handle
 * is absent OR not URN-legal (a grandfathered legacy row). Lowercase-canonical.
 * Single source of truth for "compute a user's URN from its handle" — used by
 * the `User.urn` GraphQL field and global search.
 */
export function userUrn(handle: string | null | undefined): string | null {
  if (!handle) return null;
  const h = handle.toLowerCase();
  try {
    validateUserSlug(h);
  } catch {
    return null;
  }
  return formatUrn('user', h);
}

/**
 * #9817 (#9745, #9785): a person's URN, or `null` for one who has none: an erased person (`deletedAt`) and a merged-away one (`mergedInto`) keep a
 * tombstone handle (`deleted-<12 hex>`, `merged-<16 hex>`) that WOULD form a URN, and the URN of a person nobody can address is never emitted.
 * The one rule every place that names a person uses; the caller selects the three fields (`handle`, `deletedAt`, `mergedInto`: the relation,
 * its row or null). A row read without `deletedAt` or `mergedInto` cannot apply the rule, so it throws, rather than reading the missing field as
 * "not erased" and handing a tombstone a URN.
 */
export function personUrn(user: { handle: string | null | undefined; deletedAt: Date | null; mergedInto: object | null }): string | null {
  if (user.deletedAt === undefined || user.mergedInto === undefined) {
    throw new TypeError('personUrn needs the person\'s deletedAt and mergedInto: select them with the handle');
  }
  return user.deletedAt || user.mergedInto ? null : userUrn(user.handle);
}

/**
 * #5671: the root a user's STORED handle may give a newly minted URN, or `null` when it may not. Stored handles are
 * read leniently (grandfathered rows), but a root has to resolve (hrn:node:hadronmemory.com:specs:cor:urn:010:01):
 * the root grammar, not ID-shaped, not a reserved word (a grandfathered dot is allowed), and the name held in the
 * principal pool BY THIS USER. A legacy row holding no principal could otherwise name another owner's root, or one
 * another owner may still claim: only a held name is kept from reuse after a rename.
 */
export async function userHandleRoot(
  db: Pick<PrismaClient, 'principal'>,
  user: { handle: string; principalId: string | null },
): Promise<string | null> {
  const root = user.handle.toLowerCase();
  try {
    // The organization validator is the root policy without the dot-free registration rule new handles also pass.
    // #8959: the handle is the user's own stored name, so a `tmp-` handle it holds is not refused for its prefix (the
    // principal check below still decides whether the user holds it).
    validateKeepingHeldTmp(validateOrgSlug, root, root);
  } catch (err) {
    if (err instanceof UrnParseError) return null;
    throw err;
  }
  const holder = await db.principal.findUnique({ where: { name: root }, select: { id: true } });
  return holder !== null && holder.id === user.principalId ? root : null;
}

/**
 * Normalize a user-supplied handle to its canonical lowercase form and validate
 * it against the URN atom charset. **Throws** (`UrnParseError`) on an illegal
 * handle — use on user-facing setters where the caller should fix the input.
 */
export function normalizeHandle(input: string, held?: string | null): string {
  const handle = input.trim().toLowerCase();
  // A module above may reserve a handle (`platform`: the team tag prefix); it throws its own refusal (`auth/needs.ts`).
  authNeeds.use('refuseReservedHandle')(handle);
  // #692: a NEW/changed handle must be dot-free (validateUserHandle) so it stays
  // charset-disjoint from a dotted org root in the shared principal pool.
  // #8959: `held` is the handle the caller holds now, read under the row lock. Passing it back unchanged is not a new claim,
  // so a `tmp-` handle equal to it is not refused for its prefix (cor:urn:010:01); a different `tmp-` name still is.
  validateKeepingHeldTmp(validateUserHandle, handle, held); // throws on charset / reserved-word / dot violation
  return handle;
}

/**
 * Lenient variant for **defaulted / programmatic** handles (e.g. a GitHub login
 * copied to the handle on signup, or an app-supplied handle): returns the
 * normalized handle, or `null` when the input is empty or not URN-legal — so
 * account creation / login is never blocked by a bad handle. A null handle just
 * means the user has no URN until they set a legal one.
 */
export function normalizeHandleOrNull(input: string | null | undefined): string | null {
  if (!input || !input.trim()) return null;
  const handle = input.trim().toLowerCase();
  try {
    // Deliberately LENIENT (validateUserSlug, not validateUserHandle): this
    // normalizes EXISTING / programmatic handles for read + cascade-source use,
    // so a grandfathered dotted handle (#692 is a create/rename rule) still
    // normalizes rather than vanishing to null mid-rename.
    validateUserSlug(handle);
    return handle;
  } catch {
    return null;
  }
}

/**
 * Coerce an arbitrary seed (a display name, an email local-part, an OAuth login)
 * into a URN-atom-legal handle **base**, or `null` when nothing legal survives.
 *
 * Lowercases, maps every out-of-charset run to a single `-`, trims to a start/
 * end-alnum atom, and truncates to 32 chars (a handle-specific sub-cap that
 * leaves room for a disambiguating suffix under the grammar's `MAX_ATOM_LEN`
 * (64) cap — #715). The result is re-validated through
 * the new-handle registration policy, so reserved or ID-shaped bases return
 * `null` and the caller falls through to the next seed. Spec
 * 047 (handle generation for the `@<handle>` owner namespace).
 */
export function sanitizeHandleSeed(input: string | null | undefined): string | null {
  if (!input) return null;
  const base = input
    .trim()
    .toLowerCase()
    // #692: handles are DOT-FREE — drop `.` from the kept set so a derived
    // handle (e.g. from an email local-part `first.last`) becomes `first-last`.
    .replace(/[^a-z0-9_-]+/g, '-') // out-of-charset runs (incl. `.`) → single '-'
    .replace(/^[^a-z0-9]+/, '') // atoms must start alnum
    .replace(/[^a-z0-9]+$/, '') // …and end alnum
    .slice(0, 32)
    .replace(/[^a-z0-9]+$/, ''); // re-trim a trailing sep exposed by the slice
  try {
    return normalizeHandle(base);
  } catch (e) {
    // "Not a legal handle" is the answer null stands for. A process that never loaded the composition is not that.
    if (e instanceof NeedsNotComposedError) throw e;
    return null;
  }
}

/** Minimal DB surface the handle probe + generator need. */
type HandleProbeDb = Pick<PrismaClient, 'principal'>;

/**
 * True when this handle is NOT available in the unified principal pool (#692) —
 * i.e. some user OR org already holds the name (case-insensitively, including a
 * tombstoned/released row), or it is a reserved platform word. This replaced the
 * users-only probe so an auto-generated handle can never collide with an org
 * name. The unique index on `principals.name`, with `chk_principals_name_lower`
 * keeping every stored name lower case (#4400), remains the atomic backstop; this
 * probe just avoids picking a doomed name. Exported so signup paths can
 * distinguish a handle collision (retryable) from any other conflict.
 */
export async function isHandleTaken(db: HandleProbeDb, handle: string): Promise<boolean> {
  // Boolean by contract: a name the rule refuses is as unusable as a claimed one, so it is not picked either.
  return (await checkRootAvailable(db, handle)) !== 'free';
}

/**
 * Produce a URN-atom-legal handle that is not currently taken, for signup paths
 * that must set `User.handle` (NOT NULL under spec 047). Tries each `seeds`
 * entry in order (a name, an email local-part, an OAuth login) plus an optional
 * `fallback`, and returns the first legal, currently-free one (`holger`).
 *
 * On collision — or when no seed is usable — it disambiguates with a **random**
 * token, never a sequential suffix (a `-2`/`-7` ladder would leak signup order
 * and user count). A readable stem is kept when we have one
 * (`holger-a3f91c04`); with no usable seed at all it returns a short bare
 * random handle. Handles are user-editable, so an ugly one is fine.
 *
 * The DB `lower(handle)` unique index remains the real guard: on the rare
 * concurrent-signup race two callers can pick the same free handle, and the
 * loser's `create` throws P2002 — the OAuth paths retry, regenerating.
 */
export async function generateUniqueHandle(
  db: HandleProbeDb,
  opts: { seeds?: Array<string | null | undefined>; fallback?: string } = {},
): Promise<string> {
  for await (const candidate of handleCandidates(db, opts)) return candidate;
  throw new Error('generateUniqueHandle: could not find a free handle');
}

/**
 * amalit-server#8924: the candidates {@link generateUniqueHandle} would return, in its order, one at a time: each seed base
 * that is free here, then up to 25 random ones. A caller that has to ask something else about a candidate (the registry:
 * `reserveGeneratedHandle`) takes the next one when the answer is no; the first candidate is what `generateUniqueHandle` returns.
 * A candidate is free HERE when it is yielded; nothing is held, so the caller's own claim (the unique index, the reservation) is the guard.
 */
export async function* handleCandidates(
  db: HandleProbeDb,
  opts: { seeds?: Array<string | null | undefined>; fallback?: string } = {},
): AsyncGenerator<string, void, void> {
  const bases: string[] = [];
  for (const seed of [...(opts.seeds ?? []), opts.fallback]) {
    const base = sanitizeHandleSeed(seed);
    if (base && !bases.includes(base)) bases.push(base);
  }

  // 1. A free, readable, seed-derived handle is ideal.
  for (const base of bases) {
    if (!(await isHandleTaken(db, base))) yield base;
  }

  // 2. Collision or no usable seed: random entropy, never a sequential suffix.
  //    Keep a readable stem when we have one; otherwise a bare random handle.
  // #8946: the stem is dropped whenever stem + suffix would start with `tmp-` (a seed `tmp-x`, or `tmp`): the probe
  // refuses that prefix, so all 25 candidates would be refused and the sign-up would fail.
  const firstBase = bases[0]; // undefined when every seed was illegal/reserved
  const stem = firstBase && !isTmpRoot(`${firstBase.slice(0, 40)}-`) ? firstBase : undefined;
  for (let attempt = 0; attempt < 25; attempt++) {
    const candidate = stem
      ? `${stem.slice(0, 40)}-${randomBytes(4).toString('hex')}`
      : randomBytes(6).toString('hex');
    // Fresh candidates use registration policy; stored-handle reads stay lenient.
    let legal: string | null;
    try {
      legal = normalizeHandle(candidate);
    } catch (e) {
      if (e instanceof NeedsNotComposedError) throw e;
      legal = null;
    }
    if (legal && !(await isHandleTaken(db, legal))) yield legal;
  }
}

/** DB surface for {@link ensureUserHandle}: the handle probe, the `user`
 * delegate it reads/persists the handle on, plus what {@link ensureUserPrincipal}
 * needs to mint+link the pool principal. */
type EnsureHandleDb = HandleProbeDb & Pick<PrismaClient, 'user' | '$transaction'>;

/**
 * Return the user's canonical (lowercase) handle and guarantee the unified
 * principal-pool row (#692) exists for it. This is the "the caller owns
 * something in their own `@handle` namespace" entry point — a user-owned
 * Memory/App/Agent URN roots on the owner's handle, and the pool principal is
 * the uniqueness authority, so both must exist before that URN is minted.
 *
 * `User.handle` is NON-NULL (schema `@default(dbgenerated(...))`), so every user
 * already has a handle — there is no handle-less user to fill and no
 * observe-null-then-generate race (a point raised in #762 review that the
 * NOT-NULL column rules out). The common path therefore just canonicalizes the
 * existing handle and, via the idempotent {@link ensureUserPrincipal}, links its
 * pool principal (a user created off the signup path can have the default handle
 * but no principal — the gap #762 review flagged). A grandfathered mixed-case
 * legacy handle is rooted on its **lowercase** form (matching `userUrn`) but is
 * NOT rewritten in place — identity is not mutated as a side effect of memory
 * creation.
 *
 * The fallback loop handles only the rare grandfathered handle that is not
 * URN-legal at all (pre-#325): a URN cannot root on it, so a fresh legal handle
 * is minted through the pool (atomic claim) and persisted.
 *
 * amalit-server#8925 (S3c): on a server that has joined a registry both mints reserve the name there first and confirm it as the
 * last statement of the transaction that records it (`withClaimedRoot`). That needs a client that can open a transaction: given a
 * transaction client (a caller inside its own transaction) it refuses in registry mode, because the reserve is a network call that
 * cannot run inside one. Its only caller passes `ctx.db`. A user that already has a principal makes no call.
 */
export async function ensureUserHandle(db: EnsureHandleDb, userId: string): Promise<string> {
  const user = await db.user.findUniqueOrThrow({
    where: { id: userId },
    select: { id: true, handle: true, name: true, email: true, principalId: true },
  });

  // Common path: the (always-present) handle is URN-legal. Root on its lowercase
  // form and make sure the pool principal exists so root and pool never drift.
  const canonical = userUrn(user.handle) ? user.handle.toLowerCase() : null;
  if (canonical) {
    if (user.principalId) return canonical; // nothing to mint: no registry call
    requireTransactionCapableClient(db);
    const { reserveRootClaim } = await claimed();
    const claim = await reserveRootClaim(canonical);
    await claimedOrDirect(db, claim, async (tx) => {
      const principalId = await ensureUserPrincipal(tx, { id: user.id, handle: canonical, principalId: user.principalId });
      return { value: undefined, minted: principalId ? { kind: 'user' as const, userId: user.id, principalId } : null };
    });
    return canonical;
  }

  // Rare: a grandfathered non-URN-legal handle (pre-#325). A URN can't root on
  // it, so mint a fresh legal handle through the pool (the create is the atomic
  // claim — RootNameTakenError ⇒ retry) and persist it, in the transaction that records the claim.
  requireTransactionCapableClient(db);
  const { reserveGeneratedHandle } = await claimed();
  const seeds = [user.name, user.email ? user.email.split('@')[0] : null];
  for (let attempt = 0; attempt < 5; attempt++) {
    const claim = await reserveGeneratedHandle(db, { seeds });
    try {
      return await claimedOrDirect(
        db,
        claim,
        async (tx, claimed) => {
          const principalId = await ensureUserPrincipal(tx, { id: user.id, handle: claimed.name, principalId: null });
          await tx.user.update({ where: { id: userId }, data: { handle: claimed.name } });
          return { value: claimed.name, minted: principalId ? { kind: 'user' as const, userId: user.id, principalId } : null };
        },
        { regenerate: () => reserveGeneratedHandle(db, { seeds }) },
      );
    } catch (err) {
      if (err instanceof RootNameTakenError) continue;
      throw err;
    }
  }
  throw new Error('ensureUserHandle: could not assign a URN-legal handle');
}

/** A type guard, not a cast: a client that can open a transaction (a transaction client cannot). */
function canOpenTransaction(db: EnsureHandleDb): db is PrismaClient {
  return typeof (db as { $transaction?: unknown }).$transaction === 'function';
}

type ClaimBody<T> = (tx: Prisma.TransactionClient, claim: RootClaim) => Promise<{ value: T; minted: MintedRoot | null }>;

/** `withClaimedRoot`, or on an island given a client with no `$transaction` (a caller inside its own transaction), the body on that client as before. */
async function claimedOrDirect<T>(
  db: EnsureHandleDb,
  claim: RootClaim,
  body: ClaimBody<T>,
  opts: { regenerate?: () => Promise<RootClaim> } = {},
): Promise<T> {
  if (canOpenTransaction(db)) return (await claimed()).withClaimedRoot(db, claim, body, opts);
  return (await body(db as unknown as Prisma.TransactionClient, claim)).value;
}

/** Registry mode cannot reserve inside a caller's transaction (a network call); an island has no reserve, so it runs as before. */
function requireTransactionCapableClient(db: unknown): void {
  if (typeof (db as { $transaction?: unknown }).$transaction === 'function') return;
  if (authNeeds.use('registryMode')() === 'registry') {
    throw new Error('ensureUserHandle needs a client that can open a transaction: a name is reserved at the registry before the transaction that records it.');
  }
}
