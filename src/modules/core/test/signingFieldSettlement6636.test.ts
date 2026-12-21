/**
 * #6636: an unexpected error that escapes the filler while the signing fields' use row is settled leaves one bounded
 * diagnostic (a fixed operation name and an error class, nothing from the error itself); the deliberate parked failure
 * stays silent. The client's answer is the same either way.
 */
import { ApolloServer } from '@apollo/server';
import { GraphQLError } from 'graphql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../../generated/prisma/index.js';
import { requestHostKeyUseStorage } from '../../../shared/lib/requestHostKeyUse.js';
import { coreNeeds } from '../needs.js';
import type { Context } from '../api/graphql/schema/resolvers.helpers.js';
import { settleSigningFieldUse, signingFieldReadCall } from '../api/graphql/schema/signingKeyUse5815.js';
import { signingFieldUsePlugin } from '../api/graphql/signingFieldUsePlugin.js';

const SECRET = 'secret-6636';
const MESSAGE = '[signing-field-use] settlement failed:';
const keyCtx = () => ({ db: {}, appKeyId: 'k1', appId: 'a1', roles: [] }) as unknown as Context;

/** One HTTP request's store, as `server.ts` opens it: a field parks its use only inside an operation that settles it (#7045). */
const inRequest = <T>(fn: () => Promise<T>, settles = true) => requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [], settles }, fn);

let restore: () => void;
let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  restore = coreNeeds.clearForTests();
  logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { restore(); logged.mockRestore(); });

/** A filler that runs the call and then fails with `thrown`, as a broken record write would. */
const fillerThrows = (thrown: unknown) => coreNeeds.provide('recordedCall', 'broken', async (_db, _key, _use, call) => {
  await call().catch(() => undefined);
  throw thrown;
});
/** A filler that behaves: it answers, or rethrows the call's own error. */
const fillerPasses = () => coreNeeds.provide('recordedCall', 'passes', (_db, _key, _use, call) => call());

async function settleAfterField(field: () => Promise<unknown> = async () => 'x') {
  const ctx = keyCtx();
  await inRequest(async () => {
    await signingFieldReadCall(ctx, field).catch(() => undefined);
    await settleSigningFieldUse(ctx);
  });
}

describe('#6636 the diagnostic for an unexpected settlement error', () => {
  const nasty = Object.assign(new TypeError(SECRET), { code: SECRET, name: SECRET });
  const cases: Array<[string, unknown, string]> = [
    ['a plain Error', new Error(SECRET), 'Error'],
    ['a TypeError with a tampered name', nasty, 'TypeError'],
    ['a Prisma known error', new Prisma.PrismaClientKnownRequestError(SECRET, { code: 'P2003', clientVersion: 'x' }), 'PrismaClientKnownRequestError'],
    ['an error subclass of its own', new (class SecretError6636 extends Error {})(SECRET), 'Error'],
    ['a thrown string', SECRET, 'NonError'],
    ['a thrown object', { message: SECRET }, 'NonError'],
    ['a thrown undefined', undefined, 'NonError'],
    ['a revoked Proxy (instanceof itself throws on it)', (() => { const r = Proxy.revocable({}, {}); r.revoke(); return r.proxy; })(), 'NonError'],
  ];
  for (const [name, thrown, errorClass] of cases) {
    it(`${name}: one line, the operation and ${errorClass}, nothing else`, async () => {
      fillerThrows(thrown);
      await expect(settleAfterField()).resolves.toBeUndefined();
      expect(logged.mock.calls).toEqual([[MESSAGE, errorClass]]);
    });
  }

  it('a filler that throws before answering a promise is logged the same way', async () => {
    coreNeeds.provide('recordedCall', 'sync', () => { throw new RangeError(SECRET); });
    await expect(settleAfterField()).resolves.toBeUndefined();
    expect(logged.mock.calls).toEqual([[MESSAGE, 'RangeError']]);
  });

  it('an unexpected error beside a parked failure is still logged', async () => {
    fillerThrows(new Error(SECRET));
    await settleAfterField(async () => { throw new GraphQLError('refused', { extensions: { code: 'FORBIDDEN' } }); });
    expect(logged.mock.calls).toEqual([[MESSAGE, 'Error']]);
  });

  it('the deliberate parked failure is handed to the filler and stays silent', async () => {
    const parked = new GraphQLError('refused', { extensions: { code: 'FORBIDDEN' } });
    const seen: unknown[] = [];
    coreNeeds.provide('recordedCall', 'passes', (_db, _key, _use, call) => call().catch((e) => { seen.push(e); throw e; }) as never);
    await settleAfterField(async () => { throw parked; });
    expect(seen).toEqual([parked]);
    expect(logged).not.toHaveBeenCalled();
  });

  it('an admitted settlement is silent, and the filler did run', async () => {
    const filler = vi.fn((_db: unknown, _key: unknown, _use: unknown, call: () => Promise<unknown>) => call());
    coreNeeds.provide('recordedCall', 'passes', filler as never);
    await settleAfterField();
    expect(filler).toHaveBeenCalledTimes(1);
    expect(logged).not.toHaveBeenCalled();
  });

  it("the client's answer is unchanged when settlement fails", async () => {
    fillerThrows(new Error(SECRET));
    const server = new ApolloServer<Context>({
      typeDefs: 'type Query { field: String refused: String }',
      resolvers: { Query: {
        field: (_: unknown, __: unknown, ctx: Context) => signingFieldReadCall(ctx, async () => 'x'),
        refused: (_: unknown, __: unknown, ctx: Context) => signingFieldReadCall(ctx, async () => { throw new GraphQLError('refused', { extensions: { code: 'FORBIDDEN' } }); }),
      } },
      plugins: [signingFieldUsePlugin],
    });
    try {
      const ok = await inRequest(() => server.executeOperation({ query: '{ field }' }, { contextValue: keyCtx() }), false);
      expect(ok.body).toMatchObject({ kind: 'single', singleResult: { data: { field: 'x' } } });
      expect((ok.body as { singleResult: { errors?: unknown } }).singleResult.errors).toBeUndefined();
      expect(logged.mock.calls).toEqual([[MESSAGE, 'Error']]);
      logged.mockClear();
      const refused = await inRequest(() => server.executeOperation({ query: '{ refused }' }, { contextValue: keyCtx() }), false);
      const single = (refused.body as { singleResult: { data?: unknown; errors?: Array<{ message: string; extensions?: { code?: string } }> } }).singleResult;
      expect(single.data).toEqual({ refused: null });
      expect(single.errors?.map((e) => [e.message, e.extensions?.code])).toEqual([['refused', 'FORBIDDEN']]);
      expect(logged.mock.calls).toEqual([[MESSAGE, 'Error']]);
    } finally { await server.stop(); }
  });
});
