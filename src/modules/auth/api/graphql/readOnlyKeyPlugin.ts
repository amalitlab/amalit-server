/**
 * amalit-server#9906 (cor:dmo:060:20): the App key that reads its owner's private memory never writes. This is the ONE GraphQL
 * chokepoint: a request that carries such a key (`contextValue.readOnlyKey`, set by `resolveAppKey` from the key's prefix and row)
 * is refused at `didResolveOperation` unless the operation is a query, whatever it selects, so a mutation added later is refused
 * with no edit here (deny by default, as `impersonationReadOnlyPlugin` is, and unlike it with no field allowed: ending a session is
 * not this key's). The refusal is the same whatever the mutation names, and it runs before any resolver, so nothing is read for it.
 */
import type { OperationDefinitionNode } from 'graphql';
import type { ApolloServerPlugin } from '@apollo/server';
import { readOnlyKeyError } from '../../../../shared/lib/refusals.js';

export const readOnlyKeyPlugin: ApolloServerPlugin<{ readOnlyKey?: true }> = {
  async requestDidStart() {
    return {
      async didResolveOperation({ operation, contextValue }) {
        if (contextValue.readOnlyKey !== true) return;
        const op = operation as OperationDefinitionNode | undefined;
        // No operation resolved, or one that is not a query (a mutation, a subscription): refused.
        if (!op || op.operation !== 'query') throw readOnlyKeyError();
      },
    };
  },
};
