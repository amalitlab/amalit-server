import type { Server } from 'node:http';
import { closeMcpTransportsForShutdown } from '../mcp/server.js';
import { closeListenerOutcome } from './listenerClose.js';

/**
 * #3797: the listener-close step of the full server's graceful stop, with its held MCP streams ended first. Resolves true
 * when `close()` completed without error, i.e. every connection ended. The close itself, with its outcome (#3845), is
 * `listenerClose.ts` since #6899 (pull request 4); the stop of both entry points (`serve.ts`) calls that.
 */
export async function closeHttpListenerForShutdown(httpServer: Server): Promise<boolean> {
  return (await closeListenerOutcome(httpServer, closeMcpTransportsForShutdown)) === 'ok';
}
