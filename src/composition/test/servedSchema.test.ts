/**
 * amalit-server#9872: the helper answers as the server does. The error boundary of `mountGraphqlEndpoint` (`formatError`) is applied: a
 * variable-coercion failure is the concealed constant answer (#2087, #5571), not graphql-js's text that quotes the value.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServedSchema } from './servedSchema.js';

let served: Awaited<ReturnType<typeof startServedSchema>>;
beforeAll(async () => { served = await startServedSchema(); });
afterAll(async () => { await served?.stop(); }); // `?.`: a throw in beforeAll must not be hidden by a TypeError here

describe('the served schema helper', () => {
  it('formats errors as production does: a variable-coercion failure is the concealed constant answer', async () => {
    // Depends on the real field `userAccessEndRecords(userRef: ID!)` (#9839): if it is renamed this fails at validation, not coercion, and loudly.
    const res = await served.run('query ($u: ID!) { userAccessEndRecords(userRef: $u) { id } }', {}, { u: { not: 'an id' } });
    expect(res.errors).toHaveLength(1);
    expect(JSON.stringify(res)).not.toContain('an id'); // the rejected value is in no field of the answer: data and errors both
    expect(res.errors![0]).toMatchObject({ message: 'Invalid GraphQL variable input.', extensions: { code: 'BAD_USER_INPUT', inputRefusal: 'VARIABLE_COERCION' } });
  });

  it('runs the operation a multi-operation document names, and refuses the document when none is named', async () => {
    const doc = 'query First { first: __typename } query Second { second: __typename }';
    expect((await served.run(doc, {}, undefined, 'First')).data).toEqual({ first: 'Query' });
    expect((await served.run(doc, {}, undefined, 'Second')).data).toEqual({ second: 'Query' });
    const none = await served.run(doc, {});
    expect(none.data ?? null).toBeNull();
    expect(none.errors).toHaveLength(1);
    const unknown = await served.run(doc, {}, undefined, 'Third');
    expect(unknown.data ?? null).toBeNull();
    expect(unknown.errors).toHaveLength(1);
  });

  it('serves the schema the deployment serves: a field of this server is in its Query type', async () => {
    const res = await served.run('{ __type(name: "Query") { fields { name } } }', {});
    expect(res.errors).toBeUndefined();
    const names = ((res.data as any).__type.fields as { name: string }[]).map(f => f.name);
    expect(names).toContain('userAccessEndRecords');
  });
});
