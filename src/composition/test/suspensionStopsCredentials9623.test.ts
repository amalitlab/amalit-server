/**
 * amalit-server#9623 (QAQS = a, Holger 2026-12-30; hrn:node:hadronmemory.com:specs:cor:urn:010:06) — on a server whose
 * policy is `block`, a registry suspension stops every credential of the person here: their sign-in session, their API keys
 * (one an OAuth client got too), a worker session credential they hold, the key of an App they own, and an admin's
 * impersonation. Each is refused with HTTP 403 `ACCOUNT_SUSPENDED` on `/graphql`, `/mcp` and an HTTP route, from the
 * next request on, an open MCP connection included; nothing is ended or revoked, so the same credential works again
 * when the suspension is lifted. The real app over HTTP; the suspension and its lift arrive as in service, through
 * `applyChanges` (the path the push and the pull both end in) or the push route itself.
 *
 * amalit-server#9738 (Suspend on this server): the same doors refuse a person this server's administrator suspended. Each
 * door's block runs once per mark: `registry` (the feed's change) and `local` (the column `users.local_suspended_at`, which
 * the act `setUserSuspendedHere` sets; set here directly, since the act has its own tests in suspendUserHere9738).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';

const { db } = await import('../../shared/integrations/db/client.js');
const { generateId } = await import('../../shared/lib/id.js');
const { signJwt } = await import('../../modules/auth/auth/jwt.js');
const { APP_KEY_PREFIX, USER_API_KEY_PREFIX, hashAppKey, hashUserApiKey } = await import('../../modules/auth/middleware/auth.js');
const { applyChanges } = await import('../../modules/fed/lib/applyChange.js');
const { refreshDirectory } = await import('../../modules/fed/lib/directoryCopy.js');
const { identityOf, joinFake, leaveFake, setCursor } = await import('../../modules/fed/test/registryFixture.js');
const { recordCredentialSwitchOn, resetCredentialSwitchOnMemo } = await import('../../modules/platform/lib/workerSessionCredential.js');
const { WORKER_SIGNATURE_DEFAULTS } = await import('../../modules/platform/lib/workerSignature.js');
const { serveAgentBootPrompt } = await import('../../modules/platform/test/servedBootPrompt.js');
const { resolvers } = await import('../api/graphql/schema/resolvers.js');
const { closeServerIfStarted, createServerOnCleanDb } = await import('./startServerFixture.js');
const { openConsent } = await import('../../modules/auth/test/oauthConsentFixture.js');

let server: Server;
let base: string;
let fake: Awaited<ReturnType<typeof joinFake>>;

const SUE = identityOf(0x9623);
const ADMIN = identityOf(0x9624);
const OLGA = identityOf(0x9625);
const SUSPENDED = 'ACCOUNT_SUSPENDED';

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); vi.unstubAllEnvs(); });

// ── the world ─────────────────────────────────────────────────────────────────────────────────────────────────────

interface World {
  sue: { id: string }; admin: { id: string }; olga: { id: string }; tom: { id: string };
  orgId: string;
  /** Sue's credentials. */
  jwt: string; endedJwt: string; userKey: string; oauthKey: string; revokedKey: string; wsc: string; personAppKey: string;
  /** Made by Sue, of the organization's App: keeps working. */
  orgAppKey: string;
  /** The admin acting as Tom (the admin is the one suspended), and a second admin acting as Sue (Sue is suspended). */
  impByAdmin: string; impOfSue: string;
  olgaKey: string;
}
let w: World;

const mkUser = (identityId: string | null, handle: string, roles: Array<'READER' | 'ADMIN'> = ['READER']) =>
  db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles, ...(identityId ? { identityId } : {}) } });

async function userKey(userId: string, over: Record<string, unknown> = {}): Promise<string> {
  const raw = USER_API_KEY_PREFIX + randomBytes(32).toString('hex');
  await db.userApiKey.create({ data: { userId, keyHash: hashUserApiKey(raw), keyPreview: raw.slice(-4), oauthScopes: [], ...over } });
  return raw;
}
async function appKey(appId: string, createdBy: string): Promise<string> {
  const raw = APP_KEY_PREFIX + randomBytes(32).toString('hex');
  await db.appKey.create({ data: { appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), createdBy } });
  return raw;
}
const signInOf = async (userId: string, endedAt: Date | null = null) =>
  (await db.signIn.create({ data: { userId, method: 'email', expiresAt: new Date(Date.now() + 3_600_000), endedAt, endReason: endedAt ? 'ended' : null } })).id;

async function seed(): Promise<World> {
  const sue = await mkUser(SUE, `sue-${generateId()}`);
  const admin = await mkUser(ADMIN, `adm-${generateId()}`, ['ADMIN']);
  const admin2 = await mkUser(null, `adm2-${generateId()}`, ['ADMIN']);
  const olga = await mkUser(OLGA, `olga-${generateId()}`);
  const tom = await mkUser(null, `tom-${generateId()}`);
  const orgId = (await db.organization.create({ data: { id: generateId(), name: 'org9623', urn: `org9623-${generateId()}` } })).id;
  for (const u of [sue, tom, admin, admin2]) {
    await db.orgMember.create({ data: { organizationId: orgId, userId: u.id, role: u === sue || u === tom ? 'CONTRIBUTOR' : 'ADMIN' } });
  }

  const sid = await signInOf(sue.id);
  const jwt = await signJwt({ sub: sue.id, roles: ['READER'], sid, email: `${sue.id}@example.test` });
  const endedJwt = await signJwt({ sub: sue.id, roles: ['READER'], sid: await signInOf(sue.id, new Date()), email: 'x@example.test' });
  const keySignIn = await signInOf(sue.id);
  const userKeyRaw = await userKey(sue.id, { originSignInId: keySignIn });
  const oauthKey = await userKey(sue.id, { issuedVia: 'oauth:client-9623', oauthScopes: ['mcp', 'account'] });
  const revokedKey = await userKey(sue.id, { revokedAt: new Date() });

  // The organization's team App: Sue holds a worker of it, and made one of its keys.
  const teamAppId = (await db.app.create({ data: { organizationId: orgId, name: 'Team', urn: `org9623.example:team-${generateId()}` } })).id;
  const agent = await db.agent.create({ data: { organizationId: orgId, name: 'Engineer', urn: `hrn:agent:test:eng-${generateId()}` } });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  await db.appAgent.create({ data: { appId: teamAppId, agentId: agent.id } });
  const workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: teamAppId, agentId: agent.id, name: 'Iris', slug: 'iris' } })).id;
  const apiKeyId = (await db.userApiKey.findFirstOrThrow({ where: { keyHash: hashUserApiKey(userKeyRaw) } })).id;
  const session = await (resolvers.Mutation as any).startSession(
    {}, { input: { id: generateId(), workerRef: workerId, appRef: teamAppId } },
    { db, userId: sue.id, roles: ['READER'], apiKeyId, signInId: keySignIn, workerCredential: null },
  );
  const wsc = (resolvers as any).Session.credential(session) as string;
  expect(wsc).toMatch(/^hdr_wsc_/);
  const orgAppKey = await appKey(teamAppId, sue.id);

  // An App Sue owns herself.
  const personAppId = (await db.app.create({ data: { ownerUserId: sue.id, name: 'Mine', urn: `${sue.id}:mine-${generateId()}` } })).id;
  const personAppKey = await appKey(personAppId, sue.id);

  const imp = async (adminId: string, targetId: string) => {
    const s = await db.impersonationSession.create({
      data: { adminUserId: adminId, targetUserId: targetId, organizationId: orgId, expiresAt: new Date(Date.now() + 3_600_000) },
    });
    return signJwt({ sub: targetId, roles: [], imp: { sid: s.id, act: adminId, org: orgId } });
  };

  return {
    sue, admin, olga, tom, orgId,
    jwt, endedJwt, userKey: userKeyRaw, oauthKey, revokedKey, wsc, personAppKey, orgAppKey,
    impByAdmin: await imp(admin.id, tom.id), impOfSue: await imp(admin2.id, sue.id),
    olgaKey: await userKey(olga.id),
  };
}

beforeEach(async () => {
  mark = 'registry';
  fake = await joinFake(); // empties the database first
  vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'block');
  vi.stubEnv('WORKER_SESSION_CREDENTIAL_ENABLED', 'true');
  resetCredentialSwitchOnMemo();
  await recordCredentialSwitchOn(db);
  w = await seed();
});
afterEach(() => { leaveFake(); });

/** #9738: which suspension the door blocks apply; `registry` unless a block runs per mark. */
type Mark = 'registry' | 'local';
const MARKS: Mark[] = ['registry', 'local'];
let mark: Mark = 'registry';
/** The blocks name a person by their registry identity; the local mark is on the account that identity has here. */
const setLocal = async (identityId: string, at: Date | null) => {
  const { count } = await db.user.updateMany({ where: { identityId }, data: { localSuspendedAt: at } });
  expect(count).toBe(1);
};
const suspend = (id: string) => (mark === 'local' ? setLocal(id, new Date()) : applyChanges(db, [{ seq: 1, id, change: 'suspended' }]));
const lift = (id: string) => (mark === 'local' ? setLocal(id, null) : applyChanges(db, [{ seq: 2, id, change: 'lifted' }]));

// ── the three surfaces ────────────────────────────────────────────────────────────────────────────────────────────

interface Answer { status: number; body: string; code: string | undefined }
async function answer(res: Response): Promise<Answer> {
  const body = await res.text();
  let code: string | undefined;
  try {
    const json = JSON.parse(body) as { code?: string; errors?: Array<{ extensions?: { code?: string } }> };
    code = json.code ?? json.errors?.[0]?.extensions?.code;
  } catch { code = undefined; }
  return { status: res.status, body, code };
}

const gql = async (bearer: string) => answer(await fetch(`${base}/graphql`, {
  method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
  body: JSON.stringify({ query: '{ authenticationStatus }' }),
}));
/** The HTTP route: the schema-discovery GET, which resolves the credential as `/graphql` does. */
const http = async (bearer: string) => answer(await fetch(`${base}/graphql/schema`, { headers: { authorization: `Bearer ${bearer}` } }));

let rpc = 1;
const mcpRaw = (bearer: string, body: unknown, sessionId?: string) => fetch(`${base}/mcp`, {
  method: 'POST',
  headers: {
    authorization: `Bearer ${bearer}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json',
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
  },
  body: JSON.stringify(body),
});
const initialize = () => ({ jsonrpc: '2.0', id: rpc++, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't9623', version: '1' } } });
const toolsList = () => ({ jsonrpc: '2.0', id: rpc++, method: 'tools/list', params: {} });
/** A new MCP connection. */
const mcpOpen = async (bearer: string) => answer(await mcpRaw(bearer, initialize()));
/** A request on the sessionless serving path (MCP_SERVING_MODE=sessionless, read per request; the memory-only server's too). */
async function mcpSessionless(bearer: string): Promise<Answer> {
  vi.stubEnv('MCP_SERVING_MODE', 'sessionless');
  try { return await answer(await mcpRaw(bearer, toolsList())); } finally { vi.stubEnv('MCP_SERVING_MODE', ''); }
}

/** What `authenticationStatus` answered, or the error code when the request was refused before it ran. */
const status = (a: Answer): string | undefined => {
  try { return (JSON.parse(a.body) as { data?: { authenticationStatus?: string } }).data?.authenticationStatus ?? a.code; } catch { return a.code; }
};
const AUTHENTICATED = 'AUTHENTICATED';

function expectSuspended(a: Answer, where: string): void {
  expect({ where, status: a.status, code: a.code }).toEqual({ where, status: 403, code: SUSPENDED });
}

// ── 1. every row of the table, on every surface, and back after the lift ─────────────────────────────────────────

/** Each row: the credential, and whose suspension counts. */
const ROWS: Array<[string, () => string, () => string]> = [
  ['a sign-in session (the bearer JWT)', () => w.jwt, () => SUE],
  ['an API key', () => w.userKey, () => SUE],
  ['an API key a connected client got through OAuth', () => w.oauthKey, () => SUE],
  ["a worker session's credential (its holder's suspension)", () => w.wsc, () => SUE],
  ['the key of an App a person owns (the owner\'s suspension)', () => w.personAppKey, () => SUE],
  ["an admin acting as someone else (the admin's suspension)", () => w.impByAdmin, () => ADMIN],
];

describe.each(MARKS)('#9623 (%s mark): each credential of a suspended person is refused on /graphql, /mcp and an HTTP route, and works again after the lift', (m) => {
  beforeEach(() => { mark = m; });
  it.each(ROWS)('%s', async (_name, cred, whose) => {
    const isImp = cred() === w.impByAdmin;
    // Before: it works (an impersonation token is not accepted on /mcp at all, whoever is suspended).
    expect(status(await gql(cred()))).toBe(AUTHENTICATED);
    expect((await http(cred())).status).toBe(200);
    const mcpBefore = await mcpOpen(cred());
    expect(mcpBefore.status).toBe(isImp ? 401 : 200);

    await suspend(whose());
    expectSuspended(await gql(cred()), '/graphql');
    expectSuspended(await http(cred()), 'GET /graphql/schema');
    expectSuspended(await mcpOpen(cred()), '/mcp initialize');
    expectSuspended(await mcpSessionless(cred()), '/mcp sessionless');

    await lift(whose());
    expect(status(await gql(cred()))).toBe(AUTHENTICATED);
    expect((await http(cred())).status).toBe(200);
    expect((await mcpOpen(cred())).status).toBe(mcpBefore.status);
    expect((await mcpSessionless(cred())).status).toBe(mcpBefore.status);
  });

  it('the refusal tells the person why, never answers as signed out', async () => {
    await suspend(SUE);
    const a = await gql(w.userKey);
    expect(a.status).toBe(403);
    expect(JSON.parse(a.body).errors[0]).toMatchObject({ message: 'This account is suspended.', extensions: { code: SUSPENDED } });
    expect(a.body).not.toContain('ANONYMOUS');
    expect(JSON.parse((await mcpOpen(w.userKey)).body)).toEqual({ error: 'This account is suspended.', code: SUSPENDED });
  });
});

// ── 2. from the next request on, an open MCP connection too ──────────────────────────────────────────────────────

describe.each(MARKS)('#9623 (%s mark): an MCP connection that is open when the suspension arrives', (m) => {
  beforeEach(() => { mark = m; });
  it.each([['an API key', () => w.userKey], ["a worker session's credential", () => w.wsc], ["a person-owned App's key", () => w.personAppKey]] as const)(
    '%s: its next request is refused, and the same connection is served again after the lift', async (_n, cred) => {
      const opened = await mcpRaw(cred(), initialize());
      expect(opened.status).toBe(200);
      const sessionId = opened.headers.get('mcp-session-id')!;
      await (await mcpRaw(cred(), { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId)).text();
      expect((await mcpRaw(cred(), toolsList(), sessionId)).status).toBe(200);

      await suspend(SUE);
      expectSuspended(await answer(await mcpRaw(cred(), toolsList(), sessionId)), 'open connection');

      await lift(SUE);
      expect((await mcpRaw(cred(), toolsList(), sessionId)).status).toBe(200);
    });
});

// ── 3. what keeps working ────────────────────────────────────────────────────────────────────────────────────────

describe('#9623: what a suspension of Sue leaves working', () => {
  it("the key of the organization's App, though Sue made it; other people's keys; an admin acting as Sue", async () => {
    await suspend(SUE);
    for (const [name, cred] of [['org App key made by Sue', w.orgAppKey], ["Olga's key", w.olgaKey], ['an admin acting as Sue', w.impOfSue]] as const) {
      expect({ name, got: status(await gql(cred)) }).toEqual({ name, got: AUTHENTICATED });
    }
    expect((await mcpOpen(w.orgAppKey)).status).toBe(200);
    expect((await http(w.orgAppKey)).status).toBe(200);
  });

  it('with the policy `ignore`, every credential of a flagged person works as before', async () => {
    await suspend(SUE);
    vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'ignore');
    for (const [name, cred] of ROWS.filter(([, , whose]) => whose() === SUE)) {
      expect({ name, got: status(await gql(cred())) }).toEqual({ name, got: AUTHENTICATED });
    }
    expect((await mcpOpen(w.userKey)).status).toBe(200);
    expect((await http(w.wsc)).status).toBe(200);
  });

  it('on a server without the registry (an island), a flagged row stops nothing', async () => {
    await suspend(SUE);
    leaveFake();
    vi.stubEnv('WORKER_SESSION_CREDENTIAL_ENABLED', 'true');
    for (const [name, cred] of ROWS.filter(([, , whose]) => whose() === SUE)) {
      expect({ name, got: status(await gql(cred())) }).toEqual({ name, got: AUTHENTICATED });
    }
    expect((await mcpOpen(w.jwt)).status).toBe(200);
    fake = await joinFake();
  });
});

// ── 4. only a valid credential learns of the suspension ─────────────────────────────────────────────────────────

describe.each(MARKS)('#9623 (%s mark): a credential that would be refused anyway is answered as today', (m) => {
  beforeEach(() => { mark = m; });
  const unknownKey = () => USER_API_KEY_PREFIX + randomBytes(32).toString('hex');

  it('a revoked key, an ended sign-in and a wrong key of a suspended person get the answer an unknown key gets', async () => {
    await suspend(SUE);
    const unknown = { gql: await gql(unknownKey()), mcp: await mcpOpen(unknownKey()), http: await http(unknownKey()) };
    expect(unknown.gql.code).not.toBe(SUSPENDED);
    for (const [name, cred] of [['revoked key', w.revokedKey], ['ended sign-in', w.endedJwt], ['wrong key', `${w.userKey.slice(0, -4)}0000`]] as const) {
      const got = { gql: await gql(cred), mcp: await mcpOpen(cred), http: await http(cred) };
      expect({ name, gql: got.gql.body, mcp: [got.mcp.status, got.mcp.body], http: [got.http.status, got.http.body] })
        .toEqual({ name, gql: unknown.gql.body, mcp: [unknown.mcp.status, unknown.mcp.body], http: [unknown.http.status, unknown.http.body] });
    }
  });
});

// ── 5. the routes that read the sign-in themselves ──────────────────────────────────────────────────────────────

const CLIENT = 'client-9623';
const REDIRECT = 'https://client.example/cb';
const RESOURCE_PATH = '/mcp';

async function oauthClient(): Promise<void> {
  await db.oAuthClient.create({ data: { clientId: CLIENT, clientName: 'Client 9623', redirectUris: [REDIRECT] } });
}
const verifier = 'v'.repeat(50);
const challenge = createHash('sha256').update(verifier).digest('base64url');

describe.each(MARKS)('#9623 (%s mark): the routes that read the sign-in cookie or token themselves', (m) => {
  beforeEach(() => { mark = m; });
  it('GET /auth/me: 403 ACCOUNT_SUSPENDED, then the profile again after the lift', async () => {
    const me = () => fetch(`${base}/auth/me`, { headers: { authorization: `Bearer ${w.jwt}` } });
    expect((await me()).status).toBe(200);
    await suspend(SUE);
    expectSuspended(await answer(await me()), 'GET /auth/me');
    await lift(SUE);
    expect((await me()).status).toBe(200);
  });

  it('the consent page and its approval refuse a suspended person (never the sign-in bounce of a signed-out one)', async () => {
    await oauthClient();
    const q = new URLSearchParams({
      response_type: 'code', client_id: CLIENT, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256',
      resource: `${base}${RESOURCE_PATH}`, state: 's9623', scope: 'mcp',
    });
    const cookie = `amalit_token=${w.jwt}`;
    const page = () => fetch(`${base}/oauth/authorize?${q}`, { headers: { cookie }, redirect: 'manual' });
    expect((await page()).status).toBe(200);
    // The form the person opened before the suspension: a valid CSRF cookie and token and grant proof, so the POST
    // passes the CSRF check and reaches the session read, and the suspension is what refuses it (#9643 BLIND P2-3).
    const { post } = await openConsent({
      base, clientId: CLIENT, redirect: REDIRECT, resource: `${base}${RESOURCE_PATH}`, state: 's9623', scope: 'mcp', challenge,
    }, cookie);
    expect(post, 'the consent page opens before the suspension').toBeDefined();
    await suspend(SUE);
    expectSuspended(await answer(await page()), 'GET /oauth/authorize');
    expectSuspended(await answer(await post!()), 'POST /oauth/authorize (approve)');
    expect(await db.authCode.count()).toBe(0);
    await lift(SUE);
    expect((await page()).status).toBe(200);
  });

  it('a code a connected client got before the suspension gives no key during it, is not used up, and gives the key after the lift', async () => {
    await oauthClient();
    const rawCode = `code-${generateId()}`;
    await db.authCode.create({
      data: {
        codeHash: createHash('sha256').update(rawCode).digest('hex'), clientId: CLIENT, userId: w.sue.id, redirectUri: REDIRECT,
        codeChallenge: challenge, resource: [`${base}${RESOURCE_PATH}`], oauthScopes: ['mcp'],
        expiresAt: new Date(Date.now() + 600_000), createdBy: w.sue.id,
      },
    });
    const keysBefore = await db.userApiKey.count({ where: { userId: w.sue.id } });
    const token = () => fetch(`${base}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code: rawCode, client_id: CLIENT, redirect_uri: REDIRECT,
        code_verifier: verifier, resource: `${base}${RESOURCE_PATH}`,
      }).toString(),
    });
    await suspend(SUE);
    expectSuspended(await answer(await token()), 'POST /oauth/token');
    expect(await db.userApiKey.count({ where: { userId: w.sue.id } })).toBe(keysBefore);
    expect((await db.authCode.findFirstOrThrow({ where: { clientId: CLIENT } })).redeemedAt).toBeNull();
    await lift(SUE);
    const ok = await token();
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { access_token: string }).access_token).toMatch(/^hdr_user_/);
  });

  it('POST /auth/<mailbox>/start: 403 ACCOUNT_SUSPENDED for a suspended person', async () => {
    await suspend(SUE);
    const res = await fetch(`${base}/auth/gmail/start`, {
      method: 'POST', headers: { authorization: `Bearer ${w.jwt}`, 'content-type': 'application/json' }, body: JSON.stringify({ orgId: w.orgId }),
    });
    expectSuspended(await answer(res), 'POST /auth/gmail/start');
  });
});

// ── 6. the lift always arrives ──────────────────────────────────────────────────────────────────────────────────

describe('#9623: the lift reaches a suspended account while every credential of it is refused', () => {
  it('a push from the registry, which presents no person\'s credential, suspends and lifts', async () => {
    await refreshDirectory(db);
    await setCursor(0);
    const push = (changes: unknown) => fetch(`${base}/fed/push`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ changes }),
    });
    fake.fake.blockIdentity(SUE, 'suspended');
    expect((await push(fake.fake.pendingPush('eu'))).status).toBe(204);
    for (const [name, cred] of ROWS.filter(([, , whose]) => whose() === SUE)) expectSuspended(await gql(cred()), name);

    fake.fake.unblockIdentity(SUE);
    expect((await push(fake.fake.pendingPush('eu').slice(-1))).status).toBe(204);
    for (const [name, cred] of ROWS.filter(([, , whose]) => whose() === SUE)) {
      expect({ name, got: status(await gql(cred())) }).toEqual({ name, got: AUTHENTICATED });
    }
  });

  it('nothing is ended or revoked by a suspension', async () => {
    const snapshot = async () => ({
      keys: await db.userApiKey.findMany({ where: { userId: w.sue.id }, select: { id: true, revokedAt: true }, orderBy: { id: 'asc' } }),
      signIns: await db.signIn.findMany({ where: { userId: w.sue.id }, select: { id: true, endedAt: true }, orderBy: { id: 'asc' } }),
      wsc: await db.workerSessionCredential.findMany({ where: { holderUserId: w.sue.id }, select: { id: true, revokedAt: true } }),
      appKeys: await db.appKey.findMany({ where: { createdBy: w.sue.id }, select: { id: true, revokedAt: true }, orderBy: { id: 'asc' } }),
    });
    const before = await snapshot();
    await suspend(SUE);
    for (const [, cred] of ROWS) await gql(cred());
    await mcpOpen(w.wsc);
    expect(await snapshot()).toEqual(before);
  });
});
