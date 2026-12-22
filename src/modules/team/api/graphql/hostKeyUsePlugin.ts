import type { ApolloServerPlugin } from '@apollo/server';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { signingFieldUsePlugin } from '../../../core/api/graphql/signingFieldUsePlugin.js';
import { markHostKeyUsesCollected, rootFieldsFinished } from '../../../../shared/lib/requestHostKeyUse.js';
import { appKeyCaller } from '../../../auth/lib/auth/appKeyCaller.js';
import { settleRequestHostKeyUses, type AnsweredRoots } from '../../lib/hostOperations/hostKey.js';

/**
 * #6234 (cor:agt:070:07; QEG-QEJ, all A): one GraphQL request leaves ONE host-key use row, however many root fields it
 * selects, mutations included. From the start of the request the use writers hold their uses ({@link markHostKeyUsesCollected});
 * at the end the signing fields settle first (#6147, `signingFieldUsePlugin`, whose parked read joins the held uses), then the
 * request's one row is written ({@link settleRequestHostKeyUses}). It wraps `signingFieldUsePlugin` rather than sitting beside
 * it, because Apollo runs the plugins' `willSendResponse` hooks together and the row must wait for the signing settlement.
 * `willSendResponse` runs before the response is sent, so a client that reads its key's uses after the answer finds the row.
 * #7866: the settle also records, centrally, the root fields the response answered and no door recorded (action `call`).
 * It first waits for every root field that started ({@link rootFieldsFinished}): a refused non-null root field ends the
 * execution while its siblings still run, and their uses belong to the same row.
 */
export const hostKeyUsePlugin: ApolloServerPlugin<Context> = {
  async requestDidStart(requestContext) {
    const signing = await signingFieldUsePlugin.requestDidStart!(requestContext);
    markHostKeyUsesCollected();
    // Every hook of the signing listener is kept; only willSendResponse is wrapped.
    return {
      ...signing,
      async willSendResponse(ctx) {
        try {
          await rootFieldsFinished(); // a refused non-null root answers before its siblings finish; their uses belong to this row
          await signing?.willSendResponse?.(ctx);
        } finally {
          // A failure above must not drop the uses the request holds: the row is written whatever the signing step did.
          await settleRequestHostKeyUses(ctx.contextValue.db as PrismaClient, answeredRoots(ctx));
        }
      },
    };
  },
};

/**
 * #7866 (QVZ): the request's root fields the response REFUSED, for the central recorder; every other root that started is answered.
 * A root is refused when the response holds an error AT the root itself (`path` is just its response key, alias included): a door's
 * refusal is thrown from the root resolver. An error deeper in an answered root (`path` longer than one) is a partial answer, not a
 * refusal: the root was answered, and a nested field is not a use of its own (#5989). A response that is not a single result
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
