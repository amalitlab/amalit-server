/**
 * The listener-close step of the graceful stop (#3797, #3845), moved from `httpShutdown.ts` by hadron-server#6899 (pull
 * request 4) so the memory-only server's stop (`serve.ts`) can use it without loading the full server's MCP endpoint. No
 * statement changed; the MCP streams it closed first are now handed in.
 */
import type { Server } from 'node:http';
import { errorToken, type StepOutcome } from '../../shared/lib/shutdownSteps.js';

/**
 * #3845: close the listener, saying how it failed: `ok`, or `close_error:<code or error name>` (never the message).
 * `releaseHeld` ends the connections the server holds open on purpose (the full server's MCP streams) first, synchronously:
 * `close()` waits for every connection to end, and a held stream never would.
 */
export async function closeListenerOutcome(httpServer: Server, releaseHeld: () => Promise<unknown>): Promise<StepOutcome> {
  const transports = releaseHeld().catch(() => 0);
  let reaper: NodeJS.Timeout | undefined;
  const closed = new Promise<StepOutcome>((resolve) => {
    httpServer.close((error) => resolve(error ? `close_error:${errorToken(error)}` : 'ok'));
    // Node >= 19 `close()` reaps the connections that are idle AT THAT MOMENT. A request still in flight then (a
    // POST /mcp the helper let finish) leaves a keep-alive socket behind when it ends, which `close()` never
    // revisits: it would hold the stop to the keep-alive timeout. So keep reaping idle sockets until `close()` is done.
    reaper = setInterval(() => httpServer.closeIdleConnections(), 100);
    reaper.unref();
  });
  try {
    const [, ok] = await Promise.all([transports, closed]);
    return ok;
  } finally {
    clearInterval(reaper);
  }
}
