/**
 * core's MCP tools as its manifest states them (#7499): named groups, not one function. The tool list is pinned in order
 * (`toolSurface2260.json`) and other modules' tools stand between core's, so the composition calls each group where it
 * stands, as it mounts `routes`. `src/composition/test/coreThroughManifest6896.test.ts` holds that it calls every one.
 */
import { db } from '../../../shared/integrations/db/client.js';
import type { AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { registerAssetTools } from './assetTools.js';
import { registerBulkWriteTools } from './bulkWriteTools.js';
import type { SearchScopeResolution } from '../lib/scopes.js';
import { mcpObjectCtx, mcpRecoveryCtx, mcpScopeCtx } from './callContext.js';
import { registerCommentTools } from './commentTools.js';
import { registerContentValidationTools } from './contentValidationTools.js';
import { registerEdgeTools } from './edgeTools.js';
import { registerGovernedDoorTools } from './governedDoorTools.js';
import { registerMatchPathsTools } from './matchPathsTools.js';
import { registerMemoryCreateTools } from './memoryCreateTools.js';
import { registerMemoryListTools } from './memoryListTools.js';
import { registerNodeDataTools } from './nodeDataTools.js';
import { registerNodeFindTools } from './nodeFindTools.js';
import { registerNodeReadTools } from './nodeReadTools.js';
import { registerNodeWriteTools } from './nodeWriteTools.js';
import { registerObjectTools } from './objectTools.js';
import { registerParentNodeTools } from './parentNodeTools.js';
import { registerRecoveryTools } from './recoveryTools.js';
import { scopeErrorResult } from './scopeErrorResult.js';
import { registerScopeTools } from './scopeTools.js';
import { registerSigningTools } from './signingTools.js';
import { registerValidateTools } from './validateTools.js';

/**
 * What core's tools need from the composed server: the server, and the connection's caller. `auth` is the live object of
 * the connection, never a copy: a tool of another module may select an App or bind a session on it between two calls.
 *
 * #7499 PR 2: and three answers that belong to the connection or to a module above, none of them a rule that guards
 * data. Each is read when a tool runs. PR 3 adds two more of the same kind (`writeLint`, `sessionBinding`).
 */
export interface CoreMcpHost {
  readonly server: AmalitMcpServer;
  readonly auth: AuthContext;
  /**
   * The search scope a call runs under: the scope it names, else the connection's active scope, App and organization
   * (spec 049 Phase 3); null when the call names memories and no scope. The connection's selections are the composition's.
   */
  readonly searchScope: (scopeArg: string | undefined, hasExplicitSelector: boolean) => Promise<SearchScopeResolution | null>;
  /** The register entry an event code URN names (#2610, #3669), gated as the read surface gates it; null for every refusal. */
  readonly eventCodeEntry: (rawUrn: string) => Promise<{ id: string; memoryId: string; loc: string } | null>;
  /** #2048: the warnings that hold now for a boot-prompt source, as text to append; '' for any other node. */
  readonly bootPromptLint: (node: { id: string; role: string | null }) => Promise<string>;
  /**
   * #7499 PR 3, #2048: the lint warnings that hold now for a node just written, by id or by its memory and loc, as text
   * to append; '' when none. The write tools ask it for every node they write: the lint itself answers nothing for a
   * node that is not a boot-prompt source.
   */
  readonly writeLint: (node: string | { memoryId: string; loc: string }) => Promise<string>;
  /**
   * #7499 PR 3: the binding of a session a call names in its `session` argument, as the request layer's shared gate
   * judges it; null when it does not hold. Sessions are the connection's.
   */
  readonly sessionBinding: (sessionId: string) => Promise<object | null>;
}

export const coreMcpTools = {
  /** `amalit_list_memories`. */
  memories: ({ server, auth }: CoreMcpHost) => registerMemoryListTools(server, { auth }),
  /** `hadron_create_memory`. */
  createMemory: ({ server, auth }: CoreMcpHost) => registerMemoryCreateTools(server, { auth }),
  /** `hadron_record_content_validation`. */
  contentValidation: ({ server, auth, sessionBinding }: CoreMcpHost) => registerContentValidationTools(server, { auth, sessionBinding }),
  /** `hadron_create_parent_node`. */
  parentNode: ({ server, auth }: CoreMcpHost) => registerParentNodeTools(server, { auth }),
  /** `hadron_find_nodes`, `hadron_get_node`, `hadron_get_nodes`, `hadron_get_next_node`, `hadron_list_nodes`, in that order. */
  nodeReads: ({ server, auth, searchScope, eventCodeEntry, bootPromptLint }: CoreMcpHost) => {
    registerNodeFindTools(server, { auth, searchScope });
    registerNodeReadTools(server, { auth, eventCodeEntry, bootPromptLint });
  },
  /**
   * `hadron_create_node`, `hadron_update_node`, `hadron_create_task`, `hadron_update_task`, `hadron_create_review`,
   * `hadron_update_review`, in that order.
   */
  nodeWrites: ({ server, auth, writeLint }: CoreMcpHost) => {
    registerNodeWriteTools(server, { auth, writeLint });
    registerGovernedDoorTools(server, { auth });
  },
  /** `hadron_update_node_data`. */
  nodeData: ({ server, auth, writeLint }: CoreMcpHost) => registerNodeDataTools(server, { auth, writeLint }),
  /** `hadron_replace_text`, `hadron_update_nodes`. */
  bulkWrites: ({ server, auth, writeLint }: CoreMcpHost) => registerBulkWriteTools(server, { auth, writeLint }),
  /** Comment nodes (#1609, cor:dmo:110): thin over the GraphQL comment resolvers. */
  comments: ({ server, auth }: CoreMcpHost) => registerCommentTools(server, { db, auth }),
  assetPublicLink: ({ server, auth }: CoreMcpHost) => registerAssetTools(server, { db, auth }),
  /** Signing requests (#1632, cor:dmo:130): request and read, never sign. Registers nothing where signing is off. */
  signing: ({ server, auth }: CoreMcpHost) => registerSigningTools(server, { db, auth }),
  recovery: ({ server, auth }: CoreMcpHost) => registerRecoveryTools(server, { recoveryCtx: () => mcpRecoveryCtx(auth) }),
  scopes: ({ server, auth }: CoreMcpHost) => registerScopeTools(server, { db, auth, scopeCtx: () => mcpScopeCtx(auth), scopeErrorResult }),
  matchPaths: ({ server, auth }: CoreMcpHost) => registerMatchPathsTools(server, { db, auth, matchPathsCtx: () => mcpScopeCtx(auth) }),
  objects: ({ server, auth }: CoreMcpHost) => registerObjectTools(server, { objectCtx: () => mcpObjectCtx(auth) }),
  edges: ({ server, auth }: CoreMcpHost) => registerEdgeTools(server, { auth, objectCtx: () => mcpObjectCtx(auth) }),
  validation: ({ server, auth }: CoreMcpHost) => registerValidateTools(server, { auth, scopeCtx: () => mcpScopeCtx(auth) }),
} as const;
