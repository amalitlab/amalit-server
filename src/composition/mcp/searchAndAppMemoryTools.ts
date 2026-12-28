/**
 * #46 slice 3 (the last) — the two tools still inline in `createMcpServerInstance` (server.ts), moved out with no change of
 * behavior: `amalit_search` and `amalit_create_app_memory`.
 *
 * Like the selection and session tools (selectionTools.ts, sessionTools.ts) they stay in `src/composition/mcp/`:
 * `amalit_create_app_memory` calls `resolvers.Mutation.createAppMemory`, and the resolver map is composition's
 * (`../api/graphql/schema/resolvers.js`), which no module may import; `amalit_search` reads the connection's scope ladder
 * (`mcpSearchScope`), a closure of `createMcpServerInstance` that arrives through its deps. Nothing here is reassigned.
 * Registration order is part of the tool surface (the golden lists tools in registration order) and the core tools
 * register between the two, so they are two register functions, each called where its tool was registered.
 */
import type { AmalitMcpServer as McpServer } from '../../shared/mcp/amalitMcpServer.js';
import { GraphQLError as ScopeGraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { type AuthContext } from '../../modules/auth/middleware/auth.js';
import { mcpRequestSessionContext } from '../../modules/auth/mcp/requestSession.js';
import { getMemberOrgIds } from '../../modules/auth/lib/auth/memberOrgIds.js';
import { unrelatedPublicWhere } from '../../modules/core/lib/auth/unrelatedPublicMemory.js';
import { type SearchScopeResolution } from '../../modules/core/lib/scopes.js';
import { getAccessibleMemoryIds } from '../../modules/core/mcp/access-control.js';
import { scopeNoteLine } from '../../modules/core/mcp/searchScopeNote.js';
import { createMemoryRefusalText, refusalResult, toolErrorResult } from '../../modules/core/mcp/toolError.js';
import { safeEmitEntityUrnV2 } from '../../modules/core/mcp/urnResolution.js';
import { SHAPE_HADRON_SEARCH, SHAPE_HADRON_CREATE_APP_MEMORY } from '../../modules/platform/mcp/platformToolShapes.js';
import { globalSearch, normalizeEntityTypes, normalizeFields, type SearchPrincipal } from '../../modules/platform/lib/global-search/index.js';
import { searchCredentialOwner } from '../../modules/platform/lib/global-search/credentialOwner.js';
import { unstorableTextText } from '../../shared/lib/unstorableTextInput.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

export function registerSearchTool(
  server: McpServer,
  deps: {
    auth: AuthContext;
    /** The connection's scope ladder (`mcpSearchScope` in server.ts): a closure over its active organization and scope. */
    searchScope: (scopeArg: string | undefined, hasExplicitSelector: boolean) => Promise<SearchScopeResolution | null>;
  },
): void {
  const { auth, searchScope: mcpSearchScope } = deps;

  // ── amalit_search ─────────────────────────────────────────────────────────────

  server.tool(
    'amalit_search',
    "Global cross-entity search across organizations, memories, nodes, agents, apps, AI service configs, and users — returns one ranked, flat list. By default the query shape is smart-sniffed: a PK-shaped input does an exact id lookup, a URN-shaped input matches URNs, free text matches name + URN. Pass `fields` to force which fields to match (overrides the sniff) and `entityTypes` to restrict the kinds. `pk` is exact-match; the rest are case-insensitive substring — including `content` (node bodies), which is a LITERAL substring match (NOT stemmed): 'report abuse' won't match 'reports abusive behavior'. `content` is opt-in and skips encrypted memories. For a stemmed, ranked, concept/multi-word search over node text — and the cross-memory 'does anyone know about X?' probe — use amalit_find_nodes (keyword mode, allMemories: true) instead; this tool is best for locating a known entity by name/URN/id across kinds. A search leaves out the PUBLIC memories you have no tie to (your organization owns or subscribes to them, or an App you take part in reaches them); a platform role is not a tie. Reading one by URN is unchanged.",
    SHAPE_HADRON_SEARCH,
    async ({ query, entityTypes, fields, limit, scope }) => {
      if (!auth.clientId && !auth.appId && !auth.userId) return refusalResult('Not authenticated.');

      // createTestableMcpServer bypasses zod — normalize args defensively.
      const q = typeof query === 'string' ? query : '';
      const types = normalizeEntityTypes(entityTypes);
      const flds = normalizeFields(fields);
      const lim = typeof limit === 'number' ? limit : undefined;

      // Same access gates as the GraphQL globalSearch resolver — see the
      // rationale there. App-Key callers (no userId) get no org-read → [].
      const isPlatformAdmin = !!auth.roles?.includes('ADMIN') || !!auth.roles?.includes('OWNER');
      const accessibleMemoryIds = await getAccessibleMemoryIds(db, auth);
      // The caller's own member orgs (admin or not) — the org allow-list for
      // non-admins, and the #609 hidden-org carve-out for admins.
      const memberOrgIds = auth.userId ? await getMemberOrgIds(db, auth.userId, auth.impersonation?.orgId) : [];
      const orgIds = isPlatformAdmin ? null : memberOrgIds;
      // Spec 049 Phase 3 — the ladder narrows the memory + node slices; a
      // scope's list is already ∩ access (S2), so handing it over narrows only.
      let scopeRes: SearchScopeResolution | null = null;
      try {
        scopeRes = await mcpSearchScope(scope, false);
      } catch (e) {
        if (e instanceof ScopeGraphQLError) return refusalResult(`[${String(e.extensions?.code ?? 'error').toLowerCase()}] ${e.message}`);
        throw e;
      }
      const principal: SearchPrincipal = {
        viewerUserId: auth.userId ?? null,
        isPlatformAdmin,
        accessibleMemoryIds: scopeRes?.memoryIds ?? accessibleMemoryIds,
        orgIds: scopeRes?.kind === 'global' && scopeRes.orgScopeId ? [scopeRes.orgScopeId] : orgIds,
        viewerOrgIds: memberOrgIds,
        orgScopeId: scopeRes?.kind === 'global' ? scopeRes.orgScopeId : null,
        // #470: the same leave-out as the GraphQL surface; with no scope the set above is the whole accessible list (an admin's
        // too, since #6715 it is never `null`), so the engine applies it.
        leaveOutWhere: scopeRes?.memoryIds ? null : await unrelatedPublicWhere(db, auth),
        // Same bound as the GraphQL surface: an impersonated session reads only its one org.
        impersonationOrgId: auth.impersonation?.orgId ?? null,
        // hadron-internal#207: the same owner bound as the GraphQL surface for a worker session's credential.
        credentialOwner: await searchCredentialOwner(db, auth),
      };

      const { hits, degraded } = await globalSearch(
        db,
        { query: q, entityTypes: types, fields: flds, limit: lim },
        principal,
      );

      const scopeNote = scopeRes ? `${scopeNoteLine(scopeRes)}\n\n` : '';
      const note = degraded.length
        ? `\n\n${degraded.map((d) => `[degraded] ${d}`).join('\n')}`
        : '';
      if (hits.length === 0) {
        return textResult(`${scopeNote}No results for "${q}".${note}`);
      }
      const lines = hits.map((h) => {
        const label = h.urn ?? h.id;
        const name = h.name ? ` — ${h.name}` : '';
        return `- [${h.entityType}] **${label}**${name} (matched ${h.matchedField}, score ${h.score.toFixed(2)})`;
      });
      return textResult(
        `${scopeNote}${hits.length} result${hits.length === 1 ? '' : 's'} for "${q}":\n\n${lines.join('\n')}${note}`,
      );
    },
  );
}

export function registerCreateAppMemoryTool(server: McpServer, deps: { auth: AuthContext }): void {
  const { auth } = deps;

  // #2661: one creation policy, delegated to the GraphQL resolver.
  server.tool(
    'amalit_create_app_memory',
    'Create a NEW app-class memory in an App with an installed Agent. Requires the owning org ADMIN/OWNER or the actual owner of a user-owned App acting as themselves, outside a worker session. App keys, runs and impersonation are refused. No existing-memory attachment. App participants read and write it; the Agent owner gains no access. Does not select the new memory.',
    SHAPE_HADRON_CREATE_APP_MEMORY,
    async ({ app, name, shortDescription, description, tags }) => {
      const ctx: Context = {
        db, userId: auth.userId,
        workerCredential: auth.workerCredential,
        clientId: auth.clientId,
        appId: auth.appId, appKeyId: auth.appKeyId,
        ...mcpRequestSessionContext(auth),
        apiKeyId: auth.apiKeyId, signInId: auth.signInId,
        roles: auth.roles, organizationId: auth.organizationId,
        impersonation: auth.impersonation,
      };
      try {
        const created = await resolvers.Mutation.createAppMemory({}, { appRef: app, name, shortDescription, description, tags }, ctx);
        return textResult(`Memory created: ${safeEmitEntityUrnV2('memory', created.urn)} (class: app, id: ${created.id}).`);
      } catch (e) {
        return toolErrorResult(e, () => unstorableTextText(e) ?? createMemoryRefusalText(e), 'amalit_create_app_memory:resolver');
      }
    },
  );
}
