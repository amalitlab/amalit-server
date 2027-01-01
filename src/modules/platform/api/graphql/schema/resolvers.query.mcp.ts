/**
 * External-MCP-server read surface (hadrontool-mcp conduit) — uniform read
 * conventions (cor:api:120): find-one by ref, paginated list scoped to the
 * caller's member orgs via the SHARED org-scope helper (no bespoke gate —
 * the #362 invariant). `headersEncrypted` never crosses this surface; the
 * GraphQL type exposes only `hasHeaders`.
 */
import { GraphQLError } from 'graphql';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { isOrgMemberOrAdmin, resolveOrgScope } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { pageOfKeyedRows } from '../../../../../shared/api/graphql/pageBounds.js';
import { clampListTake } from '../../../../../shared/api/graphql/listTake.js';
import { listMcpTools } from '../../../lib/mcpToolClient.js';
import {
  decryptMcpHeaders,
  mcpRunToolName,
  mcpToolAllowed,
  MAX_MCP_DESCRIPTION_LENGTH,
  MAX_RUN_TOOL_NAME_LENGTH,
  MCP_UPSTREAM_TOOL_RE,
} from '../../../lib/mcpServers.js';

/**
 * The gated read behind `mcpServerTools` and `mcpServerToolsPage` (#8378), so the two cannot drift: the server lookup,
 * the org-member check (null for missing and for a non-member), the typed refusal for a disabled server, one `tools/list`
 * call, and the admissibility filter, in the upstream's order.
 */
async function readAdmissibleMcpTools(ctx: Context, ref: string) {
  const server = await ctx.db.mcpServer.findUnique({ where: { id: ref } });
  if (!server || !(await isOrgMemberOrAdmin(ctx, server.organizationId))) return null;
  // A disabled server's tools fail run-tool resolution, so browsing them
  // would break this query's what-you-see-is-what-runs contract — answer
  // typed and loud instead of listing uncallable tools (PR-634 review,
  // Codex P2). The member can see enabled: false on the mcpServer query.
  if (!server.enabled) {
    throw new GraphQLError('This MCP server is disabled — enable it to browse its tools.', {
      extensions: { code: 'MCP_SERVER_DISABLED' },
    });
  }
  const tools = await listMcpTools({ url: server.url, headers: decryptMcpHeaders(server) });
  return tools
    .filter(
      (t) =>
        mcpToolAllowed(server, t.name) &&
        MCP_UPSTREAM_TOOL_RE.test(t.name) &&
        mcpRunToolName(server.slug, t.name).length <= MAX_RUN_TOOL_NAME_LENGTH,
    )
    .map((t) => ({
      name: t.name,
      // Third-party content: same cap as the runner path, so the browse
      // surface can't be inflated by a hostile upstream (PR-634 review).
      description: t.description ? t.description.slice(0, MAX_MCP_DESCRIPTION_LENGTH) : null,
      runToolName: mcpRunToolName(server.slug, t.name),
      inputSchema: t.inputSchema,
    }));
}

export const mcpQueries = {
  /**
   * Fetch one registered MCP server. Null for missing AND for
   * not-a-member-of-its-org — indistinguishable by design.
   */
  mcpServer: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
    const server = await ctx.db.mcpServer.findUnique({ where: { id: ref } });
    if (!server) return null;
    if (!(await isOrgMemberOrAdmin(ctx, server.organizationId))) return null;
    return server;
  },

  /**
   * Uniform paginated list (cor:api:120): default scope is the caller's
   * member orgs; orgRef narrows per cor:api:100:01 (non-member → empty
   * page, no disclosure, no admin bypass).
   */
  mcpServers: async (
    _: unknown,
    { orgRef, limit, offset }: { orgRef?: string | null; limit?: number | null; offset?: number | null },
    ctx: Context,
  ) => {
    const scope = await resolveOrgScope(ctx, orgRef);
    if (!scope) return { items: [], total: 0 };
    const where = { organizationId: { in: scope.memberOrgIds } };
    const take = clampListTake(limit);
    const [items, total] = await Promise.all([
      take === 0
        ? Promise.resolve([])
        : ctx.db.mcpServer.findMany({
            where,
            orderBy: [{ slug: 'asc' }, { id: 'asc' }],
            take,
            skip: Math.max(0, offset ?? 0),
          }),
      ctx.db.mcpServer.count({ where }),
    ]);
    return { items, total };
  },

  /**
   * Live `tools/list` passthrough for one registered server — what authors
   * browse to pick `data.tools` entries. Applies the same admissibility
   * filter as run-tool materialization (allowlist + name grammar + length),
   * so what this returns IS what a run can call. Org membership required;
   * same null-for-missing posture as `mcpServer`.
   */
  mcpServerTools: async (_: unknown, { ref }: { ref: string }, ctx: Context) => readAdmissibleMcpTools(ctx, ref),

  /**
   * #8378 (#2213 S5) — `mcpServerTools` as a page (cor:api:120:04, :02). The same answers in the same order, all before
   * the tool is called and before anything is counted: null for a missing server and for a non-member alike, then the
   * typed MCP_SERVER_DISABLED for a member of a disabled server (so a non-member learns nothing about `enabled`).
   * `total` counts the ADMISSIBLE tools only (allowlist, name grammar, length: what a run can call), so it discloses
   * nothing about upstream tools a run cannot see. A duplicate upstream name keeps the first in this request's upstream
   * order and drops the rest before counting (a server that repeats a name with different content can serve either copy
   * on two requests); the page is ordered by `name`, because the upstream order can differ between two calls and each page
   * request makes a fresh one. The upstream client already drops a tool without a string name, so a name that is not a usable key (#8567) cannot
   * reach the page; the page would refuse the whole reply if one did. A page past the end is an empty page, not null.
   */
  mcpServerToolsPage: async (
    _: unknown,
    args: { ref: string; limit?: number | null; offset?: number | null },
    ctx: Context,
  ) => {
    const tools = await readAdmissibleMcpTools(ctx, args.ref);
    if (!tools) return null;
    return pageOfKeyedRows(tools, (t) => t.name, args);
  },
};
