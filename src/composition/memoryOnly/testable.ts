/**
 * hadron-server#9493 (A3 of #9490): the test harness over the memory-only MCP server, for the tests of `auth` and `core` that
 * call only tools of `core`'s manifest. It has the name and the shape of the full server's `createTestableMcpServer`
 * (`src/composition/mcp/server.ts`), so a test moves to it by changing the path of one import and nothing else.
 *
 * It takes the caller, and the full server's second parameter (`sessionId`, `isReconnect`, `clientKey`, the restored selections,
 * `cachedAppResolution`) so that a test moves by the path of one import. The options belong to sessions and selections, which this
 * server does not have: they are carried for the shape and have no effect (no session is bound, no App resolved, no selection
 * restored). A test whose answers depend on one of them stays on the full server, as a test of `platform` or above.
 */
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { testableOf, type TestableMcpServer } from '../mcp/testableTools.js';
import { createMemoryOnlyMcpServer } from './mcp.js';

export type { TestableMcpServer };

/** The full server's options (`createTestableMcpServer` in `src/composition/mcp/server.ts`), by their names; none has an effect here. */
export interface TestableSessionOptions {
  sessionId?: string;
  /** The full server's `AppResolution` (a platform type): not read here. */
  cachedAppResolution?: { kind: string } | null;
  isReconnect?: boolean;
  clientKey?: string | null;
  restoredMemoryUrn?: string;
  restoredOrgId?: string;
  restoredScopeId?: string;
}

export function createTestableMcpServer(auth: AuthContext, _options?: TestableSessionOptions): TestableMcpServer {
  return testableOf(createMemoryOnlyMcpServer({ auth }));
}
