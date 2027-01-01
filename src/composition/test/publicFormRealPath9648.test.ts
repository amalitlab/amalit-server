/**
 * #9648 (follow-ups to #9619, PR 1): the address the public forms count is the one a real HTTP request resolves to, through
 * the assembled server's trust-proxy setting, its context and the resolver. Addresses here are in 198.19.0.0/24 and
 * 2001:db8:19::/48, outside the ranges the other public-form tests use.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from '../server.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';

let server: Server | undefined;
let url: string;

beforeEach(async () => {
  await cleanDb(db);
  await db.waitingListItem.deleteMany({});
  server = httpServer(await createServer());
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;
});
afterEach(async () => {
  if (server) await new Promise<void>((res, rej) => { server!.close(e => e ? rej(e) : res()); server!.closeAllConnections(); });
  server = undefined;
  vi.unstubAllEnvs();
});

/** One anonymous joinWaitingList over HTTP from the forwarded address `from`: the GraphQL answer. */
async function join(from: string, email: string): Promise<{ data?: { joinWaitingList?: boolean }; errors?: Array<{ extensions?: { code?: string } }> }> {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': from },
    body: JSON.stringify({ query: 'mutation($email: String!) { joinWaitingList(email: $email) }', variables: { email } }),
  });
  return r.json() as never;
}
const refused = (a: Awaited<ReturnType<typeof join>>) => a.errors?.[0]?.extensions?.code === 'RATE_LIMITED';

describe('the real path: HTTP request, trust-proxy address, limiter', () => {
  it('counts the address the request resolves to: two forwarded addresses each get their own count', async () => {
    vi.stubEnv('PUBLIC_FORM_WAITLIST_PER_ADDRESS', '2');
    const a = '198.19.0.10';
    expect(refused(await join(a, 'real-a1@example.test'))).toBe(false);
    expect(refused(await join(a, 'real-a2@example.test'))).toBe(false);
    expect(refused(await join(a, 'real-a3@example.test'))).toBe(true);
    expect(refused(await join('198.19.0.11', 'real-b1@example.test'))).toBe(false);
  });

  it('an address named in PUBLIC_FORM_SHARED_ADDRESSES gets the shared number through the same request path', async () => {
    vi.stubEnv('PUBLIC_FORM_SHARED_ADDRESSES', '198.19.0.20');
    vi.stubEnv('PUBLIC_FORM_WAITLIST_PER_ADDRESS', '1');
    vi.stubEnv('PUBLIC_FORM_SHARED_WAITLIST_PER_ADDRESS', '3');
    for (let i = 0; i < 3; i++) expect(refused(await join('198.19.0.20', `real-s${i}@example.test`))).toBe(false);
    expect(refused(await join('198.19.0.20', 'real-s3@example.test'))).toBe(true);
    expect(refused(await join('198.19.0.21', 'real-t0@example.test'))).toBe(false);
    expect(refused(await join('198.19.0.21', 'real-t1@example.test'))).toBe(true);
  });

  it('an IPv6 entry admits an address in the same /56 through the request path, and not one outside it', async () => {
    vi.stubEnv('PUBLIC_FORM_SHARED_ADDRESSES', '2001:db8:19:1::9');
    vi.stubEnv('PUBLIC_FORM_WAITLIST_PER_ADDRESS', '1');
    vi.stubEnv('PUBLIC_FORM_SHARED_WAITLIST_PER_ADDRESS', '3');
    for (let i = 0; i < 3; i++) expect(refused(await join('2001:db8:19:55::1', `v6-in${i}@example.test`))).toBe(false);
    expect(refused(await join('2001:db8:19:55::1', 'v6-in3@example.test'))).toBe(true);
    expect(refused(await join('2001:db8:19:100::1', 'v6-out0@example.test'))).toBe(false);
    expect(refused(await join('2001:db8:19:100::1', 'v6-out1@example.test'))).toBe(true);
  });
});
