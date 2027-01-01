/**
 * The three `/mcp` routes, mounted the same way by every server of this image (hadron-server#6899, pull request 5): the request
 * id, the work scope (#7097), the URN text budget, and one actor holder per request (#1610). Moved out of `../server.ts` so the
 * memory-only server mounts the same layers, not a copy of them: `memoryOnlyServer6899.test.ts` compares the two servers'
 * layers by the source of what runs, and these are the same functions.
 *
 * Which handler answers a request is the server's: it is asked per request, so a mode read from the environment changes with a
 * restart and no redeploy (#2605).
 */
import type { Express, Request, Response } from 'express';
import { emptyActor, requestActorStorage } from '../../shared/lib/requestActor.js';
import { bindRequestId } from '../../shared/lib/requestContext.js';
import { enterRequestWork } from '../../shared/lib/telemetry/requestLine.js';
import { withUrnTextBudget } from '../../shared/lib/urnTextBudget.js';

export type McpHandler = (req: Request, res: Response) => Promise<void>;
export interface McpRoutesInput {
  /** The request budget of URN text (`readUrnTextBudget`). */
  readonly urnTextBudget: number;
  /** The handler of a method, asked for each request. */
  readonly handler: (method: 'POST' | 'GET' | 'DELETE') => McpHandler;
}

/** Mounts `POST`, `GET` and `DELETE` `/mcp` on `app`. */
export function mountMcpRoutes(app: Express, { urnTextBudget, handler }: McpRoutesInput): void {
  // #1610: each MCP request gets its own actor holder (see requestActor.ts).
  // #7097: POST and DELETE re-enter the work scope opened before the body parser; their request lines (one per tool
  // call) are written when the response closes. GET opens none (see where the scopes open).
  app.post('/mcp', bindRequestId, enterRequestWork, (_req, _res, next) => withUrnTextBudget(urnTextBudget, next), async (req, res) => {
    await requestActorStorage.run(emptyActor(), () => handler('POST')(req, res));
  });

  app.get('/mcp', bindRequestId, async (req, res) => {
    await requestActorStorage.run(emptyActor(), () => handler('GET')(req, res));
  });

  app.delete('/mcp', bindRequestId, enterRequestWork, async (req, res) => {
    await requestActorStorage.run(emptyActor(), () => handler('DELETE')(req, res));
  });
}
