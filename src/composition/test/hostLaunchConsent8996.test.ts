/**
 * amalit-server#8996 (S5 of #1880; QME A): a host-launched agent starts with NO personal token on the host. The launch
 * grant is the ticket, the holder's host launch permission the standing; `redeemLaunchGrant` binds on the holder's behalf
 * and answers the session credential once. Over the real HTTP server (GraphQL; the credential on GraphQL and MCP), with
 * Xan's amended scope (gate 2026-12-27T11:46:17Z, items 1-7) pinned item by item.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey, mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { serveEveryAgent } from '../../modules/platform/test/servedBootPrompt.js';
import { acceptWorkerSessionCredential, hashWorkerSessionCredential, recordCredentialSwitchOn, resetCredentialSwitchOnMemo } from '../../modules/platform/lib/workerSessionCredential.js';
import { withAuthorizedTx } from '../../modules/auth/api/graphql/schema/authorizedTx.js';
import { GRAPHQL_ADMISSION_DEFAULTS } from '../api/graphql/admission.js';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { joinHostForKey } from '../../modules/team/test/agentTeamHost.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { endUserAccess } from '../../modules/platform/controller/operations/endUserAccess.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
const saved = { [SWITCH]: process.env[SWITCH], MCP_SERVING_MODE: process.env.MCP_SERVING_MODE };
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let server: Server, baseUrl: string;
let org: { id: string; urn: string }, app: { id: string; urn: string }, agentId: string;
let manager: string, holder: string, holderKey: string;
let kit: string, ada: string;
let orca1: { id: string; raw: string };

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => closeServerIfStarted(server));
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
});

async function mkKey(label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  const row = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
  return { id: row.id, raw };
}
const keyCtx = (k: { id: string }): Context => ({ workerCredential: null, db, appId: app.id, appKeyId: k.id, organizationId: org.id, roles: [] }) as Context;

beforeEach(async () => {
  process.env[SWITCH] = 'true';
  await cleanDb(db);
  resetCredentialSwitchOnMemo();
  await recordCredentialSwitchOn(db);
  const n = generateId().slice(-8).toLowerCase();
  org = await db.organization.create({ data: { name: 'Consent', urn: `consent-${n}.example` }, select: { id: true, urn: true } });
  manager = (await db.user.create({ data: { handle: `mgr-${n}`, roles: ['READER'] } })).id;
  holder = (await db.user.create({ data: { handle: `hld-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(manager))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  await db.appMember.create({ data: { appId: app.id, userId: holder, role: 'member' } });
  kit = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Kit', slug: 'kit', heldByUserId: holder, heldAt: new Date() } })).id;
  ada = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Ada', slug: 'ada', heldByUserId: holder, heldAt: new Date() } })).id;
  orca1 = await mkKey('orca1');
  await joinHostForKey(db, orca1.id, 'orca1');
  await M.grantAppKeyScope({}, { id: orca1.id, scope: 'host:operate', hostId: 'orca1' }, ctx(manager));
  await M.registerHost({}, {
    input: { appRef: app.id, label: 'Orca', pollIntervalSeconds: 600, workers: [
      { worker: kit, family: 'claude', worktrees: ['hadron-server/kit'] },
      { worker: ada, family: 'claude', worktrees: ['hadron-server/ada'] },
    ] },
  }, keyCtx(orca1));
  await serveEveryAgent(db);
  holderKey = (await mintUserApiKey(db, { userId: holder, label: 't', createdBy: holder, issuedVia: 'portal' })).rawKey;
});

const http = async (path: string, token: string | null, body: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(baseUrl + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
  });
  const text = await res.text();
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  let json: any = null;
  try { json = JSON.parse(data.length ? data[data.length - 1] : text); } catch { /* not JSON */ }
  return { status: res.status, json };
};
const gql = (token: string | null, query: string, variables: Record<string, unknown> = {}) => http('/graphql', token, { query, variables });
const codeOf = (r: { json: any }) => r.json?.errors?.[0]?.extensions?.code;
const STATUS = '{ authenticationStatus }';

async function mcpSays(token: string, mode: 'sessionless' | 'sessionful'): Promise<number> {
  const call = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'amalit_whoami', arguments: {} } };
  if (mode === 'sessionless') { process.env.MCP_SERVING_MODE = 'sessionless'; return (await http('/mcp', token, call)).status; }
  delete process.env.MCP_SERVING_MODE;
  const init = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
  });
  await init.text();
  if (init.status !== 200) return init.status;
  return (await http('/mcp', token, call, { 'mcp-session-id': init.headers.get('mcp-session-id')! })).status;
}

/** A manager's start of `worker` on orca1, collected by the host: its operation and grant. */
async function collectedStart(worker = kit) {
  const op = await M.issueHostOperation({}, { input: { appRef: app.id, hostId: 'orca1', worker, type: 'worker.start', args: { worktree: worker === kit ? 'hadron-server/kit' : 'hadron-server/ada', family: 'claude' } } }, ctx(manager));
  const got = (await M.collectHostOperations({}, { appRef: app.id }, keyCtx(orca1))).find((o: { id: string }) => o.id === op.id);
  return { opId: op.id as string, grant: got.launchGrant as string };
}

const REDEEM = `mutation($input: RedeemLaunchGrantInput!) {
  redeemLaunchGrant(input: $input) { id workerId userId launchHostId credential credentialAccepted } }`;
const redeem = (grant: string, extra: Record<string, unknown> = {}, token: string | null = null, hostId = 'orca1') =>
  gql(token, REDEEM, { input: { id: generateId(), tool: 'vitest', launchGrant: grant, hostId, ...extra } });
const GIVE = 'mutation($appRef: String!, $hostId: String!) { giveHostLaunchConsent(input: { appRef: $appRef, hostId: $hostId }) { id appId appUrn hostId givenAt withdrawnAt withdrawnReason } }';
const give = (token: string, hostId = 'orca1') => gql(token, GIVE, { appRef: app.urn, hostId });
const WITHDRAW = 'mutation($id: ID!) { withdrawHostLaunchConsent(id: $id) { id withdrawnAt withdrawnReason } }';
const withdraw = (token: string, id: string) => gql(token, WITHDRAW, { id });
const spent = async (opId: string) => (await db.launchGrant.findFirstOrThrow({ where: { operationId: opId } })).consumedAt !== null;
const grantRow = (opId: string) => db.launchGrant.findFirstOrThrow({ where: { operationId: opId } });
/** A start's grant is dead after a refused start (note: it makes a second redemption, a state-changing call, to prove it): revoked (the SDL: a failed start revokes its grant), never spent. */
async function expectGrantRevoked(opId: string, grant: string) {
  const row = await grantRow(opId);
  expect(row.revokedAt).not.toBeNull();
  expect(row.consumedAt).toBeNull();
  // And it is not redeemable a second time: one answer, the same as for a grant never issued.
  expect(codeOf(await redeem(grant))).toBe('LAUNCH_GRANT_INVALID');
}
const opStatus = async (opId: string) => (await db.hostOperation.findUniqueOrThrow({ where: { id: opId } })).status;

describe('the invariants files', () => {
  it('ship verbatim in the migration, and post-push includes the new one', () => {
    const read = (path: string) => readFileSync(new URL(`../../../prisma/${path}`, import.meta.url), 'utf8');
    // #9637 widened the reasons (`access-ended`): the file now ships verbatim in that migration.
    const migration = read('migrations/20261231090000_user_access_end/migration.sql');
    expect(migration).toContain(read('host-launch-consent-invariants.sql'));
    // #8997: the credential's invariants file ships whole in its newest migration since S6 (workerSessionCredential1880.test.ts).
    expect(read('migrations/20261228130000_worker_session_credential_reissue/migration.sql')).toContain(read('worker-session-credential-invariants.sql'));
    expect(read('post-push.sql')).toContain('\\ir host-launch-consent-invariants.sql');
  });
});

describe('item 4: while the switch is off', () => {
  it('redeemLaunchGrant refuses without spending the grant, and the holder\'s-token start still works', async () => {
    process.env[SWITCH] = 'false';
    expect((await give(holderKey)).json.data.giveHostLaunchConsent.hostId).toBe('orca1');
    const { opId, grant } = await collectedStart();
    expect(codeOf(await redeem(grant))).toBe('LAUNCH_REDEEM_UNAVAILABLE');
    expect(await spent(opId)).toBe(false);
    const s = await gql(holderKey, 'mutation($input: SessionInput!) { startSession(input: $input) { id workerId credential credentialAccepted } }', {
      input: { id: generateId(), tool: 'vitest', launchGrant: grant },
    });
    expect(s.json.data.startSession).toMatchObject({ workerId: kit, credential: null, credentialAccepted: false });
    expect(await spent(opId)).toBe(true);
  });
});

describe('redemption with no personal token on the host', () => {
  it('binds on the holder\'s behalf and answers the credential once; the server keeps its hash; it works on GraphQL and MCP', async () => {
    const consentId = (await give(holderKey)).json.data.giveHostLaunchConsent.id;
    const { opId, grant } = await collectedStart();
    const r = await redeem(grant);
    expect(r.json.errors).toBeUndefined();
    const s = r.json.data.redeemLaunchGrant;
    expect(s).toMatchObject({ workerId: kit, userId: holder, launchHostId: 'orca1', credentialAccepted: true });
    expect(s.credential).toMatch(/^hdr_wsc_[0-9a-f]{64}$/);
    expect(await spent(opId)).toBe(true);
    const row = await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: s.id } });
    expect(row).toMatchObject({ issuedVia: 'launch', lineageKind: 'launch-consent', lineageLaunchConsentId: consentId, holderUserId: holder, revokedAt: null });
    expect(row.keyHash).toBe(hashWorkerSessionCredential(s.credential));
    expect(JSON.stringify(row)).not.toContain(s.credential);
    // Once: a read of the same session carries none.
    const again = await gql(holderKey, 'query($id: ID!) { session(id: $id) { credential credentialAccepted } }', { id: s.id });
    expect(again.json.data?.session ?? { credential: null, credentialAccepted: false }).toEqual({ credential: null, credentialAccepted: false });
    expect((await gql(s.credential, STATUS)).json.data.authenticationStatus).toBe('AUTHENTICATED');
    for (const mode of ['sessionless', 'sessionful'] as const) expect(await mcpSays(s.credential, mode), mode).toBe(200);
  });

  it('refuses any bearer without spending the grant: the host key, the holder\'s own key', async () => {
    await give(holderKey);
    const { opId, grant } = await collectedStart();
    expect(codeOf(await redeem(grant, {}, orca1.raw))).toBe('REDEEM_TAKES_NO_BEARER');
    expect(codeOf(await redeem(grant, {}, holderKey))).toBe('REDEEM_TAKES_NO_BEARER');
    // A worker session's credential too (refused at its surface, or here): never a redemption.
    await give(holderKey);
    const own = (await redeem((await collectedStart(ada)).grant)).json.data.redeemLaunchGrant.credential as string;
    expect(['FORBIDDEN', 'REDEEM_TAKES_NO_BEARER']).toContain(codeOf(await redeem(grant, {}, own)));
    expect(await spent(opId)).toBe(false);
    expect((await redeem(grant)).json.data.redeemLaunchGrant.workerId).toBe(kit);
  });

  it('item 1: one refusal, the start untouched, for a grant unknown, used, for another host or another worker', async () => {
    await give(holderKey);
    const { opId, grant } = await collectedStart();
    expect(codeOf(await redeem(`hlg_${'0'.repeat(64)}`))).toBe('LAUNCH_GRANT_INVALID');
    expect(codeOf(await redeem(grant, {}, null, 'orca2'))).toBe('LAUNCH_GRANT_INVALID');
    expect(codeOf(await redeem(grant, { workerRef: ada }))).toBe('LAUNCH_GRANT_INVALID');
    // A worker of another App, a URN that names nothing, a malformed ref: the same one answer, never WORKER_NOT_FOUND.
    const elsewhere = await db.app.create({ data: { organizationId: org.id, name: 'Else', urn: `${org.urn}:else` }, select: { id: true } });
    const stranger = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: elsewhere.id, agentId, name: 'Sam', slug: 'sam' } })).id;
    for (const workerRef of [stranger, `hrn:worker:${org.urn}:else:nobody`, 'not a ref']) {
      expect(codeOf(await redeem(grant, { workerRef })), workerRef).toBe('LAUNCH_GRANT_INVALID');
    }
    // The grant's own worker by id is fine (below, the redemption succeeds with none named).
    expect(await spent(opId)).toBe(false);
    expect(await opStatus(opId)).toBe('collected');
    expect((await redeem(grant)).json.data.redeemLaunchGrant.workerId).toBe(kit);
    expect(codeOf(await redeem(grant))).toBe('LAUNCH_GRANT_INVALID');
  });

  it('item 1: an expired grant is the same one refusal', async () => {
    await give(holderKey);
    const { opId, grant } = await collectedStart();
    await db.launchGrant.updateMany({ where: { operationId: opId }, data: { issuedAt: new Date(Date.now() - 2000), expiresAt: new Date(Date.now() - 1000) } });
    expect(codeOf(await redeem(grant))).toBe('LAUNCH_GRANT_INVALID');
  });

  it('item 1: a valid grant with no permission fails the start with its reason', async () => {
    const { opId, grant } = await collectedStart();
    const r = await redeem(grant);
    expect(codeOf(r)).toBe('LAUNCH_REFUSED');
    expect(r.json.errors[0].extensions.reason).toBe('NO_HOST_PERMISSION');
    expect(await opStatus(opId)).toBe('failed');
    expect(await db.session.count({ where: { workerId: kit } })).toBe(0);
    await expectGrantRevoked(opId, grant);
  });

  it('item 1: a permission for another host of the App is no permission for this one', async () => {
    const orca2 = await mkKey('orca2');
    await joinHostForKey(db, orca2.id, 'orca2');
    expect((await give(holderKey, 'orca2')).json.data.giveHostLaunchConsent.hostId).toBe('orca2');
    const { grant } = await collectedStart();
    expect((await redeem(grant)).json.errors[0].extensions.reason).toBe('NO_HOST_PERMISSION');
  });

  it('item 1: a deleted holder with a live permission and grant fails the start (LAUNCH_REFUSED); nothing is bound', async () => {
    await give(holderKey);
    const { opId, grant } = await collectedStart();
    await db.user.update({ where: { id: holder }, data: { deletedAt: new Date() } });
    const r = await redeem(grant);
    expect(codeOf(r)).toBe('LAUNCH_REFUSED');
    expect(await opStatus(opId)).toBe('failed');
    expect(await db.session.count({ where: { workerId: kit } })).toBe(0);
    expect(await db.workerSessionCredential.count()).toBe(0);
    await expectGrantRevoked(opId, grant);
  });

  it('item 1: a changed hold still fails the start with its reason (LAUNCH_REFUSED)', async () => {
    await give(holderKey);
    const { opId, grant } = await collectedStart();
    await db.worker.update({ where: { id: kit }, data: { heldAt: new Date(Date.now() + 5000) } });
    const r = await redeem(grant);
    expect(codeOf(r)).toBe('LAUNCH_REFUSED');
    expect(await opStatus(opId)).toBe('failed');
    await expectGrantRevoked(opId, grant);
  });
});

describe('amalit-server#9637: End access ends the holder\'s host launch permissions', () => {
  async function endHolderAccess() {
    const admin = (await db.user.create({ data: { handle: `adm-${generateId().slice(-8).toLowerCase()}`, roles: ['ADMIN'] } })).id;
    return endUserAccess(db, { actorUserId: admin, targetUserId: holder, reason: 'lost laptop', deliverNotices: async () => {} });
  }
  async function otherHolder() {
    const bea = (await db.user.create({ data: { handle: `bea-${generateId().slice(-8).toLowerCase()}`, roles: ['READER'] } })).id;
    await db.appMember.create({ data: { appId: app.id, userId: bea, role: 'member' } });
    const key = (await mintUserApiKey(db, { userId: bea, label: 'bea', createdBy: bea, issuedVia: 'portal' })).rawKey;
    return { bea, key };
  }

  it('every live permission ends (access-ended), counted; another person\'s for the same host stays; the worker session stays open', async () => {
    const consentId = (await give(holderKey)).json.data.giveHostLaunchConsent.id as string;
    const { grant } = await collectedStart();
    const started = (await redeem(grant)).json.data.redeemLaunchGrant;
    const other = await otherHolder();
    const beaConsent = (await give(other.key)).json.data.giveHostLaunchConsent.id as string;

    const result = await endHolderAccess();
    expect(result.ended.hostLaunchPermissions).toBe(1);
    expect(result.ended.workerCredentials).toBe(1);
    expect(await db.hostLaunchConsent.findUniqueOrThrow({ where: { id: consentId } })).toMatchObject({ withdrawnReason: 'access-ended' });
    expect((await db.hostLaunchConsent.findUniqueOrThrow({ where: { id: beaConsent } })).withdrawnAt).toBeNull();
    expect((await db.session.findUniqueOrThrow({ where: { id: started.id } })).endedAt).toBeNull();
    expect(await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: started.id } })).toMatchObject({ revokedReason: 'lineage-withdrawn' });
    expect((await gql(started.credential, STATUS)).json.data.authenticationStatus).toBe('REFUSED');
  });

  it('a launch grant issued before cannot be redeemed after; after a new sign-in and a new permission, a new one can', async () => {
    await give(holderKey);
    const before = await collectedStart();
    await endHolderAccess();
    expect((await redeem(before.grant)).json.errors[0].extensions.reason).toBe('NO_HOST_PERMISSION');
    expect(await opStatus(before.opId)).toBe('failed');
    // The old key is revoked: it gives no new permission.
    expect((await give(holderKey)).json.data?.giveHostLaunchConsent ?? null).toBeNull();
    // A new key stands for the new sign-in: a new permission, and a new start is redeemed.
    const fresh = (await mintUserApiKey(db, { userId: holder, label: 'new', createdBy: holder, issuedVia: 'portal' })).rawKey;
    expect((await give(fresh)).json.data.giveHostLaunchConsent.withdrawnAt).toBeNull();
    const after = await collectedStart(ada);
    expect((await redeem(after.grant)).json.data.redeemLaunchGrant.workerId).toBe(ada);
  });

  it('the database takes access-ended as a reason, and still refuses a reason outside the set', async () => {
    const consentId = (await give(holderKey)).json.data.giveHostLaunchConsent.id as string;
    await expect(db.$executeRaw`UPDATE host_launch_consents SET withdrawn_at = now(), withdrawn_reason = 'whatever' WHERE id = ${consentId}`)
      .rejects.toThrow(/chk_host_launch_consent_shape/);
    await db.$executeRaw`UPDATE host_launch_consents SET withdrawn_at = now(), withdrawn_reason = 'access-ended' WHERE id = ${consentId}`;
  });
});

describe('items 2 and 3: taking the permission back', () => {
  async function launched(worker = kit) {
    const consentId = (await give(holderKey)).json.data.giveHostLaunchConsent.id as string;
    const { grant } = await collectedStart(worker);
    const s = (await redeem(grant)).json.data.redeemLaunchGrant;
    return { consentId, sessionId: s.id as string, raw: s.credential as string };
  }

  it('ends the sessions started under it and their credentials, on GraphQL and MCP; a start after it is refused', async () => {
    const { consentId, sessionId, raw } = await launched();
    const w = await withdraw(holderKey, consentId);
    expect(w.json.data.withdrawHostLaunchConsent).toMatchObject({ id: consentId, withdrawnReason: 'withdrawn' });
    expect((await db.session.findUniqueOrThrow({ where: { id: sessionId } })).endedAt).not.toBeNull();
    expect(await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId } })).toMatchObject({ revokedReason: 'lineage-withdrawn' });
    expect((await gql(raw, STATUS)).json.data.authenticationStatus).toBe('REFUSED');
    for (const mode of ['sessionless', 'sessionful'] as const) expect(await mcpSays(raw, mode), mode).toBe(401);
    const { opId, grant } = await collectedStart(ada);
    expect((await redeem(grant)).json.errors[0].extensions.reason).toBe('NO_HOST_PERMISSION');
    expect(await opStatus(opId)).toBe('failed');
  });

  // The doc comment of `hostLaunchConsent.ts` (#9019 item 1): a withdrawal ends every session any credential ever issued
  // under the permission belongs to, even one whose credential was revoked already, and only those still open.
  it('ends the session of an already revoked credential, and leaves a session that had ended before as it was', async () => {
    const a = await launched(kit);
    const b = await launched(ada);
    // Both sessions were started under the one permission: the withdrawal below reaches B's through the same consent as A's.
    expect(b.consentId).toBe(a.consentId);
    // A's credential was revoked for another reason; its session is still open.
    await db.$executeRaw`UPDATE worker_session_credentials SET revoked_at = now(), revoked_reason = 'hold-changed' WHERE session_id = ${a.sessionId}`;
    const openBefore = await db.session.findUniqueOrThrow({ where: { id: a.sessionId } });
    expect(openBefore.endedAt).toBeNull();
    // B's session ended on its own before the withdrawal.
    await db.$executeRaw`UPDATE sessions SET ended_at = now() - interval '1 hour', end_reason = 'ended' WHERE id = ${b.sessionId}`;
    const before = await db.session.findUniqueOrThrow({ where: { id: b.sessionId } });
    expect((await withdraw(holderKey, a.consentId)).json.errors).toBeUndefined();
    const ended = await db.session.findUniqueOrThrow({ where: { id: a.sessionId } });
    expect(ended.endedAt).not.toBeNull();
    expect(ended.endReason).toBe('ended'); // the withdrawal's own stamp on a session it ends
    // The credential's earlier reason stands (a revocation is written once).
    expect((await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: a.sessionId } })).revokedReason).toBe('hold-changed');
    const after = await db.session.findUniqueOrThrow({ where: { id: b.sessionId } });
    expect(after.endedAt).toEqual(before.endedAt);
    expect(after.endReason).toBe(before.endReason);
  });

  it('is final: given again is a new permission, and the old credential stays refused', async () => {
    const { consentId, raw } = await launched();
    await withdraw(holderKey, consentId);
    const again = (await give(holderKey)).json.data.giveHostLaunchConsent;
    expect(again.id).not.toBe(consentId);
    expect(again.withdrawnAt).toBeNull();
    expect((await gql(raw, STATUS)).json.data.authenticationStatus).toBe('REFUSED');
    // And the earlier giving cannot be revived in the database either.
    await expect(db.hostLaunchConsent.update({ where: { id: consentId }, data: { withdrawnAt: null, withdrawnReason: null } }))
      .rejects.toThrow(/withdrawn once/);
  });

  it('a withdrawal the credential was not stamped for is still seen on the next request (checked every request)', async () => {
    const { consentId, sessionId, raw } = await launched();
    await db.$executeRaw`UPDATE host_launch_consents SET withdrawn_at = now(), withdrawn_reason = 'withdrawn' WHERE id = ${consentId}`;
    expect((await gql(raw, STATUS)).json.data.authenticationStatus).toBe('REFUSED');
    expect(await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId } })).toMatchObject({ revokedReason: 'lineage-withdrawn' });
  });

  it('raced with a redemption, never leaves a live credential or an open session under a withdrawn permission', async () => {
    for (const worker of [kit, ada, kit, ada]) {
      await db.session.updateMany({ where: { endedAt: null }, data: { endedAt: new Date() } });
      await db.hostOperation.updateMany({ where: { status: { in: ['issued', 'collected'] } }, data: { status: 'failed', failureReason: 'test' } }).catch(() => undefined);
      const consentId = (await give(holderKey)).json.data.giveHostLaunchConsent.id as string;
      const { grant } = await collectedStart(worker);
      await Promise.all([redeem(grant), withdraw(holderKey, consentId)]);
      expect(await db.workerSessionCredential.count({ where: { lineageLaunchConsentId: consentId, revokedAt: null } })).toBe(0);
      const sessions = await db.workerSessionCredential.findMany({ where: { lineageLaunchConsentId: consentId }, select: { sessionId: true } });
      expect(await db.session.count({ where: { id: { in: sessions.map((c) => c.sessionId) }, endedAt: null } })).toBe(0);
    }
  });

  it('raced with the session\'s own end, both commit (no deadlock): the session ended, its credential revoked', async () => {
    for (const worker of [kit, ada]) {
      const { consentId, sessionId } = await launched(worker);
      const end = gql(holderKey, 'mutation($id: ID!) { endSession(id: $id) { id } }', { id: sessionId });
      const [w, e] = await Promise.all([withdraw(holderKey, consentId), end]);
      expect(w.json.errors, JSON.stringify(w.json.errors)).toBeUndefined();
      expect(e.json.errors, JSON.stringify(e.json.errors)).toBeUndefined();
      expect((await db.session.findUniqueOrThrow({ where: { id: sessionId } })).endedAt).not.toBeNull();
      expect((await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId } })).revokedAt).not.toBeNull();
    }
  });

  it('another person\'s permission, or an unknown id, is one answer; withdrawing twice answers it as it stands', async () => {
    const { consentId } = await launched();
    const otherKey = (await mintUserApiKey(db, { userId: manager, label: 't', createdBy: manager, issuedVia: 'portal' })).rawKey;
    expect(codeOf(await withdraw(otherKey, consentId))).toBe('HOST_LAUNCH_CONSENT_NOT_FOUND');
    expect(codeOf(await withdraw(otherKey, 'nope'))).toBe('HOST_LAUNCH_CONSENT_NOT_FOUND');
    expect((await db.hostLaunchConsent.findUniqueOrThrow({ where: { id: consentId } })).withdrawnAt).toBeNull();
    await withdraw(holderKey, consentId);
    expect((await withdraw(holderKey, consentId)).json.data.withdrawHostLaunchConsent.withdrawnReason).toBe('withdrawn');
  });
});

describe('item 7: who gives it, and what else ends it', () => {
  it('a worker session credential and an App key are refused giving and withdrawing it; they read none', async () => {
    const consentId = (await give(holderKey)).json.data.giveHostLaunchConsent.id as string;
    const { grant } = await collectedStart();
    const raw = (await redeem(grant)).json.data.redeemLaunchGrant.credential as string;
    for (const token of [raw, orca1.raw]) {
      expect(codeOf(await give(token))).toBe('FORBIDDEN');
      expect(codeOf(await withdraw(token, consentId))).toBe('FORBIDDEN');
    }
    // The read: the credential is refused it at its surface (#7701's closed list), the App key reads none.
    expect((await gql(raw, '{ myHostLaunchConsents { id } }')).json.errors[0].extensions).toMatchObject({ code: 'FORBIDDEN', reason: 'WORKER_CREDENTIAL_SURFACE' });
    expect((await gql(orca1.raw, '{ myHostLaunchConsents { id } }')).json.data.myHostLaunchConsents).toEqual([]);
    expect((await db.hostLaunchConsent.findUniqueOrThrow({ where: { id: consentId } })).withdrawnAt).toBeNull();
  });

  it('is refused for an App the person may not hold workers of, and for a host not in the App', async () => {
    const outsider = (await db.user.create({ data: { handle: `out-${generateId().slice(-6).toLowerCase()}`, roles: ['READER'] } })).id;
    const outsiderKey = (await mintUserApiKey(db, { userId: outsider, label: 't', createdBy: outsider, issuedVia: 'portal' })).rawKey;
    expect(codeOf(await give(outsiderKey))).toBe('APP_NOT_FOUND');
    expect(codeOf(await give(holderKey, 'orca9'))).toBe('HOST_NOT_FOUND');
    expect(await db.hostLaunchConsent.count()).toBe(0);
  });

  it('one permission per host of one App: giving twice answers the live one', async () => {
    const a = (await give(holderKey)).json.data.giveHostLaunchConsent;
    const b = (await give(holderKey)).json.data.giveHostLaunchConsent;
    expect(b.id).toBe(a.id);
    await expect(db.hostLaunchConsent.create({ data: { appId: app.id, hostId: 'orca1', holderUserId: holder } })).rejects.toThrow(/host_launch_consents_live_uniq|Unique constraint/);
  });

  it('removing the host ends it, and its credentials', async () => {
    const consentId = (await give(holderKey)).json.data.giveHostLaunchConsent.id as string;
    const { grant } = await collectedStart();
    const s = (await redeem(grant)).json.data.redeemLaunchGrant;
    expect(await M.removeAgentTeamHost({}, { input: { appRef: app.id, hostId: 'orca1', force: true } }, ctx(manager))).toBe(true);
    expect(await db.hostLaunchConsent.findUniqueOrThrow({ where: { id: consentId } })).toMatchObject({ withdrawnReason: 'host-removed' });
    expect((await gql(s.credential, STATUS)).json.data.authenticationStatus).toBe('REFUSED');
  });

  it('the holder losing the App ends it', async () => {
    const consentId = (await give(holderKey)).json.data.giveHostLaunchConsent.id as string;
    expect(await M.removeAppMember({}, { appRef: app.id, userRef: holder }, ctx(manager))).toBe(true);
    expect(await db.hostLaunchConsent.findUniqueOrThrow({ where: { id: consentId } })).toMatchObject({ withdrawnReason: 'holder-may-not-hold' });
    // Rejoining does not bring it back.
    await db.appMember.create({ data: { appId: app.id, userId: holder, role: 'member' } });
    const { grant } = await collectedStart();
    expect((await redeem(grant)).json.errors[0].extensions.reason).toBe('NO_HOST_PERMISSION');
  });
});

describe('item 5: the caller\'s own permissions', () => {
  it('lists them, given and withdrawn, newest first, and nobody else\'s', async () => {
    const first = (await give(holderKey)).json.data.giveHostLaunchConsent.id as string;
    await withdraw(holderKey, first);
    const second = (await give(holderKey)).json.data.giveHostLaunchConsent.id as string;
    const mine = (await gql(holderKey, '{ myHostLaunchConsents { id appId appUrn hostId givenAt withdrawnAt withdrawnReason } }')).json.data.myHostLaunchConsents;
    expect(mine.map((c: { id: string }) => c.id)).toEqual([second, first]);
    expect(mine[1]).toMatchObject({ appId: app.id, appUrn: app.urn, hostId: 'orca1', withdrawnReason: 'withdrawn' });
    expect(mine[0].withdrawnAt).toBeNull();
    const otherKey = (await mintUserApiKey(db, { userId: manager, label: 't', createdBy: manager, issuedVia: 'portal' })).rawKey;
    expect((await gql(otherKey, '{ myHostLaunchConsents { id } }')).json.data.myHostLaunchConsents).toEqual([]);
    expect((await gql(null, '{ myHostLaunchConsents { id } }')).json.data?.myHostLaunchConsents ?? []).toEqual([]);
  });
});

describe('the credential row', () => {
  it('keeps its launch lineage fixed, and a launch row must name one', async () => {
    await give(holderKey);
    const { grant } = await collectedStart();
    const s = (await redeem(grant)).json.data.redeemLaunchGrant;
    const row = await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: s.id } });
    await expect(db.workerSessionCredential.update({ where: { id: row.id }, data: { lineageLaunchConsentId: 'other' } }))
      .rejects.toThrow(/written once/);
    await expect(db.workerSessionCredential.create({
      data: {
        sessionId: s.id, workerId: kit, appId: app.id, holderUserId: holder, holdAt: null, revokedAt: new Date(), revokedReason: 'session-ended',
        keyHash: 'e'.repeat(64), keyPreview: 'eeee', issuedVia: 'launch', lineageKind: 'launch-consent',
      },
    })).rejects.toThrow(/chk_worker_session_credential_shape/);
    await expect(db.workerSessionCredential.create({
      data: {
        sessionId: s.id, workerId: kit, appId: app.id, holderUserId: holder, holdAt: null, revokedAt: new Date(), revokedReason: 'session-ended',
        keyHash: 'f'.repeat(64), keyPreview: 'ffff', issuedVia: 'bind', lineageKind: 'token', lineageLaunchConsentId: row.lineageLaunchConsentId,
      },
    })).rejects.toThrow(/chk_worker_session_credential_shape/);
  });
});

// ── amalit-server#9019 (follow-up pins of #9006; tests, with their comments and notes; no production behaviour changed) ──

/** A gate: `open()` releases every `wait`. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

/**
 * Whether a transaction of this database is blocked by the backend `blockerPid` now, seen in `pg_blocking_pids` (not a
 * sleep, and not any waiter of the database): a statement that is only slow is not taken for contention, and a waiter from
 * elsewhere does not count. Read the pid with `SELECT pg_backend_pid()` inside the transaction that holds the lock.
 * Polls for up to 2 s.
 */
async function waitsOnARow(blockerPid: number): Promise<boolean> {
  for (let tries = 0; tries < 40; tries++) {
    const [{ waiting }] = await db.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity a
      WHERE a.datname = current_database() AND ${blockerPid}::int = ANY (pg_blocking_pids(a.pid))`;
    if (waiting > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}
/** The backend pid of the transaction `tx` runs in. */
async function backendPid(tx: { $queryRaw: typeof db.$queryRaw }): Promise<number> {
  const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
  return pid;
}

describe('a redemption reads the holder\'s OWN permission (#9019 item 6)', () => {
  it('another holder of the same App and host having given it is no permission for this grant\'s holder', async () => {
    // B holds a worker of the same App and gives the permission for the same host; A (the holder of Kit) gave none.
    const bea = (await db.user.create({ data: { handle: `bea-${generateId().slice(-6).toLowerCase()}`, roles: ['READER'] } })).id;
    await db.appMember.create({ data: { appId: app.id, userId: bea, role: 'member' } });
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Bea', slug: 'bea', heldByUserId: bea, heldAt: new Date() } });
    const beaKey = (await mintUserApiKey(db, { userId: bea, label: 't', createdBy: bea, issuedVia: 'portal' })).rawKey;
    const theirs = (await give(beaKey)).json.data.giveHostLaunchConsent;
    expect(theirs.hostId).toBe('orca1');
    const { opId, grant } = await collectedStart(kit);
    const r = await redeem(grant);
    expect(codeOf(r)).toBe('LAUNCH_REFUSED');
    expect(r.json.errors[0].extensions.reason).toBe('NO_HOST_PERMISSION');
    // Nothing is issued or bound under B's permission, and B's permission stands untouched.
    expect(await opStatus(opId)).toBe('failed');
    expect(await db.session.count({ where: { workerId: kit } })).toBe(0);
    expect(await db.workerSessionCredential.count()).toBe(0);
    expect((await db.hostLaunchConsent.findUniqueOrThrow({ where: { id: theirs.id } })).withdrawnAt).toBeNull();
    await expectGrantRevoked(opId, grant);
  });
});

describe('the locked check inside the transaction decides the refusal (#9019 item 7)', () => {
  it('a permission withdrawn while the write waits on its permission row is refused (lineage-withdrawn), and nothing is written', async () => {
    const consentId = (await give(holderKey)).json.data.giveHostLaunchConsent.id as string;
    const { grant } = await collectedStart();
    const s = (await redeem(grant)).json.data.redeemLaunchGrant;
    const row = await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: s.id } });
    // The request-time check (the token step) passes.
    expect((await acceptWorkerSessionCredential(db, s.credential)).live).toBe(true);
    const asCredential = { db, userId: holder, roles: [], appId: app.id, sessionId: s.id, workerCredential: { id: row.id, sessionId: s.id, workerId: kit } } as Context; // the real `workerCredential` type: a change of its shape fails tsc here
    // A withdrawal in flight: the permission row is locked and updated, not committed. Direct SQL: it stamps nothing else, so
    // only the permission says the credential is over.
    const inside = gate(); const commit = gate();
    let withdrawerPid = 0;
    const withdrawing = db.$transaction(async (tx) => {
      withdrawerPid = await backendPid(tx);
      await tx.$executeRaw`UPDATE host_launch_consents SET withdrawn_at = now(), withdrawn_reason = 'withdrawn' WHERE id = ${consentId}`;
      inside.open();
      await commit.wait;
    }, { timeout: 30_000 });
    // If the setup statement fails, `withdrawing` rejects: that is the answer, not a wait for a gate nobody opens.
    await Promise.race([inside.wait, withdrawing]);
    let wrote = false;
    let logged: unknown[][] = [];
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const writing = withAuthorizedTx(asCredential, [{ kind: 'user', id: holder }], async () => {}, async () => { wrote = true; }, { timeout: 30_000 })
        .then(() => 'OK', (e: { extensions?: { code?: string } }) => e.extensions?.code ?? String(e));
      // The locked check waits for the withdrawal (it takes the permission FOR SHARE); it does not answer from a stale read.
      expect(await waitsOnARow(withdrawerPid)).toBe(true);
      expect(await Promise.race([writing, new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))])).toBe('waiting');
      commit.open();
      await withdrawing;
      expect(await writing).toBe('FORBIDDEN');
      logged = info.mock.calls.map((c) => [...c]);
    } finally {
      commit.open();
      await withdrawing.catch(() => undefined);
      info.mockRestore();
    }
    expect(wrote).toBe(false);
    expect(logged.filter(([line]) => line === 'worker-session-credential.refused-in-tx'))
      .toEqual([['worker-session-credential.refused-in-tx', { reason: 'lineage-withdrawn' }]]);
  }, 30_000);
});

describe('a signed-in person\'s token is no way to redeem (#9019 item 8)', () => {
  it('a sign-in JWT (and a user API key) answers REDEEM_TAKES_NO_BEARER and leaves the grant unspent', async () => {
    await give(holderKey);
    const { opId, grant } = await collectedStart();
    const jwt = await signJwt({ sub: holder, roles: ['READER'] });
    expect(codeOf(await redeem(grant, {}, jwt))).toBe('REDEEM_TAKES_NO_BEARER');
    expect(codeOf(await redeem(grant, {}, holderKey))).toBe('REDEEM_TAKES_NO_BEARER');
    expect(await spent(opId)).toBe(false);
    expect((await grantRow(opId)).revokedAt).toBeNull();
    expect(await db.session.count({ where: { workerId: kit } })).toBe(0);
    expect((await redeem(grant)).json.data.redeemLaunchGrant.workerId).toBe(kit);
  });

  it('a session cookie is no credential on /graphql (bearer-only by design): it is not read, so it makes no one the caller', async () => {
    await give(holderKey);
    const { grant } = await collectedStart();
    const cookie = `amalit_token=${await signJwt({ sub: holder, roles: ['READER'] })}`;
    const res = await http('/graphql', null, { query: REDEEM, variables: { input: { id: generateId(), tool: 'vitest', launchGrant: grant, hostId: 'orca1' } } }, { cookie });
    // Read as no one: the grant alone redeems, on the holder's behalf under their permission, as it does with no cookie.
    expect(res.json.errors).toBeUndefined();
    expect(res.json.data.redeemLaunchGrant).toMatchObject({ workerId: kit, userId: holder });
    // And the cookie reads nothing as the holder.
    const me = await http('/graphql', null, { query: STATUS }, { cookie });
    expect(me.json.data.authenticationStatus).toBe('ANONYMOUS');
  });
});

describe('withdrawing and ending a session never wait on each other in a cycle (#9019 item 3)', () => {
  it('the session lock held by an end in progress: the withdrawal waits on it, and both commit (no deadlock)', async () => {
    const consentId = (await give(holderKey)).json.data.giveHostLaunchConsent.id as string;
    const { grant } = await collectedStart();
    const sessionId = (await redeem(grant)).json.data.redeemLaunchGrant.id as string;
    // One side held open: a session's own end (the order `revoke_worker_session_credentials_on_end` takes), stopped after it
    // locked the session and before it ends it (which stamps the credential).
    const locked = gate(); const proceed = gate();
    let endingPid = 0;
    const ending = db.$transaction(async (tx) => {
      endingPid = await backendPid(tx);
      await tx.$queryRaw`SELECT id FROM sessions WHERE id = ${sessionId} FOR UPDATE`;
      locked.open();
      await proceed.wait;
      await tx.$executeRaw`UPDATE sessions SET ended_at = now(), end_reason = 'ended' WHERE id = ${sessionId}`;
    }, { timeout: 30_000 });
    // If the setup statement fails, `ending` rejects: that is the answer, not a wait for a gate nobody opens.
    await Promise.race([locked.wait, ending]);
    const withdrawing = withdraw(holderKey, consentId);
    let seen = false;
    try {
      // The other side is seen waiting on the end's backend (the session row it locked), not assumed to be.
      seen = await waitsOnARow(endingPid);
    } finally {
      proceed.open();
    }
    expect(seen).toBe(true);
    const settled = await Promise.allSettled([ending, withdrawing]);
    expect(settled.map((r) => (r.status === 'rejected' ? String((r.reason as Error).message).slice(0, 160) : 'ok'))).toEqual(['ok', 'ok']);
    expect((await withdrawing).json.errors).toBeUndefined();
    expect((await db.session.findUniqueOrThrow({ where: { id: sessionId } })).endedAt).not.toBeNull();
    expect((await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId } })).revokedAt).not.toBeNull();
    expect((await db.hostLaunchConsent.findUniqueOrThrow({ where: { id: consentId } })).withdrawnReason).toBe('withdrawn');
  }, 30_000);
});

describe('the anonymous door (#9019 item 10)', () => {
  it('GraphQL admission covers redeemLaunchGrant: an over-long document is refused before any resolver, the grant unspent', async () => {
    await give(holderKey);
    const { opId, grant } = await collectedStart();
    const padded = `${REDEEM}\n# ${'x'.repeat(GRAPHQL_ADMISSION_DEFAULTS.maxQueryBytes + 1)}`;
    const res = await http('/graphql', null, { query: padded, variables: { input: { id: generateId(), tool: 'vitest', launchGrant: grant, hostId: 'orca1' } } });
    expect(res.status).toBe(413);
    expect(codeOf(res)).toBe('QUERY_TOO_LARGE');
    expect(await spent(opId)).toBe(false);
    expect((await grantRow(opId)).revokedAt).toBeNull();
  });

  it('LAUNCH_REDEEM_UNAVAILABLE tells any caller whether the switch is on: intended, the switch state is no secret', async () => {
    const nonsense = `hlg_${'0'.repeat(64)}`;
    process.env[SWITCH] = 'false';
    expect(codeOf(await redeem(nonsense))).toBe('LAUNCH_REDEEM_UNAVAILABLE');
    process.env[SWITCH] = 'true';
    expect(codeOf(await redeem(nonsense))).toBe('LAUNCH_GRANT_INVALID');
  });
});

/**
 * `text` as code for the item 11 guard: line and block comments blanked (newlines kept, so line numbers hold), so prose that
 * says "redeemed" is not a use. String-aware: a `//` or `/*` inside a '…', "…" or `…` literal (a URL, a glob) opens no
 * comment. Regex-aware: a `/` where an expression may start opens a regex literal, so a `//` or a backtick inside one opens
 * neither a comment nor a template. With `blankLiterals`, the inside of every string, template and regex is also blanked (same
 * length, newlines kept), so brace matching over the result is not thrown by a `{` or `}` in a literal. Not a parser: a
 * template literal's `${…}` is read as plain text, a `/` after `)` or `}` is read as division, and an unterminated quote ends
 * at its line.
 */
function stripComments(text: string, blankLiterals = false): string {
  const REGEX_AFTER = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
  const KEYWORDS_BEFORE_REGEX = /(?:^|[^\w$.])(?:return|typeof|case|do|else|in|of|void|delete|throw|new|instanceof|yield|await)$/;
  const blank = (t: string) => (blankLiterals ? t.replace(/[^\n]/g, ' ') : t);
  let out = '';
  for (let i = 0; i < text.length;) {
    const c = text[i], next = text[i + 1];
    if (c === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
    } else if (c === '\'' || c === '"' || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c && (c === '`' || text[j] !== '\n')) j += text[j] === '\\' ? 2 : 1;
      out += c + blank(text.slice(i + 1, j)) + (text[j] === c ? c : '');
      i = j + 1;
    } else if (c === '/') {
      const before = out.trimEnd();
      const prev = before.slice(-1);
      if (REGEX_AFTER.has(prev) || KEYWORDS_BEFORE_REGEX.test(before)) {
        let j = i + 1, inClass = false;
        while (j < text.length && text[j] !== '\n' && (inClass || text[j] !== '/')) {
          if (text[j] === '\\') j++;
          else if (text[j] === '[') inClass = true;
          else if (text[j] === ']') inClass = false;
          j++;
        }
        out += '/' + blank(text.slice(i + 1, j)) + (text[j] === '/' ? '/' : '');
        i = j + 1;
      } else { out += c; i++; }
    } else { out += c; i++; }
  }
  return out;
}

describe('only redeemLaunchGrant passes `redeemed` to startSession (#9019 item 11)', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return e.name === 'generated' || e.name === 'node_modules' ? [] : files(join(dir, e.name));
    return /\.ts$/.test(e.name) && !/\.(test|d)\.ts$/.test(e.name) ? [join(dir, e.name)] : [];
  });
  /** The text of the block that opens at the first `{` after `from`, by brace matching (braces in a string, template or regex literal do not count). */
  const block = (text: string, from: number): string => {
    const masked = stripComments(text, true);
    let depth = 0;
    const open = masked.indexOf('{', from);
    if (open < 0) throw new Error('no block opens after the given index');
    for (let i = open; i < masked.length; i++) {
      if (masked[i] === '{') depth++;
      else if (masked[i] === '}' && --depth === 0) return text.slice(from, i + 1);
    }
    throw new Error('unbalanced braces');
  };

  it('is a property of one object in all of the source, and that object is inside redeemLaunchGrant', () => {
    // Any `redeemed:` key (also quoted) or `redeemed` shorthand in an object literal (an argument of any call, however it is named or split).
    const use = /[{,]\s*(?:redeemed|'redeemed'|"redeemed")\s*(?::|(?=[,}]))/g;
    const hits: string[] = [];
    for (const file of files(root)) {
      const text = stripComments(readFileSync(file, 'utf8'));
      for (const m of text.matchAll(use)) hits.push(`${relative(root, file)}@${text.slice(0, m.index!).split('\n').length}`);
    }
    // The resolver's own destructuring of its argument (`{ input: given, agentBindGate, redeemed }`) is the one other shape.
    const resolver = 'modules/platform/api/graphql/schema/resolvers.mutation.session.ts';
    const source = stripComments(readFileSync(join(root, resolver), 'utf8'));
    const start = source.indexOf('redeemLaunchGrant: async');
    expect(start).toBeGreaterThan(0);
    const bodyStart = source.indexOf('=> {', start);
    expect(bodyStart).toBeGreaterThan(start);
    const body = block(source, bodyStart);
    expect(body).toMatch(/startSession\(\{\}, \{[^]*?\bredeemed\s*:/);
    const inBody = [...body.matchAll(use)].length;
    expect(inBody).toBe(1);
    const lineOf = (index: number) => source.slice(0, index).split('\n').length;
    const destructuring = source.search(/agentBindGate,\s*redeemed\s*\}/);
    expect(destructuring).toBeGreaterThanOrEqual(0);
    const allowed = new Set([`${resolver}@${lineOf(bodyStart + body.search(use))}`, `${resolver}@${lineOf(destructuring)}`]);
    expect(hits.filter((h) => !allowed.has(h))).toEqual([]);
  });

  it('the comment stripper is string-aware: a `//` inside a string hides nothing, a real comment is blanked', () => {
    const line = (text: string) => stripComments(text);
    // A URL string before the use on the same line: the use stays visible.
    expect(line(`call('http://x', { redeemed: 1 });`)).toContain('redeemed');
    expect(line('call("a/*b", { redeemed })')).toContain('redeemed');
    expect(line('call(`//`, { redeemed })')).toContain('redeemed');
    expect(line(`call('it\\'s // here', { redeemed })`)).toContain('redeemed');
    // Real comments are blanked, and the lines still count.
    expect(line('a // { redeemed: 1 }\nb')).toBe('a \nb');
    expect(line('a /* { redeemed: 1 }\n */ b')).not.toContain('redeemed');
    expect(line('a /* { redeemed: 1 }\n */ b').split('\n')).toHaveLength(2);
  });

  it('the comment stripper reads a regex literal as one: a `//` or a backtick inside it opens no comment and no template', () => {
    // `/\/\//` ends in `//`: read as text it would blank the rest of the line, and the use with it.
    expect(stripComments('const re = /\\/\\//; call({ redeemed: 1 });')).toContain('redeemed');
    expect(stripComments('const re = /[//]/; call({ redeemed: 1 });')).toContain('redeemed');
    // A backtick in a regex opens no template, so the comment after it is still a comment (a template would have swallowed it as text).
    expect(stripComments('const re = /`/; // { redeemed: 1 }\nconst t = `x`;')).not.toContain('redeemed');
    expect(stripComments('if (/`/.test(s)) { go(); } // { redeemed }\nconst t = `y`;')).not.toContain('redeemed');
    // A division is not a regex: the `//` after the operand is a comment, and `a / b / c` stays.
    expect(stripComments('const q = a / b / c; // { redeemed }')).toBe('const q = a / b / c; ');
    // A lone division before a string holding `/`: read as a regex it would run to that quote's slash and hide the comment's start.
    expect(stripComments('const d = a / b; const s = "/"; // { redeemed }')).not.toContain('redeemed');
    expect(stripComments('return /x\\//.test(s); // { redeemed }')).not.toContain('redeemed');
    // After a keyword a `/` opens a regex too: the backtick inside it must open no template, or the comment after it is swallowed as text.
    expect(stripComments('return /`/.test(s); // { redeemed }\nconst t = `x`;')).not.toContain('redeemed');
  });

  it('block() is not thrown by a brace inside a string, template or regex literal', () => {
    const open = 'const f = () => ';
    for (const literal of ['"}"', "'{'", '`}`', '/}/', '/[{]/', '`${"}"}`']) {
      const text = `${open}{ const x = ${literal}; return 1; }\nconst after = { redeemed: 1 };`;
      expect(block(text, 0), literal).toBe(`${open}{ const x = ${literal}; return 1; }`);
    }
  });

  it('is not in the SDL, and a client that sends it in the input is refused before any resolver', async () => {
    const sdl = readFileSync(join(root, 'composition/api/graphql/schema/typeDefs.ts'), 'utf8');
    expect(sdl).not.toMatch(/\bredeemed\s*[:(]/);
    const holderToken = holderKey;
    const res = await gql(holderToken, 'mutation($input: SessionInput!) { startSession(input: $input) { id } }', {
      input: { id: generateId(), tool: 'vitest', redeemed: { consentId: 'x' } },
    });
    // Refused for that field, not for any other reason: an input error (BAD_USER_INPUT, variable coercion).
    expect(codeOf(res)).toBe('BAD_USER_INPUT');
    expect(res.json.errors[0].extensions.inputRefusal).toBe('VARIABLE_COERCION'); // the server does not echo the field; the control below says it is that one
    expect(res.json.data?.startSession ?? null).toBeNull();
    expect(await db.session.count()).toBe(0);
    // Control: the same input without it is not refused as bad input.
    const controlId = generateId();
    const control = await gql(holderToken, 'mutation($input: SessionInput!) { startSession(input: $input) { id } }', {
      input: { id: controlId, tool: 'vitest' },
    });
    expect(codeOf(control)).not.toBe('BAD_USER_INPUT');
    // ...and it succeeded: the control is a start that works, not another refusal that merely has a different code.
    expect(control.json.errors, JSON.stringify(control.json.errors)).toBeUndefined();
    expect(control.json.data.startSession.id).toBe(controlId);
  });
});
