/**
 * amalit-server#9872: the schema the server SERVES, for a test that executes a GraphQL document.
 *
 * A test that builds its schema with `buildSchema(typeDefs)` and a hand-written `fieldResolver` proves the SDL and the resolver map, not
 * the schema a client talks to: `buildSchema` ignores enum value mappings, `__resolveType` and every non-function entry of the map, so
 * a mapping the server serves is not in what such a test executes. This helper builds the schema the way production does: the same
 * `deploymentSchema()` (the SDL and the resolver map, pruned for this deployment's switches) given to Apollo, which builds the
 * executable schema from them (`@graphql-tools`' `makeExecutableSchema`, as `mountGraphqlEndpoint` does), and runs the document through
 * Apollo's own execution. `run` returns the formatted answer: `data` and `errors` (with `extensions.code`).
 *
 * Applied as production applies it: `formatError: formatGraphQLError` (the error boundary: typed refusals keep their code, faults are
 * concealed, a variable-coercion failure is the constant `inputRefusal` answer), so `errors[0].extensions.code` is what a client gets.
 * Not applied here, because they belong to a request or an operator's limits: the frame's wrappers (`withRootFieldClassCharge`,
 * `withRootFieldOrdinals`), the plugins (admission, telemetry), the parse and selection limits (`maxTokens`, `maxRecursiveSelections`),
 * and the HTTP status of a variable-coercion error (`status400ForVariableCoercionErrors: false` in production; `executeOperation`
 * has no HTTP). The context a test passes is what the resolvers read.
 *
 * A document with several operations runs the one named by the optional fourth argument of `run` (`operationName`); without it Apollo
 * refuses a document of more than one operation, as it does for a client (#9917, slice 8).
 *
 *   const served = await startServedSchema();
 *   afterAll(() => served.stop());
 *   const { data, errors } = await served.run('{ ... }', await portalPersonCtx(db, admin.id));
 */
import { ApolloServer } from '@apollo/server';
import type { GraphQLFormattedError } from 'graphql';
import { deploymentSchema } from '../api/graphql/schema/deploymentSchema.js';
import type { GraphqlResolvers } from '../frame/graphqlEndpoint.js';
import { formatGraphQLError } from '../../modules/core/api/graphql/formatError.js';
import type { Context } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';

export interface ServedAnswer {
  data: Record<string, unknown> | null | undefined;
  errors: readonly GraphQLFormattedError[] | undefined;
}

export interface ServedSchema {
  run(source: string, contextValue: unknown, variables?: Record<string, unknown>, operationName?: string): Promise<ServedAnswer>;
  stop(): Promise<void>;
}

export async function startServedSchema(): Promise<ServedSchema> {
  const { typeDefs, resolvers } = deploymentSchema();
  const apollo = new ApolloServer<Context>({
    stopOnTerminationSignals: false,
    includeStacktraceInErrorResponses: false,
    formatError: formatGraphQLError,
    typeDefs,
    resolvers: resolvers as GraphqlResolvers,
  });
  await apollo.start();
  return {
    async run(source, contextValue, variables, operationName) {
      const { body } = await apollo.executeOperation(
        { query: source, ...(variables ? { variables } : {}), ...(operationName ? { operationName } : {}) },
        { contextValue: contextValue as Context },
      );
      if (body.kind !== 'single') throw new Error('the served schema answered with an incremental body');
      return { data: body.singleResult.data, errors: body.singleResult.errors };
    },
    stop: () => apollo.stop(),
  };
}
