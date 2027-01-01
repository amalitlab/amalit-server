/**
 * #6293: gives a GraphQL QUERY operation its request-scoped read memos. A mutation gets none: it can change a
 * membership and answer in the same request, so its reads keep going to the database.
 *
 * #7093: and the batch its nested memory records are gated with (`loadReadableMemoryRecord`), bound to this request's
 * context object. For a query alone, for the same reason.
 */
import type { ApolloServerPlugin } from '@apollo/server';
import type { Context } from '../../../modules/core/api/graphql/schema/resolvers.helpers.js';

export const requestReadCachesPlugin: ApolloServerPlugin<Context> = {
  async requestDidStart() {
    return {
      async executionDidStart({ operation, contextValue }) {
        if (operation?.operation !== 'query') return;
        contextValue.membershipReadsCache = new Map();
        contextValue.memoryRecordBatchCache = { owner: contextValue, batch: {} };
      },
    };
  },
};
