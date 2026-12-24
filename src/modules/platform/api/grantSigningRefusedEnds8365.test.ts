/**
 * #8365 items 2 and 3 (hrn:node:hadronmemory.com:specs:cor:acl:140:07, :04; ruling 0257): the one-grant signing
 * completion, over the real HTTP transport against a real database and a software passkey.
 *
 *  Item 2. The signing challenge is the SHA-256 of the grant signature payload (grant id, version, terms hash, request
 *  id; cor:acl:140:09), so an assertion stays valid for as long as its request is open. A completion refused for
 *  PASSKEY_COOLING_OFF or SIGNER_NOT_ELIGIBLE therefore ENDS the request (ruling 0257: refused, not kept pending): the
 *  same assertion, or the same ceremony with a new one, can never complete it later. A new request has a new id, so a
 *  new challenge; the payload bytes are unchanged.
 *
 *  Item 3. The issuer rule is judged under locks at completion, and an owner-role App member is a manager
 *  (cor:acl:140:04), so completion holds the signer's `app_members` row as well as the `org_members` one
 *  (`lockAppManagerMemberships`, as the GraphQL manage doors do): a removal that commits first is seen, and one that
 *  comes later waits for the activation to commit.
 */
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../../../composition/server.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { lockWaitersBehind } from '../../../shared/test/lockWait.js';
import { generateId } from '../../../shared/lib/id.js';
import { insertSoftPasskey, softPasskey, type SoftPasskey } from '../../auth/test/softPasskey.js';
import { upsertPlatformActions } from '../lib/grants/actions.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
import { createGrantSigningRequestInTransaction } from '../lib/signing/grantRequests.js';
import * as grantLocks from '../lib/signing/grantActivationLocks.js';

const ORIGIN = 'https://sign.example.test';
const RP = 'example.test';

let server: Server | undefined;
let base: string;
let orgId: string;
let appId: string;
let entryNodeId: string;
let workerId: string;
let requester: { id: string };
type Person = { id: string; key: SoftPasskey; passkeyId: string };
let admin: Person;
let fresh: Person;
let owner: Person;

async function person(handle: string, role: 'ADMIN' | 'CONTRIBUTOR' | null, opts: { firstWindow?: boolean } = {}): Promise<Person> {
  const u = await db.user.create({ data: { handle, roles: [] } });
  if (role) await db.orgMember.create({ data: { organizationId: orgId, userId: u.id, role } });
  const key = softPasskey();
  const passkeyId = await insertSoftPasskey(db, u.id, key, { label: `${handle} key`, firstWindow: opts.firstWindow });
  return { id: u.id, key, passkeyId };
}

beforeEach(async () => {
  await cleanDb(db);
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', RP);
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  await upsertPlatformActions(db);
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'gc-org', graphName: 'gc' });
  orgId = org.id;
  const app = await db.app.create({ data: { organizationId: orgId, name: 'gc-app', urn: `${org.urn}:gc-app` } });
  appId = app.id;
  entryNodeId = (await createDbNode(db, { loc: 'flows:nightly', memoryId: graph.id, name: 'Nightly', content: 'x' })).id;
  const agent = await db.agent.create({ data: { organizationId: orgId, name: 'gc-agent', urn: `${org.urn}:gc-agent` } });
  workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name: 'gc-worker', slug: 'gc-worker' } })).id;
  requester = await db.user.create({ data: { handle: 'gc-requester', roles: [] } });
  admin = await person('gc-admin', 'ADMIN');
  fresh = await person('gc-fresh', 'ADMIN', { firstWindow: true });
  // Item 3's signer: no organization role that issues; an owner-role member of the App, so a manager by that row alone.
  owner = await person('gc-owner', 'CONTRIBUTOR');
  await db.appMember.create({ data: { appId, userId: owner.id, role: 'owner' } });
  server = httpServer(await createServer());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => (e ? reject(e) : resolve())));
  server = undefined;
  vi.unstubAllEnvs();
});

async function insertGrant(): Promise<string> {
  const id = generateId();
  await db.$executeRawUnsafe(`INSERT INTO grants (id, app_id, worker_id, action, action_values, reason, max_uses, created_at, updated_at)
    VALUES ($1, $2, $3, 'schedule.create', $4::jsonb, 'nightly report', 3, (clock_timestamp() AT TIME ZONE 'UTC'), (clock_timestamp() AT TIME ZONE 'UTC'))`,
  id, appId, workerId, JSON.stringify({ entryNode: entryNodeId }));
  return id;
}
const openRequest = (grantId: string) => db.$transaction((tx) => createGrantSigningRequestInTransaction(tx, grantId, {
  appId, requester: { userId: requester.id, appId: null, workerId: null, sessionId: null },
}));

const post = (id: string, path: string, body: unknown, cookie?: string) =>
  fetch(`${base}/grant-signing/${id}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body ?? {}),
  });

function assertionBody(ceremonyId: string, key: SoftPasskey, a: ReturnType<SoftPasskey['assert']>) {
  return {
    ceremonyId, credentialId: key.credentialId.toString('base64url'),
    authenticatorData: a.authenticatorData.toString('base64url'),
    clientDataJson: a.clientDataJson.toString('base64url'), signature: a.signature.toString('base64url'),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
interface Proved { cookie: string; status: number; json: any }

async function prove(id: string, who: { key: SoftPasskey }, counter = 1): Promise<Proved> {
  const c = await post(id, 'proof/challenge', {});
  expect(c.status).toBe(200);
  const preCookie = (c.headers.get('set-cookie') ?? '').split(';')[0];
  const { ceremonyId, challenge } = await c.json() as { ceremonyId: string; challenge: string };
  const a = who.key.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(challenge, 'base64url'), origin: ORIGIN, rpId: RP, counter });
  const r = await post(id, 'proof', assertionBody(ceremonyId, who.key, a), preCookie);
  const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0] || preCookie;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let json: any = null;
  try { json = JSON.parse(await r.text()); } catch { json = null; }
  if (json?.outcome === 'open' && json.canSign) {
    const s = await post(id, 'challenge', {}, cookie);
    json.signing = s.status === 200 ? await s.json() : null;
  }
  return { cookie, status: r.status, json };
}

function signingBody(p: Proved, who: { key: SoftPasskey }, counter = 2) {
  const s = p.json.signing as { ceremonyId: string; challenge: string };
  const a = who.key.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(s.challenge, 'base64url'), origin: ORIGIN, rpId: RP, counter });
  return assertionBody(s.ceremonyId, who.key, a);
}

const activatedAt = (id: string) => db.$queryRawUnsafe<Array<{ activated_at: Date | null }>>('SELECT activated_at FROM grants WHERE id = $1', id).then((r) => r[0].activated_at);
const request = (id: string) => db.grantSigningRequest.findUniqueOrThrow({ where: { id }, select: { state: true, endedAt: true } });
const records = (grantId: string) => db.grantSignature.count({ where: { grantId } });
const endWindow = (p: Person) => db.$executeRawUnsafe(
  `UPDATE passkey_credentials SET window_outcome = 'ended-early', window_ended_at = (clock_timestamp() AT TIME ZONE 'UTC') WHERE id = $1`, p.passkeyId);
const setOrgRole = (p: Person, role: 'ADMIN' | 'CONTRIBUTOR') => db.orgMember.updateMany({ where: { organizationId: orgId, userId: p.id }, data: { role } });

async function expectEndedAndPending(reqId: string, grantId: string) {
  const r = await request(reqId);
  expect(r.state, 'the refused request must end, so its assertion has nothing to complete').not.toBe('open');
  expect(r.endedAt).not.toBeNull();
  expect(await activatedAt(grantId)).toBeNull();
  expect(await records(grantId)).toBe(0);
}

describe('#8365 item 2: a refused completion ends the request (ruling 0257)', () => {
  it('PASSKEY_COOLING_OFF ends the request; after the window ends, neither the kept assertion nor a new one on that ceremony completes it', async () => {
    const g = await insertGrant();
    const req = await openRequest(g);
    const p = await prove(req.id, fresh);
    expect(p.json.canSign).toBe(true);
    const kept = signingBody(p, fresh);
    const r = await post(req.id, 'complete', kept, p.cookie);
    expect([r.status, await r.json()]).toEqual([409, { error: 'PASSKEY_COOLING_OFF' }]);
    await expectEndedAndPending(req.id, g);

    await endWindow(fresh);
    const replay = await post(req.id, 'complete', kept, p.cookie);
    expect(replay.status).toBe(409);
    expect((await replay.json()).error).toBe('SIGNING_REQUEST_ENDED');
    const again = await post(req.id, 'complete', signingBody(p, fresh, 3), p.cookie);
    expect(again.status).toBe(409);
    expect((await again.json()).error).toBe('SIGNING_REQUEST_ENDED');
    await expectEndedAndPending(req.id, g);
    // A new proof on the ended request is told it ended; it mints no signing ceremony.
    const reproved = await prove(req.id, fresh, 4);
    expect(reproved.json.outcome).toBe('ended');
  });

  it('SIGNER_NOT_ELIGIBLE ends the request; restored eligibility does not let the kept assertion complete it', async () => {
    const g = await insertGrant();
    const req = await openRequest(g);
    const p = await prove(req.id, admin);
    const kept = signingBody(p, admin);
    await setOrgRole(admin, 'CONTRIBUTOR');
    const r = await post(req.id, 'complete', kept, p.cookie);
    expect([r.status, await r.json()]).toEqual([403, { error: 'SIGNER_NOT_ELIGIBLE' }]);
    await expectEndedAndPending(req.id, g);

    await setOrgRole(admin, 'ADMIN');
    const replay = await post(req.id, 'complete', kept, p.cookie);
    expect(replay.status).toBe(409);
    expect((await replay.json()).error).toBe('SIGNING_REQUEST_ENDED');
    await expectEndedAndPending(req.id, g);
  });

  it('the refused person starts a new request: a new id, so a new challenge, and it signs (the payload bytes are unchanged)', async () => {
    const g = await insertGrant();
    const first = await openRequest(g);
    const p1 = await prove(first.id, fresh);
    expect((await post(first.id, 'complete', signingBody(p1, fresh), p1.cookie)).status).toBe(409);
    await endWindow(fresh);
    const second = await openRequest(g);
    const p2 = await prove(second.id, fresh, 3);
    expect(p2.json.signing.challenge).not.toBe(p1.json.signing.challenge);
    const ok = await post(second.id, 'complete', signingBody(p2, fresh, 4), p2.cookie);
    expect(ok.status).toBe(200);
    expect(await activatedAt(g)).not.toBeNull();
    expect((await request(second.id)).state).toBe('completed');
  });

  it('only those two refusals end it: a signature that does not verify leaves the request open', async () => {
    const g = await insertGrant();
    const req = await openRequest(g);
    const p = await prove(req.id, admin);
    const body = signingBody(p, admin);
    const r = await post(req.id, 'complete', { ...body, signature: Buffer.alloc(64, 1).toString('base64url') }, p.cookie);
    expect(r.status).toBe(403);
    expect((await r.json()).error).toBe('SIGNATURE_NOT_VERIFIED');
    expect((await request(req.id)).state).toBe('open');
    expect((await post(req.id, 'complete', body, p.cookie)).status).toBe(200);
  });
});

async function waitingOn(blockerPid: number): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    await new Promise((res) => setTimeout(res, 25));
    if ((await lockWaitersBehind(db, blockerPid)).size > 0) return true;
  }
  return false;
}

async function blocker(): Promise<{ c: Client; pid: number }> {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  await c.query('BEGIN');
  return { c, pid: (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number };
}

/** Pause the completion right after it locked the grant row (after its membership locks); resolves `held` with its backend pid. */
function pauseAfterGrantLock() {
  let release!: () => void;
  let held!: (pid: number) => void;
  const gate = new Promise<void>((r) => { release = r; });
  const heldP = new Promise<number>((r) => { held = r; });
  const real = grantLocks.lockGrantForSigning;
  vi.spyOn(grantLocks, 'lockGrantForSigning').mockImplementation(async (tx, id, appIdArg) => {
    const out = await real(tx, id, appIdArg);
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    held(pid);
    await gate;
    return out;
  });
  return { held: heldP, release: () => release() };
}

const REMOVE_OWNER = 'DELETE FROM app_members WHERE app_id = $1 AND user_id = $2';

describe('#8365 item 3: completion holds the signer\'s app_members row (cor:acl:140:04)', () => {
  it('removed first: the completion waits on the owner-member row, then is refused SIGNER_NOT_ELIGIBLE', async () => {
    const g = await insertGrant();
    const req = await openRequest(g);
    const p = await prove(req.id, owner);
    expect(p.json.canSign).toBe(true);
    const b = await blocker();
    try {
      await b.c.query(REMOVE_OWNER, [appId, owner.id]);
      const done = post(req.id, 'complete', signingBody(p, owner), p.cookie);
      expect(await waitingOn(b.pid), 'the completion must wait on the signer\'s app_members row').toBe(true);
      await b.c.query('COMMIT');
      const r = await done;
      expect([r.status, await r.json()]).toEqual([403, { error: 'SIGNER_NOT_ELIGIBLE' }]);
    } finally { await b.c.query('ROLLBACK').catch(() => undefined); await b.c.end(); }
    expect(await activatedAt(g)).toBeNull();
  });

  it('completion first: a removal of the owner-member row waits until the activation commits', async () => {
    const g = await insertGrant();
    const req = await openRequest(g);
    const p = await prove(req.id, owner);
    const pause = pauseAfterGrantLock();
    const done = post(req.id, 'complete', signingBody(p, owner), p.cookie);
    const completionPid = await pause.held;
    const b = await blocker();
    try {
      const removed = b.c.query(REMOVE_OWNER, [appId, owner.id]);
      removed.catch(() => undefined);
      expect(await waitingOn(completionPid), 'the removal must wait for the completion holding the row').toBe(true);
      pause.release();
      expect((await done).status).toBe(200);
      await removed;
      await b.c.query('COMMIT');
    } finally { pause.release(); await b.c.query('ROLLBACK').catch(() => undefined); await b.c.end(); }
    expect(await activatedAt(g)).not.toBeNull();
  });
});
