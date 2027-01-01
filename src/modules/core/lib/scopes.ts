/**
 * Spec 049 Phase 2 — named search scopes ("lenses"), D-2026-09-13-001.
 *
 * A Scope is an ORDERED list of memories with exactly one owner — an
 * organization, or an owner of a kind a module above `core` registers in the
 * slot `ownerKinds` (#6153; in a full server an Agent or an App). An owner of a
 * kind no module registered owns nothing here: no door reads, lists, manages
 * or uses its scope. Everything that decides what a scope MEANS lives here, so the
 * GraphQL resolvers (`resolvers.scope.ts`) and the MCP tools (`mcp/server.ts`)
 * cannot drift:
 *
 *   - owner resolution + the write gate per owner (§8.3 of the plan);
 *   - the read gate per owner;
 *   - name resolution in an App's context — App › Agent › organization,
 *     namespaced, NEVER unioned (D-001 rejected union: "merges two builders'
 *     intentions nobody reviewed");
 *   - `explainScope`: the resolved memory list ∩ the caller's access (S2), the
 *     dropped COUNT, and which memory would win for an address (the input the
 *     stubbed task-customization operation consumes).
 *
 * A scope NEVER grants (D-2026-09-13-004): every read of its memory list goes
 * through `narrowToAccessible` against the canonical gate. Dropped memories are
 * disclosed by count only — a memory the caller cannot read is, for this
 * caller, a memory that does not exist, and enumerating its URN would be the
 * existence oracle §8.2 forbids.
 */

import { GraphQLError } from 'graphql';
import type { Prisma, Scope } from '../../../generated/prisma/index.js';
import type { Context, ContextBase } from '../api/graphql/schema/resolvers.helpers.js';
import { credentialOrganizationBound } from './auth/credentialReach.js';
import {
  getAccessibleMemoryIds,
  isOrgMemberOrAdmin,
  isPlatformAdmin,
  requireOrgRole,
} from '../api/graphql/schema/resolvers.helpers.js';
import { CONTEXT_COLUMN, OWNER_COLUMNS, type OwnerColumn, type OwnerContext } from '../needs.js';
import {
  CORE_OWNER_WORDS,
  OwnerKindMissingError,
  contextOwnerKind,
  ownerKindByColumn,
  ownerKindsByWord,
  scopeOwnerKinds,
  unknownOwnerKind,
} from './ownerKinds.js';
import { resolveMemoryRef } from './entityRef/memoryRef.js';
import { isOrgRefResolutionFailure, resolveOrgRef } from '../../auth/lib/entityRef/orgRef.js';
import { narrowToAccessible } from './auth/narrowToAccessible.js';
import { namedOrgNotResolved, resolveActiveOrg, type ActiveOrgResolution } from '../../auth/lib/auth/activeOrg.js';
import { forbiddenError } from '../../../shared/lib/refusals.js';
import { SHORT_NAME_RE } from '../../../shared/lib/shortName.js';
import { OrganizationNotFoundError } from '../../../shared/lib/entityRef/errors.js';
import { isAppRefResolutionFailure } from '../../../shared/lib/entityRef/appRefResolutionFailure.js';
import type { DbClient } from '../../../shared/integrations/db/dbClient.js';

/** The ladder's built-in tokens (D-2026-09-13-002); a scope may not take either name. */
export const RESERVED_SCOPE_NAMES: ReadonlySet<string> = new Set(['global', 'app']);

/** The short-name rule (`shared/lib/shortName.ts`): 1–64 lower-case `[a-z0-9_-]`, letter-or-digit first. Not trimmed. */
export const SCOPE_NAME_RE = SHORT_NAME_RE;

/** `ORGANIZATION`, or the word of a registered owner kind (`ScopeOwnerType` in the SDL). */
export type ScopeOwnerType = string;

/** The S1 owner columns — exactly one non-null (CHECK `chk_scope_owner`). */
export interface ScopeOwnerColumns {
  organizationId: string | null;
  agentId: string | null;
  appId: string | null;
}

/** The owner column a row fills other than the organization's, or null (an organization's scope). */
function ownerColumnOf(s: ScopeOwnerColumns): OwnerColumn | null {
  for (const column of OWNER_COLUMNS) if (s[column]) return column;
  return null;
}

/** The scope owner kind of a column, when one is registered with a scope part. */
function scopeKindOf(column: OwnerColumn) {
  const kind = ownerKindByColumn(column);
  return kind?.scope ? kind : undefined;
}

export function ownerTypeOf(s: ScopeOwnerColumns): ScopeOwnerType {
  const column = ownerColumnOf(s);
  if (!column) return 'ORGANIZATION';
  const kind = ownerKindByColumn(column);
  // The gates never hand on a row of an unregistered column; reaching this is a fault.
  if (!kind) throw new OwnerKindMissingError(column);
  return kind.word;
}

export function ownerIdOf(s: ScopeOwnerColumns): string {
  return (s.appId ?? s.agentId ?? s.organizationId) as string;
}

function badInput(message: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
}

/** Validate a scope name: shape, and the two reserved ladder tokens. */
export function assertScopeName(name: string): void {
  if (!SCOPE_NAME_RE.test(name)) {
    throw badInput('Scope name must be 1–64 characters of lower-case a-z, 0-9, "_" or "-", starting with a letter or digit.');
  }
  if (RESERVED_SCOPE_NAMES.has(name)) {
    throw badInput(`"${name}" is a reserved scope name (the ladder's ${name === 'global' ? 'active-organization' : 'active-App'} view) and cannot be created.`);
  }
}

/**
 * Turn a caller's owner input into the S1 columns, gated for WRITE.
 *
 * Exactly one of the three refs must be passed. Gates (plan §8.3):
 *   - organization: CONTRIBUTOR+ (D-001: "org scopes are created by
 *     contributors and usable by every member");
 *   - an owner of a registered kind: what the kind's `scope.ownerForWrite`
 *     answers (in a full server: ADMIN of the owning org, or the owner of a
 *     user-owned App or Agent). The kind answers a ref the caller cannot read
 *     as a missing one (the R7 reach partition, #6373), so `FORBIDDEN` below
 *     reaches only a caller who reads the owner but does not manage it. A field whose kind is not registered is refused
 *     as an unknown kind, after the one-owner check and before any read.
 */
export async function resolveScopeOwnerForWrite(
  ctx: Context,
  input: { organizationRef?: string | null; agentRef?: string | null; appRef?: string | null },
): Promise<ScopeOwnerColumns> {
  const given = [input.organizationRef, input.agentRef, input.appRef].filter((r) => !!r?.trim());
  if (given.length !== 1) {
    throw badInput('A scope has exactly one owner: pass exactly one of organizationRef, agentRef, appRef.');
  }
  if (input.organizationRef) {
    const orgRef = input.organizationRef.trim();
    const { id } = await resolveOrgRef(ctx.db, orgRef);
    // The R7 reach partition (#6373, QGM B): a caller who cannot read the organization is told what a missing one is
    // told; a member who may not contribute is FORBIDDEN. Reach is judged first.
    if (!(await isOrgMemberOrAdmin(ctx, id))) throw new OrganizationNotFoundError(orgRef);
    await requireOrgRole(ctx, id, 'CONTRIBUTOR');
    return { organizationId: id, agentId: null, appId: null };
  }
  const [field, column]: [string, OwnerColumn] = input.agentRef ? ['agentRef', 'agentId'] : ['appRef', 'appId'];
  const kind = scopeKindOf(column);
  if (!kind) throw unknownOwnerKind(field);
  const { id, manages } = await kind.scope!.ownerForWrite({ ctx, ref: (input.agentRef ?? input.appRef)!.trim() });
  if (!manages) throw forbiddenError();
  return { organizationId: null, agentId: null, appId: null, [column]: id };
}

/** The WRITE gate on an existing scope — the same rules as at create. */
export async function requireScopeWrite(ctx: Context, scope: ScopeOwnerColumns): Promise<void> {
  if (scope.organizationId) return requireOrgRole(ctx, scope.organizationId, 'CONTRIBUTOR');
  const column = ownerColumnOf(scope);
  const kind = column ? scopeKindOf(column) : undefined;
  if (!column || !kind || !(await kind.scope!.manages({ ctx, id: scope[column]! }))) throw forbiddenError();
}

/**
 * The READ gate (plan §8.3): an org scope to that org's members; a scope of
 * a registered kind's owner to whom the kind's `scope.reads` admits (in a full
 * server: an App's participants, whoever may read an Agent). A scope of an
 * unregistered column is read by nobody.
 *
 * A credential with no user (an App key, in a full server) reads the scopes of
 * its own context owner, of that owner's organization, and of the owners it
 * brings — the same reach `resolveScopeByNameInApp` gives it — and nothing
 * else.
 */
export async function canReadScope(ctx: ContextBase, scope: ScopeOwnerColumns): Promise<boolean> {
  if (!ctx.userId && ctx.appId) {
    const reach = await keyScopeReach(ctx, ctx.appId);
    return (
      (reach.own !== null && scope[reach.own.column] !== null && scope[reach.own.column] === reach.own.id) ||
      (scope.organizationId !== null && scope.organizationId === reach.organizationId) ||
      brings(reach.brings, scope)
    );
  }
  if (scope.organizationId) {
    // hadron-internal#213 (cor:dmo:050:12): a worker session's credential reads only the organization that owns its App's
    // scopes (none for a person's App), and the holder must still be a member; every other caller is unchanged.
    const bound = await credentialOrganizationBound(ctx.db, ctx);
    if (bound !== undefined && bound !== scope.organizationId) return false;
    return isOrgMemberOrAdmin(ctx, scope.organizationId);
  }
  const column = ownerColumnOf(scope);
  const kind = column ? scopeKindOf(column) : undefined;
  return !!column && !!kind && kind.scope!.reads({ ctx, id: scope[column]! });
}

/** Whether `scope` is owned by one of the owners a context brings. */
function brings(brought: OwnerContext['brings'], scope: ScopeOwnerColumns): boolean {
  return brought.some(({ column, ids }) => scope[column] !== null && ids.includes(scope[column]!));
}

/** A scope name's RESOLUTION CONTEXT: its owner's id, its organization and the owners it brings. */
export interface ScopeContext extends OwnerContext {
  id: string;
}

/**
 * A context owner's RESOLUTION CONTEXT (in a full server an App's: its
 * organization and its LIVE installed Agents) — returned only to a caller who
 * may read it (a participant, or the credential of that owner); `null`
 * otherwise, indistinguishable from a nonexistent owner, and `null` when no
 * kind of the context column is registered. Shared by name resolution and the
 * `scopes(filter.appRef)` list so the gate cannot be omitted by one of them
 * (plan §8, `a-gate-a-caller-can-omit`).
 */
export async function scopeContextIfReadable(ctx: ContextBase, id: string): Promise<ScopeContext | null> {
  const kind = contextOwnerKind();
  if (!kind) return null;
  const context = await kind.context!.of({ ctx, id });
  return context ? { id, organizationId: context.organizationId, brings: registeredBrings(context.brings) } : null;
}

/** Only the brought owners of a column a scope kind is registered for (a row of another column is nobody's). */
function registeredBrings(brought: OwnerContext['brings']): OwnerContext['brings'] {
  return brought.filter(({ column }) => scopeKindOf(column) !== undefined);
}

/**
 * A credential's scope reach (no user; in a full server an App key's): its own
 * context owner, that owner's organization, the owners it brings. The own arm
 * stands whatever the context answers (an uninstalled or removed owner keeps
 * its own scopes for its credential, as it always has); none without a
 * registered context kind.
 */
async function keyScopeReach(
  ctx: ContextBase,
  id: string,
): Promise<{ own: { column: OwnerColumn; id: string } | null; organizationId: string | null; brings: OwnerContext['brings'] }> {
  const kind = contextOwnerKind();
  if (!kind || !scopeKindOf(CONTEXT_COLUMN)) return { own: null, organizationId: null, brings: [] };
  const context = await kind.context!.of({ ctx, id });
  return {
    own: { column: CONTEXT_COLUMN, id },
    organizationId: context?.organizationId ?? null,
    brings: registeredBrings(context?.brings ?? []),
  };
}

/**
 * The Prisma `where` for "every scope this caller may READ" — the list
 * query's default page (`cor:api:120`), built from the same rules as
 * {@link canReadScope} but as a clause so it pages. Optionally narrowed to one
 * org (`cor:api:100:01`, already membership-gated by the caller).
 */
export async function readableScopesWhere(
  ctx: Context,
  memberOrgIds: string[],
): Promise<Prisma.ScopeWhereInput> {
  const live = { deletedAt: null } as const;
  if (!ctx.userId && ctx.appId) {
    const reach = await keyScopeReach(ctx, ctx.appId);
    const arms: Prisma.ScopeWhereInput[] = [
      ...(reach.own ? [{ [reach.own.column]: reach.own.id }] : []),
      ...(reach.organizationId ? [{ organizationId: reach.organizationId }] : []),
      ...reach.brings.filter(({ ids }) => ids.length).map(({ column, ids }) => ({ [column]: { in: [...ids] } })),
    ];
    return arms.length ? { ...live, OR: arms } : { ...live, id: { in: [] } };
  }
  if (!ctx.userId) return { ...live, id: { in: [] } };

  // The organization's own scopes, then each registered kind's, in the order
  // the kinds were registered. A scope of an unregistered column matches no arm.
  // A platform administrator (not impersonating) gets every organization's
  // scopes and what each kind lists for one (spec 047 strict ownership: never
  // another person's App or Agent — the same carve-out the memory gate makes).
  const platformAdmin = isPlatformAdmin(ctx) && !ctx.impersonation;
  // hadron-internal#213: a worker session's credential keeps, of the organization arm (the administrator's too), the one
  // organization that owns its App; none for a person's App.
  const bound = await credentialOrganizationBound(ctx.db, ctx);
  const orgArm: Prisma.ScopeWhereInput = platformAdmin ? { organizationId: { not: null } } : { organizationId: { in: memberOrgIds } };
  const arms: Prisma.ScopeWhereInput[] = [bound === undefined ? orgArm : bound === null ? { id: { in: [] } } : { AND: [orgArm, { organizationId: bound }] }];
  for (const kind of scopeOwnerKinds()) {
    const where = await kind.scope!.readableWhere({ ctx, memberOrgIds, platformAdmin });
    if (where) arms.push(where);
  }
  return { ...live, OR: arms };
}

/**
 * Resolve the memory refs of a create/update into an ORDERED, de-duplicated id
 * list the caller may READ. A memory the caller cannot read is reported as "no
 * match" exactly like a nonexistent one — a scope author must not be able to
 * probe memory existence through this argument.
 */
export async function resolveScopeMemoryRefs(ctx: Context, memoryRefs: string[]): Promise<string[]> {
  const accessible = await getAccessibleMemoryIds(ctx);
  const ids: string[] = [];
  for (const raw of memoryRefs) {
    const ref = raw.trim();
    if (!ref) continue;
    let id: string;
    try {
      ({ id } = await resolveMemoryRef(ctx.db, ref));
    } catch {
      throw badInput('No match for memoryRef.');
    }
    if (!accessible.includes(id)) {
      throw badInput('No match for memoryRef.');
    }
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length === 0) throw badInput('A scope needs at least one memory.');
  return ids;
}

/** The scope's ordered memory ids, as stored (no access applied — see explainScope). */
export async function scopeMemoryIds(db: DbClient, scopeId: string): Promise<string[]> {
  // Live memories only: deleteMemory soft-deletes, so the FK cascade never
  // runs and the join row survives its memory (Codex on PR #1160). A tombstone
  // must not be counted, hidden or "dropped" — for every caller it is gone.
  const rows = await db.scopeMemory.findMany({
    where: { scopeId, memory: { deletedAt: null } },
    orderBy: { position: 'asc' },
    select: { memoryId: true },
  });
  return rows.map((r) => r.memoryId);
}

/**
 * Resolve a scope NAME in an App's context: App › Agent (installed in the App)
 * › the App's organization. Namespaced, never unioned. Two installed Agents
 * each owning a scope of that name is AMBIGUOUS at the Agent tier — the caller
 * disambiguates by id; nothing is guessed. Only scopes the caller may read take
 * part, so a shadowed scope the caller cannot see neither wins nor is listed.
 */
export async function resolveScopeByNameInApp(
  ctx: ContextBase,
  name: string,
  appId: string,
): Promise<{ winner: Scope | null; shadowed: Scope[]; ambiguousAmong: Scope[] }> {
  // The App is gated BEFORE its context is expanded: an outsider naming a
  // guessed App must not learn which (public) Agents and scopes it has
  // installed by comparing results (Codex P1 on PR #1160). A user needs to be
  // a participant; an App key needs it to be its own App; nobody else gets
  // even an empty-vs-nonempty tell — the same "nothing found" either way.
  const context = await scopeContextIfReadable(ctx, appId);
  if (!context) return { winner: null, shadowed: [], ambiguousAmong: [] };
  const candidates = await ctx.db.scope.findMany({
    where: {
      name,
      deletedAt: null,
      OR: [
        { [CONTEXT_COLUMN]: appId },
        ...context.brings.filter(({ ids }) => ids.length).map(({ column, ids }) => ({ [column]: { in: [...ids] } })),
        ...(context.organizationId ? [{ organizationId: context.organizationId }] : []),
      ],
    },
  });
  const readable: Scope[] = [];
  for (const s of candidates) if (await canReadScope(ctx, s)) readable.push(s);

  // The tiers, nearest first: the context's own, each brought column's, the organization's.
  const own = readable.filter((s) => s[CONTEXT_COLUMN]);
  const broughtTiers = context.brings.map(({ column }) => readable.filter((s) => s[column]));
  const organization = readable.filter((s) => s.organizationId);
  if (own.length) return { winner: own[0], shadowed: [...own.slice(1), ...broughtTiers.flat(), ...organization], ambiguousAmong: [] };
  for (const [i, tier] of broughtTiers.entries()) {
    const after = [...broughtTiers.slice(i + 1).flat(), ...organization];
    if (tier.length > 1) return { winner: null, shadowed: after, ambiguousAmong: tier };
    if (tier.length === 1) return { winner: tier[0], shadowed: after, ambiguousAmong: [] };
  }
  if (organization.length) return { winner: organization[0], shadowed: [], ambiguousAmong: [] };
  return { winner: null, shadowed: [], ambiguousAmong: [] };
}

export interface ScopeExplanation {
  /** The scope's memories the caller may read, in scope order. */
  memoryIds: string[];
  /** How many of the scope's memories the caller may NOT read — count only (§8.2). */
  droppedCount: number;
  /** The first memory (in scope order) holding a live node at `loc`, if a loc was asked. */
  winnerMemoryId: string | null;
}

/**
 * What a scope resolves to FOR THIS CALLER: its ordered memory list ∩ the
 * canonical accessible set (S2), the dropped count, and — when a `loc` is
 * given — which memory would win for that address, which is the one thing the
 * stubbed task-customization operation will consume (D-2026-09-13-005: search
 * itself never uses the order and never dedupes).
 */
export async function explainScope(ctx: ContextBase, scopeId: string, loc?: string | null): Promise<ScopeExplanation> {
  const ordered = await scopeMemoryIds(ctx.db, scopeId);
  const accessible = await getAccessibleMemoryIds(ctx);
  const { kept, droppedIds } = narrowToAccessible(ordered, new Set(accessible));
  let winnerMemoryId: string | null = null;
  if (loc && kept.length) {
    const holders = await ctx.db.node.findMany({
      where: { loc, memoryId: { in: kept }, deletedAt: null },
      select: { memoryId: true },
    });
    const holding = new Set(holders.map((h) => h.memoryId));
    winnerMemoryId = kept.find((id) => holding.has(id)) ?? null;
  }
  return { memoryIds: kept, droppedCount: droppedIds.length, winnerMemoryId };
}

// ── Spec 049 Phase 3 — the search ladder (D-2026-09-13-002 / -004) ────────────

/** The ladder's two built-in views (reserved names — see RESERVED_SCOPE_NAMES). */
export const BUILTIN_SCOPE_APP = 'app';
export const BUILTIN_SCOPE_GLOBAL = 'global';

/** What a search was produced under — the disclosure envelope's input (plan §2 S3). */
export interface SearchScopeResolution {
  /** A named scope, the `app` view, the `global` (organization) view, or the user-owned view. */
  kind: 'scope' | 'app' | 'global' | 'user-owned';
  /** Which rung chose it — `trigger` for a headless run's snapshot (Phase 3b). */
  source: 'call' | 'session' | 'active-app' | 'active-org' | 'trigger';
  /** Human-readable label for the envelope: the scope name, the App URN, the org URN. */
  label: string;
  /** For `kind: 'scope'`: the scope's owner URN, when it has one. */
  ownerUrn: string | null;
  /**
   * The memory ids to search — ALREADY intersected with the caller's access
   * (S2). `null` means "the caller's accessible set as the engine computes it"
   * (the `global` and user-owned views, which narrow by organization rather
   * than by list).
   */
  memoryIds: string[] | null;
  /** For `kind: 'global'`: the organization the engine narrows to. */
  orgScopeId: string | null;
  /** Memories the scope lists that the caller may NOT read — count only (§8.2). */
  droppedCount: number;
}

/**
 * The `app` view: the memories the context owner lists — in a full server the
 * `AgentMemoryItem` rows of EVERY installed Agent plus the App's own app-class
 * memories (the context kind's `context.listedMemories`); none when no context
 * kind is registered. A new
 * computation on purpose: `getAppMemoryAccess` is a GATE and is
 * primary-Agent-only (`take: 1`) by design; this is a LENS, and the lens is
 * still intersected with the gate's output by the caller (plan §4.2 step 3).
 * System-class memories are left out, as the broad search leaves them out.
 */
export async function appScopeMemoryIds(db: DbClient, appId: string): Promise<string[]> {
  const kind = contextOwnerKind();
  return kind ? kind.context!.listedMemories({ db, id: appId }) : [];
}

export interface ResolveSearchScopeArgs {
  /** A scope named in the call: a scope id, a bare name, `app`, or `global`. */
  scopeArg?: string | null;
  /** The App context for a bare name or for `app` — explicit on GraphQL, the active App on MCP. */
  appId?: string | null;
  /** The session's active scope (MCP), consulted only when nothing is named. */
  storedScopeId?: string | null;
  /** Whether the ambient rungs (session, active App, active org) apply at all — MCP yes, GraphQL no. */
  ambient: boolean;
  /** The active organization, already resolved by the Phase 1 ladder (for `global`). */
  activeOrg?: ActiveOrgResolution | null;
}

/**
 * The search ladder (D-2026-09-13-002): a scope named in the call › the
 * session's active scope › the active App (`app`) › the active organization
 * (`global`) › the user-owned view. Returns `null` when nothing applies (a
 * GraphQL call that named nothing keeps its pre-spec-049 semantics — the
 * caller's accessible set, optionally org-narrowed — so the portal's and the
 * CLI's existing results do not change under them from a flag they never
 * passed, which is the surprise `cor:acl:020:03` rule 5 names).
 *
 * Every named scope is intersected with the caller's access (S2) — a lens
 * never grants (D-004) — and the dropped count travels in the result for the
 * envelope. Refuses with `ORG_REQUIRED` (member list attached) when `global`
 * is asked for and the organization is ambiguous, and with
 * `SCOPE_NAME_AMBIGUOUS` / `NOT_FOUND` for a name that resolves to several or
 * to nothing the caller may read.
 */
export async function resolveSearchScope(
  ctx: ContextBase,
  args: ResolveSearchScopeArgs,
): Promise<SearchScopeResolution | null> {
  const named = args.scopeArg?.trim() || null;

  // ── Rung 1: named in the call ──
  if (named) {
    if (named === BUILTIN_SCOPE_GLOBAL) return globalView(ctx, args.activeOrg ?? null, 'call');
    if (named === BUILTIN_SCOPE_APP) {
      if (!args.appId) {
        // #1173: state the CONDITION, never a surface's remedy. Three
        // surfaces read this string, so "pass appRef (GraphQL) or select an
        // App (MCP)" was unactionable on two of them — a CLI user can type
        // neither. `missing` is the surface-neutral carrier each client
        // renders in its own vocabulary.
        throw new GraphQLError('scope "app" needs an App context.', {
          extensions: { code: 'BAD_USER_INPUT', missing: 'appContext' },
        });
      }
      return appView(ctx, args.appId, 'call');
    }
    let scope: Scope | null = null;
    if (SCOPE_NAME_RE.test(named) && !(await ctx.db.scope.findFirst({ where: { id: named }, select: { id: true } }))) {
      // A bare NAME, unique only per owner — resolved in the App's context.
      if (!args.appId) {
        // The second clause is a FACT about scope ids, not an instruction in
        // one surface's vocabulary: an id is a value every caller can supply.
        throw new GraphQLError('Resolving a scope by name needs an App context; a scope id needs none.', {
          extensions: { code: 'BAD_USER_INPUT', missing: 'appContext' },
        });
      }
      const r = await resolveScopeByNameInApp(ctx, named, args.appId);
      if (r.ambiguousAmong.length) {
        throw new GraphQLError(
          `That scope name is owned by ${r.ambiguousAmong.length} Agents installed in this App; pass the scope id to choose one: ${r.ambiguousAmong.map((s) => s.id).join(', ')}.`,
          { extensions: { code: 'SCOPE_NAME_AMBIGUOUS', candidates: r.ambiguousAmong.map((s) => s.id) } },
        );
      }
      scope = r.winner;
    } else {
      const row = await ctx.db.scope.findFirst({ where: { id: named, deletedAt: null } });
      scope = row && (await canReadScope(ctx, row)) ? row : null;
    }
    if (!scope) {
      throw new GraphQLError('No readable scope matches.', { extensions: { code: 'NOT_FOUND' } });
    }
    return scopeView(ctx, scope, 'call');
  }

  if (!args.ambient) return null;

  // ── Rung 2: the session's active scope, re-authorized ──
  if (args.storedScopeId) {
    const row = await ctx.db.scope.findFirst({ where: { id: args.storedScopeId, deletedAt: null } });
    if (row && (await canReadScope(ctx, row))) return scopeView(ctx, row, 'session');
  }

  // ── Rung 3: the active App ⇒ `app` ──
  if (args.appId) return appView(ctx, args.appId, 'active-app');

  // ── Rungs 4/5: the active organization ⇒ `global`, or the user-owned view ──
  return globalView(ctx, args.activeOrg ?? null, 'active-org');
}

/**
 * A scope's owner's URN, a removed owner's included; null when the owner row is gone. An owner column no registered kind
 * claims throws {@link OwnerKindMissingError}, as {@link ownerTypeOf} does: the gates never hand on such a row, so reaching
 * it is a wiring fault, never an answer (#7755; it answered null before).
 */
export async function scopeOwnerUrn(db: DbClient, scope: ScopeOwnerColumns): Promise<string | null> {
  const column = ownerColumnOf(scope);
  if (column) {
    const kind = ownerKindByColumn(column);
    if (!kind) throw new OwnerKindMissingError(column);
    return (await kind.urnOf({ db, id: scope[column]!, includeRemoved: true })) ?? null;
  }
  if (scope.organizationId) return (await db.organization.findUnique({ where: { id: scope.organizationId }, select: { urn: true } }))?.urn ?? null;
  return null;
}

async function scopeView(ctx: ContextBase, scope: Scope, source: SearchScopeResolution['source']): Promise<SearchScopeResolution> {
  const ex = await explainScope(ctx, scope.id);
  const ownerUrn = await scopeOwnerUrn(ctx.db, scope);
  return {
    kind: 'scope',
    source,
    label: scope.name,
    ownerUrn,
    memoryIds: ex.memoryIds,
    orgScopeId: null,
    droppedCount: ex.droppedCount,
  };
}

async function appView(ctx: ContextBase, appId: string, source: SearchScopeResolution['source']): Promise<SearchScopeResolution> {
  const urn = (await contextOwnerKind()?.urnOf({ db: ctx.db, id: appId, includeRemoved: false })) ?? null;
  const listed = await appScopeMemoryIds(ctx.db, appId);
  const accessible = await getAccessibleMemoryIds(ctx);
  const { kept, droppedIds } = narrowToAccessible(listed, new Set(accessible));
  return {
    kind: 'app',
    source,
    label: urn ?? appId,
    ownerUrn: urn,
    memoryIds: kept,
    orgScopeId: null,
    droppedCount: droppedIds.length,
  };
}

/**
 * #6212 (hrn:node:hadronmemory.com:specs:cor:dmo:060:20, QCT A): whose memories the user-owned view of `global` lists.
 * A user is their own owner. A principal with no user but an App (a pure App key, or a userless run) on a live
 * user-owned App carries that App's owner's rights, so the view lists the owner's memories; before #6212 it listed
 * none, so the key's `global` search was always empty. This only chooses the owner filter: the caller's own
 * accessible set still bounds the list, so nothing outside the key's reach can enter. An organization's App never
 * reaches here (its `global` is the org view), and a deleted or orphaned App names no owner.
 */
async function userOwnedViewOwner(ctx: ContextBase): Promise<string | null> {
  if (ctx.userId) return ctx.userId;
  if (!ctx.appId) return null;
  const app = await ctx.db.app.findFirst({
    where: { id: ctx.appId, deletedAt: null, organizationId: null },
    select: { ownerUserId: true },
  });
  return app?.ownerUserId ?? null;
}

async function globalView(
  ctx: ContextBase,
  activeOrg: ActiveOrgResolution | null,
  source: SearchScopeResolution['source'],
): Promise<SearchScopeResolution> {
  // Both views MATERIALISE their list (Copilot on PR #1161): the envelope's
  // `memoryUrns` must say what was searched, and a null "no narrowing" would
  // have labelled the caller's ENTIRE accessible set (public memories included)
  // as "user-owned". cor:api:100 — the user-owned view is the caller's own
  // memories; the org view is the org's readable memories.
  if (!activeOrg || activeOrg.kind === 'user-owned') {
    const accessible = await getAccessibleMemoryIds(ctx);
    const ownerId = await userOwnedViewOwner(ctx);
    const own = ownerId
      ? (
          await ctx.db.memory.findMany({
            where: {
              deletedAt: null,
              class: { not: 'system' }, // the broad-search default, kept on the materialised path
              // The intersection that keeps the view inside the caller's own reach (cor:acl:120:01/:02, "never
              // widens"): for a userless key it is what conceals the owner's other Apps, their private memory and
              // every other user's memory (#6212).
              id: { in: accessible },
              OR: [{ ownerUserId: ownerId }, { class: { in: ['personal', 'private'] }, userId: ownerId }],
            },
            orderBy: { createdAt: 'asc' },
            select: { id: true },
          })
        ).map((m) => m.id)
      : [];
    return { kind: 'user-owned', source, label: 'user-owned memories', ownerUrn: null, memoryIds: own, orgScopeId: null, droppedCount: 0 };
  }
  if (activeOrg.kind === 'required') {
    // TWO refusals share this code, and only one of them is about something
    // MISSING (Copilot on PR #1175). A caller who named a foreign or
    // nonexistent org supplied a selection — it was refused — so telling a
    // client `missing: 'activeOrg'` there would have it prompt for the
    // selection just made: the wrong-remedy defect #1173 is about, reappearing
    // inside its own fix. `memberOrgIds` is the half that is true for both.
    const namedNotMember = activeOrg.reason === 'named_not_member';
    throw new GraphQLError(
      namedNotMember
        ? 'The named organization is not one you are a member of.'
        // #1173: `orgId` is a GraphQL argument and `amalit_set_active_org` an
        // MCP tool — a CLI user can type neither, and a portal user can click
        // neither. State the condition all three surfaces share.
        : `You belong to ${activeOrg.memberOrgIds.length} organizations and none is active.`,
      {
        extensions: {
          code: 'ORG_REQUIRED',
          ...(namedNotMember ? {} : { missing: 'activeOrg' }),
          memberOrgIds: activeOrg.memberOrgIds,
        },
      },
    );
  }
  const org = await ctx.db.organization.findUnique({ where: { id: activeOrg.organizationId }, select: { urn: true } });
  // The org view as findNodes' orgId narrowing computes it: the accessible set
  // ∩ the organization's memories — materialised for the envelope.
  const accessible = await getAccessibleMemoryIds(ctx);
  const orgMemoryIds = (
    await ctx.db.memory.findMany({
      where: {
        deletedAt: null,
        class: { not: 'system' }, // the broad-search default, kept on the materialised path
        organizationId: activeOrg.organizationId,
        id: { in: accessible },
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    })
  ).map((m) => m.id);
  return {
    kind: 'global',
    source,
    label: org?.urn ?? activeOrg.organizationId,
    ownerUrn: org?.urn ?? null,
    memoryIds: orgMemoryIds,
    orgScopeId: activeOrg.organizationId,
    droppedCount: 0,
  };
}

/**
 * The GraphQL entry to the ladder: a scope NAMED in the call, with the App
 * context from `appRef` (participant-gated — a foreign App reads the same as
 * no App) and the organization from `orgId` for `global`. No ambient rungs:
 * GraphQL has no session state for a user principal; an App-key credential IS
 * its App. Shared by `findNodes` and `globalSearch` so the two cannot drift.
 */
export async function resolveNamedScopeForQuery(
  ctx: ContextBase,
  scopeArg: string,
  appRef: string | null,
  orgId: string | null,
): Promise<SearchScopeResolution> {
  let appId: string | null = ctx.appId ?? null;
  if (appRef) {
    // The same gate name resolution and the list use: a foreign or unknown App
    // is no context, with no tell between the two.
    let candidate: string | null = null;
    const kind = contextOwnerKind();
    try {
      if (kind) ({ id: candidate } = await kind.resolve({ db: ctx.db, ref: appRef.trim() }));
    } catch (e) {
      // #6373 / cor:api:140:03: only a name-resolution failure is "no App context"; a database fault propagates.
      if (!isAppRefResolutionFailure(e)) throw e;
      candidate = null;
    }
    appId = candidate ? ((await scopeContextIfReadable(ctx, candidate))?.id ?? null) : null;
  }
  let activeOrg: ActiveOrgResolution | null = null;
  if (ctx.userId) {
    let namedOrgId: string | null = null;
    if (orgId) {
      try {
        ({ id: namedOrgId } = await resolveOrgRef(ctx.db, orgId));
      } catch (e) {
        // #6213: only a reference that names nothing is refused here; a fault propagates.
        if (!isOrgRefResolutionFailure(e)) throw e;
        // An explicit org that names nothing is a FINAL refusal, not a fall
        // through to the single membership — that would answer a different
        // organization's question with plausible rows (Codex on PR #1161). A
        // nonexistent org reads exactly like a foreign one: the same refusal,
        // the caller's own member list included (#6213).
        activeOrg = await namedOrgNotResolved(ctx.db, { userId: ctx.userId, restrictToOrgId: ctx.impersonation?.orgId });
      }
    }
    if (!activeOrg) {
      activeOrg = await resolveActiveOrg(ctx.db, {
        userId: ctx.userId,
        namedOrgId,
        activeAppId: appId,
        restrictToOrgId: ctx.impersonation?.orgId,
      });
    }
  } else if (ctx.appId) {
    const kind = contextOwnerKind();
    const organizationId = kind ? await kind.context!.organizationOf({ db: ctx.db, id: ctx.appId }) : null;
    activeOrg = organizationId ? { kind: 'org', organizationId, source: 'app' } : { kind: 'user-owned' };
  }
  const r = await resolveSearchScope(ctx, { scopeArg, appId, ambient: false, activeOrg });
  // Unreachable: a named scope always resolves or throws.
  if (!r) throw new GraphQLError('No readable scope matches.', { extensions: { code: 'NOT_FOUND' } });
  return r;
}

// ── Spec 049 Phase 3b — a headless run's scope (D-2026-09-13-004) ─────────────

/**
 * What a run carries: the trigger's scope as it stood at mint. Its memory ids
 * are the scope's STORED order — not intersected with anyone's access, because
 * the run's principal is judged at USE, hop by hop (`resolveRunScope`). The
 * name / owner are display data for the disclosure; `scopeId` is provenance.
 */
export interface RunScopeSnapshot {
  scopeId: string;
  name: string;
  ownerType: ScopeOwnerType;
  ownerId: string;
  memoryIds: string[];
}

/**
 * Resolve a trigger's `scopeRef` for CREATE / UPDATE (plan §3.3): an id or a
 * bare name in the App's context, readable by the caller, and OWNED BY that
 * context — the App itself, an Agent installed in it, or the App's
 * organization. A scope from elsewhere would let a trigger author smuggle a
 * lens the App never had; refused as input, with no existence tell.
 */
export async function resolveScopeForTrigger(ctx: ContextBase, appId: string, scopeRef: string): Promise<string> {
  const ref = scopeRef.trim();
  const refuse = () => badInput("No readable scope matches in this App's context.");
  const context = await scopeContextIfReadable(ctx, appId);
  if (!context) throw refuse();
  let scope: Scope | null = await ctx.db.scope.findFirst({ where: { id: ref, deletedAt: null } });
  if (!scope) {
    const r = await resolveScopeByNameInApp(ctx, ref, appId);
    if (r.ambiguousAmong.length) {
      throw new GraphQLError(
        `That scope name is owned by ${r.ambiguousAmong.length} Agents installed in this App; pass the scope id: ${r.ambiguousAmong.map((s) => s.id).join(', ')}.`,
        { extensions: { code: 'SCOPE_NAME_AMBIGUOUS', candidates: r.ambiguousAmong.map((s) => s.id) } },
      );
    }
    scope = r.winner;
  }
  if (!scope || !(await canReadScope(ctx, scope))) throw refuse();
  const inContext =
    scope[CONTEXT_COLUMN] === appId ||
    brings(context.brings, scope) ||
    (scope.organizationId !== null && scope.organizationId === context.organizationId);
  if (!inContext) throw refuse();
  return scope.id;
}

/** Snapshot a trigger's scope for a run at mint; null when the scope is gone (⇒ `app`). */
export async function snapshotScopeForTrigger(db: DbClient, scopeId: string): Promise<RunScopeSnapshot | null> {
  // ONE statement for the row and its ordered list, so a concurrent
  // updateScope cannot land between them and leave a snapshot that pairs old
  // metadata with a new list (Copilot on PR #1163). Live memories only, as
  // scopeMemoryIds reads them.
  const scope = await db.scope.findFirst({
    where: { id: scopeId, deletedAt: null },
    include: { memories: { where: { memory: { deletedAt: null } }, orderBy: { position: 'asc' }, select: { memoryId: true } } },
  });
  if (!scope) return null;
  return {
    scopeId: scope.id,
    name: scope.name,
    ownerType: ownerTypeOf(scope),
    ownerId: ownerIdOf(scope),
    memoryIds: scope.memories.map((m) => m.memoryId),
  };
}

/** The word a stored snapshot without one is read with (the word the context kind has in a full server). */
const LEGACY_SNAPSHOT_OWNER_WORD = 'APP';

/** Read a stored snapshot back, tolerating anything that is not one (⇒ null). */
export function parseRunScopeSnapshot(raw: unknown): RunScopeSnapshot | null {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const s = raw as Partial<RunScopeSnapshot>;
  if (typeof s.scopeId !== 'string' || typeof s.name !== 'string' || !Array.isArray(s.memoryIds)) return null;
  return {
    scopeId: s.scopeId,
    name: s.name,
    // A snapshot written before snapshots carried the owner's word was always the context owner's.
    ownerType: s.ownerType ?? LEGACY_SNAPSHOT_OWNER_WORD,
    ownerId: typeof s.ownerId === 'string' ? s.ownerId : '',
    memoryIds: s.memoryIds.filter((id): id is string => typeof id === 'string'),
  };
}

/**
 * The scope a run searches under, FOR THE GIVEN PRINCIPAL, judged now: the
 * snapshot ∩ the principal's CURRENT access (S2) — never the snapshot alone,
 * which would make a mint-time list an access grant that outlives a revoked
 * membership. No snapshot ⇒ the App's attached memories (`app`), D-004's
 * default. The one function every run-side consumer calls, per hop; today's
 * consumers are the `AppRun.scope` disclosure and the kernel-side seam a
 * run search tool will plug into.
 */
export async function resolveRunScope(
  ctx: Context,
  run: { appId: string; scopeSnapshot: unknown },
): Promise<SearchScopeResolution> {
  const snap = parseRunScopeSnapshot(run.scopeSnapshot);
  if (!snap) return appView(ctx, run.appId, 'trigger');
  const accessible = await getAccessibleMemoryIds(ctx);
  const { kept, droppedIds } = narrowToAccessible(snap.memoryIds, new Set(accessible));
  // A word no kind claims (and `ORGANIZATION`) reads the organization, as before the register.
  const kind = CORE_OWNER_WORDS.includes(snap.ownerType) ? undefined : ownerKindsByWord().get(snap.ownerType);
  const ownerUrn = kind
    ? await kind.urnOf({ db: ctx.db, id: snap.ownerId, includeRemoved: true })
    : ((await ctx.db.organization.findUnique({ where: { id: snap.ownerId }, select: { urn: true } }))?.urn ?? null);
  return {
    kind: 'scope',
    source: 'trigger',
    label: snap.name,
    ownerUrn,
    memoryIds: kept,
    orgScopeId: null,
    droppedCount: droppedIds.length,
  };
}

/** The `scope_narrowed` degrade code, appended to an envelope's comma-separated set. */
export const SCOPE_NARROWED = 'scope_narrowed';

export function mergeDegraded(existing: string | null | undefined, extra: string | null): string | null {
  const set = [existing, extra].filter((s): s is string => !!s).flatMap((s) => s.split(','));
  return set.length ? [...new Set(set)].join(',') : null;
}

/** The GraphQL / MCP projection of a resolution: URNs only for readable memories. */
export async function scopeInfoOf(ctx: ContextBase, r: SearchScopeResolution) {
  const memoryUrns = r.memoryIds
    ? (await ctx.db.memory.findMany({ where: { id: { in: r.memoryIds } }, select: { id: true, urn: true } }))
        .sort((a, b) => r.memoryIds!.indexOf(a.id) - r.memoryIds!.indexOf(b.id))
        .map((m) => m.urn)
    : [];
  return { kind: r.kind, source: r.source, label: r.label, ownerUrn: r.ownerUrn, memoryUrns, droppedCount: r.droppedCount };
}
