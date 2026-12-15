/**
 * #6293: gives a GraphQL QUERY operation its request-scoped read memos. A mutation gets none: it can change a
 * membership and answer in the same request, so its reads keep going to the database.
 */
import type { ApolloServerPlugin } from '@apollo/server';
import type { Context } from '../../../modules/core/api/graphql/schema/resolvers.helpers.js';

export const requestReadCachesPlugin: ApolloServerPlugin<Context> = {
  async requestDidStart() {
    return {
      async executionDidStart({ operation, contextValue }) {
        if (operation?.operation === 'query') contextValue.membershipReadsCache = new Map();
      },
    };
  },
};
