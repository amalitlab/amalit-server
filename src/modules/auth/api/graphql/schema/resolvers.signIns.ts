/**
 * amalit-server#9061: `mySignIns`, for the signed-in person about themselves and for nothing else. An App key, a user
 * API key, a worker session, a run and an impersonation are refused.
 */
import { GraphQLError } from 'graphql';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import { requirePersonAsThemselves } from '../../../lib/auth/personAsThemselves.js';
import { readMySignIns } from '../../../lib/signIns/mySignIns.js';

const forbidden = () => new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });

export const signInQueries = {
  mySignIns: async (_: unknown, __: unknown, ctx: AuthRequest) => {
    if (ctx.apiKeyId || ctx.appId || ctx.appKeyId) throw forbidden();
    return readMySignIns(ctx.db, await requirePersonAsThemselves(ctx, forbidden));
  },
};
