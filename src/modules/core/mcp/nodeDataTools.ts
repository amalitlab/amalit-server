/**
 * `core`'s node data merge over MCP: `amalit_update_node_data` (#7499, PR 3 of 4: moved from the composition's MCP server).
 *
 * It calls `core`'s own `updateNodeData`; the lint text a boot-prompt source adds to the answer comes from the host.
 */
import { db } from '../../../shared/integrations/db/client.js';
import { unstorableTextText } from '../../../shared/lib/unstorableTextInput.js';
import { type AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import { mcpContextSessionFields, mcpDelegatedPrincipal } from '../../auth/mcp/requestSession.js';
import { type AuthContext } from '../../auth/middleware/auth.js';
import { type Context } from '../api/graphql/schema/resolvers.helpers.js';
import { nodeMutations } from '../api/graphql/schema/resolvers.mutation.node.js';
import { SHAPE_HADRON_UPDATE_NODE_DATA } from './coreToolShapes.js';
import { mcpReadsTask } from './taskReadGate.js';
import { codedRefusalText, toolErrorResult } from './toolError.js';
import { nodeUrn } from './urnResolution.js';
import { GraphQLError } from 'graphql';

export function registerNodeDataTools(
  server: AmalitMcpServer,
  { auth, writeLint }: {
    auth: AuthContext;
    /** #2048: the lint warnings that hold now for a node just written, as text to append ('' when none). */
    writeLint: (node: string | { memoryId: string; loc: string }) => Promise<string>;
  },
): void {

  // ── amalit_update_node_data ───────────────────────────────────────────
  //
  // Shallow-MERGE a JSON patch into a node's `data` bag (issue #366).
  // Distinct from amalit_update_node's `data` arg, which REPLACES the whole
  // bag — use this when you want to set/overwrite a few keys and keep the
  // rest. Delegates to the GraphQL updateNodeData resolver so the single-write
  // invariants (per-memory auth, encryption, revision history, git mirror) have
  // ONE implementation; like amalit_replace_text (and unlike the inline write
  // tools, #206) the delegated path encrypts/decrypts correctly.

  server.tool(
    'amalit_update_node_data',
    "Merge a JSON object into a node's `data` bag, preserving keys you don't mention. The patch's top-level keys are written over the node's existing data (the patch wins on collision); other keys stay as they were; a node with no data yet takes the patch as-is. The merge is SHALLOW — a nested object value is replaced wholesale, not deep-merged. Use this for partial data edits; to REPLACE the whole `data` bag instead, use amalit_update_node's `data` argument. Honors write permissions, revision history, and encryption.",
    SHAPE_HADRON_UPDATE_NODE_DATA,
    async ({ nodeUrn: rawNodeUrn, data, authoredWith }) => {
      // Build a GraphQL Context from the MCP auth, including appId + sessionId
      // so app-keyed write authorization resolves the same way it does for
      // amalit_update_node. Both fields are load-bearing and were once omitted
      // — the #206 finding. (The `gqlCtx` helper that omitted them is gone with
      // the chatbot tools, #1141; the requirement it got wrong is not.)
      const ctx: Context = {
        db,
        readsAuthorTask: mcpReadsTask(auth), // #1329
        // #1301: a refusal from the delegated resolver addresses an MCP caller;
        // a door takes a whole `data` object, so the replace it names replays.
        transport: 'mcp',
        governedCanReplay: () => true,
        clientId: auth.clientId ?? undefined,
        userId: auth.userId ?? undefined,
        apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId, // #1868: the shared authorized tx re-checks the presented key
        appId: auth.appId ?? undefined,
        ...mcpContextSessionFields(auth),
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
        ...mcpDelegatedPrincipal(auth),
        workerCredential: auth.workerCredential, // after the spread, which carries the same value (#8140)
      };

      try {
        const node = await nodeMutations.updateNodeData(
          {},
          { nodeRef: rawNodeUrn, data, authoredWith },
          ctx,
        );
        const urn = await nodeUrn(node.loc, node.memoryId);
        return textResult(`Node data merged: ${urn} (id: ${node.id})${await writeLint(node.id)}`);
      } catch (e) {
        // #4039 (B3): the entry-condition refusal keeps its code, reason and detail, as on amalit_create_node / amalit_update_node.
        return toolErrorResult(e, () => e instanceof GraphQLError && e.extensions?.code === 'INVALID_ENTRY_CONDITION'
          ? codedRefusalText(e)
          : unstorableTextText(e) ?? `Error: ${e instanceof Error ? e.message : 'update failed'}`, 'amalit_update_node_data:resolver');
      }
    },
  );
}
