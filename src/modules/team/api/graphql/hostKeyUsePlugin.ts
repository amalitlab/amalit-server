import type { ApolloServerPlugin } from '@apollo/server';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { signingFieldUsePlugin } from '../../../core/api/graphql/signingFieldUsePlugin.js';
import { markHostKeyUsesHeld, rootFieldsFinished } from '../../../../shared/lib/requestHostKeyUse.js';
import { settleRequestHostKeyUses } from '../../lib/hostOperations/hostKey.js';

/** How long the request's row waits for root fields still running when the answer is ready (#7479 item 3). */
export const ROOT_FIELDS_WAIT_MS = 5000;

/**
 * #6234 (cor:agt:070:07; QEG-QEJ, all A): one GraphQL request leaves ONE host-key use row, however many root fields it
 * selects, mutations included. From the start of the request the use writers hold their uses ({@link markHostKeyUsesHeld});
 * at the end the signing fields settle first (#6147, `signingFieldUsePlugin`, whose parked read joins the held uses), then the
 * request's one row is written ({@link settleRequestHostKeyUses}). It wraps `signingFieldUsePlugin` rather than sitting beside
 * it, because Apollo runs the plugins' `willSendResponse` hooks together and the row must wait for the signing settlement.
 * `willSendResponse` runs before the response is sent, so a client that reads its key's uses after the answer finds the row.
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
            await settleRequestHostKeyUses(ctx.contextValue.db as PrismaClient);
          }
        },
      };
    },
  };
}

/** The plugin the server runs: the wait bounded by {@link ROOT_FIELDS_WAIT_MS}. */
export const hostKeyUsePlugin = makeHostKeyUsePlugin(ROOT_FIELDS_WAIT_MS);
