/**
 * #46 seam B — the node-recovery tools: list recovery nodes / edges, read a retained node, restore a node. Moved out of
 * `createMcpServerInstance` with no change of behavior. Thin over the SAME resolvers GraphQL serves
 * (`resolvers.recovery.ts`), delegating to the writer-plus-reader gate (#2175).
 *
 * `recoveryCtx` (`callContext.ts`) arrives through `deps`: the node writers share it.
 */
import { z } from 'zod';
import type { AmalitMcpServer as McpServer } from '../../../shared/mcp/amalitMcpServer.js';
import type { Context } from '../api/graphql/schema/resolvers.helpers.js';
import { recoveryFieldResolvers, recoveryMutations, recoveryQueries } from '../api/graphql/schema/resolvers.recovery.js';
import { GraphQLError as ScopeGraphQLError } from 'graphql';
import { UrnNotQualifiedError } from '../../../shared/lib/urn.js';
import { MemoryNotFoundError } from '../lib/asset/gate.js';
import { refusalText } from '../../../shared/lib/refEcho.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import { toolErrorResult } from './toolError.js';
import { SHAPE_HADRON_GET_RECOVERY_NODE, SHAPE_HADRON_RESTORE_NODE } from './coreToolShapes.js';

const recoveryPageArgs = {
  memoryRef: z.string().describe('One live memory ID or qualified URN.'),
  limit: z.number().int().nullable().optional().describe('Default 20 (also null), maximum 200; use total to fetch remaining pages.'),
  offset: z.number().int().nullable().optional().describe('Page offset, default 0.'),
};

const recoveryEdgesArgs = {
  ...recoveryPageArgs,
  edgeIds: z.array(z.string()).nullable().optional().describe('Restrict the result, total included, to these edges (1 to 200), each an edge id or a fully qualified edge URN. A ref that is not a visible edge of this memory is absent; a string that is neither an id nor a URN is refused (URN_NOT_QUALIFIED).'),
};

export function registerRecoveryTools(server: McpServer, deps: { recoveryCtx: () => Context }): void {
  const { recoveryCtx } = deps;
  const recoveryCall = async (work: () => Promise<ReturnType<typeof textResult>>) => {
    try { return await work(); }
    catch (error) {
      return { ...toolErrorResult(error, () => {
        if (error instanceof ScopeGraphQLError) return `[${String(error.extensions.code ?? 'ERROR').toLowerCase()}] ${error.message}`;
        if (error instanceof MemoryNotFoundError) return '[not_found] Memory not found.';
        if (error instanceof UrnNotQualifiedError) return `[bad_user_input] ${refusalText(error)}`;
        throw error;
      }, 'node_recovery'), isError: true as const };
    }
  };
  server.tool('amalit_list_recovery_nodes', 'List retained deleted nodes in one live memory that you can read and write. Ordinary reads return live nodes only.',
    recoveryPageArgs, async (args) => recoveryCall(async () => textResult(JSON.stringify(await recoveryQueries.recoveryNodes({}, args, recoveryCtx())))));
  server.tool('amalit_list_recovery_edges', 'Inspect live edges and accessible deleted endpoints in one memory that you can read and write. Unavailable endpoints are excluded from the page and total.',
    recoveryEdgesArgs, async ({ edgeIds, ...args }) => recoveryCall(async () => textResult(JSON.stringify(
      // #5280: the GraphQL argument is `edgeRefs`; this tool keeps its `edgeIds` name.
      await recoveryQueries.recoveryEdges({}, { ...args, edgeRefs: edgeIds }, recoveryCtx())))));
  server.tool('amalit_get_recovery_node', 'Read retained deleted-node content in a live memory that you can read and write. Returns the stored body without expanding templates or includes.',
    SHAPE_HADRON_GET_RECOVERY_NODE, async (args) => recoveryCall(async () => {
      const ctx = recoveryCtx();
      const retained = await recoveryQueries.recoveryNode({}, args, ctx);
      if (!retained) return { ...textResult('[not_found] No deleted node you can recover at that reference.'), isError: true as const };
      const { _retainedNode: _internal, ...dto } = retained;
      const content = await recoveryFieldResolvers.RecoveryNode.content(retained as never, {}, ctx);
      return textResult(JSON.stringify({ ...dto, content }));
    }));
  server.tool('amalit_restore_node', 'Restore one retained deleted node in a live memory that you can read and write. Restore deleted ancestors first. Governed nodes, comments, compiled boot prompts and protected internal addresses refuse. Does not restore descendants or revisions.',
    SHAPE_HADRON_RESTORE_NODE, async (args) => recoveryCall(async () => {
      const restored = await recoveryMutations.restoreNode({}, args, recoveryCtx());
      return textResult(JSON.stringify({ id: restored.id, loc: restored.loc, memoryId: restored.memoryId, deletedAt: restored.deletedAt }));
    }));
}
