/**
 * amalit-server#9637 (End access; QAQZ = a, Holger 2026-12-30; gate 8246598594 with its amendments 8246712838 and
 * 8248465524). A platform administrator on a fresh portal sign-in ends every sign-in and key a person has now; the person
 * can sign in again. The real app over HTTP for the credentials; the mutation through the resolver map with a real portal
 * sign-in context, as `/graphql` builds it.
 *
 * Acceptance (Victor's lines, numbered as in the gate): (1) an old sign-in token, API key, connected client's key and worker
 * session credential are refused on the next request on /graphql, /mcp and an HTTP route, an open MCP connection too;
 * (2) a sign-in link, code or client approval from before gives no access; (3) a sign-in after works, and a token signed with
 * the old number is refused; (4) other people and the keys of an organization's Apps are untouched, and the answer lists
 * those the person made; (5) every refused caller is refused and learns nothing; (6) the record and the change commit
 * together, a second call changes nothing more and is recorded; (8) no added query per request (here: the sign-in token's
 * credential step costs what it cost before). Victor's addition 2: a token with no number counts as 0. Amendment: the
 * six half-finished acts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Request } from 'express';

const { db } = await import('../../shared/integrations/db/client.js');
const { generateId } = await import('../../shared/lib/id.js');
const { newWorkScope, runInWorkScope } = await import('../../shared/lib/telemetry/workScope.js');
const { drainNodeUsage } = await import('../../shared/lib/pendingUsageWrites.js');
const { signJwt } = await import('../../modules/auth/auth/jwt.js');
const {
  APP_KEY_PREFIX, USER_API_KEY_PREFIX, hashAppKey, hashUserApiKey, resolveCredentialContextWithStatus,
} = await import('../../modules/auth/middleware/auth.js');
const { portalPersonCtx } = await import('../../modules/auth/test/portalPerson.js');
const { issueLoginCode } = await import('../../modules/auth/auth/authHandoff.js');
const { recordCredentialSwitchOn, resetCredentialSwitchOnMemo } = await import('../../modules/platform/lib/workerSessionCredential.js');
const { WORKER_SIGNATURE_DEFAULTS } = await import('../../modules/platform/lib/workerSignature.js');
const { serveAgentBootPrompt } = await import('../../modules/platform/test/servedBootPrompt.js');
const { processUserAccessEndNotices, startUserDeletionNoticeLoop } = await import('../../modules/auth/jobs/sendUserDeletionNotices.js');
const { createEndUserAccessMutations } = await import('../../modules/platform/api/graphql/schema/resolvers.endUserAccess.js');
const { resolvers } = await import('../api/graphql/schema/resolvers.js');
const { openConsent } = await import('../../modules/auth/test/oauthConsentFixture.js');
const { lockAuthorityAnchors, authorityAnchorDomain } = await import('../../modules/auth/lib/auth/authorityAnchors.js');
const { closeServerIfStarted, createServerOnCleanDb } = await import('./startServerFixture.js');
const { cleanDb } = await import('../../shared/test/helpers.js');
const { UrnNotQualifiedError } = await import('../../shared/lib/urn.js');

let server: Server;
let base: string;
beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); vi.unstubAllEnvs(); });

// The door with no post-commit delivery: these tests drive `processUserAccessEndNotices` themselves, with a stub sender.
const M = { ...(resolvers.Mutation as any), ...createEndUserAccessMutations(async () => {}) };
const Q = resolvers.Query as any;
type Code = string | undefined;
const codeOf = async (p: Promise<unknown>): Promise<Code> => p.then(() => 'NO_ERROR', (e) => (e as { extensions?: { code?: string } }).extensions?.code ?? String(e));

interface World {
  sue: { id: string; email: string }; admin: { id: string }; olga: { id: string }; tom: { id: string }; orgId: string;
  jwt: string; userKey: string; oauthKey: string; wsc: string; personAppKey: string; orgAppKey: string; orgAppKeyId: string;
  /** Sue is an administrator too, acting as Tom: a session in which she acts as someone else. */
  impBySue: string;
  olgaKey: string; olgaJwt: string;
}
let w: World;

const mkUser = (handle: string, roles: Array<'READER' | 'ADMIN'> = ['READER']) =>
  db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles } });
async function userKey(userId: string, over: Record<string, unknown> = {}): Promise<string> {
  const raw = USER_API_KEY_PREFIX + randomBytes(32).toString('hex');
  await db.userApiKey.create({ data: { userId, keyHash: hashUserApiKey(raw), keyPreview: raw.slice(-4), oauthScopes: [], ...over } });
  return raw;
}
async function appKey(appId: string, createdBy: string): Promise<{ raw: string; id: string }> {
  const raw = APP_KEY_PREFIX + randomBytes(32).toString('hex');
  const row = await db.appKey.create({ data: { appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), createdBy } });
  return { raw, id: row.id };
}
const tokenOf = async (userId: string, over: Record<string, unknown> = {}) => {
  const u = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { accessEpoch: true, email: true } });
  return signJwt({ sub: userId, ae: u.accessEpoch, roles: ['READER'], email: u.email ?? undefined, ...over });
};

async function seed(): Promise<World> {
  const tag = generateId().slice(-8).toLowerCase();
  const sue = await mkUser(`sue-${tag}`, ['READER', 'ADMIN']);
  const admin = await mkUser(`adm-${tag}`, ['ADMIN']);
  const olga = await mkUser(`olga-${tag}`);
  const tom = await mkUser(`tom-${tag}`);
  const orgId = (await db.organization.create({ data: { id: generateId(), name: 'org9637', urn: `org9637-${tag}` } })).id;
  for (const u of [sue, tom, olga]) await db.orgMember.create({ data: { organizationId: orgId, userId: u.id, role: u === sue ? 'ADMIN' : 'CONTRIBUTOR' } });

  const sid = (await db.signIn.create({ data: { userId: sue.id, method: 'email', expiresAt: new Date(Date.now() + 3_600_000) } })).id;
  const userKeyRaw = await userKey(sue.id, { originSignInId: sid });
  const teamAppId = (await db.app.create({ data: { organizationId: orgId, name: 'Team', urn: `org9637.example:team-${tag}` } })).id;
  const agent = await db.agent.create({ data: { organizationId: orgId, name: 'Engineer', urn: `hrn:agent:test:eng-${tag}` } });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  await db.appAgent.create({ data: { appId: teamAppId, agentId: agent.id } });
  const workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: teamAppId, agentId: agent.id, name: 'Iris', slug: `iris-${tag}` } })).id;
  const apiKeyId = (await db.userApiKey.findFirstOrThrow({ where: { keyHash: hashUserApiKey(userKeyRaw) } })).id;
  const session = await M.startSession(
    {}, { input: { id: generateId(), workerRef: workerId, appRef: teamAppId } },
    { db, userId: sue.id, roles: ['READER'], apiKeyId, signInId: sid, workerCredential: null },
  );
  const wsc = (resolvers as any).Session.credential(session) as string;
  const orgKey = await appKey(teamAppId, sue.id);
  const personAppId = (await db.app.create({ data: { ownerUserId: sue.id, name: 'Mine', urn: `${sue.id}:mine-${tag}` } })).id;
  const imp = await db.impersonationSession.create({
    data: { adminUserId: sue.id, targetUserId: tom.id, organizationId: orgId, expiresAt: new Date(Date.now() + 3_600_000) },
  });
  return {
    sue: { id: sue.id, email: sue.email! }, admin, olga, tom, orgId,
    jwt: await tokenOf(sue.id, { sid }), userKey: userKeyRaw,
    oauthKey: await userKey(sue.id, { issuedVia: 'oauth:client-9637', oauthScopes: ['mcp', 'account'] }),
    wsc, personAppKey: (await appKey(personAppId, sue.id)).raw, orgAppKey: orgKey.raw, orgAppKeyId: orgKey.id,
    impBySue: await signJwt({ sub: tom.id, roles: [], imp: { sid: imp.id, act: sue.id, org: orgId } }),
    olgaKey: await userKey(olga.id), olgaJwt: await tokenOf(olga.id),
  };
}

beforeEach(async () => {
  vi.stubEnv('WORKER_SESSION_CREDENTIAL_ENABLED', 'true');
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'false');
  await cleanDb(db);
  resetCredentialSwitchOnMemo();
  await recordCredentialSwitchOn(db);
  w = await seed();
});

/** The act as a fresh portal administrator calls it. */
const endAccess = async (userRef: string, reason = 'lost laptop', actor = w.admin.id) =>
  M.endUserAccess({}, { userRef, reason }, await portalPersonCtx(db, actor));

/** Whether a session waits for the advisory lock of this anchor: the key is `(hashtext(domain), hashtext(id))` (authorityAnchors.ts). */
async function waitingOnAnchor(kind: 'user', id: string): Promise<boolean> {
  const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`
    SELECT count(*) AS n FROM pg_locks
    WHERE locktype = 'advisory' AND NOT granted
      AND objsubid = 2
      AND classid::text::bigint = (hashtext(${authorityAnchorDomain(kind)})::bigint & 4294967295)
      AND objid::text::bigint = (hashtext(${id})::bigint & 4294967295)`;
  return n > 0n;
}

// ── the surfaces ──────────────────────────────────────────────────────────────────────────────────────────────────

const authStatus = async (bearer: string): Promise<string | undefined> => {
  const res = await fetch(`${base}/graphql`, {
    method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query: '{ authenticationStatus }' }),
  });
  const json = await res.json() as { data?: { authenticationStatus?: string }; errors?: Array<{ extensions?: { code?: string } }> };
  return json.data?.authenticationStatus ?? json.errors?.[0]?.extensions?.code;
};
const schemaRoute = async (bearer: string) => (await fetch(`${base}/graphql/schema`, { headers: { authorization: `Bearer ${bearer}` } })).status;
let rpc = 1;
const mcpRaw = (bearer: string, body: unknown, sessionId?: string) => fetch(`${base}/mcp`, {
  method: 'POST',
  headers: {
    authorization: `Bearer ${bearer}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json',
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
  },
  body: JSON.stringify(body),
});
const initialize = () => ({ jsonrpc: '2.0', id: rpc++, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't9637', version: '1' } } });
const toolsList = () => ({ jsonrpc: '2.0', id: rpc++, method: 'tools/list', params: {} });
const mcpOpen = async (bearer: string) => { const r = await mcpRaw(bearer, initialize()); await r.text(); return r.status; };
const me = async (bearer: string) => (await fetch(`${base}/auth/me`, { headers: { authorization: `Bearer ${bearer}` } })).status;

const ENDED: Array<[string, () => string]> = [
  ['a sign-in token', () => w.jwt],
  ['an API key', () => w.userKey],
  ["a connected (OAuth) client's key", () => w.oauthKey],
  ['a worker session credential', () => w.wsc],
  ['the key of an App the person owns', () => w.personAppKey],
];

describe('#9637 (1): each credential of the person is refused from the next request on', () => {
  it.each(ENDED)('%s: /graphql, GET /graphql/schema and /mcp', async (_n, cred) => {
    expect(await authStatus(cred())).toBe('AUTHENTICATED');
    expect(await schemaRoute(cred())).toBe(200);
    expect(await mcpOpen(cred())).toBe(200);
    await endAccess(w.sue.id);
    expect(await authStatus(cred())).not.toBe('AUTHENTICATED');
    expect(await schemaRoute(cred())).toBe(401);
    expect(await mcpOpen(cred())).toBe(401);
  });

  it('GET /auth/me: the sign-in token gets the answer an invalid token gets', async () => {
    // A token with no sign-in row (`sid`), so only the number refuses it.
    const noRow = await tokenOf(w.sue.id);
    expect(await me(noRow)).toBe(200);
    await endAccess(w.sue.id);
    expect(await me(noRow)).toBe(401);
    expect(await me('not.a.token')).toBe(401);
  });

  it.each([['an API key', () => w.userKey], ['a worker session credential', () => w.wsc], ['a sign-in token', () => w.jwt]] as const)(
    'an open MCP connection on %s: its next request is refused', async (_n, cred) => {
      const opened = await mcpRaw(cred(), initialize());
      await opened.text();
      expect(opened.status).toBe(200);
      const sessionId = opened.headers.get('mcp-session-id')!;
      await (await mcpRaw(cred(), { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId)).text();
      expect((await mcpRaw(cred(), toolsList(), sessionId)).status).toBe(200);
      await endAccess(w.sue.id);
      expect((await mcpRaw(cred(), toolsList(), sessionId)).status).toBe(401);
    });

  it('a session in which the person acts as someone else ends', async () => {
    expect(await authStatus(w.impBySue)).toBe('AUTHENTICATED');
    await endAccess(w.sue.id);
    expect(await authStatus(w.impBySue)).not.toBe('AUTHENTICATED');
    expect((await db.impersonationSession.findFirstOrThrow({ where: { adminUserId: w.sue.id } })).endedBy).toBe(w.admin.id);
  });

  it('API keys are revoked, not deleted, and a request authenticated before the act decides nothing after it', async () => {
    const before = await portalPersonCtx(db, w.sue.id);
    await endAccess(w.sue.id);
    expect(await db.userApiKey.count({ where: { userId: w.sue.id } })).toBe(2);
    expect(await db.userApiKey.count({ where: { userId: w.sue.id, revokedAt: null } })).toBe(0);
    // The context of a sign-in made before the act, used in a transaction after it: refused by the re-read of the person.
    expect(await codeOf(M.createUserApiKey({}, { label: 'late' }, before))).not.toBe('NO_ERROR');
    expect(await db.userApiKey.count({ where: { userId: w.sue.id, revokedAt: null } })).toBe(0);
  });
});

// ── the routes that read the sign-in token or cookie themselves ────────────────────────────────────────────

describe('#9637 (1): the routes that read the sign-in themselves refuse a token from before', () => {
  // Tokens with no sign-in row (`sid`), so only the number refuses them: the sign-in row's own end would hide the check.
  it('the consent page reads a cookie from before as signed out, and one signed after as signed in', async () => {
    await db.oAuthClient.create({ data: { clientId: 'client-9637c', clientName: 'C', redirectUris: ['https://c.example/cb'] } });
    const q = new URLSearchParams({
      response_type: 'code', client_id: 'client-9637c', redirect_uri: 'https://c.example/cb', code_challenge: 'a'.repeat(43),
      code_challenge_method: 'S256', resource: `${base}/mcp`, state: 's', scope: 'mcp',
    });
    const page = (token: string) => fetch(`${base}/oauth/authorize?${q}`, { headers: { cookie: `amalit_token=${token}` }, redirect: 'manual' });
    // The consent form (its grant proof) is only for a signed-in person; a signed-out browser gets the sign-in page.
    const consentForm = async (token: string) => /name="grant_proof"/.test(await (await page(token)).text());
    const before = await tokenOf(w.sue.id);
    expect(await consentForm(before)).toBe(true);
    await endAccess(w.sue.id);
    expect(await consentForm(before)).toBe(false);
    expect(await consentForm(await tokenOf(w.sue.id))).toBe(true);
  });

  // An approve that read its cookie before End access committed waits on the person's anchor, and
  // then sees the new number under it: no code, so no connected client's key.
  it('an approve racing End access mints no code', async () => {
    await db.oAuthClient.create({ data: { clientId: 'client-9637r', clientName: 'R', redirectUris: ['https://r.example/cb'] } });
    const cookie = `amalit_token=${await tokenOf(w.sue.id)}`;
    const { post } = await openConsent({ base, clientId: 'client-9637r', redirect: 'https://r.example/cb', resource: `${base}/mcp`, state: 'r' }, cookie);
    expect(post, 'the consent form opens before the act').toBeDefined();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => { locked = r; });
    // End access's own order: the person's anchor exclusive, then the number raised, committed only when released.
    const act = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'user', id: w.sue.id }], 'exclusive');
      await tx.$executeRaw`UPDATE users SET access_epoch = access_epoch + 1 WHERE id = ${w.sue.id}`;
      locked();
      await held;
    }, { timeout: 30_000 });
    await isLocked;
    const approve = post!();
    // The approve has read its cookie (the old number is still the committed one) and waits on the anchor.
    // Seen waiting on an advisory lock (the anchor) before the act commits, or the test has not raced anything.
    // #9839 (2): the waiter is on THIS person's anchor (the key `lockAuthorityAnchors` takes), not on any ungranted advisory lock.
    let waited = false;
    for (let i = 0; i < 200 && !waited; i++) {
      waited = await waitingOnAnchor('user', w.sue.id);
      if (!waited) await new Promise((r) => setTimeout(r, 50));
    }
    release();
    expect(waited, 'the approve waited on the person\'s anchor while the act held it').toBe(true);
    await act;
    const res = await approve;
    expect(res.status).toBe(401);
    expect(await db.authCode.count({ where: { userId: w.sue.id } })).toBe(0);
  });

  it('POST /auth/<mailbox>/start answers a token from before as it answers an invalid one', async () => {
    const start = (token: string) => fetch(`${base}/auth/gmail/start`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ orgId: w.orgId }),
    });
    const before = await tokenOf(w.sue.id);
    expect((await start(before)).status).not.toBe(401);
    await endAccess(w.sue.id);
    const ended = await start(before);
    const invalid = await start('not.a.token');
    expect(ended.status).toBe(401);
    expect(await ended.text()).toBe(await invalid.text());
    expect((await start(await tokenOf(w.sue.id))).status).not.toBe(401);
  });
});

// ── (2) links, codes and approvals from before ─────────────────────────────────────────────────────────────────

describe('#9637 (2): a sign-in link, code or client approval from before gives no access', () => {
  it('a login handoff code is refused at POST /auth/session', async () => {
    const code = await issueLoginCode({ login: { at: Date.now(), method: 'github' }, userId: w.sue.id, redirect: '/', isNew: false }, db);
    await endAccess(w.sue.id);
    const res = await fetch(`${base}/auth/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
    expect(res.status).toBe(400);
  });

  it('an OAuth authorization code gives no key, and an email sign-in link is spent', async () => {
    await db.oAuthClient.create({ data: { clientId: 'client-9637', clientName: 'C', redirectUris: ['https://c.example/cb'] } });
    const verifier = 'v'.repeat(50);
    const rawCode = `code-${generateId()}`;
    await db.authCode.create({
      data: {
        codeHash: createHash('sha256').update(rawCode).digest('hex'), clientId: 'client-9637', userId: w.sue.id, redirectUri: 'https://c.example/cb',
        codeChallenge: createHash('sha256').update(verifier).digest('base64url'), resource: [`${base}/mcp`], oauthScopes: ['mcp'],
        expiresAt: new Date(Date.now() + 600_000), createdBy: w.sue.id,
      },
    });
    const link = await db.emailVerificationToken.create({ data: { email: w.sue.email, token: `t-${generateId()}`, expiresAt: new Date(Date.now() + 600_000) } });
    const result = await endAccess(w.sue.id);
    expect(result.ended.pendingSignIns).toBe(2);
    const res = await fetch(`${base}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: rawCode, client_id: 'client-9637', redirect_uri: 'https://c.example/cb', code_verifier: verifier, resource: `${base}/mcp` }).toString(),
    });
    expect(res.status).toBe(400);
    expect(await db.userApiKey.count({ where: { userId: w.sue.id, revokedAt: null } })).toBe(0);
    expect((await db.emailVerificationToken.findUniqueOrThrow({ where: { id: link.id } })).usedAt).not.toBeNull();
  });
});

// ── (3) a sign-in after ─────────────────────────────────────────────────────────────────────────────────────────

describe('#9637 (3) and addition 2: the number a token carries', () => {
  it('a token signed after works; one signed with the old number, and one with no number, are refused', async () => {
    const old = await tokenOf(w.sue.id);
    const none = await signJwt({ sub: w.sue.id, roles: ['READER'], email: w.sue.email });
    expect(await authStatus(none)).toBe('AUTHENTICATED');
    const result = await endAccess(w.sue.id);
    expect(result.accessEpoch).toBe(1);
    expect(await authStatus(old)).not.toBe('AUTHENTICATED');
    expect(await authStatus(none)).not.toBe('AUTHENTICATED');
    const fresh = await tokenOf(w.sue.id);
    expect(await authStatus(fresh)).toBe('AUTHENTICATED');
    expect(await me(fresh)).toBe(200);
    expect(await mcpOpen(fresh)).toBe(200);
  });

  it('a POST /auth/session after the act signs a token with the new number, which works', async () => {
    await endAccess(w.sue.id);
    const code = await issueLoginCode({ login: { at: Date.now(), method: 'github' }, userId: w.sue.id, redirect: '/', isNew: false }, db);
    const res = await fetch(`${base}/auth/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
    const { token } = await res.json() as { token: string };
    expect(JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).ae).toBe(1);
    expect(await authStatus(token)).toBe('AUTHENTICATED');
  });

  it('the number only goes up (the database refuses a negative one)', async () => {
    await expect(db.$executeRaw`UPDATE users SET access_epoch = -1 WHERE id = ${w.sue.id}`).rejects.toThrow(/chk_users_access_epoch/);
  });
});

// ── (4) what is left ────────────────────────────────────────────────────────────────────────────────────────────

describe('#9637 (4): other people and the keys of an organization\'s Apps are untouched', () => {
  it('Olga\'s key and token and the organization App key work; the answer lists the organization key Sue made', async () => {
    const result = await endAccess(w.sue.id);
    for (const cred of [w.olgaKey, w.olgaJwt, w.orgAppKey]) expect(await authStatus(cred)).toBe('AUTHENTICATED');
    expect(result.organizationAppKeysToCheck).toEqual([expect.objectContaining({ keyId: w.orgAppKeyId, organizationId: w.orgId })]);
    expect(JSON.stringify(result.organizationAppKeysToCheck)).not.toContain(w.orgAppKey);
  });
});

// ── (5) who may call it ─────────────────────────────────────────────────────────────────────────────────────────

describe('#9637 (5): every caller but a platform administrator on a fresh portal sign-in is refused, and learns nothing', () => {
  const REFUSED: Array<[string, () => Promise<object>, string]> = [
    ["the administrator's API key", async () => ({ db, ...(await resolveCredentialContextWithStatus(req(await userKey(w.admin.id)), db)).auth }), 'FRESH_SIGN_IN_REQUIRED'],
    ['an eleven-minute-old sign-in', async () => portalPersonCtx(db, w.admin.id, { ageMs: 11 * 60_000 }), 'FRESH_SIGN_IN_REQUIRED'],
    ['a worker session credential', async () => ({ ...(await portalPersonCtx(db, w.admin.id)), sessionId: 's', workerCredential: { id: 'c', sessionId: 's', workerId: 'w' } }), 'FRESH_SIGN_IN_REQUIRED'],
    ['a run', async () => ({ ...(await portalPersonCtx(db, w.admin.id)), clientId: 'run:9637' }), 'FRESH_SIGN_IN_REQUIRED'],
    ['an impersonation', async () => ({ ...(await portalPersonCtx(db, w.admin.id)), impersonation: { sessionId: 'i', actorUserId: w.admin.id, orgId: w.orgId, expiresAt: new Date(Date.now() + 60_000) } }), 'FRESH_SIGN_IN_REQUIRED'],
    ['an App key', async () => ({ db, appId: 'a', appKeyId: 'k', roles: [], workerCredential: null }), 'UNAUTHENTICATED'],
    ["an organization's administrator (no platform role), fresh", async () => portalPersonCtx(db, w.olga.id), 'FORBIDDEN'],
  ];
  function req(bearer: string): Request { return { headers: { authorization: `Bearer ${bearer}` }, ip: '127.0.0.1' } as unknown as Request; }

  it.each(REFUSED)('%s: refused, nothing changes', async (_n, build, code) => {
    const ctx = await build();
    expect(await codeOf(M.endUserAccess({}, { userRef: w.sue.id, reason: 'x' }, ctx))).toBe(code);
    expect(await authStatus(w.jwt)).toBe('AUTHENTICATED');
    expect(await db.userAccessEndAudit.count()).toBe(0);
  });

  it('a refused caller gets the same answer for an account that does not exist', async () => {
    await db.orgMember.updateMany({ where: { userId: w.olga.id }, data: { role: 'ADMIN' } });
    const olga = await portalPersonCtx(db, w.olga.id);
    expect(await codeOf(M.endUserAccess({}, { userRef: 'no-such-user', reason: 'x' }, olga))).toBe('FORBIDDEN');
    expect(await codeOf(M.endUserAccess({}, { userRef: w.sue.id, reason: 'x' }, olga))).toBe('FORBIDDEN');
  });

  it('an administrator gets BAD_USER_INPUT for a blank or over-long reason, and nothing changes', async () => {
    const admin = await portalPersonCtx(db, w.admin.id);
    expect(await codeOf(M.endUserAccess({}, { userRef: w.sue.id, reason: '   ' }, admin))).toBe('BAD_USER_INPUT');
    expect(await codeOf(M.endUserAccess({}, { userRef: w.sue.id, reason: 'x'.repeat(501) }, admin))).toBe('BAD_USER_INPUT');
    expect(await authStatus(w.jwt)).toBe('AUTHENTICATED');
  });

  it('the administrator role is judged again under the locks: a demotion between the door and the act refuses', async () => {
    const ctx = await portalPersonCtx(db, w.admin.id);
    await db.user.update({ where: { id: w.admin.id }, data: { roles: ['READER'] } });
    expect(await codeOf(M.endUserAccess({}, { userRef: w.sue.id, reason: 'x' }, { ...ctx, roles: ['ADMIN'] }))).toBe('FORBIDDEN');
    expect(await authStatus(w.jwt)).toBe('AUTHENTICATED');
  });

  it('the last administrator may be ended (they can sign in again)', async () => {
    await db.user.update({ where: { id: w.sue.id }, data: { roles: ['READER'] } });
    const result = await endAccess(w.admin.id, 'handover', w.admin.id);
    expect(result.userId).toBe(w.admin.id);
  });
});

// ── (6) the record ──────────────────────────────────────────────────────────────────────────────────────────────

describe('#9637 (6): the record and the notice', () => {
  it('one record with the counts and the reason, never a key; the notice carries no reason; a second call records again', async () => {
    const first = await endAccess(w.sue.id, 'compromised mailbox');
    expect(first.ended).toEqual({
      apiKeys: 1, connectedClientKeys: 1, workerCredentials: 1, hostLaunchPermissions: 0, ownedAppKeys: 1, signIns: 1,
      pendingSignIns: 0, pendingActs: 0, impersonations: 1,
    });
    const second = await endAccess(w.sue.id, 'again');
    expect(second.accessEpoch).toBe(2);
    expect(Object.values(second.ended).every((n) => n === 0)).toBe(true);
    const rows = await Q.userAccessEndRecords({}, { userRef: w.sue.id }, await portalPersonCtx(db, w.admin.id));
    expect(rows.map((r: { reason: string }) => r.reason)).toEqual(['again', 'compromised mailbox']);
    expect(rows[1]).toMatchObject({ actorUserId: w.admin.id, userId: w.sue.id, accessEpoch: 1, organizationAppKeysListed: 1, noticeStatus: 'PENDING' });
    const stored = JSON.stringify(await db.userAccessEndAudit.findMany());
    for (const secret of [w.userKey, w.oauthKey, w.wsc, w.personAppKey, w.orgAppKey, w.jwt]) expect(stored).not.toContain(secret);

    const sent: string[] = [];
    await processUserAccessEndNotices(db, { configured: () => true, send: async (to) => { sent.push(to); } });
    expect(sent).toEqual([w.sue.email, w.sue.email]);
    const { accessEndNoticeContent } = await import('../../modules/auth/auth/email.js');
    expect(JSON.stringify(accessEndNoticeContent())).not.toContain('compromised');
  });

  it('amalit-server#9839: the committed notice goes to the injected delivery after the commit, once per End access; the act does not wait for it, and a failing delivery (also a synchronous throw) does not fail it', async () => {
    const seen: number[] = [];
    const door = createEndUserAccessMutations(async () => { seen.push(await db.userAccessEndNotice.count()); });
    await door.endUserAccess({}, { userRef: w.sue.id, reason: 'lost laptop' }, await portalPersonCtx(db, w.admin.id));
    await vi.waitFor(() => expect(seen).toEqual([1])); // the notice was committed when the delivery ran

    // A delivery that never settles (a hung mail provider) does not hold the answer.
    const hung = createEndUserAccessMutations(() => new Promise<never>(() => {}));
    const answered = await hung.endUserAccess({}, { userRef: w.sue.id, reason: 'hung' }, await portalPersonCtx(db, w.admin.id));
    expect(answered.accessEpoch).toBe(2);

    // The one line the send logs on failure, by its prefix: `console.error` is process-wide, so a count of all calls would move with any other
    // line logged meanwhile (amalit-server#9909, BLIND F2).
    const SEND_FAILED = '[user-access-end-notice] post-commit send failed:';
    const logged: unknown[][] = [];
    const quiet = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(args); });
    const sendFailures = () => logged.filter((args) => args[0] === SEND_FAILED);
    try {
      for (const [reason, deliver] of [
        ['rejects', async () => { throw new Error('mail provider down'); }],
        ['throws at once', (() => { throw new Error('sender not built'); }) as () => Promise<unknown>],
      ] as const) {
        const failing = createEndUserAccessMutations(deliver);
        const r = await failing.endUserAccess({}, { userRef: w.sue.id, reason }, await portalPersonCtx(db, w.admin.id));
        expect(r.accessEpoch).toBeGreaterThan(2);
      }
      await vi.waitFor(() => expect(sendFailures()).toHaveLength(2));
      expect(sendFailures().map((args) => String(args[1]))).toEqual(['Error: mail provider down', 'Error: sender not built']);
    } finally { quiet.mockRestore(); }
    expect(await db.userAccessEndNotice.count()).toBe(4);
  });

  it('amalit-server#9839: the act has no test-environment branch: it reads no environment variable at all (#9909)', () => {
    // Not the text `NODE_ENV`: a comment may name it, and a branch on another variable (`VITEST`, `JEST_WORKER_ID`) is the same fault.
    const withoutComments = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    const readsEnvironment = (code: string) => /\bprocess\s*(?:\.\s*env\b|\[\s*['"`]env['"`]\s*\])|\bimport\.meta\.env\b/.test(withoutComments(code));
    // The pin itself, on three stand-ins: a comment that names the variable passes; a branch on another test variable, and a bracket read, fail.
    expect(readsEnvironment('// a comment naming NODE_ENV\n/* and process.env in a block */\nexport const x = 1;')).toBe(false);
    expect(readsEnvironment('if (process.env.VITEST) return;')).toBe(true);
    expect(readsEnvironment("const e = process['env'].JEST_WORKER_ID;")).toBe(true);
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../modules/platform/controller/operations/endUserAccess.ts'), 'utf8');
    expect(readsEnvironment(src)).toBe(false);
  });

  it('the record never changes', async () => {
    const { recordId } = await endAccess(w.sue.id);
    await expect(db.userAccessEndAudit.update({ where: { id: recordId }, data: { reason: 'other' } })).rejects.toThrow(/append-only/);
    await expect(db.userAccessEndAudit.delete({ where: { id: recordId } })).rejects.toThrow(/append-only/);
  });

  it('the record and the change commit together: a failing record leaves every credential working', async () => {
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION t9637_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 't9637 refused'; END $$`);
    await db.$executeRawUnsafe('CREATE TRIGGER t9637_fail BEFORE INSERT ON user_access_end_notices FOR EACH ROW EXECUTE FUNCTION t9637_fail()');
    try {
      await expect(endAccess(w.sue.id)).rejects.toThrow(/t9637 refused/);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER t9637_fail ON user_access_end_notices');
      await db.$executeRawUnsafe('DROP FUNCTION t9637_fail()');
    }
    for (const [, cred] of ENDED) expect(await authStatus(cred())).toBe('AUTHENTICATED');
    expect((await db.user.findUniqueOrThrow({ where: { id: w.sue.id } })).accessEpoch).toBe(0);
    expect(await db.userAccessEndAudit.count()).toBe(0);
  });

  it('the records are for platform administrators, as a person', async () => {
    await endAccess(w.sue.id);
    expect(await codeOf(Q.userAccessEndRecords({}, {}, await portalPersonCtx(db, w.olga.id)))).toBe('FORBIDDEN');
    const admin = await portalPersonCtx(db, w.admin.id);
    expect(await codeOf(Q.userAccessEndRecords({}, {}, { ...admin, clientId: 'run:x' }))).toBe('FORBIDDEN');
    expect(await codeOf(Q.userAccessEndRecords({}, {}, { ...admin, appId: 'a' }))).toBe('FORBIDDEN');
    // A session-bound administrator keeps their roles, so the session arm is what refuses it.
    expect(await codeOf(Q.userAccessEndRecords({}, {}, { ...admin, sessionId: 's-9637' }))).toBe('FORBIDDEN');
    expect(await Q.userAccessEndRecords({}, {}, admin)).toHaveLength(1);
    // A deleted account's records are still found by its id.
    await db.user.update({ where: { id: w.sue.id }, data: { deletedAt: new Date() } });
    expect(await Q.userAccessEndRecords({}, { userRef: w.sue.id }, admin)).toHaveLength(1);
  });
});

// ── the amendment: half-finished acts ───────────────────────────────────────────────────────────────────────────

describe('#9637 amendment: half-finished acts that would give access back are removed', () => {
  it('a started add-a-sign-in, a started passkey ceremony, a waiting passkey confirmation and an unspent merge approval', async () => {
    const soon = new Date(Date.now() + 600_000);
    const hex = () => randomBytes(32).toString('hex');
    await db.providerLinkLeg.create({ data: { id: generateId(), userId: w.sue.id, provider: 'google', method: 'google', browserNonceHash: hex(), expiresAt: soon } });
    await db.passkeyCeremony.create({ data: {
      id: generateId(), userId: w.sue.id, purpose: 'REGISTER', browserNonceHash: hex(), challengeHash: hex(), expiresAt: soon,
      userHandle: randomBytes(32), kind: 'first', registrationMethod: 'github', signInBrowserHash: hex(),
    } });
    await db.actConfirmationRequest.create({ data: { id: generateId(), act: 'API_KEY_MINT', requesterId: w.sue.id, expiresAt: soon, terms: {} } });
    await db.userMergeConsent.create({ data: { proofHash: `p-${generateId()}`, sourceUserId: w.olga.id, targetUserId: w.sue.id, requestedBy: w.admin.id, expiresAt: soon } });
    const result = await endAccess(w.sue.id);
    expect(result.ended.pendingActs).toBe(4);
    expect(await db.providerLinkLeg.count({ where: { userId: w.sue.id } })).toBe(0);
    expect(await db.passkeyCeremony.count({ where: { userId: w.sue.id } })).toBe(0);
    expect(await db.actConfirmationRequest.count({ where: { requesterId: w.sue.id } })).toBe(0);
    expect(await db.userMergeConsent.count()).toBe(0);
  });
});

// ── (8) no added query ──────────────────────────────────────────────────────────────────────────────────────────

describe('#9637 (8): the check reads the row the credential step already reads', () => {
  async function opsOf(bearer: string): Promise<number> {
    const scope = newWorkScope('graphql');
    await runInWorkScope(scope, async () => {
      await resolveCredentialContextWithStatus({ headers: { authorization: `Bearer ${bearer}` }, ip: '127.0.0.1' } as unknown as Request, db).catch(() => undefined);
    });
    await drainNodeUsage(db);
    return scope.dbOps;
  }
  // As main counts them (suspensionQueryCount9623.test.ts): a sign-in token with a sign-in row costs 2, a key 2.
  it('a sign-in token and an API key cost what they cost before, before and after the act', async () => {
    expect({ jwt: await opsOf(w.jwt), key: await opsOf(w.olgaKey), noSid: await opsOf(w.olgaJwt) }).toEqual({ jwt: 2, key: 2, noSid: 1 });
    await endAccess(w.sue.id);
    // Ended: its sign-in row is ended too, so the token is refused at the first read and costs less.
    expect(await opsOf(w.jwt)).toBeLessThanOrEqual(2);
  });
});

// ── every place that signs a person's sign-in token carries the number ─────────────────────────────────────────

describe('#9637: every sign site carries `ae`', () => {
  const SRC = fileURLToPath(new URL('..', import.meta.url).href.replace(/composition\/$/, ''));
  function sources(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { if (name !== 'generated' && name !== 'test') sources(p, out); continue; }
      if (name.endsWith('.ts') && !name.endsWith('.test.ts')) out.push(p);
    }
    return out;
  }
  it('each signJwt call outside tests stamps `ae` from the account row, or is an impersonation (`imp`)', () => {
    const calls: string[] = [];
    for (const f of sources(SRC)) {
      const text = readFileSync(f, 'utf8');
      for (let i = text.indexOf('signJwt('); i !== -1; i = text.indexOf('signJwt(', i + 1)) {
        if (text.slice(Math.max(0, i - 25), i).includes('function')) continue;
        const call = text.slice(i, text.indexOf(');', i));
        // The value is the account's own number (`<row>.accessEpoch`), not a constant such as 0.
        calls.push(`${f.slice(SRC.length)}: ${/\bae:\s*\w+\.accessEpoch\b|\bimp\b/.test(call) ? 'ok' : 'MISSING'}`);
      }
    }
    expect(calls.length).toBeGreaterThanOrEqual(8);
    expect(calls.filter((c) => c.endsWith('MISSING'))).toEqual([]);
  });

  /**
   * A source with its comments removed, string-aware (amalit-server#9869): a `//` or `/*` inside a '…', "…" or `…` literal is
   * kept as text, so `'https://…'` or `'/auth/*'` cannot swallow the calls after it. Strings are kept, not removed. A text
   * scan is a tripwire, not a parser: a regex literal holding a quote or a comment opener is not recognised, and each checked
   * file therefore also asserts it found at least one read (below), so a strip that eats everything fails instead of passing.
   * Because strings are kept, a string that holds `signInTokenEnded(` (a log line, an error message) counts as a check: that
   * limit errs the quiet way, a check counted that is not one, and nothing below tells the two apart (amalit-server#9901).
   */
  const withoutComments = (text: string): string => {
    let out = '';
    for (let i = 0; i < text.length;) {
      const c = text[i]!, next = text[i + 1];
      if (c === '/' && next === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
      if (c === '/' && next === '*') { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 2; out += ' '; continue; }
      if (c === "'" || c === '"' || c === '`') {
        let j = i + 1;
        // A quote or double quote string ends at its quote or at the end of its line; a template literal only at its backtick.
        while (j < text.length && text[j] !== c && (c === '`' || text[j] !== '\n')) j += text[j] === '\\' ? 2 : 1;
        out += text.slice(i, j + 1);
        i = j + 1;
        continue;
      }
      out += c;
      i++;
    }
    return out;
  };
  /** The number of calls of a function in a source, its own declaration left out. */
  const callsOf = (text: string, call: RegExp): number => (withoutComments(text).replace(/(?:async )?function (?:verify(?:Authenticated)?Jwt|signInTokenEnded)\(/g, '').match(call) ?? []).length;
  it('the counter counts calls and leaves a declaration out (it can fail)', () => {
    const one = 'export async function verifyJwt(t) {}\nconst a = await verifyJwt(x); if (await signInTokenEnded(a)) return;';
    expect(callsOf(one, /\bverifyJwt\(/g)).toBe(1);
    expect(callsOf(one, /\bsignInTokenEnded\(/g)).toBe(1);
    expect(callsOf(one + '\nconst b = await verifyJwt(y);', /\bverifyJwt\(/g)).toBe(2);
    // A call named in a comment is not a call; and a file with two reads and one check is the failure the per-call count exists for.
    expect(callsOf('// verifyJwt(x)\n/* verifyJwt(y) */ const a = 1;', /\bverifyJwt\(/g)).toBe(0);
    const twoReadsOneCheck = 'await verifyJwt(a); await verifyJwt(b); if (await signInTokenEnded(a)) return;';
    expect(callsOf(twoReadsOneCheck, /\bverifyJwt\(/g)).toBeGreaterThan(callsOf(twoReadsOneCheck, /\bsignInTokenEnded\(/g));
    // amalit-server#9869: a comment opener inside a string is not a comment. `'https://…'` must not eat the rest of its line,
    // and `'/auth/*'` must not open a block that a later real comment closes, taking the calls between with it.
    expect(callsOf("const u = 'https://example.test'; await verifyJwt(a);", /\bverifyJwt\(/g)).toBe(1);
    const glob = "const r = '/auth/*'; await verifyJwt(a);\nif (await signInTokenEnded(a)) return; /* a real comment */";
    expect(callsOf(glob, /\bverifyJwt\(/g)).toBe(1);
    expect(callsOf(glob, /\bsignInTokenEnded\(/g)).toBe(1);
    expect(callsOf('const t = `//${host}`; await verifyJwt(a); const d = "/*"; await verifyJwt(b); // verifyJwt(c)', /\bverifyJwt\(/g)).toBe(2);
    // An escaped quote does not end its string early, and a comment after the string is still a comment.
    expect(callsOf("const q = 'it\\'s /* not'; await verifyJwt(a); /* verifyJwt(b) */", /\bverifyJwt\(/g)).toBe(1);
  });

  // The verify side. Each file that verifies a person's sign-in token also asks `signInTokenEnded`, so a
  // new reader of the token cannot skip the number. A new verifier must be added here, with its check.
  it('each reader of a sign-in token checks the number; raw jwtVerify is only for other tokens', () => {
    const verifiers: Record<string, boolean> = {};
    const raw: string[] = [];
    for (const f of sources(SRC)) {
      const rel = f.slice(SRC.length);
      const text = readFileSync(f, 'utf8');
      if (/\bverifyAuthenticatedJwt\(|\bverifyJwt\(/.test(text.replace(/(async )?function verify(Authenticated)?Jwt\(/g, ''))) {
        verifiers[rel] = text.includes('signInTokenEnded(');
      }
      if (/\bjwtVerify\(/.test(text)) raw.push(rel);
    }
    expect(verifiers).toEqual({
      // verifyAuthenticatedJwt itself (verifyJwt plus the sign-in row): its callers below check the number.
      'modules/auth/auth/signIn.ts': false,
      'modules/auth/middleware/auth.ts': true, // resolveJwt: /graphql, /mcp, every route behind the credential step
      'modules/auth/api/sessionRoutes.ts': true, // GET /auth/me
      'modules/auth/auth/oauth.ts': true, // the consent page's cookie
      'modules/auth/auth/authRate.ts': true, // rate attribution
      'modules/platform/integrations/mailboxConnect.ts': true, // POST /auth/<provider>/start
    });
    // #9839 (2): per call, not per file: a second reader of the token in a file that checks once would pass the line above.
    for (const rel of Object.keys(verifiers).filter((r) => verifiers[r])) {
      const text = readFileSync(join(SRC, rel), 'utf8');
      const reads = callsOf(text, /\b(?:verifyAuthenticatedJwt|verifyJwt)\(/g);
      // amalit-server#9869: the file was listed because it reads the token, so the counter must find a read: a counter that sees
      // nothing would otherwise pass `0 <= 0`.
      expect(reads, `${rel}: reads of the token found by the counter`).toBeGreaterThan(0);
      expect(reads, `${rel}: reads of the token`).toBeLessThanOrEqual(callsOf(text, /\bsignInTokenEnded\(/g));
    }
    // jwt.ts verifies our own tokens for verifyJwt; Apple's and Google's ID tokens and the webhook's own token are not
    // a person's sign-in.
    expect(raw.sort()).toEqual(['modules/auth/auth/apple.ts', 'modules/auth/auth/google.ts', 'modules/auth/auth/jwt.ts', 'modules/platform/api/webhooks.ts']);
  });
});

describe('#9839 (2): pins the first review of End access left open', () => {
  it('/oauth/token has no refresh-token grant: it is refused, issues no key, and discovery does not offer it (BLIND P2-2)', async () => {
    await db.oAuthClient.create({ data: { clientId: 'client-9839', clientName: 'C', redirectUris: ['https://c.example/cb'] } });
    const keys = () => db.userApiKey.count();
    const before = await keys();
    for (const refresh of [w.oauthKey, 'a-refresh-token', '']) {
      const res = await fetch(`${base}/oauth/token`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh, client_id: 'client-9839' }).toString(),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error?: string }).error).toBe('unsupported_grant_type');
    }
    expect(await keys()).toBe(before);
    const meta = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as { grant_types_supported?: string[] };
    expect(meta.grant_types_supported).toEqual(['authorization_code']);
  });

  it('the records: several people have records, a ref finds only its own, an invalid ref raises, and a deleted account still finds its own', async () => {
    await endAccess(w.sue.id, 'sue one');
    await endAccess(w.olga.id, 'olga one');
    await endAccess(w.sue.id, 'sue two');
    const admin = await portalPersonCtx(db, w.admin.id);
    const reasons = async (userRef?: string) => (await Q.userAccessEndRecords({}, userRef ? { userRef } : {}, admin)).map((r: { reason: string }) => r.reason).sort();
    expect(await reasons()).toEqual(['olga one', 'sue one', 'sue two']);
    expect(await reasons(w.sue.id)).toEqual(['sue one', 'sue two']);
    expect(await reasons(w.olga.id)).toEqual(['olga one']);
    // Only "no such person" falls back to the text as an id (a bare name that names nobody finds none); a ref of no valid shape (a URN of
    // the wrong kind, a NUL) is refused, never read as an id and answered with an empty list.
    expect(await reasons('nobody-by-this-name')).toEqual([]);
    // The shape refusal itself (`UrnNotQualifiedError`), not any error: a driver fault would also raise, and proves nothing about the ref.
    for (const invalid of ['hrn:user:', 'hrn:node:a:b:c', 'not\u0000a-ref']) {
      await expect(Q.userAccessEndRecords({}, { userRef: invalid }, admin), JSON.stringify(invalid)).rejects.toBeInstanceOf(UrnNotQualifiedError);
    }
    // amalit-server#9869: and the code a client receives for it, through /graphql and its error mapping (urnNotQualified,
    // memoryOnlyErrorMappings.ts), as an administrator on a fresh portal sign-in. The valid ref first: it proves the bearer passes
    // the records' gate, so the refusals below are the ref's, not FORBIDDEN.
    const adminBearer = await tokenOf(w.admin.id, { roles: ['ADMIN'], login: { at: Date.now() - 60_000, method: 'github' } });
    const overHttp = async (userRef: string) => {
      const res = await fetch(`${base}/graphql`, {
        method: 'POST', headers: { authorization: `Bearer ${adminBearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'query ($r: ID) { userAccessEndRecords(userRef: $r) { reason } }', variables: { r: userRef } }),
      });
      return await res.json() as { data?: { userAccessEndRecords?: Array<{ reason: string }> } | null; errors?: Array<{ extensions?: { code?: string } }> };
    };
    expect((await overHttp(w.sue.id)).data?.userAccessEndRecords?.map((r) => r.reason).sort()).toEqual(['sue one', 'sue two']);
    for (const invalid of ['hrn:user:', 'hrn:node:a:b:c', 'not\u0000a-ref']) {
      const json = await overHttp(invalid);
      expect(json.data?.userAccessEndRecords, JSON.stringify(invalid)).toBeUndefined();
      expect(json.errors?.map((e) => e.extensions?.code), JSON.stringify(invalid)).toEqual(['URN_NOT_QUALIFIED']);
    }
    // A deleted account's id finds only its own records, among the others; an id nobody has finds none.
    await db.user.update({ where: { id: w.olga.id }, data: { deletedAt: new Date() } });
    expect(await reasons(w.olga.id)).toEqual(['olga one']);
    expect(await reasons(generateId())).toEqual([]);
  });

  /**
   * amalit-server#9869, #9901: runs `body` with RESEND_API_KEY stubbed to '' (so a notice pass settles as UNAVAILABLE) and
   * console.error silenced, and puts both back whatever `body` does, a throw included. RESEND_API_KEY alone is put back:
   * unstubbing every variable here would also clear the ones the file's beforeEach stubs.
   */
  const withSendingOffAndQuiet = async <T>(body: (logged: MockInstance<typeof console.error>) => Promise<T>): Promise<T> => {
    const resendBefore = process.env.RESEND_API_KEY;
    vi.stubEnv('RESEND_API_KEY', '');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      return await body(logged);
    } finally { logged.mockRestore(); vi.stubEnv('RESEND_API_KEY', resendBefore); }
  };

  it('a throw inside the notice test puts back RESEND_API_KEY and console.error (amalit-server#9901)', async () => {
    const before = process.env.RESEND_API_KEY;
    try {
      for (const value of ['sentinel-9901', undefined]) {
        vi.stubEnv('RESEND_API_KEY', value);
        await expect(withSendingOffAndQuiet(async () => {
          // After an await, so a helper that returns body() unawaited runs its finally first and this check fails.
          await Promise.resolve();
          expect([process.env.RESEND_API_KEY, vi.isMockFunction(console.error)]).toEqual(['', true]);
          throw new Error('a throw inside the notice loop (#9901)');
        })).rejects.toThrow('a throw inside the notice loop (#9901)');
        expect([process.env.RESEND_API_KEY, vi.isMockFunction(console.error)], String(value)).toEqual([value, false]);
      }
    } finally { vi.stubEnv('RESEND_API_KEY', before); }
  });

  it('the two notice passes have a try each: a failing deletion pass does not skip the End access notices', async () => {
    await endAccess(w.sue.id);
    expect((await db.userAccessEndNotice.findMany()).map((n) => n.status)).toEqual(['PENDING']);
    // The deletion pass reads its table first; a database whose table read fails makes that pass throw.
    const broken = new Proxy(db, {
      get: (target, prop, receiver) => prop === 'userDeletionNotice'
        ? { findMany: async () => { throw new Error('deletion table unreadable (#9839 pin)'); }, updateMany: async () => ({ count: 0 }) }
        : Reflect.get(target, prop, receiver),
    });
    // amalit-server#9869: a throw anywhere below (the loop's start, the timer advance, the wait) restores the spy and the stub;
    // the test above throws inside the helper and checks both (#9901).
    await withSendingOffAndQuiet(async (logged) => {
      let status = 'PENDING';
      vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
      try {
        startUserDeletionNoticeLoop(broken as unknown as typeof db, { intervalMs: 60_000, initialDelayMs: 10 });
        await vi.advanceTimersByTimeAsync(20);
        vi.clearAllTimers();
      } finally { vi.useRealTimers(); }
      for (let i = 0; i < 100 && status === 'PENDING'; i++) {
        status = (await db.userAccessEndNotice.findFirstOrThrow()).status;
        if (status === 'PENDING') await new Promise((r) => setTimeout(r, 50));
      }
      // Not configured to send, so the pass settles it as UNAVAILABLE: it ran, which is the point.
      expect(status).toBe('UNAVAILABLE');
      // The deletion pass failed for the reason the fake gives, and said so.
      expect(logged).toHaveBeenCalledWith('[user-deletion-notice] pass failed:', expect.objectContaining({ message: expect.stringContaining('deletion table unreadable') }));
    });
  }, 20_000);
});
