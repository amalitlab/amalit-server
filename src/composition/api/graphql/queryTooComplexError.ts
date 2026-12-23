/**
 * The refusal of an over-limit GraphQL operation (`admissionComplexity.ts`), on its own so the error boundary can name it
 * without loading the admission plugin. The plugin reads the module manifest (`../../modules.js`), and through it every
 * module; the test setup loads the client error list before each test file, so that import cost every file the whole
 * tree (hadron-server#8004).
 */
import { GraphQLError } from 'graphql';

export const QUERY_TOO_COMPLEX = 'QUERY_TOO_COMPLEX';

/** The thrown refusal, so the error boundary can recognise it by type. */
export class QueryTooComplexError extends GraphQLError {
  constructor(public readonly limit: 'depth' | 'cost', public readonly max: number) {
    super('The GraphQL query is too complex.', {
      extensions: { code: QUERY_TOO_COMPLEX, limit, max, http: { status: 400 } },
    });
    this.name = 'QueryTooComplexError';
  }
}
