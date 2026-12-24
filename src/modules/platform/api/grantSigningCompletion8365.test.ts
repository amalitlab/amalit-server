/**
 * #8365 item 3 (hrn:node:hadronmemory.com:specs:cor:acl:140:07, :04): the one-grant signing completion, over the real
 * HTTP transport against a real database and a software passkey. (Items 1 and 2 are not cleared; not here.)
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
import { cleanDb, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { lockWaitersBehind } from '../../../shared/test/lockWait.js';
import { generateId } from '../../../shared/lib/id.js';
import { insertSoftPasskey, softPasskey, type SoftPasskey } from '../../auth/test/softPasskey.js';
import { upsertPlatformActions } from '../lib/grants/actions.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
import { createGrantSigningRequestInTransaction } from '../lib/signing/grantRequests.js';
import * as grantLocks from '../lib/signing/grantActivationLocks.js';
import { lockAppManagerMemberships } from '../lib/auth/appManagement.js';
import { leaveApp } from '../controller/operations/leaveApp.js';

const ORIGIN = 'https://sign.example.test';
const RP = 'example.test';

let server: Server | undefined;
let base: string;
let orgId: string;
let appId: string;
let workerId: string;
let requester: { id: string };
type Person = { id: string; key: SoftPasskey; passkeyId: string };
let owner: Person;

async function person(handle: string, role: 'CONTRIBUTOR' | null, opts: { firstWindow?: boolean } = {}): Promise<Person> {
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
  const { org } = await createDbOrgAndGraph(db, { orgName: 'gc-org', graphName: 'gc' });
  orgId = org.id;
  const app = await db.app.create({ data: { organizationId: orgId, name: 'gc-app', urn: `${org.urn}:gc-app` } });
  appId = app.id;
  const agent = await db.agent.create({ data: { organizationId: orgId, name: 'gc-agent', urn: `${org.urn}:gc-agent` } });
  workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name: 'gc-worker', slug: 'gc-worker' } })).id;
  requester = await db.user.create({ data: { handle: 'gc-requester', roles: [] } });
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

/** An APP_MANAGER action (cor:acl:140:04), so an owner-role App member may issue it by that row alone. */
async function insertGrant(): Promise<string> {
  const id = generateId();
  await db.$executeRawUnsafe(`INSERT INTO grants (id, app_id, worker_id, action, action_values, reason, max_uses, created_at, updated_at)
    VALUES ($1, $2, $3, 'worker.session.restart', $4::jsonb, 'restart a dark session', 3, (clock_timestamp() AT TIME ZONE 'UTC'), (clock_timestamp() AT TIME ZONE 'UTC'))`,
  id, appId, workerId, JSON.stringify({ worker: workerId }));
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

/** True once a backend waits behind `blockerPid` on a statement that names `app_members` (the row these pins are about), not on
 * any lock; polls for 5 s. The shared `waitForLockWaitersBlockedBy` counts waiters of any kind, so it is not used here. */
async function waitingOnAppMembers(blockerPid: number): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    await new Promise((res) => setTimeout(res, 25));
    if ([...(await lockWaitersBehind(db, blockerPid)).values()].some((w) => /app_members/.test(w.query))) return true;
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

/** The paused completion's backend pid; a completion that ends before the grant lock fails here with its status, not at the
 * suite timeout. The pause is released in each test's `finally` and the spy restored in `afterEach`. */
async function heldOrEnded(pause: { held: Promise<number> }, done: Promise<Response>): Promise<number> {
  const endedEarly = done.then((r): never => { throw new Error(`the completion ended (${r.status}) before it locked the grant`); });
  endedEarly.catch(() => undefined); // once the pause holds, the completion's later end is not a failure
  return Promise.race([pause.held, endedEarly]);
}

async function waitingBehind(holderPid: number, query: RegExp): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    await new Promise((res) => setTimeout(res, 25));
    if ([...(await lockWaitersBehind(db, holderPid)).values()].some((w) => query.test(w.query))) return true;
  }
  return false;
}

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
      expect(await waitingOnAppMembers(b.pid), 'the completion must wait on the signer\'s app_members row').toBe(true);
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
    const b = await blocker();
    try {
      const completionPid = await heldOrEnded(pause, done);
      const removed = b.c.query(REMOVE_OWNER, [appId, owner.id]);
      removed.catch(() => undefined);
      expect(await waitingOnAppMembers(completionPid), 'the removal must wait for the completion holding the row').toBe(true);
      pause.release();
      expect((await done).status).toBe(200);
      await removed;
      await b.c.query('COMMIT');
    } finally { pause.release(); await b.c.query('ROLLBACK').catch(() => undefined); await b.c.end(); }
    expect(await activatedAt(g)).not.toBeNull();
  });

  // A role change (the GraphQL ensureAppMember door) holds the authority anchors SHARED, as completion does, so nothing but this
  // row lock orders the two: the demotion's upsert waits on the row completion holds.
  it('completion first: a role demotion of the owner-member row waits until the activation commits', async () => {
    const g = await insertGrant();
    const req = await openRequest(g);
    const p = await prove(req.id, owner);
    const pause = pauseAfterGrantLock();
    const done = post(req.id, 'complete', signingBody(p, owner), p.cookie);
    const b = await blocker();
    try {
      const completionPid = await heldOrEnded(pause, done);
      const demoted = b.c.query(`UPDATE app_members SET role = 'member' WHERE app_id = $1 AND user_id = $2`, [appId, owner.id]);
      demoted.catch(() => undefined);
      expect(await waitingOnAppMembers(completionPid), 'the demotion must wait for the completion holding the row').toBe(true);
      pause.release();
      expect((await done).status).toBe(200);
      await demoted;
      await b.c.query('COMMIT');
    } finally { pause.release(); await b.c.query('ROLLBACK').catch(() => undefined); await b.c.end(); }
    expect(await activatedAt(g)).not.toBeNull();
  });
});

// The real self-leave door, not a raw DELETE: leaveApp takes the App authority anchor EXCLUSIVE before it touches the row, and
// completion holds that anchor SHARED from its start, so the two serialize on the anchor and no row-lock cycle can form.
describe('#8365 item 3: the real leaveApp against a completion', () => {
  it('completion first: leaveApp waits on the App anchor, the grant activates, then the leave commits (no deadlock)', async () => {
    const g = await insertGrant();
    const req = await openRequest(g);
    const p = await prove(req.id, owner);
    const pause = pauseAfterGrantLock();
    const done = post(req.id, 'complete', signingBody(p, owner), p.cookie);
    try {
      const completionPid = await heldOrEnded(pause, done);
      const left = leaveApp(db, { appId, userId: owner.id });
      left.catch(() => undefined);
      expect(await waitingBehind(completionPid, /pg_advisory_xact_lock/), 'leaveApp must wait on the App anchor the completion holds').toBe(true);
      pause.release();
      expect((await done).status).toBe(200);
      await left;
    } finally { pause.release(); }
    expect(await activatedAt(g)).not.toBeNull();
    expect(await db.appMember.count({ where: { appId, userId: owner.id } })).toBe(0);
  });

  it('left first: the completion that follows is refused SIGNER_NOT_ELIGIBLE', async () => {
    const g = await insertGrant();
    const req = await openRequest(g);
    const p = await prove(req.id, owner);
    await leaveApp(db, { appId, userId: owner.id });
    const r = await post(req.id, 'complete', signingBody(p, owner), p.cookie);
    expect([r.status, await r.json()]).toEqual([403, { error: 'SIGNER_NOT_ELIGIBLE' }]);
    expect(await activatedAt(g)).toBeNull();
  });
});

// The helper the completions now call without the old `organizationId` guard: it guards a null organization itself, holding the
// app_members row alone.
describe('#8365 item 3: lockAppManagerMemberships on an App with no organization', () => {
  it('holds the app_members row and takes no org_members lock', async () => {
    const b = await blocker();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let pid!: (n: number) => void;
    const pidP = new Promise<number>((r) => { pid = r; });
    const tx = db.$transaction(async (t) => {
      await lockAppManagerMemberships(t, owner.id, { id: appId, organizationId: null, ownerUserId: null });
      pid((await t.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid);
      await gate;
    });
    try {
      const holder = await pidP;
      // The org row is free: an update of it from another connection does not wait.
      await b.c.query(`UPDATE org_members SET role = 'CONTRIBUTOR' WHERE organization_id = $1 AND user_id = $2`, [orgId, owner.id]);
      const removed = b.c.query(REMOVE_OWNER, [appId, owner.id]);
      removed.catch(() => undefined);
      expect(await waitingOnAppMembers(holder), 'the app_members row must be held').toBe(true);
      release();
      await tx;
      await removed;
    } finally { release(); await b.c.query('ROLLBACK').catch(() => undefined); await b.c.end(); }
  });
});
