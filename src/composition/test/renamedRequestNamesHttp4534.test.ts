/**
 * #4534 step 3, over real HTTP against the assembled server: a client or browser that sends only the former header and
 * cookie names is served as before, and a request that carries both is judged by the current one alone.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { configureSignInProviders } from '../../modules/auth/test/signInProviderEnv.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let server: Server;
let base: string;
const clientId = `dcr_${'4'.repeat(32)}`;
const REDIRECT = 'https://client4534.example.com/callback';
const QUERY = {
  response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: 'a'.repeat(43),
  code_challenge_method: 'S256', resource: 'https://api.example.test/other', scope: 'mcp', state: 'state-4534',
};

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });
beforeEach(async () => {
  await cleanDb(db);
  await db.oAuthClient.create({ data: { clientId, clientName: 'Client 4534', redirectUris: [REDIRECT] } });
  configureSignInProviders(['github']);
});
afterEach(() => { vi.unstubAllEnvs(); });

const mkUser = async (handle: string) =>
  (await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.com`, roles: ['READER'] } })).id;
const tokenOf = (userId: string) => signJwt({ sub: userId, roles: [] });
const bearerOf = async (userId: string) =>
  `Bearer ${(await mintUserApiKey(db, { userId, label: 'test', createdBy: userId, issuedVia: 'test' })).rawKey}`;

describe('cookies: the OAuth consent page (#4534)', () => {
  const consent = async (cookie: string) => {
    const res = await fetch(`${base}/oauth/authorize?${new URLSearchParams(QUERY)}`, { redirect: 'manual', headers: { cookie } });
    return { res, html: await res.text() };
  };
  const hidden = (html: string, name: string) => html.match(new RegExp(`name="${name}"\\s+value="([^"]+)"`))![1]!;
  const post = (path: string, fields: Record<string, string>, cookie: string) => fetch(`${base}${path}`, {
    method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams(fields).toString(),
  });
  const csrfSet = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith('_amalit_csrf='))!.split(';')[0]!.split('=')[1]!;

  it('a browser signed in with hadron_token only is still signed in, and approves with the CSRF cookie of either name', async () => {
    const alice = await mkUser('alice-4534');
    const token = `hadron_token=${await tokenOf(alice)}`;
    for (const csrfName of ['_hadron_csrf', '_amalit_csrf']) {
      const page = await consent(token);
      expect(page.res.status).toBe(200);
      expect(page.html).toContain('Signed in as <strong>@alice-4534');
      const fields = { ...QUERY, _csrf: hidden(page.html, '_csrf'), grant_proof: hidden(page.html, 'grant_proof'), decision: 'approve' };
      const approved = await post('/oauth/authorize', fields, `${token}; ${csrfName}=${csrfSet(page.res)}`);
      expect(approved.status, csrfName).toBe(302);
      expect(approved.headers.get('location'), csrfName).toMatch(/[?&]code=/);
    }
    expect((await db.authCode.findMany()).map((c) => c.userId)).toEqual([alice, alice]);
  });

  it('a second tab reuses the CSRF value of a page opened before the rename, and the former cookie is expired', async () => {
    const token = `hadron_token=${await tokenOf(await mkUser('tabs-4534'))}`;
    const first = csrfSet((await consent(token)).res);
    const again = (await consent(`${token}; _hadron_csrf=${first}`)).res;
    expect(csrfSet(again)).toBe(first);
    expect(again.headers.getSetCookie().find((c) => c.startsWith('_hadron_csrf='))).toMatch(/^_hadron_csrf=; Path=\/; Expires=Thu, 01 Jan 1970/);
  });

  it('when both are sent, amalit_token decides: another account, an empty value or a bad one never falls back', async () => {
    const [old, current] = [await tokenOf(await mkUser('old-4534')), await tokenOf(await mkUser('current-4534'))];
    for (const cookie of [`hadron_token=${old}; amalit_token=${current}`, `amalit_token=${current}; hadron_token=${old}`]) {
      const page = await consent(cookie);
      expect(page.html).toContain('Signed in as <strong>@current-4534');
      expect(page.html).not.toContain('old-4534');
    }
    for (const bad of ['', 'not-a-jwt']) {
      const { res } = await consent(`hadron_token=${old}; amalit_token=${bad}`);
      expect(res.status, bad).toBe(302);
      expect(res.headers.get('location'), bad).toMatch(/^\/auth\/github\?return_to=/);
    }
  });

  it('a former CSRF cookie does not rescue a wrong current one', async () => {
    const token = `amalit_token=${await tokenOf(await mkUser('csrf-4534'))}`;
    const page = await consent(token);
    const fields = { ...QUERY, _csrf: hidden(page.html, '_csrf'), grant_proof: hidden(page.html, 'grant_proof'), decision: 'approve' };
    const good = csrfSet(page.res);
    for (const bad of ['', 'x.y']) {
      expect((await post('/oauth/authorize', fields, `${token}; _amalit_csrf=${bad}; _hadron_csrf=${good}`)).status, bad).toBe(403);
    }
    expect(await db.authCode.count()).toBe(0);
  });

  it.each([['test', false], ['production', true]])('switching account expires both names with the same flags (%s)', async (env, secure) => {
    const token = `hadron_token=${await tokenOf(await mkUser('switch-4534'))}`;
    const page = await consent(token);
    vi.stubEnv('NODE_ENV', env);
    const res = await post('/oauth/authorize/switch', { ...QUERY, _csrf: hidden(page.html, '_csrf') }, `${token}; _hadron_csrf=${csrfSet(page.res)}`);
    expect(res.status).toBe(200);
    const gone = `=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly;${secure ? ' Secure;' : ''} SameSite=Lax`;
    expect(res.headers.getSetCookie()).toEqual([`amalit_token${gone}`, `hadron_token${gone}`]);
  });
});

describe('headers: /graphql (#4534)', () => {
  const ask = async (headers: Record<string, string>) => {
    const res = await fetch(`${base}/graphql`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ query: '{ __typename }' }),
    });
    const body = await res.json() as { data?: { __typename?: string }; errors?: Array<{ extensions?: { code?: string } }> };
    return body.errors?.[0]?.extensions?.code ?? body.data?.__typename;
  };

  it('memory keys: either name is read, and the current one decides', async () => {
    const authorization = await bearerOf(await mkUser('keys-4534'));
    for (const name of ['x-amalit-memory-keys', 'x-hadron-memory-keys']) {
      expect(await ask({ authorization, [name]: 'not json' }), name).toBe('BAD_UNLOCK_INPUT');
      expect(await ask({ authorization, [name]: '[]' }), name).toBe('Query');
      expect(await ask({ [name]: '[]' }), name).toBe('UNAUTHENTICATED');
    }
    expect(await ask({ authorization, 'x-amalit-memory-keys': '[]', 'x-hadron-memory-keys': 'not json' })).toBe('Query');
    expect(await ask({ authorization, 'x-amalit-memory-keys': 'not json', 'x-hadron-memory-keys': '[]' })).toBe('BAD_UNLOCK_INPUT');
  });

  it('operation key: either name is read, so neither passes without an App', async () => {
    const authorization = await bearerOf(await mkUser('op-4534'));
    const key = Buffer.alloc(32, 7).toString('base64');
    for (const name of ['x-amalit-operation-key', 'x-hadron-operation-key']) {
      expect(await ask({ [name]: key }), name).toBe('UNAUTHENTICATED');
      expect(await ask({ authorization, [name]: key }), name).toBe('FORBIDDEN');
    }
  });
});
