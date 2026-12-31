/**
 * amalit-server#8931 (S7) — the two fields: who may call them, the page of servers, the hourly limit, the island.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';

const sent = vi.hoisted(() => vi.fn(async (_m: { to: string; subject: string; html: string }) => ({ data: { id: 'm1' }, error: null })));
vi.mock('resend', () => ({ Resend: class { emails = { send: sent }; } }));

import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { provisionEmailUser } from '../../../../auth/auth/userProvision.js';
import { setRegistryClientForTests } from '../../../lib/registryClient.js';
import { refreshDirectory } from '../../../lib/directoryCopy.js';
import { resetLinkRateForTests } from '../../../lib/linkRate.js';
import { fillFedSlots } from '../../../fill.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;
let userId: string;

type Fn = (...a: unknown[]) => Promise<any>;
const Q = resolvers.Query as unknown as Record<string, Fn>;
const M = resolvers.Mutation as unknown as Record<string, Fn>;
const T = resolvers as unknown as Record<string, Record<string, Fn>>;

const portalCtx = (ageMs: number, extra: Record<string, unknown> = {}): Context =>
  ({ workerCredential: null, db, userId, roles: ['READER'], portalHumanUserId: userId, login: { method: 'email', at: Date.now() - ageMs }, ...extra }) as unknown as Context;

beforeEach(async () => {
  await cleanDb(db);
  resetLinkRateForTests();
  process.env.RESEND_API_KEY = 'test-key';
  process.env.EMAIL_FROM = 'noreply@example.test';
  fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'a', url: 'https://a.example.test' });
  await fake.addServer({ id: 'b', url: 'https://b.example.test' });
  for (let i = 0; i < 25; i++) await fake.addServer({ id: `s${String(i).padStart(2, '0')}`, url: `https://s${i}.example.test` });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'a');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  setRegistryClientForTests(null);
  globalThis.fetch = fake.fetch;
  fillFedSlots();
  const u = await provisionEmailUser(db, 'pat@example.test');
  userId = u.id;
  await db.user.update({ where: { id: userId }, data: { emailCodeVerifiedAt: new Date() } });
  await refreshDirectory(db);
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
});

describe('accountLinkOptions', () => {
  it('answers the person about themselves, with a page of servers (20 by default, a cap, hasMore)', async () => {
    const options = await Q.accountLinkOptions!(null, {}, portalCtx(60 * 60_000));
    expect(options).toMatchObject({ available: true });
    expect(T.AccountLinkOptions!.proofs!(options)).toEqual(['EMAIL']);
    const page = await T.AccountLinkOptions!.servers!(options, {});
    expect(page.items).toHaveLength(20);
    expect(page).toMatchObject({ total: 26, hasMore: true });
    expect(await T.AccountLinkOptions!.servers!(options, { limit: 20, offset: 20 })).toMatchObject({ total: 26, hasMore: false });
    expect((await T.AccountLinkOptions!.servers!(options, { limit: 1000 })).items).toHaveLength(26);
  });

  it('refuses a caller with no user, and an impersonation', async () => {
    await expect(Q.accountLinkOptions!(null, {}, { db, roles: [] } as unknown as Context)).rejects.toMatchObject({ extensions: { code: 'UNAUTHENTICATED' } });
    await expect(Q.accountLinkOptions!(null, {}, portalCtx(0, { impersonation: { by: 'x' } }))).rejects.toMatchObject({ extensions: { code: 'UNAUTHENTICATED' } });
  });

  it('says ISLAND on an island, and the mutation refuses, with no outbound call', async () => {
    vi.stubEnv('REGISTRY_URL', '');
    vi.stubEnv('REGISTRY_SERVER_ID', '');
    vi.stubEnv('REGISTRY_SERVER_KEYRING', '');
    const before = fake.calls().length;
    expect(await Q.accountLinkOptions!(null, {}, portalCtx(0))).toMatchObject({ available: false, reason: 'ISLAND', proofs: [] });
    await expect(M.issueAccountLink!(null, { targetServer: 'b', proof: 'EMAIL' }, portalCtx(0))).rejects.toMatchObject({ extensions: { code: 'ISLAND' } });
    expect(fake.calls().length).toBe(before);
  });
});

describe('issueAccountLink', () => {
  const issue = (ctx: Context) => M.issueAccountLink!(null, { targetServer: 'b', proof: 'EMAIL' }, ctx);

  it('issues to a 9-minute-old sign-in, and refuses an 11-minute-old one with FRESH_SIGN_IN_REQUIRED', async () => {
    expect((await issue(portalCtx(9 * 60_000))).url).toMatch(/^https:\/\/b\.example\.test\/auth\/link#/);
    await expect(issue(portalCtx(11 * 60_000))).rejects.toMatchObject({ extensions: { code: 'FRESH_SIGN_IN_REQUIRED' } });
  });

  it('refuses an API key, an App key and a session', async () => {
    for (const extra of [{ apiKeyId: 'k1' }, { appId: 'app1' }, { sessionId: 's1' }]) {
      await expect(issue(portalCtx(0, extra))).rejects.toMatchObject({ extensions: { code: 'FRESH_SIGN_IN_REQUIRED' } });
    }
  });

  it('refuses the 11th link in an hour, and a refused call does not use a slot', async () => {
    for (let i = 0; i < 3; i++) await expect(M.issueAccountLink!(null, { targetServer: 'nope', proof: 'EMAIL' }, portalCtx(0))).rejects.toMatchObject({ extensions: { code: 'LINK_TARGET_UNKNOWN' } });
    for (let i = 0; i < 10; i++) await issue(portalCtx(0));
    await expect(issue(portalCtx(0))).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED' } });
  });

  it('gives the slot back when the link is not issued (a stale copy, a refused target): ten refusals leave the eleventh call free', async () => {
    await db.$executeRaw`UPDATE registry_state SET directory_fetched_at = clock_timestamp() AT TIME ZONE 'UTC' - make_interval(mins => 61)`;
    for (let i = 0; i < 12; i++) await expect(issue(portalCtx(0))).rejects.toMatchObject({ extensions: { code: 'COPIES_STALE' } });
    await refreshDirectory(db);
    expect((await issue(portalCtx(0))).url).toMatch(/^https:\/\/b\.example\.test\/auth\/link#/);
  });

  it('refuses a proof the account was not offered', async () => {
    await expect(M.issueAccountLink!(null, { targetServer: 'b', proof: 'GITHUB' }, portalCtx(0))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  });
});

describe('issueAccountLink over the HTTP layer', () => {
  it('answers Cache-Control: no-store, and the link appears in no log line', async () => {
    const { ApolloServer, HeaderMap } = await import('@apollo/server');
    const headers = new HeaderMap();
    headers.set('content-type', 'application/json');
    const { typeDefs } = await import('../../../../../composition/api/graphql/schema/typeDefs.js');
    const { redirectLogOutput } = await import('../../../../../shared/lib/log/index.js');
    const apollo = new ApolloServer({ typeDefs, resolvers: resolvers as never });
    await apollo.start();
    const lines: string[] = [];
    const restore = redirectLogOutput((l) => lines.push(l), 'debug');
    try {
      const res = await apollo.executeHTTPGraphQLRequest({
        httpGraphQLRequest: { method: 'POST', headers, search: '', body: { query: 'mutation { issueAccountLink(targetServer: "b", proof: EMAIL) { url expiresAt } }' } },
        context: async () => portalCtx(0),
      });
      expect(res.headers.get('cache-control')).toBe('no-store');
      const body = JSON.parse((res.body as { kind: 'complete'; string: string }).string);
      const url: string = body.data.issueAccountLink.url;
      expect(url).toMatch(/^https:\/\/b\.example\.test\/auth\/link#/);
      expect(lines.join('\n')).not.toContain(url.split('#')[1]);
    } finally {
      restore();
      await apollo.stop();
    }
  });
});
