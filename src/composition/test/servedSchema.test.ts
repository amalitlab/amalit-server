/**
 * amalit-server#9872: the helper answers as the server does. The error boundary of `mountGraphqlEndpoint` (`formatError`) is applied: a
 * variable-coercion failure is the concealed constant answer (#2087, #5571), not graphql-js's text that quotes the value.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServedSchema } from './servedSchema.js';

let served: Awaited<ReturnType<typeof startServedSchema>>;
beforeAll(async () => { served = await startServedSchema(); });
afterAll(async () => { await served.stop(); });

describe('the served schema helper', () => {
  it('formats errors as production does: a variable-coercion failure is the concealed constant answer', async () => {
    const res = await served.run('query ($u: ID!) { userAccessEndRecords(userRef: $u) { id } }', {}, { u: { not: 'an id' } });
    expect(res.errors).toHaveLength(1);
    expect(res.errors![0]).toMatchObject({ message: 'Invalid GraphQL variable input.', extensions: { code: 'BAD_USER_INPUT', inputRefusal: 'VARIABLE_COERCION' } });
  });

  it('serves the schema the deployment serves: the root field exists and a document executes', async () => {
    const res = await served.run('{ __schema { queryType { name } } }', {});
    expect(res.errors).toBeUndefined();
    expect(res.data).toEqual({ __schema: { queryType: { name: 'Query' } } });
  });
});
