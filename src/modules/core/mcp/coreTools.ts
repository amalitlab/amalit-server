/**
 * core's MCP tools as its manifest states them (#7499): named groups, not one function. The tool list is pinned in order
 * (`toolSurface2260.json`) and other modules' tools stand between core's, so the composition calls each group where it
 * stands, as it mounts `routes`. `src/composition/test/coreThroughManifest6896.test.ts` holds that it calls every one.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import type { EncryptionKey } from '../../../shared/lib/crypto.js';
import type { KeyHolding } from '../lib/sessionKeyCache.js';
import type { AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import type { textResult } from '../../../shared/mcp/textResult.js';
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
import { registerMemoryKeyTools } from './memoryKeyTools.js';
import { registerMemoryListTools } from './memoryListTools.js';
import { registerNodeDataTools } from './nodeDataTools.js';
import { registerNodeDeleteMoveTools } from './nodeDeleteMoveTools.js';
import { registerNodeFindTools } from './nodeFindTools.js';
import { registerNodeReadTools } from './nodeReadTools.js';
import { registerNodeWriteTools } from './nodeWriteTools.js';
import { registerObjectTools } from './objectTools.js';
import { registerParentNodeTools } from './parentNodeTools.js';
import { registerRecoveryTools } from './recoveryTools.js';
import { scopeErrorResult } from './scopeErrorResult.js';
import { registerScopeTools } from './scopeTools.js';
import { registerSigningTools } from './signingTools.js';
import type { refusalResult } from './toolError.js';
import { registerValidateTools } from './validateTools.js';

/**
 * #6233 (cor:sec:040:04): who holds an unlocked memory's key. A sessionful connection holds it under its transport
 * (`mcp:<transport id>`); a sessionless one under the session the request named, by its record id.
 */
export type MemoryKeyHolder = { kind: 'transport'; holder: string } | { kind: 'named'; holder: string };

/**
 * What core's tools need from the composed server: the server, and the connection's caller. `auth` is the live object of
 * the connection, never a copy: a tool of another module may select an App or bind a session on it between two calls.
 *
 * #7499 PR 2: and three answers that belong to the connection or to a module above, none of them a rule that guards
 * data. Each is read when a tool runs. PR 3 adds two more of the same kind (`writeLint`, `sessionBinding`), PR 4 three more
 * about the key of an encrypted memory (`keyHolderOf`, `holdKeyOnNamedSession`, `namedSessionRefusal`).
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
  /**
   * #7499 PR 4, #6233: who would hold a key `toolName` unlocks or locks on this connection, or the refusal when nothing
   * could (a sessionless call that names no session, a sessionful one with no transport). Sessions are the connection's.
   */
  readonly keyHolderOf: (
    toolName: string,
  ) => MemoryKeyHolder | { refusal: ReturnType<typeof refusalResult> | ReturnType<typeof textResult> };
  /** #6233: hold `key` for `memoryId` on the named session `sessionId`; false when that session ended meanwhile. */
  readonly holdKeyOnNamedSession: (db: PrismaClient, sessionId: string, memoryId: string, key: EncryptionKey, holding: KeyHolding) => Promise<boolean>;
  /** The answer to a call whose named session is not one of the caller's open sessions, as the request layer words it. */
  readonly namedSessionRefusal: (toolName: string) => { isError: true; content: Array<{ type: 'text'; text: string }> };
}

export const coreMcpTools = {
  /** `amalit_list_memories`. */
  memories: ({ server, auth }: CoreMcpHost) => registerMemoryListTools(server, { auth }),
  /** `amalit_create_memory`. */
  createMemory: ({ server, auth }: CoreMcpHost) => registerMemoryCreateTools(server, { auth }),
  /** `amalit_record_content_validation`. */
  contentValidation: ({ server, auth, sessionBinding }: CoreMcpHost) => registerContentValidationTools(server, { auth, sessionBinding }),
  /** `amalit_create_parent_node`. */
  parentNode: ({ server, auth }: CoreMcpHost) => registerParentNodeTools(server, { auth }),
  /** `amalit_find_nodes`, `amalit_get_node`, `amalit_get_nodes`, `amalit_get_next_node`, `amalit_list_nodes`, in that order. */
  nodeReads: ({ server, auth, searchScope, eventCodeEntry, bootPromptLint }: CoreMcpHost) => {
    registerNodeFindTools(server, { auth, searchScope });
    registerNodeReadTools(server, { auth, eventCodeEntry, bootPromptLint });
  },
  /**
   * `amalit_create_node`, `amalit_update_node`, `amalit_create_task`, `amalit_update_task`, `amalit_create_review`,
   * `amalit_update_review`, in that order.
   */
  nodeWrites: ({ server, auth, writeLint }: CoreMcpHost) => {
    registerNodeWriteTools(server, { auth, writeLint });
    registerGovernedDoorTools(server, { auth });
  },
  /** `amalit_unlock_memory`, `amalit_lock_memory`, in that order. */
  memoryKeys: ({ server, auth, keyHolderOf, holdKeyOnNamedSession, namedSessionRefusal }: CoreMcpHost) =>
    registerMemoryKeyTools(server, { auth, keyHolderOf, holdKeyOnNamedSession, namedSessionRefusal }),
  /** `amalit_update_node_data`. */
  nodeData: ({ server, auth, writeLint }: CoreMcpHost) => registerNodeDataTools(server, { auth, writeLint }),
  /** `amalit_replace_text`, `amalit_update_nodes`. */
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
  /** `amalit_delete_node`, `amalit_move_node`, in that order. */
  deleteAndMove: ({ server, auth }: CoreMcpHost) => registerNodeDeleteMoveTools(server, { auth }),
  validation: ({ server, auth }: CoreMcpHost) => registerValidateTools(server, { auth, scopeCtx: () => mcpScopeCtx(auth) }),
} as const;
