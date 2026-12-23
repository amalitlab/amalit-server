import type { ApolloServerPlugin } from '@apollo/server';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { signingFieldUsePlugin } from '../../../core/api/graphql/signingFieldUsePlugin.js';
import { markHostKeyUsesHeld, rootFieldsFinished } from '../../../../shared/lib/requestHostKeyUse.js';
import { appKeyCaller } from '../../../auth/lib/auth/appKeyCaller.js';
import { settleRequestHostKeyUses, type AnsweredRoots } from '../../lib/hostOperations/hostKey.js';

/** How long the request's row waits for root fields still running when the answer is ready (#7479 item 3). */
export const ROOT_FIELDS_WAIT_MS = 5000;

/**
 * #6234 (cor:agt:070:07; QEG-QEJ, all A): one GraphQL request leaves ONE host-key use row, however many root fields it
 * selects, mutations included. From the start of the request the use writers hold their uses ({@link markHostKeyUsesHeld});
 * at the end the signing fields settle first (#6147, `signingFieldUsePlugin`, whose parked read joins the held uses), then the
 * request's one row is written ({@link settleRequestHostKeyUses}). It wraps `signingFieldUsePlugin` rather than sitting beside
 * it, because Apollo runs the plugins' `willSendResponse` hooks together and the row must wait for the signing settlement.
 * `willSendResponse` runs before the response is sent, so a client that reads its key's uses after the answer finds the row.
 * #7866: the settle also records, centrally, the root fields the response answered and no door recorded (action `call`).
 * It first waits for every root field that started ({@link rootFieldsFinished}): a refused non-null root field ends the
 * execution while its siblings still run, and their uses belong to the same row.
 *
 * #7479 (item 3), the contract of that wait: it is BOUNDED by {@link ROOT_FIELDS_WAIT_MS}. A sibling that is still running at
 * the bound no longer holds the answer: the row is written with the uses held so far, and a use that sibling records after
 * that is written on its own row (never lost, not in the one row). Work of a NESTED field is not waited for at all (#7479
 * item 6): a nested field is part of its root's answer, and one that records after the settlement writes its own row. One
 * request is one operation (#7479 item 8): batched HTTP requests are not enabled, a test pins the 400, and this plugin keeps
 * one store per request, so enabling batching would give the first operation every use. Only the GraphQL route opens the
 * store (#7479 item 14): an MCP tool call runs outside it, holds nothing, and its recorders write (and mark `mcpCallCover`).
 */
export function makeHostKeyUsePlugin(rootWaitMs: number): ApolloServerPlugin<Context> {
  return {
    async requestDidStart(requestContext) {
      const signing = await signingFieldUsePlugin.requestDidStart!(requestContext);
      markHostKeyUsesHeld();
      // Every hook of the signing listener is kept; only willSendResponse is wrapped.
      return {
        ...signing,
        async willSendResponse(ctx) {
          try {
            // a refused non-null root answers before its siblings finish; their uses belong to this row, up to the bound
            if (!(await rootFieldsFinished(rootWaitMs))) console.error(`[host-key] a root field was still running after ${rootWaitMs} ms; the request's row is written without it, and its use is written on its own`);
            await signing?.willSendResponse?.(ctx);
          } finally {
            // A failure above must not drop the uses the request holds: the row is written whatever the signing step did.
            await settleRequestHostKeyUses(ctx.contextValue.db as PrismaClient, answeredRoots(ctx));
          }
        },
      };
    },
  };
}

/** The plugin the server runs: the wait bounded by {@link ROOT_FIELDS_WAIT_MS}. */
export const hostKeyUsePlugin = makeHostKeyUsePlugin(ROOT_FIELDS_WAIT_MS);

/**
 * #7866 (QVZ): the request's root fields the response REFUSED, for the central recorder; every other root that started is answered.
 * A root is refused when the response holds an error AT the root itself (`path` is just its response key, alias included): a door's
 * refusal is thrown from the root resolver. An error deeper in an answered root (`path` longer than one) is a partial answer, not a
 * refusal: the root was answered, and a nested field is not a use of its own (#5989). That holds when a nested non-null field's error
 * nulls a nullable root: the error keeps its deep path, so the root is recorded as answered (it is not in the set this returns). A response that is not a single result
 * (incremental delivery) has no errors to read, so nothing is recorded centrally. It never throws, and a failure leaves
 * `undefined`: it runs in the `finally` that writes the request's row, which must be written whatever happens here.
 */
export function answeredRoots(ctx: { contextValue: Context; response?: { body?: { kind?: string; singleResult?: { errors?: ReadonlyArray<{ path?: ReadonlyArray<string | number> }> } } } }): AnsweredRoots | undefined {
  try {
    const body = ctx.response?.body;
    if (body?.kind !== 'single') return undefined;
    const refused = new Set<string>();
    for (const e of body.singleResult?.errors ?? []) if (e.path?.length === 1 && typeof e.path[0] === 'string') refused.add(e.path[0]);
    return { key: appKeyCaller(ctx.contextValue), refused };
  } catch (err) {
    console.error('[host-key] could not read which root fields the response refused; none is recorded centrally:', err);
    return undefined;
  }
}
