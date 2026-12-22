import type { ApolloServerPlugin } from '@apollo/server';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { signingFieldUsePlugin } from '../../../core/api/graphql/signingFieldUsePlugin.js';
import { markHostKeyUsesHeld, rootFieldsFinished } from '../../../../shared/lib/requestHostKeyUse.js';
import { settleRequestHostKeyUses } from '../../lib/hostOperations/hostKey.js';

/**
 * #6234 (cor:agt:070:07; QEG-QEJ, all A): one GraphQL request leaves ONE host-key use row, however many root fields it
 * selects, mutations included. From the start of the request the use writers hold their uses ({@link markHostKeyUsesHeld});
 * at the end the signing fields settle first (#6147, `signingFieldUsePlugin`, whose parked read joins the held uses), then the
 * request's one row is written ({@link settleRequestHostKeyUses}). It wraps `signingFieldUsePlugin` rather than sitting beside
 * it, because Apollo runs the plugins' `willSendResponse` hooks together and the row must wait for the signing settlement.
 * `willSendResponse` runs before the response is sent, so a client that reads its key's uses after the answer finds the row.
 * It first waits for every root field that started ({@link rootFieldsFinished}): a refused non-null root field ends the
 * execution while its siblings still run, and their uses belong to the same row.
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
            await rootFieldsFinished(rootWaitMs); // a refused non-null root answers before its siblings finish; their uses belong to this row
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

export const hostKeyUsePlugin = makeHostKeyUsePlugin(Number.POSITIVE_INFINITY);
