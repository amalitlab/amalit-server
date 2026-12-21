/**
 * core's MCP tools as its manifest states them (#7499): named groups, not one function. The tool list is pinned in order
 * (`toolSurface2260.json`) and other modules' tools stand between core's, so the composition calls each group where it
 * stands, as it mounts `routes`. `src/composition/test/coreThroughManifest6896.test.ts` holds that it calls every one.
 */
import { db } from '../../../shared/integrations/db/client.js';
import type { AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { registerAssetTools } from './assetTools.js';
import { mcpObjectCtx, mcpRecoveryCtx, mcpScopeCtx } from './callContext.js';
import { registerCommentTools } from './commentTools.js';
import { registerEdgeTools } from './edgeTools.js';
import { registerMatchPathsTools } from './matchPathsTools.js';
import { registerObjectTools } from './objectTools.js';
import { registerRecoveryTools } from './recoveryTools.js';
import { scopeErrorResult } from './scopeErrorResult.js';
import { registerScopeTools } from './scopeTools.js';
import { registerSigningTools } from './signingTools.js';
import { registerValidateTools } from './validateTools.js';

/**
 * What core's tools need from the composed server: the server, and the connection's caller. `auth` is the live object of
 * the connection, never a copy: a tool of another module may select an App or bind a session on it between two calls.
 */
export interface CoreMcpHost {
  readonly server: AmalitMcpServer;
  readonly auth: AuthContext;
}

export const coreMcpTools = {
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
