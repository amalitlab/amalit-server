/**
 * #6293 — which requests get the membership memo: a GraphQL query, on the real server; never a mutation.
 */
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServerOnCleanDb } from './startServerFixture.js';
import { requestReadCachesPlugin } from '../api/graphql/requestReadCachesPlugin.js';

async function cacheAfter(operation: 'query' | 'mutation' | 'subscription') {
  const contextValue = {} as { membershipReadsCache?: unknown };
  const listener = await requestReadCachesPlugin.requestDidStart!({} as never);
  await (listener as { executionDidStart: (r: unknown) => Promise<unknown> })
    .executionDidStart({ operation: { operation }, contextValue });
  return contextValue.membershipReadsCache;
}

let server: Server | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => (e ? reject(e) : resolve())));
  server = undefined;
});

describe('#6293 request read caches', () => {
  it('gives a query a memo and a mutation none, so a write is read back from the database', async () => {
    expect(await cacheAfter('query')).toBeInstanceOf(Map);
    expect(await cacheAfter('mutation')).toBeUndefined();
    expect(await cacheAfter('subscription')).toBeUndefined();
  });

  it('each request gets its own memo', async () => {
    expect(await cacheAfter('query')).not.toBe(await cacheAfter('query'));
  });

  it('the real server mounts the plugin on /graphql', async () => {
    const spy = vi.spyOn(requestReadCachesPlugin, 'requestDidStart');
    server = httpServer(await createServerOnCleanDb());
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'apollo-require-preflight': 'true' },
      body: JSON.stringify({ query: '{ __typename }' }),
    });
    expect(spy).toHaveBeenCalled();
  });
});
