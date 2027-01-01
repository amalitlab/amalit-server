/**
 * #3082 — a worker session for a test, started the way the CLI starts one: through the GraphQL `startSession` resolver.
 * A suite that needs a worker-attributed MCP connection starts the session here and then PRESENTS it, by the `session`
 * argument or the `X-Amalit-Session` header (#1081). `amalit_start_session` binds a worker too (#7430), through this same
 * resolver plus the MCP bind gate; that door has its own suite (server.startSessionAgent7430.test.ts).
 */
import { db } from '../../../shared/integrations/db/client.js';
import { generateId } from '../../../shared/lib/id.js';
import { type Context } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { testContext } from '../../core/test/testContext.js';
import { sessionMutations } from '../api/graphql/schema/resolvers.mutation.session.js';

export interface StartWorkerSessionOptions {
  /** A worker id or `hrn:worker:…` URN. */
  workerRef: string;
  /** Supersede a live session on the worker (the old MCP tests passed `force: true`). */
  force?: boolean;
  plan?: string;
  tool?: string;
  /** The caller: defaults to a context for `userId` (and `appId` when given). */
  ctx?: Context;
  userId?: string;
  appId?: string;
}

/** Start a worker session through the `startSession` resolver (platform's `sessionMutations`) and return its id. */
export async function startWorkerSessionGql(opts: StartWorkerSessionOptions): Promise<string> {
  const ctx = opts.ctx ?? testContext(db, { userId: opts.userId, appId: opts.appId, roles: ['READER'] });
  const { workerRef, force, plan, tool } = opts;
  const out = await sessionMutations.startSession(
    {},
    { input: { id: generateId(), tool: tool ?? 'vitest', workerRef, ...(force ? { force } : {}), ...(plan ? { plan } : {}) } },
    ctx,
  );
  return out.id as string;
}
