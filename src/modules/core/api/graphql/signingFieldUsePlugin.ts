import type { ApolloServerPlugin } from '@apollo/server';
import type { Context } from './schema/resolvers.helpers.js';
import { settleSigningFieldUse } from './schema/signingKeyUse5815.js';

/** #6147: the end of an operation writes the one host-key use row its signing fields parked (none when a signing door recorded). */
export const signingFieldUsePlugin: ApolloServerPlugin<Context> = {
  async requestDidStart() {
    return { async willSendResponse({ contextValue }) { await settleSigningFieldUse(contextValue); } };
  },
};
