/**
 * hadron-server#9493 (A3 of #9490): the test harness over the memory-only MCP server, for the tests of `auth` and `core` that
 * call only tools of `core`'s manifest. It has the name and the shape of the full server's `createTestableMcpServer`
 * (`src/composition/mcp/server.ts`), so a test moves to it by changing the path of one import and nothing else.
 *
 * It takes the caller and nothing more. The full server's options (`sessionId`, `isReconnect`, `clientKey`, the restored
 * selections, `cachedAppResolution`) belong to sessions and selections, which this server does not have: a test that passes
 * one stays on the full server (and is a test of `platform` or above by what it needs).
 */
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { testableOf, type TestableMcpServer } from '../mcp/testableTools.js';
import { createMemoryOnlyMcpServer } from './mcp.js';

export type { TestableMcpServer };

export function createTestableMcpServer(auth: AuthContext): TestableMcpServer {
  return testableOf(createMemoryOnlyMcpServer({ auth }));
}
