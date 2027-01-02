/**
 * The unified per-server principal pool (#692). One `Principal` row per root name
 * (a user handle OR an org name), enforcing CROSS-KIND uniqueness by constraint
 * so a URN `<root>` atom resolves to exactly one principal without an `@` sigil.
 *
 * `mintPrincipal` reserves a name; `releasePrincipal` tombstones it (kept forever,
 * never recycled). The atomic guard is the plain unique index on `name`, which
 * `chk_principals_name_lower` (name = lower(name), #4400) makes a guard across
 * case — a concurrent double-mint loses on P2002, which maps to
 * `RootNameTakenError` (the repo's check-then-insert idiom; no serializable txn,
 * mirroring `userHandle.ts`). Callers run these inside their own transaction and
 * keep the entity's denormalized `handle`/`urn` in sync.
 */
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { MAX_ATOM_LEN } from '../../../../shared/lib/urn.js';
import { FORMER_ORG_ROOTS, SCHEME_WORDS } from '../../../../shared/lib/urnScheme.js';
import { authNeeds } from '../../needs.js';

/**
 * The root each former root is read as (hadron-server#8229, security F1 on #8274; amalit-server#9653): `hadronmemory.com`.
 * Every server reads a former-root ref as this root; on a server without the organization, a principal minted under it
 * by anyone else would answer refs meant for the platform's organization, another tenant's. So every mint door (create
 * and rename organization, user handles, the availability probe) refuses it as taken (the change manager's condition on
 * #9653), and no option lifts the refusal. The seeds and the bootstrap never create an organization through these doors.
 */
const READ_AS_ROOTS: ReadonlySet<string> = new Set(FORMER_ORG_ROOTS.values());
// (A test pins this set to the platform's one root: the rename rule below reads it as "the platform's root".)

/**
 * amalit-server#9896 (Holger's decision 9 on #9654; cor:urn:010:01): every root that starts with `amalit.` is refused to every
 * CLAIM, on every server, with and without a registry: the platform's own root after its rename is `amalit.ai`, and whoever held
 * it (or `amalit.com`, or any name under the prefix) first would block that rename on their server. amalit-server#10052 (Holger's
 * "`*.amalit.*` is reserved"): so is every root with a LABEL equal to `amalit` anywhere inside it, such as `eu.amalit.ai`: a label
 * that has another label after it. The match is on labels, split on the dot, never on a substring: not `amalit`, `amalitlab`,
 * `myamalit.com`, `x.amalitlab.com`, `amalit-ai` or `foo.amalit` (the word is the last label there, nothing follows it). The name is judged
 * the way the mint stores it: lower case, one trailing dot dropped; a name with a lookalike letter is not in the root-name grammar at all
 * ({@link isValidStoredRootName}, judged first), and a punycode label (`xn--...`) is another ASCII label, never read as the word.
 * A name already held keeps working: the rule governs CLAIMING only, as `tmp-` roots do (`held` recordings, renames away and
 * updates that leave the name pass).
 */
export const AMALIT_ROOT_PREFIX = 'amalit.';

/** The label that reserves a root when another label follows it (the prefix's word, without its dot). */
export const AMALIT_ROOT_LABEL = 'amalit';

/**
 * True iff some label of `name` (any case, one trailing dot ignored) equals {@link AMALIT_ROOT_LABEL} and is not the last one: `amalit.ai`
 * and `eu.amalit.ai`, not `amalit` or `foo.amalit`. The one predicate the probe and the claim share.
 */
export function isAmalitRoot(name: string): boolean {
  const lower = name.toLowerCase();
  const labels = (lower.endsWith('.') ? lower.slice(0, -1) : lower).split('.');
  return labels.slice(0, -1).includes(AMALIT_ROOT_LABEL);
}

/** The one amalit.* root an organization may take: the platform's own new name. */
const PLATFORM_RENAME_TARGET = 'amalit.ai';

/**
 * The platform organization's own rename (amalit-server#9896, the gate's ruling): allowed iff the organization being renamed holds,
 * as STORED, exactly the current root of a former root (the platform's root, {@link READ_AS_ROOTS}) and the new name is
 * exactly {@link PLATFORM_RENAME_TARGET} (the name is lower-cased before it is judged, so `AMALIT.AI` is that name). The stored row is read here, inside the caller's transaction: a plain `findUnique`, with no lock
 * of its own, because every caller of `renameOrganizationRootInTx` (the only code that passes the id: a test pins that) has already
 * locked this organization's row with `SELECT id FROM organizations WHERE id = … FOR UPDATE` before it calls: `updateOrganization`
 * (`resolvers.mutation.org.ts`, with `urn` and `principal_id` read in the same statement), the open-claims job's two renames
 * (`reportOpenClaim.ts`: the replacement of a refused root, and the revert to the old name), and `renameRefusedRoot`
 * (`registryRename.ts`). So a concurrent rename of the same organization waits at that lock and the row read here is the one the rename
 * acts on; a test pins that each of those callers takes the lock before the call. No flag, role, setting or caller property decides it,
 * and an organization that is not that one (a platform admin acting for another organization included) gets the ordinary refusal. It
 * opens one name for one holder and relaxes nothing else.
 */
export async function isPlatformOwnRename(db: PrincipalDb, kind: PrincipalKind, name: string, organizationId: string | undefined): Promise<boolean> {
  if (kind !== 'org' || name !== PLATFORM_RENAME_TARGET || organizationId === undefined) return false;
  if (db.organization === undefined) return false;
  const org = await db.organization.findUnique({ where: { id: organizationId }, select: { urn: true, deletedAt: true } });
  // A soft-deleted organization renames to nothing: its row is not the platform's.
  return org !== null && org.deletedAt === null && READ_AS_ROOTS.has(org.urn);
}

/** Root names reserved for the platform — cannot be minted by a user or org. */
export const RESERVED_ROOT_NAMES: ReadonlySet<string> = new Set<string>([
  'hadron',
  'hadronmemory',
  'hadron-memory',
  'platform',
  'host',
  'server',
  // Not a platform word — an object-store namespace. A storage key
  // begins with the memory URN's root atom, and `buildStagingKey`
  // reserves `staging/` for pre-verification bytes on the stated premise
  // that "no final key can collide with it". A principal named `staging`
  // would falsify that premise. Nothing in #889's orphan reaper depends
  // on this any more (it confirms every key against the database rather
  // than trusting the prefix), but the collision itself is still
  // confusing enough to keep out. Blocks new mints only; an existing
  // principal with this name would be unaffected.
  'staging',
  // A former organization root (hadron-server#8229) is NOT on this list: the list is island-only since #8928, and a former
  // root is refused in both modes by `isLocallyReservedRoot`.
]);

/**
 * amalit-server#8928 (QAHP, cor:urn:010:01): the five roots that are URN grammar, the three scheme words (from
 * `urnScheme.ts`, the one place that spells them, #4534) and `platform` and `server`. They are refused in the pool in BOTH modes,
 * whatever a registry's list says: an operator's list only adds to them. `@amalit/urn-lib-js` refuses them too
 * (`validateOrgSlug`, `validateUserHandle`); this is the pool's own backstop behind those.
 */
export const FIXED_ROOT_NAMES: ReadonlySet<string> = new Set<string>([...SCHEME_WORDS, 'platform', 'server']);

/**
 * amalit-server#8928 (D-2026-12-25-011, D-2026-12-25-002): is `name` (lower-cased) a word this server refuses by its own list?
 * The five {@link FIXED_ROOT_NAMES} always. Every other word of {@link RESERVED_ROOT_NAMES} only on an island: on a server that
 * has joined a registry the registry's list decides, and a word it reserves comes back from the claim as `NAME_TAKEN`
 * (`RootNameTakenError`). `tmp-` roots are a separate check ({@link isTmpRoot}) and do not depend on the mode.
 */
export function isLocallyReservedRoot(name: string): boolean {
  if (FIXED_ROOT_NAMES.has(name)) return true;
  // #8229 (cor:urn:030:01): a former organization root is reserved forever, in BOTH modes. The parsers read it as the
  // root it stands for, so a principal minted under it could never be addressed by its own name; no registry's list can
  // make that safe.
  if (FORMER_ORG_ROOTS.has(name)) return true;
  if (authNeeds.use('registryMode')() === 'registry') return false;
  return RESERVED_ROOT_NAMES.has(name);
}

/**
 * #8946 (QAHQ = a, cor:urn:010:01): no person or org CLAIMS a root that starts with `tmp-`. The prefix is the server's own
 * temporary-handle namespace (`tmp-<code>-…`, #8939 item 5), so a name a user could pick would be one the server could
 * later mint, or one a reader could mistake for a temporary handle. The rule governs CLAIMING only: a `tmp-` root that
 * already exists keeps resolving, reading and renaming away (the pool never judges a name it is merely recording), and
 * the server mints its own through {@link mintTemporaryPrincipal}, an explicit seam, not a check on who the caller is.
 */
export const TMP_ROOT_PREFIX = 'tmp-';

/** True iff `name` (any case) starts with {@link TMP_ROOT_PREFIX}. A bare `tmp-` is also illegal for ending in `-`. */
export function isTmpRoot(name: string): boolean {
  return name.toLowerCase().startsWith(TMP_ROOT_PREFIX);
}

/** The kind of principal a root name belongs to. */
export type PrincipalKind = 'user' | 'org';

/**
 * Thrown when a root name is already claimed in the pool (by an active OR a
 * released/reserved row — tombstones keep their name forever) or is a reserved
 * platform word. Resolvers map it to a BAD_USER_INPUT / conflict.
 */
export class RootNameTakenError extends Error {
  constructor(public readonly rootName: string) {
    super(`Root name "${rootName}" is not available in the principal pool.`);
    this.name = 'RootNameTakenError';
  }
}

/**
 * The #4415 root-name rule, applied to the name AS STORED (post-`toLowerCase()`)
 * — a principal root is 1–64 lower-case ASCII letters, digits, `.`, `_` or `-`,
 * beginning and ending with a letter or digit: urn-lib's atom grammar
 * (`ATOM_RE`, `MAX_ATOM_LEN` = 64) restricted to lower case, spec
 * `hrn:node:hadronmemory.com:specs:cor:urn:010:01`. The pool is the last line
 * of defense: every caller validates first (`normalizeHandle` /
 * `validateOrgRoot`), but a new caller that skips those checks must not be able
 * to store a name the URN grammar cannot express — one whose lower-cased form
 * leaves ASCII (`İ` → `i̇`), where the writer's `toLowerCase()` and Postgres
 * `lower()` (`chk_principals_name_lower`, #4405) could disagree.
 */
const ROOT_NAME_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

/**
 * True iff `name` is a legal principal root name AS STORED (#4481). A pure grammar test: it does NOT lower-case, so
 * `isValidStoredRootName('Example')` is false. Callers judge the stored form; the mint and the probe lower-case
 * first (#4516 F4).
 */
export function isValidStoredRootName(name: string): boolean {
  return name.length <= MAX_ATOM_LEN && ROOT_NAME_RE.test(name);
}

/** The #4415 rule in words, its bound derived from `MAX_ATOM_LEN` so the text cannot drift from the lib (#4516 F7). */
export const ROOT_NAME_RULE_TEXT =
  `a root name is 1–${MAX_ATOM_LEN} lower-case ASCII letters, digits, ".", "_" or "-", ` +
  'beginning and ending with a letter or digit.';

/** The longest refused name echoed back in a message; the rest is elided (#4516 F7). */
const MAX_ECHOED_NAME_LEN = 80;

/** A refused name as it may appear in a message: bounded, then quoted and escaped. */
export function echoRootName(name: string): string {
  const shown = name.length > MAX_ECHOED_NAME_LEN ? `${name.slice(0, MAX_ECHOED_NAME_LEN)}…` : name;
  return JSON.stringify(shown);
}

/**
 * Thrown when a root name is outside the #4415 rule (see `isValidStoredRootName`) —
 * DISTINCT from {@link RootNameTakenError}: an illegal name is refused however
 * free it is, and a legal one is refused however taken. The GraphQL boundary
 * maps it to the `ROOT_NAME_INVALID` typed refusal.
 */
export class RootNameInvalidError extends Error {
  constructor(public readonly rootName: string, options?: { cause?: unknown }) {
    super(`Root name ${echoRootName(rootName)} is not a legal root name: ${ROOT_NAME_RULE_TEXT}`, options);
    this.name = 'RootNameInvalidError';
  }
}

/** `organization` is read only by the platform organization's own rename (#9896); a db without it cannot be that rename, and the claim is refused. */
type PrincipalDb = Pick<PrismaClient, 'principal'> & Partial<Pick<PrismaClient, 'organization'>>;

/**
 * The #4400 CHECK that keeps every stored root name lower case (`name = lower(name)`), matched by its quoted name in
 * the constraint position of the primary message (#4547 BLIND P2, #4641 BLIND P2).
 *
 * No structured field is available to match instead: a model write's `PostgresError` carries code, message,
 * severity, detail, column and hint (no constraint name), and a P2010's `meta` carries only `code` and `message`.
 * So the message text is read, and only its positions are relied on.
 *
 * Evidence. The msgid is `new row for relation "%s" violates check constraint "%s"`. The server's own
 * `postgres-17.mo` catalogs (de es fr id it ja ka ko pl pt_BR ru sv tr uk zh_CN zh_TW) translate it with the relation
 * first and the constraint second in every one, so the constraint is the LAST quoted identifier. What varies is the
 * quote character (de » «; es, fr and id « »; the rest ASCII), spaces inside the quotes (fr, id), words between the
 * identifiers (ko, tr) and after the constraint (ja, ko, tr, ...). Spanish also quotes the literal word «check»
 * before the constraint. The pattern therefore accepts either quote family around the name, optionally with
 * spaces, then anything that holds no further quote. A different CHECK on a relation literally named like this one
 * quotes the name earlier, as the relation, and so does not match. Every catalog message is pinned in
 * `principalNameLower4411.test.ts`. A server the catalogs do not cover, or a quote style they do not use, falls
 * closed to the raw error.
 *
 * The quotes may be backslash-escaped: the engine renders a model write's Postgres error with inner ASCII quotes
 * as `\"`; a raw statement's `meta.message` is plain.
 */
const NAME_LOWER_CHECK_RE = /\\?["«»]\s*chk_principals_name_lower\s*\\?["«»][^"«»]*$/;

/**
 * The PRIMARY fields of the Postgres error inside a model write's message, as the query engine renders it:
 * `PostgresError { code: "23514", message: "…", severity: …, detail: Some("…"), … }`. Only these two fields are
 * judged (#4547 BLIND re-rate P2): the detail echoes the failing row's values and the rest of the rendering is free
 * text, so a name or a code found anywhere else proves nothing about which constraint refused.
 */
const ENGINE_PRIMARY_ERROR_RE = /PostgresError \{ code: "([0-9A-Z]{5})", message: "((?:[^"\\]|\\.)*)"/;

/**
 * #4411: true iff `err` is Postgres refusing a principal row under `chk_principals_name_lower` (SQLSTATE 23514),
 * in either shape Prisma reports it: a model write raises `PrismaClientUnknownRequestError` carrying the engine's
 * rendering of the Postgres error (Prisma 6 has no known code for a CHECK); a raw statement raises P2010 with the
 * SQLSTATE and the server's text (primary message first) in `meta`. `mintPrincipal` writes through `principal.create`, so only the first
 * shape reaches it today; the P2010 arm covers a caller-supplied client whose create runs raw SQL. Narrow on
 * purpose: it needs the check-violation SQLSTATE AND this constraint's name, both from the primary error, so any
 * other database error stays untyped. A rendering it cannot parse is not matched (fails closed to the raw error).
 */
function isNameLowerCheckViolation(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientUnknownRequestError) {
    const primary = ENGINE_PRIMARY_ERROR_RE.exec(err.message);
    return primary !== null && primary[1] === '23514' && NAME_LOWER_CHECK_RE.test(primary[2]);
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2010') {
    const meta = err.meta as { code?: unknown; message?: unknown } | undefined;
    // `meta.message` is the server's text: the primary message on its first line, then `DETAIL:` (the failing
    // row's values) and any `HINT:` on later lines. Only the first line is judged, as above.
    return meta?.code === '23514' && typeof meta.message === 'string'
      && NAME_LOWER_CHECK_RE.test(meta.message.split('\n', 1)[0]);
  }
  return false;
}

/** Why a probe answered as it did: free to mint, outside the #4415 rule, or claimed (reserved word or any row). */
export type RootAvailability = 'free' | 'invalid' | 'taken';

/**
 * The single availability seam (federation hook, D-2026-07-15-003). It consults the
 * local pool only, also on a server that has joined the name registry: availability
 * stays local, and the claim is what asks the registry (amalit-server#8921, through
 * `auth`'s `reserveRoot` slot). The reserved words are local only on an island ({@link isLocallyReservedRoot}, #8928): on a
 * joined server a word the registry reserves answers 'free' here and is refused by the claim. Returns true when `name` (lowercased) is free to mint, with the reason otherwise (#4516 F5): `'invalid'` for a name the rule
 * refuses (however free), `'taken'` for a reserved word or a claimed row.
 */
export async function checkRootAvailable(
  db: PrincipalDb,
  name: string,
  /** The organization a rename probes for (#10026), as in `mintPrincipal`'s option of that name: not a permission, judged by {@link isPlatformOwnRename}. */
  opts: { renamingOrganizationId?: string } = {},
): Promise<RootAvailability> {
  const lower = name.toLowerCase();
  // #4481: a name outside the #4415 rule is not available to mint — the probe
  // and the mint must agree, or an availability check would green-light a mint
  // that then refuses.
  if (!isValidStoredRootName(lower)) return 'invalid';
  if (isLocallyReservedRoot(lower) || READ_AS_ROOTS.has(lower)) return 'taken';
  // #9896: the probe is a claim probe, so an amalit.* root answers 'taken', the word of a held name (never one that says reserved).
  // #10026: the one exception is the mint's own (`isPlatformOwnRename`, the same function, read from the stored row), so a preview of the platform
  // organization's rename to `amalit.ai` reads free exactly when the mint would take it; the rest of the probe (the pool's rows) still applies.
  // Every other caller passes no organization, so the exception never applies to them.
  if (isAmalitRoot(lower) && !(await isPlatformOwnRename(db, 'org', lower, opts.renamingOrganizationId))) return 'taken';
  // #8946: the probe is a CLAIM probe (every generated handle, the bootstrap token and the sign-ups pass through it), so
  // a `tmp-` root answers 'taken', the same word as a reserved name. The mint judges the same name the same way.
  if (isTmpRoot(lower)) return 'taken';
  // `name` is a plain @unique and always stored lowercased, so this findUnique
  // is index-backed (no seq scan) and spans every status (a tombstone counts).
  const existing = await db.principal.findUnique({
    where: { name: lower },
    select: { id: true },
  });
  return existing === null ? 'free' : 'taken';
}

/**
 * How a mint came to ask for a name: a new claim, a name the entity already holds, or the server's own temporary handle.
 */
type MintPolicy = 'claim' | 'held' | 'temporary';

async function mintUnder(
  db: PrincipalDb,
  opts: { kind: PrincipalKind; name: string; renamingOrganizationId?: string },
  policy: MintPolicy,
): Promise<{ id: string }> {
  const name = opts.name.toLowerCase();
  // #4481 (#4415): refuse a name outside the root-name rule BEFORE the insert
  // — the pool's own backstop, independent of the callers' validation. Checked
  // after lower-casing so the rule governs the name AS STORED (`Example` is
  // fine; `İ` is not, because its stored form leaves ASCII).
  if (!isValidStoredRootName(name)) throw new RootNameInvalidError(name);
  if (isLocallyReservedRoot(name)) throw new RootNameTakenError(name);
  // #8229: the root a former root is read as is minted by no door, under any policy.
  if (READ_AS_ROOTS.has(name)) throw new RootNameTakenError(name);
  // #8946: a claim of a `tmp-` root is refused with the same typed error as a reserved word, on the lower-cased name, so
  // the probe and the mint agree. A name the entity already holds (`held`) is only being recorded and passes.
  if (policy === 'claim' && isTmpRoot(name)) throw new RootNameTakenError(name);
  // #9896: a CLAIM of an amalit.* root is refused, with the same typed error as a held name, unless it is the platform organization's own
  // rename (judged from the stored row). A name the entity already holds (`held`) is only being recorded and passes.
  if (policy === 'claim' && isAmalitRoot(name) && !(await isPlatformOwnRename(db, opts.kind, name, opts.renamingOrganizationId))) {
    throw new RootNameTakenError(name);
  }
  // The seam mints temporary handles and nothing else: a name that does not start with the prefix is a caller's bug, not
  // a user's input, so it is a plain error, not a typed refusal.
  if (policy === 'temporary' && !isTmpRoot(name)) {
    throw new Error(`mintTemporaryPrincipal: ${echoRootName(name)} does not start with "${TMP_ROOT_PREFIX}".`);
  }
  try {
    const principal = await db.principal.create({
      data: { name, kind: opts.kind, status: 'active' },
      select: { id: true },
    });
    return { id: principal.id };
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'P2002') {
      throw new RootNameTakenError(name);
    }
    // #4411: the database refused the name as not lower case. Unreachable while the writer lower-cases and
    // `isValidStoredRootName` admits only lower-case ASCII (both above); it is the backstop for a name on which
    // JavaScript `toLowerCase()` and Postgres `lower()` disagree, surfaced as the same typed refusal as the rule
    // (one code for one cause, cor:urn:010:01) instead of a raw database error.
    // The database error is kept as `cause`: reaching this line means the writer and the CHECK disagree, a
    // platform bug rather than bad input, so whoever logs the refusal can see what Postgres said.
    if (isNameLowerCheckViolation(err)) throw new RootNameInvalidError(name, { cause: err });
    throw err;
  }
}

/**
 * Mint a principal for `name` under `kind`, returning the new principal id to
 * wire onto the owning user/org. Throws `RootNameInvalidError` if the name is
 * outside the #4415 root-name rule (see `isValidStoredRootName`) or the database's
 * `chk_principals_name_lower` refuses it (#4411), and
 * `RootNameTakenError` if it is taken (reserved word, a `tmp-` root, active, or tombstoned) —
 * the DB unique is the atomic backstop even under a concurrent race. Runs
 * inside the caller's transaction.
 *
 * This is a CLAIM by default. `held: true` says the owner already holds the name and the pool row is only being
 * recorded (the backfill of a user or org that predates its principal row), so the `tmp-` rule does not apply (#8946).
 */
export async function mintPrincipal(
  db: PrincipalDb,
  opts: {
    kind: PrincipalKind;
    name: string;
    held?: true;
    /**
     * The organization a rename is for (an organization rename only). It is not a permission: the pool reads that organization's stored
     * root itself and allows the one rename #9896 names, the platform organization's to `amalit.ai` (see {@link isPlatformOwnRename}).
     */
    renamingOrganizationId?: string;
  },
): Promise<{ id: string }> {
  return mintUnder(db, opts, opts.held ? 'held' : 'claim');
}

/**
 * #8946: the server's own temporary handle (`tmp-<code>-…`, #8939 item 5). The one way to mint a `tmp-` root. It is a
 * separate function, not a flag on `mintPrincipal` and not a test of the caller: the public door cannot reach it, and
 * it mints nothing that does not start with the prefix. It still refuses a reserved or already-claimed name.
 *
 * The part after the prefix must be generated by the server (#8939's `<code>-…`), never built from text a caller wrote: this
 * function does not and cannot tell a server-made suffix from a user-made one.
 */
export async function mintTemporaryPrincipal(
  db: PrincipalDb,
  opts: { kind: PrincipalKind; name: string },
): Promise<{ id: string }> {
  return mintUnder(db, opts, 'temporary');
}

/**
 * Why a principal was released (amalit-server#8926, QAIL). A name released by a `rename` never goes back to anyone; one released by a
 * `deletion` (of an account with a stored receipt) or a `displacement` may go back to the person whose receipt names it. A release
 * with no reason never goes back. Column `principals.release_reason`, CHECK `chk_principals_release_reason`.
 */
export type ReleaseReason = 'rename' | 'deletion' | 'displacement';

/**
 * Puts a `released` principal back to `active` (amalit-server#8927, S3b): the one place a released principal comes back, for the account
 * that held it, when a rename the registry never took is undone. It must be released by a rename (`releaseReason` 'rename': a deletion or merge never comes back) and carry `name`; the release reason goes in the same
 * statement (`chk_principals_release_reason`). Throws when no such row exists, so the transaction fails whole.
 */
export async function restoreReleasedPrincipal(db: PrincipalDb, principalId: string, name: string): Promise<{ id: string }> {
  const { count } = await db.principal.updateMany({
    where: { id: principalId, status: 'released', releaseReason: 'rename', name },
    data: { status: 'active', releasedAt: null, releaseReason: null },
  });
  if (count !== 1) throw new Error('restoreReleasedPrincipal: the principal is not a released one of this name');
  return { id: principalId };
}

/**
 * Tombstone a principal — mark it `released` and detach it from its owner. The
 * row (and its name) stays in the pool forever, so the name is never recycled
 * (indefinite tombstone). Call on rename (the old name) and owner deletion. The
 * caller sets the entity's `principalId` to the new/none value separately.
 */
export async function releasePrincipal(db: PrincipalDb, principalId: string, opts: { reason?: ReleaseReason } = {}): Promise<void> {
  // Active-only, so releasing twice (a merge retry, an already-tombstoned row) keeps the original `releasedAt` and reason.
  await db.principal.updateMany({
    where: { id: principalId, status: 'active' },
    data: { status: 'released', releasedAt: new Date(), ...(opts.reason ? { releaseReason: opts.reason } : {}) },
  });
}

/**
 * Ensure a freshly created/upserted user row has a pool principal (#692) — mint
 * one for its handle and link it when missing. Idempotent (a user that already
 * has a principal, or has no handle yet, is a no-op), so it is safe to call
 * after every user create/upsert. **Run it in the same transaction as the user
 * write** so the mint + link are atomic (no orphan principal).
 *
 * It RECORDS a name the user already holds and does not refuse a `tmp-` root (#8946): the `tmp-` rule sits at the claim
 * doors. A caller that picks a NEW handle must therefore take it through the probe (`isHandleTaken` /
 * `checkRootAvailable`) or the generator (`generateUniqueHandle`) first, as every sign-up and the bootstrap service user
 * do; calling this on an unprobed handle claims a `tmp-` root silently. Throws
 * `RootNameTakenError` only on a genuine cross-kind collision — the pool-aware
 * handle probe (`isHandleTaken`) makes that a near-impossible race.
 */
export async function ensureUserPrincipal(
  db: Pick<PrismaClient, 'principal' | 'user'>,
  user: { id: string; handle: string | null; principalId: string | null },
): Promise<string | null> {
  if (user.principalId || !user.handle) return null;
  // #8946: the user already holds this handle (a backfill, or a handle the claim doors and the probe already accepted), so a
  // `tmp-old` handle with no principal row still gets one. The refusal sits at the claim doors, not here.
  const principal = await mintPrincipal(db, { kind: 'user', name: user.handle, held: true });
  await db.user.update({ where: { id: user.id }, data: { principalId: principal.id } });
  // amalit-server#8924: the id it minted, `null` when it minted nothing; a registry claim names it.
  return principal.id;
}

/**
 * Ensure an org row has a pool principal (#692) — idempotent. Used for orgs
 * created off the main `createOrganization` path (e.g. the personal workspace,
 * whose undotted slug is exempt from the dotted-root rule but still occupies the
 * pool). The DB unique is the backstop; call after the org create. Like {@link ensureUserPrincipal} it records a root the
 * org already holds and does not refuse `tmp-` (#8946): a caller that picks a NEW root goes through `mintPrincipal` as a claim.
 */
export async function ensureOrgPrincipal(
  db: Pick<PrismaClient, 'principal' | 'organization'>,
  org: { id: string; urn: string; principalId: string | null },
): Promise<void> {
  if (org.principalId) return;
  // #8946: the org already holds this root; recording its pool row is not a claim.
  const principal = await mintPrincipal(db, { kind: 'org', name: org.urn, held: true });
  await db.organization.update({ where: { id: org.id }, data: { principalId: principal.id } });
}
