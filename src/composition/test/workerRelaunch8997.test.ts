/**
 * amalit-server#8997 (S6 of #1880): the relaunch grant (Xan's CHECKED T3, deltas 1, 3, 4 and 5). A manager issues a
 * worker.relaunch for an open session a host launched; the host collects it with a single-use grant bound to that session
 * and host; the relaunched agent redeems it with no bearer and is answered a new credential, issued `relaunch` under the
 * holder's live permission for the host, while the old one ends `rotated`. Over the real HTTP server.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { toNaiveUtc } from '../../shared/lib/naiveUtc.js';
import { generateId } from '../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey, mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { serveEveryAgent } from '../../modules/platform/test/servedBootPrompt.js';
import { hashWorkerSessionCredential, recordCredentialSwitchOn, reissueWorkerSessionCredential, issueWorkerSessionCredential, resetCredentialSwitchOnMemo } from '../../modules/platform/lib/workerSessionCredential.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { sweepUnreportedHostOperations } from '../../modules/team/lib/hostOperations/settle.js';
import { joinHostForKey } from '../../modules/team/test/agentTeamHost.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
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
  org = await db.organization.create({ data: { name: 'Relaunch', urn: `relaunch-${n}.example` }, select: { id: true, urn: true } });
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
    input: { appRef: app.id, label: 'Orca', pollIntervalSeconds: 600, capabilities: ['worker.relaunch'], workers: [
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
const opStatus = async (opId: string) => (await db.hostOperation.findUniqueOrThrow({ where: { id: opId } })).status;
const rows = (sessionId: string) => db.workerSessionCredential.findMany({ where: { sessionId }, orderBy: { issuedAt: 'asc' } });

/** A launched session of `worker` on orca1 under the holder's permission: its id and its first credential. */
async function launched(worker = kit) {
  const consentId = (await give(holderKey)).json.data.giveHostLaunchConsent.id as string;
  const s = (await redeem((await collectedStart(worker)).grant)).json.data.redeemLaunchGrant;
  return { consentId, sessionId: s.id as string, credential: s.credential as string };
}

const issueRelaunch = (sessionId: string, worker = kit, by = manager, hostId = 'orca1') =>
  M.issueHostOperation({}, { input: { appRef: app.id, hostId, worker, type: 'worker.relaunch', args: { sessionId } } }, ctx(by));

/** A manager's relaunch of the session, collected by the host: its operation and grant. */
async function collectedRelaunch(sessionId: string, worker = kit) {
  const op = await issueRelaunch(sessionId, worker);
  const got = (await M.collectHostOperations({}, { appRef: app.id }, keyCtx(orca1))).find((o: { id: string }) => o.id === op.id);
  return { opId: op.id as string, grant: (got?.launchGrant ?? null) as string | null };
}

const RELAUNCH = `mutation($input: RedeemRelaunchGrantInput!) {
  redeemRelaunchGrant(input: $input) { id workerId userId launchHostId credential credentialAccepted } }`;
const relaunch = (grant: string, sessionId: string, token: string | null = null, hostId = 'orca1') =>
  gql(token, RELAUNCH, { input: { relaunchGrant: grant, hostId, sessionId } });
const refusal = (r: { json: any }) => [codeOf(r), r.json?.errors?.[0]?.extensions?.reason];

describe('a relaunch rotates the credential once', () => {
  it('answers a new credential, issued relaunch under the live permission; the old one ends rotated and is refused', async () => {
    const first = await launched();
    const { opId, grant } = await collectedRelaunch(first.sessionId);
    expect(grant).toMatch(/^hlg_/);
    const r = await relaunch(grant!, first.sessionId);
    expect(r.json.errors).toBeUndefined();
    const s = r.json.data.redeemRelaunchGrant;
    expect(s).toMatchObject({ id: first.sessionId, workerId: kit, userId: holder, launchHostId: 'orca1', credentialAccepted: true });
    expect(s.credential).toMatch(/^hdr_wsc_[0-9a-f]{64}$/);
    expect(s.credential).not.toBe(first.credential);
    const [old, now] = await rows(first.sessionId);
    expect(old).toMatchObject({ revokedReason: 'rotated', issuedVia: 'launch' });
    expect(now).toMatchObject({ issuedVia: 'relaunch', lineageKind: 'launch-consent', lineageLaunchConsentId: first.consentId, revokedAt: null, holderUserId: holder });
    expect(now!.keyHash).toBe(hashWorkerSessionCredential(s.credential));
    expect((await gql(s.credential, STATUS)).json.data.authenticationStatus).toBe('AUTHENTICATED');
    for (const mode of ['sessionless', 'sessionful'] as const) {
      expect(await mcpSays(s.credential, mode), mode).toBe(200);
      expect(await mcpSays(first.credential, mode), mode).toBe(401);
    }
    // The host reports it done, with the session.
    const done = await M.reportHostOperation({}, { input: { appRef: app.id, id: opId, outcome: 'SUCCEEDED' } }, keyCtx(orca1));
    expect(done).toMatchObject({ status: 'succeeded', result: { sessionId: first.sessionId } });
  });

  it('a used grant is refused, and so is a grant for another session, another host, or none of this kind', async () => {
    const first = await launched();
    const other = await launched(ada);
    const { opId, grant } = await collectedRelaunch(first.sessionId);
    expect(codeOf(await relaunch(grant!, other.sessionId))).toBe('LAUNCH_GRANT_INVALID');
    expect(codeOf(await relaunch(grant!, first.sessionId, null, 'orca2'))).toBe('LAUNCH_GRANT_INVALID');
    expect(codeOf(await relaunch(`hlg_${'0'.repeat(64)}`, first.sessionId))).toBe('LAUNCH_GRANT_INVALID');
    // A relaunch grant is never a start's, nor the reverse.
    expect(codeOf(await redeem(grant!))).toBe('LAUNCH_GRANT_INVALID');
    // None of those spent it, nor touched the other session.
    expect(await opStatus(opId)).toBe('collected');
    expect(await rows(other.sessionId)).toHaveLength(1);
    expect((await relaunch(grant!, first.sessionId)).json.data.redeemRelaunchGrant.credential).toMatch(/^hdr_wsc_/);
    expect(codeOf(await relaunch(grant!, first.sessionId))).toBe('LAUNCH_GRANT_INVALID');
    expect(await rows(first.sessionId)).toHaveLength(2);
  });

  it('a start\'s grant is not a relaunch grant, even for its own worker\'s session', async () => {
    const first = await launched();
    const start = await collectedStart(ada);
    expect(start.grant).toMatch(/^hlg_/);
    expect(codeOf(await relaunch(start.grant, first.sessionId))).toBe('LAUNCH_GRANT_INVALID');
    expect(await rows(first.sessionId)).toHaveLength(1);
  });

  it('the rotation refuses a session another host launched (not-host-launched), whatever the caller passed', async () => {
    const first = await launched();
    const out = await db.$transaction((tx) => reissueWorkerSessionCredential(tx, {
      sessionId: first.sessionId, holderUserId: holder, lineage: { kind: 'launch-consent', consentId: first.consentId },
      relaunch: { hostId: 'orca2', consentId: first.consentId },
    }));
    expect(out).toEqual({ refused: 'not-host-launched' });
    expect(await rows(first.sessionId)).toHaveLength(1);
  });

  it('the rotation refuses a credential no launch issued, on a session a host launched (Riana, SECURITY P3)', async () => {
    const first = await launched();
    // A hand-built state no flow makes: the launch credential rotated away and a bind credential issued on the same session.
    const live = await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: first.sessionId, revokedAt: null } });
    const out = await db.$transaction(async (tx) => {
      await tx.workerSessionCredential.update({ where: { id: live.id }, data: { revokedAt: new Date(), revokedReason: 'rotated' } });
      await issueWorkerSessionCredential(tx, { sessionId: first.sessionId, workerId: kit, appId: app.id, holderUserId: holder, holdAt: live.holdAt, lineage: { kind: 'token' } });
      return reissueWorkerSessionCredential(tx, {
        sessionId: first.sessionId, holderUserId: holder, lineage: { kind: 'launch-consent', consentId: first.consentId },
        relaunch: { hostId: 'orca1', consentId: first.consentId },
      });
    });
    expect(out).toEqual({ refused: 'not-host-launched' });
  });

  it('two redemptions of one grant at once: exactly one rotates', async () => {
    const first = await launched();
    const { grant } = await collectedRelaunch(first.sessionId);
    const both = await Promise.all([relaunch(grant!, first.sessionId), relaunch(grant!, first.sessionId)]);
    expect(both.filter((r) => r.json.data?.redeemRelaunchGrant).length).toBe(1);
    expect(both.map(codeOf).filter(Boolean)).toEqual(['LAUNCH_GRANT_INVALID']);
    const all = await rows(first.sessionId);
    expect(all).toHaveLength(2);
    expect(all.filter((c) => c.revokedAt === null)).toHaveLength(1);
  });

  it('takes no bearer: the holder\'s own token, the host key, the session\'s own credential (delta 5)', async () => {
    const first = await launched();
    const { opId, grant } = await collectedRelaunch(first.sessionId);
    for (const token of [holderKey, orca1.raw, first.credential]) {
      expect(['REDEEM_TAKES_NO_BEARER', 'FORBIDDEN']).toContain(codeOf(await relaunch(grant!, first.sessionId, token)));
    }
    // And the holder's own token asking reissueSessionCredential for this host-launched session is refused (delta 5).
    const own = await gql(holderKey, 'mutation($id: ID!) { reissueSessionCredential(sessionId: $id) { id credential } }', { id: first.sessionId });
    expect(refusal(own)).toEqual(['CREDENTIAL_NOT_REISSUED', 'host-launched']);
    expect(await opStatus(opId)).toBe('collected');
    expect(await rows(first.sessionId)).toHaveLength(1);
  });

  it('is unavailable while credentials are off, and spends nothing', async () => {
    const first = await launched();
    const { opId, grant } = await collectedRelaunch(first.sessionId);
    process.env[SWITCH] = 'false';
    expect(codeOf(await relaunch(grant!, first.sessionId))).toBe('LAUNCH_REDEEM_UNAVAILABLE');
    expect(await opStatus(opId)).toBe('collected');
  });
});

describe('the refusals (delta 3): each fails the relaunch and issues nothing', () => {
  const expectRefused = async (sessionId: string, opId: string, grant: string, reason: string) => {
    const r = await relaunch(grant, sessionId);
    expect(refusal(r)).toEqual(['RELAUNCH_REFUSED', reason]);
    expect(await opStatus(opId)).toBe('failed');
    expect(codeOf(await relaunch(grant, sessionId))).toBe('LAUNCH_GRANT_INVALID');
    expect((await rows(sessionId)).filter((c) => c.issuedVia === 'relaunch')).toHaveLength(0);
  };

  it('the host permission was withdrawn (which ends the session)', async () => {
    const first = await launched();
    const { opId, grant } = await collectedRelaunch(first.sessionId);
    expect((await gql(holderKey, WITHDRAW, { id: first.consentId })).json.data.withdrawHostLaunchConsent.withdrawnReason).toBe('withdrawn');
    await expectRefused(first.sessionId, opId, grant!, 'host-permission-withdrawn');
  });

  it('a permission given again after the one the credential descends from is not that one', async () => {
    const first = await launched();
    const { opId, grant } = await collectedRelaunch(first.sessionId);
    await db.hostLaunchConsent.update({ where: { id: first.consentId }, data: { withdrawnAt: new Date(), withdrawnReason: 'host-removed' } });
    expect((await give(holderKey)).json.data.giveHostLaunchConsent.id).not.toBe(first.consentId);
    await expectRefused(first.sessionId, opId, grant!, 'host-permission-withdrawn');
  });

  it('the worker changed hands, even back to the same person', async () => {
    const first = await launched();
    const { opId, grant } = await collectedRelaunch(first.sessionId);
    await db.worker.update({ where: { id: kit }, data: { heldAt: new Date(Date.now() + 1000) } });
    await expectRefused(first.sessionId, opId, grant!, 'hold-changed');
  });

  it('the holder lost the App (even with access back)', async () => {
    const first = await launched();
    const { opId, grant } = await collectedRelaunch(first.sessionId);
    await db.appMember.delete({ where: { appId_userId: { appId: app.id, userId: holder } } });
    await expectRefused(first.sessionId, opId, grant!, 'holder-may-not-hold');
  });

  it('the session is dormant, and it is not woken', async () => {
    const first = await launched();
    const { opId, grant } = await collectedRelaunch(first.sessionId);
    const long = new Date(Date.now() - 100 * 86_400_000);
    await db.$executeRaw`UPDATE sessions SET started_at = ${toNaiveUtc(long)}::timestamp, updated_at = ${toNaiveUtc(long)}::timestamp WHERE id = ${first.sessionId}`;
    await expectRefused(first.sessionId, opId, grant!, 'session-dormant');
    expect((await db.session.findUniqueOrThrow({ where: { id: first.sessionId } })).updatedAt).toEqual(long);
  });

  it('the session ended after the grant was collected', async () => {
    const first = await launched();
    const { opId, grant } = await collectedRelaunch(first.sessionId);
    await db.session.update({ where: { id: first.sessionId }, data: { endedAt: new Date() } });
    await expectRefused(first.sessionId, opId, grant!, 'session-ended');
  });

  it('the credential the first switch-on ended: the worker binds again', async () => {
    const first = await launched();
    const { opId, grant } = await collectedRelaunch(first.sessionId);
    await db.workerSessionCredential.updateMany({ where: { sessionId: first.sessionId }, data: { revokedAt: new Date(), revokedReason: 'issued-before-switch-on' } });
    await expectRefused(first.sessionId, opId, grant!, 'issued-before-switch-on');
  });
});

describe('the operation\'s lifecycle (Beckett, BLIND F2)', () => {
  const report = (id: string, outcome: 'SUCCEEDED' | 'FAILED', failureReason?: string) =>
    M.reportHostOperation({}, { input: { appRef: app.id, id, outcome, ...(failureReason ? { failureReason } : {}) } }, keyCtx(orca1));

  it('a SUCCEEDED report before the grant is redeemed is refused; a FAILED one after it is recorded as the success it is', async () => {
    const first = await launched();
    const { opId, grant } = await collectedRelaunch(first.sessionId);
    await expect(report(opId, 'SUCCEEDED')).rejects.toMatchObject({ extensions: { code: 'HOST_OPERATION_NOT_DONE' } });
    expect(await opStatus(opId)).toBe('collected');
    expect((await relaunch(grant!, first.sessionId)).json.data.redeemRelaunchGrant.credential).toMatch(/^hdr_wsc_/);
    expect(await report(opId, 'FAILED', 'the terminal closed')).toMatchObject({ status: 'succeeded', result: { sessionId: first.sessionId } });
  });

  it('the sweep settles a timed-out relaunch: succeeded once its grant was redeemed, failed (grant revoked) when not', async () => {
    const first = await launched();
    const other = await launched(ada);
    const used = await collectedRelaunch(first.sessionId);
    expect((await relaunch(used.grant!, first.sessionId)).json.errors).toBeUndefined();
    const unused = await collectedRelaunch(other.sessionId, ada);
    // The report timeout (1440 minutes at most) has passed, seen from three days on.
    await sweepUnreportedHostOperations(db, new Date(Date.now() + 3 * 86_400_000));
    expect(await db.hostOperation.findUniqueOrThrow({ where: { id: used.opId } })).toMatchObject({ status: 'succeeded', result: { sessionId: first.sessionId } });
    expect(await opStatus(unused.opId)).toBe('failed');
    expect(codeOf(await relaunch(unused.grant!, other.sessionId))).toBe('LAUNCH_GRANT_INVALID');
  });

  it('the sweep fails an uncollected relaunch whose session ended', async () => {
    const first = await launched();
    const op = await issueRelaunch(first.sessionId);
    await db.$executeRaw`UPDATE sessions SET ended_at = now() WHERE id = ${first.sessionId}`;
    await sweepUnreportedHostOperations(db);
    expect(await db.hostOperation.findUniqueOrThrow({ where: { id: op.id } })).toMatchObject({ status: 'failed', failureReason: 'The session had already ended.' });
  });

  it('a live grant holds the relaunch back from a re-collect; an expired one is refused, and the next collect replaces it', async () => {
    const first = await launched();
    const { opId, grant } = await collectedRelaunch(first.sessionId);
    const again = await M.collectHostOperations({}, { appRef: app.id }, keyCtx(orca1));
    expect(again.find((o: { id: string }) => o.id === opId)).toBeUndefined();
    await db.launchGrant.updateMany({ where: { operationId: opId }, data: { issuedAt: new Date(Date.now() - 2000), expiresAt: new Date(Date.now() - 1000) } });
    expect(codeOf(await relaunch(grant!, first.sessionId))).toBe('LAUNCH_GRANT_INVALID');
    const fresh = (await M.collectHostOperations({}, { appRef: app.id }, keyCtx(orca1))).find((o: { id: string }) => o.id === opId);
    expect(fresh.launchGrant).toMatch(/^hlg_/);
    expect(fresh.launchGrant).not.toBe(grant);
    expect(await db.launchGrant.count({ where: { operationId: opId, revokedAt: { not: null } } })).toBe(1);
    expect((await relaunch(fresh.launchGrant, first.sessionId)).json.data.redeemRelaunchGrant.credential).toMatch(/^hdr_wsc_/);
  });
});

describe('issuing a worker.relaunch', () => {
  it('whoever manages the App, to an open session this host launched, on a host that declared it, one at a time', async () => {
    const first = await launched();
    await expect(issueRelaunch(first.sessionId, kit, holder)).rejects.toMatchObject({ extensions: { code: 'HOST_OPERATION_NOT_PERMITTED' } });
    await expect(issueRelaunch(first.sessionId, ada)).rejects.toMatchObject({ extensions: { code: 'BAD_HOST_OPERATION_ARGS' } });
    const op = await issueRelaunch(first.sessionId);
    expect(op).toMatchObject({ type: 'worker.relaunch', args: { workerId: kit, sessionId: first.sessionId }, status: 'issued' });
    await expect(issueRelaunch(first.sessionId)).rejects.toMatchObject({ extensions: { code: 'WORKER_RELAUNCH_PENDING' } });
    // A hand-bound session is not a host's to relaunch.
    const hand = await db.session.create({ data: { id: generateId(), appId: app.id, workerId: ada, agentId, userId: holder, tool: 'vitest' }, select: { id: true } });
    await expect(issueRelaunch(hand.id, ada)).rejects.toMatchObject({ extensions: { code: 'BAD_HOST_OPERATION_ARGS' } });
  });

  it('twelve issues of a relaunch for one session at once: exactly one operation (Andi, SECOND P2)', async () => {
    const first = await launched();
    const all = await Promise.allSettled(Array.from({ length: 12 }, () => issueRelaunch(first.sessionId)));
    expect(all.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of all) if (r.status === 'rejected') expect(r.reason).toMatchObject({ extensions: { code: 'WORKER_RELAUNCH_PENDING' } });
    expect(await db.hostOperation.count({ where: { type: 'worker.relaunch' } })).toBe(1);
  });

  it('a host that never declared the capability is never issued one', async () => {
    const first = await launched();
    await M.registerHost({}, {
      input: { appRef: app.id, label: 'Orca', pollIntervalSeconds: 600, workers: [
        { worker: kit, family: 'claude', worktrees: ['hadron-server/kit'] },
        { worker: ada, family: 'claude', worktrees: ['hadron-server/ada'] },
      ] },
    }, keyCtx(orca1));
    await expect(issueRelaunch(first.sessionId)).rejects.toMatchObject({ extensions: { code: 'HOST_OPERATION_NOT_ISSUABLE' } });
  });

  it('a relaunch whose session ended before collection fails at collection, with no grant', async () => {
    const first = await launched();
    const op = await issueRelaunch(first.sessionId);
    await db.$executeRaw`UPDATE sessions SET ended_at = now() WHERE id = ${first.sessionId}`;
    const got = (await M.collectHostOperations({}, { appRef: app.id }, keyCtx(orca1))).find((o: { id: string }) => o.id === op.id);
    expect(got).toBeUndefined();
    expect(await opStatus(op.id)).toBe('failed');
    expect(await db.launchGrant.count({ where: { operationId: op.id } })).toBe(0);
  });
});
