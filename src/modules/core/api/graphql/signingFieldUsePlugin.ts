import type { ApolloServerPlugin } from '@apollo/server';
import type { Context } from './schema/resolvers.helpers.js';
import { markHostKeyUseSettles } from '../../../../shared/lib/requestHostKeyUse.js';
import { settleSigningFieldUse } from './schema/signingKeyUse5815.js';

/** #6147: the end of an operation writes the one host-key use row its signing fields parked (none when a signing door recorded). */
export const signingFieldUsePlugin: ApolloServerPlugin<Context> = {
  async requestDidStart() {
    markHostKeyUseSettles(); // from here a nested field may park its use: this plugin writes it at willSendResponse
    return { async willSendResponse({ contextValue }) { await settleSigningFieldUse(contextValue); } };
  },
};
