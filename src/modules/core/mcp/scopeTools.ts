/**
 * #46 seam B — the scope tools (spec 049 Phase 2): list / create / update / delete / explain, moved out of
 * `server.ts` with no change of behavior. Thin over the SAME resolvers GraphQL serves (`resolvers.scope.ts` →
 * `lib/scopes.ts`), so the two surfaces stay in parity (#1150).
 *
 * `scopeCtx` and `scopeErrorResult` arrive through `deps`: tools of the modules above (channels, register) share them.
 */
import type { AmalitMcpServer as McpServer } from '../../../shared/mcp/amalitMcpServer.js';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { scopeFieldResolvers, scopeMutations, scopeQueries } from '../api/graphql/schema/resolvers.scope.js';
import { getAccessibleMemoryIds as gqlAccessibleMemoryIds, type Context } from '../api/graphql/schema/resolvers.helpers.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import { refusalResult } from './toolError.js';
import { OwnerKindMissingError, ownerKindByColumn } from '../lib/ownerKinds.js';
import { safeEmitEntityUrnV2 } from './urnResolution.js';
import { cutLineOf, listOffsetRefusal } from '../lib/mcpListPage.js';
import { normalizeFindNodesPaging } from '../lib/findNodesPaging.js';
import { log } from '../../../shared/lib/log/index.js';
import {
  SHAPE_HADRON_LIST_SCOPES,
  SHAPE_HADRON_CREATE_SCOPE,
  SHAPE_HADRON_UPDATE_SCOPE,
  SHAPE_HADRON_DELETE_SCOPE,
  SHAPE_HADRON_SCOPE_EXPLAIN,
} from './coreToolShapes.js';

/**
 * The URNs of the distinct owners a page names, a removed owner's included, through the kind the module above registered
 * (#7499: `core` does not read the App and Agent tables). One call per distinct owner, not one batch: the kinds read with
 * `findUnique`, which Prisma combines into about one SQL statement per kind however many owners the page has (pinned in
 * `scopeOwnerUrns7755.test.ts`, with the control that `findFirst` would not be). A column no kind claims throws
 * {@link OwnerKindMissingError} rather than leave the owner's id where its URN belongs (#7755); the list's own gates drop such
 * a scope before it gets here, so this is a wiring fault, reached by no caller. Exported so a test can reach that throw.
 */
export async function ownerUrns(db: PrismaClient, column: 'agentId' | 'appId', refs: Array<string | null>): Promise<Map<string, string>> {
  const ids = [...new Set(refs.filter((x): x is string => !!x))];
  if (ids.length === 0) return new Map();
  const kind = ownerKindByColumn(column);
  if (!kind) throw new OwnerKindMissingError(column);
  const urns = await Promise.all(ids.map((id) => kind.urnOf({ db, id, includeRemoved: true })));
  return new Map(ids.flatMap((id, i) => { const urn = urns[i]; return urn ? [[id, urn] as const] : []; }));
}

/**
 * The classes of error a line may name (#6462, BLIND F1): the language's own and Prisma's. A class is named only when it is
 * on this list, so a name that merely looks like an identifier (a scope's name, an id, a token a message-bearing error took
 * as its `name`) is never written; anything else is `Error`.
 */
const LOGGABLE_ERROR_CLASSES: ReadonlySet<string> = new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError',
  'PrismaClientKnownRequestError', 'PrismaClientUnknownRequestError', 'PrismaClientInitializationError',
  'PrismaClientValidationError', 'PrismaClientRustPanicError',
]);

/**
 * What a render failure after a committed scope write says about itself, and nothing else (#6462): the class of the error,
 * if it is on {@link LOGGABLE_ERROR_CLASSES} (otherwise `Error`; `non_error` for a thrown non-error) and, for a Prisma
 * error, its code (`P` and four digits, from `code`, or from `errorCode` where an initialization error keeps it). Never the
 * message, the stack, the scope's name or id, a memory's id or URN, or the caller: those can hold a tenant's text, and
 * `requestId` (added by the logger from the request, server-minted) already ties the line to the request that failed. It never
 * throws: a name or code that is not a string, or a getter that throws, reads as if it were absent (BLIND F2).
 */
export function renderFailureFields(e: unknown): { errorClass: string; code?: string } {
  try {
    if (!(e instanceof Error)) return { errorClass: 'non_error' };
    const name: unknown = e.name;
    const errorClass = typeof name === 'string' && LOGGABLE_ERROR_CLASSES.has(name) ? name : 'Error';
    for (const key of ['code', 'errorCode'] as const) {
      const code: unknown = (e as unknown as Record<string, unknown>)[key];
      if (typeof code === 'string' && /^P\d{4}$/.test(code)) return { errorClass, code };
    }
    return { errorClass };
  } catch {
    return { errorClass: 'Error' };
  }
}

/**
 * The one signal of the #6129 fallback: the write committed, the response is the scope id only, and an operator can see it
 * happened. It never throws either: the response of a committed write must not turn into an error because a line could not be made.
 */
function noteRenderFailure(tool: 'amalit_create_scope' | 'amalit_update_scope', e: unknown): void {
  try {
    log.warn({ event: 'scope.render_failed', tool, ...renderFailureFields(e) }, 'a committed scope could not be rendered; the call returned its id only');
  } catch { /* a logger that fails is not the caller's failure */ }
}

export function registerScopeTools(
  server: McpServer,
  deps: {
    db: PrismaClient;
    auth: AuthContext;
    scopeCtx: () => Context;
    scopeErrorResult: (e: unknown) => ReturnType<typeof refusalResult>;
  },
): void {
  const { db, auth, scopeCtx, scopeErrorResult } = deps;

  type ScopeRow = { id: string; name: string; description: string | null; organizationId: string | null; agentId: string | null; appId: string | null };

  /**
   * A PAGE of scopes rendered for the caller — owner, id, readable memories in
   * order, hidden count — in few SQL statements whatever the page size:
   * one for the join rows (live memories only), one for their memories, one for the organizations, and one per kind of
   * owner for the Apps and the Agents (a call per distinct owner, which Prisma combines: see `ownerUrns`), and the accessible
   * set computed ONCE (Copilot on PR #1160: the per-scope field resolvers recomputed it twice per row, ~5 queries × 200).
   */
  async function renderScopes(ctx: Context, scopes: ScopeRow[]): Promise<string[]> {
    if (scopes.length === 0) return [];
    const ids = scopes.map((s) => s.id);
    const [joins, accessible, orgs, agents, apps] = await Promise.all([
      db.scopeMemory.findMany({
        where: { scopeId: { in: ids }, memory: { deletedAt: null } },
        orderBy: { position: 'asc' },
        select: { scopeId: true, memoryId: true, position: true, memory: { select: { urn: true } } },
      }),
      // The GraphQL gate, not the MCP one: the Scope field resolvers project
      // through it, and the two surfaces must render one list (the MCP gate
      // still denies an owner's app-scoped personal memory — the known parity
      // gap, `feedback:memory-access-gate-parity`).
      gqlAccessibleMemoryIds(ctx),
      db.organization.findMany({ where: { id: { in: scopes.map((s) => s.organizationId).filter((x): x is string => !!x) } }, select: { id: true, urn: true } }),
      ownerUrns(db, 'agentId', scopes.map((s) => s.agentId)),
      ownerUrns(db, 'appId', scopes.map((s) => s.appId)),
    ]);
    const readable = new Set(accessible);
    const urnOf = { org: new Map(orgs.map((o) => [o.id, o.urn])), agent: agents, app: apps };
    return scopes.map((s) => {
      const kind = s.appId ? 'app' : s.agentId ? 'agent' : 'org';
      // cor:acl:120:03: chk_scope_owner requires exactly one owner.
      const ownerId = (s.appId ?? s.agentId ?? s.organizationId) as string;
      const ownerUrn = urnOf[kind].get(ownerId);
      const ownerLabel = ownerUrn ? safeEmitEntityUrnV2(kind, ownerUrn) : ownerId;
      const mine = joins.filter((j) => j.scopeId === s.id);
      const shown = mine.filter((j) => readable.has(j.memoryId));
      const hidden = mine.length - shown.length;
      const lines = [
        `**${s.name}** — ${kind === 'org' ? 'organization' : kind}-owned by ${ownerLabel} · id ${s.id}` + (s.description ? ` — ${s.description}` : ''),
        ...shown.map((j) => `  ${j.position + 1}. ${safeEmitEntityUrnV2('memory', j.memory.urn)}`),
      ];
      if (hidden > 0) lines.push(`  (+${hidden} ${hidden === 1 ? 'memory' : 'memories'} you cannot read)`);
      return lines.join('\n');
    });
  }
  const renderScope = async (ctx: Context, s: ScopeRow): Promise<string> => (await renderScopes(ctx, [s]))[0];

  server.tool(
    'amalit_list_scopes',
    'List the named search scopes ("lenses", spec 049) you may read — an ORDERED memory list with exactly one owner (organization | Agent | App). With no filter, lists the active App\'s resolution CONTEXT: the App\'s own scopes, its installed Agents\', and its organization\'s — what a bare scope name resolves against there (App › Agent › organization, never unioned). A scope never grants: each shows only the memories YOU may read, plus a count of the rest. Names `global` and `app` are the ladder\'s built-in views, not scopes.',
    SHAPE_HADRON_LIST_SCOPES,
    async ({ app, ownerType, ownerRef, name, limit, offset }) => {
      if (!auth.userId && !auth.appId) return refusalResult('Not authenticated.');
      // #9340 (cor:api:120:04): the one paging rule of the MCP list tools: an offset past the Int bound is refused, a limit below 1
      // is served as 1 (the GraphQL field's `limit: 0` count-only page is not offered here), above 200 as 200.
      const pastBound = listOffsetRefusal(offset);
      if (pastBound) return refusalResult(pastBound);
      const paging = normalizeFindNodesPaging(limit, offset);
      try {
        const ctx = scopeCtx();
        const appRef = app ?? (ownerRef ? undefined : auth.appId);
        const page = await scopeQueries.scopes({}, { filter: { appRef, ownerType, ownerRef, name }, limit: paging.limit, offset: paging.offset }, ctx);
        if (page.items.length === 0) {
          return textResult(
            page.total === 0
              ? `No scopes${appRef ? ' in this App\'s context' : ''}. Create one with amalit_create_scope; \`app\` and \`global\` are always available as the ladder\'s built-in views.`
              : `offset ${paging.offset} is past the end of this list (${page.total} scopes); send an offset below ${page.total}.`,
          );
        }
        const rendered = await renderScopes(ctx, page.items);
        const note = cutLineOf({ rows: page.items, total: page.total, limit: paging.limit, offset: paging.offset, first: paging.offset + 1, last: paging.offset + page.items.length, pastEnd: false });
        return textResult(`${page.total} scope(s)${appRef ? ' in this App\'s context' : ''}:\n\n${rendered.join('\n\n')}${note ? `\n\n${note}` : ''}`);
      } catch (e) {
        return scopeErrorResult(e);
      }
    },
  );

  server.tool(
    'amalit_create_scope',
    'Create a named search scope (spec 049): an ORDERED list of memories owned by exactly one of an organization, an Agent, or an App. Pass one owner ref, or none to own it by the active App. Every memory must be one you can read (an unreadable one reads as "no match"). Names: 1–64 of [a-z0-9_-], unique per owner; `global` and `app` are reserved. Auth: organization CONTRIBUTOR+; App / Agent ADMIN of the owning org or the owner of a user-owned one.',
    SHAPE_HADRON_CREATE_SCOPE,
    async ({ name, memoryUrns, description, organizationRef, agentRef, appRef }) => {
      if (!auth.userId) return refusalResult('Not authenticated — scopes are created by a user, not an App key.');
      try {
        const ctx = scopeCtx();
        const owner = { organizationRef, agentRef, appRef: appRef ?? (organizationRef || agentRef ? undefined : auth.appId) };
        if (!owner.organizationRef && !owner.agentRef && !owner.appRef) {
          return refusalResult('[bad_user_input] No owner: pass organizationRef, agentRef or appRef, or select an App with amalit_set_active_app first.');
        }
        const scope = await scopeMutations.createScope({}, { input: { name, description, ...owner, memoryRefs: memoryUrns } }, ctx);
        try {
          return textResult(`Created.\n\n${await renderScope(ctx, scope)}\n\nSelect it for searches with amalit_set_active_scope (spec 049 Phase 3) or name it per call once that lands.`);
        } catch (renderError) {
          noteRenderFailure('amalit_create_scope', renderError);
          return textResult(`Created. Scope id ${scope.id}.`);
        }
      } catch (e) {
        return scopeErrorResult(e);
      }
    },
  );

  server.tool(
    'amalit_update_scope',
    'Update a scope you may write (auth as amalit_create_scope): rename, re-describe, or REPLACE its ordered memory list.',
    SHAPE_HADRON_UPDATE_SCOPE,
    async ({ scope, name, description, memoryUrns }) => {
      if (!auth.userId) return refusalResult('Not authenticated.');
      try {
        const ctx = scopeCtx();
        const updated = await scopeMutations.updateScope({}, { ref: scope, input: { name, description, memoryRefs: memoryUrns } }, ctx);
        try {
          return textResult(`Updated.\n\n${await renderScope(ctx, updated)}`);
        } catch (renderError) {
          noteRenderFailure('amalit_update_scope', renderError);
          return textResult(`Updated. Scope id ${updated.id}.`);
        }
      } catch (e) {
        return scopeErrorResult(e);
      }
    },
  );

  server.tool(
    'amalit_delete_scope',
    'Soft-delete a scope you may write; its name is free again at once. Deleting a scope attaches or detaches nothing — it was only ever a lens.',
    SHAPE_HADRON_DELETE_SCOPE,
    async ({ scope }) => {
      if (!auth.userId) return refusalResult('Not authenticated.');
      try {
        await scopeMutations.deleteScope({}, { ref: scope }, scopeCtx());
        return textResult(`Scope ${scope} deleted.`);
      } catch (e) {
        return scopeErrorResult(e);
      }
    },
  );

  server.tool(
    'amalit_scope_explain',
    'Explain what a scope resolves to FOR YOU (spec 049): the readable memories in scope order, how many were dropped for access (a count — a lens never grants and never names what you cannot read), which owner tier won when resolved by NAME in an App\'s context (App › Agent › organization, never unioned; two installed Agents each owning the name is ambiguous and you choose by id), the scopes it shadowed, and — with `loc` — which memory would win for that address.',
    SHAPE_HADRON_SCOPE_EXPLAIN,
    async ({ scope, name, app, loc }) => {
      if (!auth.userId && !auth.appId) return refusalResult('Not authenticated.');
      try {
        const ctx = scopeCtx();
        const ex = await scopeQueries.scopeExplain({}, { scopeRef: scope, name, appRef: app ?? auth.appId, loc }, ctx);
        if (!ex) return textResult(`No readable scope matches${name ? ` "${name}" in this App's context` : ''}.`);
        const lines = [
          `**${ex.scope.name}** resolved via ${ex.resolvedVia.toLowerCase()} owner · id ${ex.scope.id}`,
          ...ex.memories.map((m, i) => `  ${i + 1}. ${safeEmitEntityUrnV2('memory', m.urn)}`),
        ];
        if (ex.droppedCount > 0) lines.push(`  (${ex.droppedCount} ${ex.droppedCount === 1 ? 'memory' : 'memories'} dropped — not readable by you)`);
        if (ex.shadowed.length) lines.push(`shadowed: ${ex.shadowed.map((s) => `${s.id} (${scopeFieldResolvers.Scope.ownerType(s).toLowerCase()})`).join(', ')}`);
        if (loc) lines.push(ex.winner ? `winner for "${loc}": ${safeEmitEntityUrnV2('memory', ex.winner.urn)}` : `winner for "${loc}": none — no readable memory in this scope holds that address`);
        return textResult(lines.join('\n'));
      } catch (e) {
        return scopeErrorResult(e);
      }
    },
  );
}
