/**
 * hadron-server#9493 (A3 of #9490): the test harness over the memory-only MCP server, for the tests of `auth` and `core` that
 * call only tools of `core`'s manifest. It has the name and the shape of the full server's `createTestableMcpServer`
 * (`src/composition/mcp/server.ts`), so a test moves to it by changing the path of one import and nothing else.
 *
 * The rule: a test whose answers depend on a session or a selection stays on the full server (it is a test of `platform` or above
 * by what it needs). This harness has none of them, so it takes only the full server's options that change no answer here
 * (`sessionId`, `isReconnect`, `clientKey`, and `cachedAppResolution` of the kind `multi-app`: "no App is named", which is all
 * there is here) and ignores them. The restored selections (`restoredMemoryUrn`, `restoredOrgId`, `restoredScopeId`) and any
 * other App resolution change what a tool answers on the full server, so they are not in the type and throw here.
 */
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { testableOf, type TestableMcpServer } from '../mcp/testableTools.js';
import { createMemoryOnlyMcpServer } from './mcp.js';

export type { TestableMcpServer };

/**
 * The full server's options that have no effect here. Written out, not imported: the full server's `AppResolution` is a platform
 * type and `memoryOnly/` imports nothing above `core`; `memoryOnlyTestable9493.test.ts` checks by type that every value of this
 * type is one the full server takes.
 */
export interface TestableSessionOptions {
  sessionId?: string;
  cachedAppResolution?: { kind: 'multi-app' } | null;
  isReconnect?: boolean;
  clientKey?: string | null;
}

const REFUSED_OPTIONS = ['restoredMemoryUrn', 'restoredOrgId', 'restoredScopeId'] as const;

export function createTestableMcpServer(auth: AuthContext, options?: TestableSessionOptions): TestableMcpServer {
  const given = (options ?? {}) as Record<string, unknown>;
  for (const key of REFUSED_OPTIONS) {
    if (given[key] !== undefined) throw new Error(`The memory-only harness has no selections to restore: ${key} changes what a tool answers on the full server. Keep this test on the full server.`);
  }
  const resolution = given.cachedAppResolution as { kind?: string } | null | undefined;
  if (resolution && resolution.kind !== 'multi-app') {
    throw new Error(`The memory-only harness has no Apps to resolve: a cachedAppResolution of kind ${String(resolution.kind)} names one. Keep this test on the full server.`);
  }
  return testableOf(createMemoryOnlyMcpServer({ auth }));
}
