/**
 * #8365 item 3 (hrn:node:hadronmemory.com:specs:cor:acl:140:07, :04): the one-grant signing completion, over the real
 * HTTP transport against a real database and a software passkey. Items 1 and 2 (QAAH = A, QAAP = B) are the last blocks.
 *
 *  #8417 (QAAV = A, QAAX = all) extends this file: the decline pins and the other rows the issuer rule reads (the last blocks).
 *
 *  Item 3. The issuer rule is judged under locks at completion, and an owner-role App member is a manager
 *  (cor:acl:140:04), so completion holds the signer's `app_members` row as well as the `org_members` one
 *  (`lockAppManagerMemberships`, as the GraphQL manage doors do): a removal that commits first is seen, and one that
 *  comes later waits for the activation to commit.
 */
import { createServer as httpServer, type Server } from 'node:http';
import { ApolloServer } from '@apollo/server';
import type { AddressInfo } from 'node:net';
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../../../composition/server.js';
import { resolvers, type Context as GqlContext } from '../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../composition/api/graphql/schema/typeDefs.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { lockWaitersBehind, backendPid } from '../../../shared/test/lockWait.js';
import { generateId } from '../../../shared/lib/id.js';
import { insertSoftPasskey, softPasskey, type SoftPasskey } from '../../auth/test/softPasskey.js';
import { upsertPlatformActions } from '../lib/grants/actions.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
import { createGrantSigningRequestInTransaction } from '../lib/signing/grantRequests.js';
import * as grantLocks from '../lib/signing/grantActivationLocks.js';
import { judgedSpend } from '../lib/signing/grantCeremony.js';
import { lockAppManagerMemberships } from '../lib/auth/appManagement.js';
import { lockAuthorityAnchors } from '../../auth/lib/auth/authorityAnchors.js';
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
  return { c, pid: await backendPid(c) };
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
    const pid = await backendPid(tx);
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
      pid(await backendPid(t));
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


// ---------------------------------------------------------------------------------------------------------------------------
// #8417 item 1 (QAAV = A): a decline is exempt from the membership locks. The one-grant decline holds neither row; the selection
// decline holds them only through the `lockPrefix` it shares with completion (pinned in grantSelectionSigning5001.test.ts).
// ---------------------------------------------------------------------------------------------------------------------------
describe('#8417 item 1: the one-grant decline holds neither membership row (exempt, QAAV = A)', () => {
  it('paused after the grant lock, a removal of the owner-member row and an org demotion do not wait', async () => {
    const g = await insertGrant();
    const req = await openRequest(g);
    const p = await prove(req.id, owner);
    const pause = pauseAfterGrantLock();
    const done = post(req.id, 'decline', { ceremonyId: p.json.signing.ceremonyId }, p.cookie);
    const b = await blocker();
    try {
      await heldOrEnded(pause, done);
      // A lock the decline held would make these wait; the timeout turns a wait into a failure, not a hang.
      await b.c.query(`SET LOCAL lock_timeout = '1500ms'`);
      await b.c.query(REMOVE_OWNER, [appId, owner.id]);
      await b.c.query(`UPDATE org_members SET role = 'READER' WHERE organization_id = $1 AND user_id = $2`, [orgId, owner.id]);
      pause.release();
      expect((await done).status).toBe(200);
      await b.c.query('COMMIT');
    } finally { pause.release(); await b.c.query('ROLLBACK').catch(() => undefined); await b.c.end(); }
    expect(await activatedAt(g)).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// #8417 item 2 (QAAX = all): every row the issuer rule reads is held at completion. The table of rows is in issuerRuleRows.ts.
// Each pin pauses a real completion right after its locks and shows a writer of that row waiting behind it, then that the
// writer's change lands after the activation; one pin shows the same row changed first refusing the completion.
// ---------------------------------------------------------------------------------------------------------------------------
describe('#8417 item 2: completion holds the other rows the issuer rule reads', () => {
  let orgB: { id: string; urn: string };
  let memoryB: string;
  let agentBId: string;
  let sysMemoryId: string;
  let sysNodeId: string;
  let secretId: string;

  beforeEach(async () => {
    // A second organization the signer ADMINs: its rows decide the issuer rule for memories and Agents the App's own org does not own.
    const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'gc-orgb', graphName: 'gcb' });
    orgB = org;
    memoryB = graph.id;
    await db.orgMember.create({ data: { organizationId: orgB.id, userId: owner.id, role: 'ADMIN' } });
    sysMemoryId = (await db.memory.create({ data: { class: 'system', organizationId: orgB.id, name: 'gcb-sys', urn: `${orgB.urn}:gcb-sys` } })).id;
    agentBId = (await db.agent.create({ data: { organizationId: orgB.id, name: 'gcb-agent', urn: `${orgB.urn}:gcb-agent`, systemMemoryId: sysMemoryId } })).id;
    sysNodeId = (await createDbNode(db, { loc: 'boot:source', memoryId: sysMemoryId, name: 'source', content: 'x' })).id;
    secretId = (await db.secret.create({ data: { ownerType: 'app', ownerId: appId, name: 'gc-token', kind: 'revealable' } as never })).id;
  });

  const NOW = `(clock_timestamp() AT TIME ZONE 'UTC')`;
  /** A grant of `action` held by the App itself (a NO_WORKER action) or by the worker. */
  async function insertOf(action: string, values: Record<string, unknown>, holder: 'app' | 'worker'): Promise<string> {
    const id = generateId();
    await db.$executeRawUnsafe(`INSERT INTO grants (id, app_id, ${holder === 'app' ? 'grantee_app_id' : 'worker_id'}, action, action_values, reason, max_uses, created_at, updated_at)
      VALUES ($1, $2, ${holder === 'app' ? '$2' : '$3'}, $4, $5::jsonb, 'hold the rows', 3, ${NOW}, ${NOW})`,
    id, appId, workerId, action, JSON.stringify(values));
    return id;
  }
  const memoryRead = () => insertOf('memory.read', { memory: memoryB }, 'app');
  const sourceEdit = () => insertOf('bootprompt.source.edit', { sourceNode: sysNodeId }, 'worker');
  const secretUse = () => insertOf('secret.use', { secret: secretId, 'auto-delete': 'keep', 'binding-prefix': 'https://api.example.test/', 'binding-header': 'Authorization' }, 'app');

  /** Complete `g` paused after its locks; while paused run `statement` from another connection, which must wait on `table`. */
  async function writerWaitsThenLands(g: string, statement: string, params: unknown[], table: RegExp): Promise<void> {
    const req = await openRequest(g);
    const p = await prove(req.id, owner);
    expect(p.json.canSign, `the signer must be able to sign ${JSON.stringify(p.json).slice(0, 600)}`).toBe(true);
    const pause = pauseAfterGrantLock();
    const done = post(req.id, 'complete', signingBody(p, owner), p.cookie);
    const b = await blocker();
    try {
      const completionPid = await heldOrEnded(pause, done);
      const writer = b.c.query(statement, params);
      writer.catch(() => undefined);
      expect(await waitingBehind(completionPid, table), `the writer must wait on ${table} while the completion holds the row`).toBe(true);
      pause.release();
      expect((await done).status).toBe(200);
      await writer;
      await b.c.query('COMMIT');
    } finally { pause.release(); await b.c.query('ROLLBACK').catch(() => undefined); await b.c.end(); }
    expect(await activatedAt(g)).not.toBeNull();
  }

  describe('memory.read naming a memory of another organization (MEMORY_READ_APPROVER, form b)', () => {
    it('sanity: the signer completes it', async () => {
      const g = await memoryRead();
      const req = await openRequest(g);
      const p = await prove(req.id, owner);
      expect((await post(req.id, 'complete', signingBody(p, owner), p.cookie)).status).toBe(200);
      expect(await activatedAt(g)).not.toBeNull();
    });
    it('completion first: a demotion of the signer in the memory\'s organization waits', async () => {
      await writerWaitsThenLands(await memoryRead(), `UPDATE org_members SET role = 'READER' WHERE organization_id = $1 AND user_id = $2`, [orgB.id, owner.id], /org_members/);
    });
    it('completion first: a change of the named memory\'s row waits', async () => {
      await writerWaitsThenLands(await memoryRead(), `UPDATE memories SET name = 'renamed' WHERE id = $1`, [memoryB], /memories/);
    });
    it('removed first: the completion is refused SIGNER_NOT_ELIGIBLE', async () => {
      const g = await memoryRead();
      const req = await openRequest(g);
      const p = await prove(req.id, owner);
      const b = await blocker();
      try {
        await b.c.query('DELETE FROM org_members WHERE organization_id = $1 AND user_id = $2', [orgB.id, owner.id]);
        const done = post(req.id, 'complete', signingBody(p, owner), p.cookie);
        expect(await waitingBehind(b.pid, /org_members/), 'the completion must wait on the signer\'s row in the memory\'s organization').toBe(true);
        await b.c.query('COMMIT');
        const r = await done;
        expect([r.status, await r.json()]).toEqual([403, { error: 'SIGNER_NOT_ELIGIBLE' }]);
      } finally { await b.c.query('ROLLBACK').catch(() => undefined); await b.c.end(); }
      expect(await activatedAt(g)).toBeNull();
    });
  });

  describe('bootprompt.source.edit naming a node of an Agent\'s system memory in another organization (APP_MANAGER sourceNode)', () => {
    it('sanity: the signer completes it', async () => {
      const g = await sourceEdit();
      const req = await openRequest(g);
      const p = await prove(req.id, owner);
      expect((await post(req.id, 'complete', signingBody(p, owner), p.cookie)).status).toBe(200);
    });
    it('completion first: a demotion of the signer in the Agent\'s organization waits', async () => {
      await writerWaitsThenLands(await sourceEdit(), `UPDATE org_members SET role = 'READER' WHERE organization_id = $1 AND user_id = $2`, [orgB.id, owner.id], /org_members/);
    });
    it('completion first: a change of the Agent\'s row waits', async () => {
      await writerWaitsThenLands(await sourceEdit(), `UPDATE agents SET name = 'renamed' WHERE id = $1`, [agentBId], /agents/);
    });
    it('completion first: a change of the system memory\'s row waits', async () => {
      await writerWaitsThenLands(await sourceEdit(), `UPDATE memories SET name = 'renamed' WHERE id = $1`, [sysMemoryId], /memories/);
    });
    it('completion first: a change of the named node\'s row waits', async () => {
      await writerWaitsThenLands(await sourceEdit(), `UPDATE nodes SET name = 'renamed' WHERE id = $1`, [sysNodeId], /nodes/);
    });
  });

  // QA at c4b22668 (Chip): the memory row comes before the node row in every node writer (A -> C -> P -> M -> N, nodeSubtreeMove.ts), so
  // the completion takes the named node's memory first. A writer holding the memory row and then asking for the node row used to
  // deadlock with a completion holding the node row and asking for the memory row; the completion now waits, then completes.
  describe('the node-move door\'s order (memory row, then node row) against a completion', () => {
    it('the move holding the memory row first: the completion waits behind it, the move takes the node row, and the completion then activates (no 40P01)', async () => {
      const g = await sourceEdit();
      const req = await openRequest(g);
      const p = await prove(req.id, owner);
      expect(p.json.canSign).toBe(true);
      const body = signingBody(p, owner);
      const [{ deadlocks: before }] = await db.$queryRaw<Array<{ deadlocks: bigint }>>`SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`;
      const b = await blocker();
      try {
        await b.c.query('SELECT id FROM memories WHERE id = $1 FOR NO KEY UPDATE', [sysMemoryId]);
        const done = post(req.id, 'complete', body, p.cookie);
        expect(await waitingBehind(b.pid, /memories/), 'the completion must wait on the memory row first').toBe(true);
        // The move's second statement: if the completion already held the node row this would close the cycle.
        await b.c.query('SELECT id FROM nodes WHERE id = $1 FOR UPDATE', [sysNodeId]);
        await b.c.query('COMMIT');
        expect((await done).status).toBe(200);
      } finally { await b.c.query('ROLLBACK').catch(() => undefined); await b.c.end(); }
      const [{ deadlocks: after }] = await db.$queryRaw<Array<{ deadlocks: bigint }>>`SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`;
      expect(after - before).toBe(0n);
      expect(await activatedAt(g)).not.toBeNull();
    });
  });

  // BLIND at c4b22668 (Beckett): the one-grant decline shares `locate` with completion, so it must not anchor the other organizations
  // either (a decline holds none of this, QAAV = A). Another door holding the memory's organization anchor EXCLUSIVE does not make it wait.
  it('the one-grant decline takes no anchor in the other organization: it does not wait behind an exclusive holder of it', async () => {
    const g = await sourceEdit();
    const req = await openRequest(g);
    const p = await prove(req.id, owner);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let held!: () => void;
    const heldP = new Promise<void>((r) => { held = r; });
    const holder = db.$transaction(async (t) => { await lockAuthorityAnchors(t, [{ kind: 'org', id: orgB.id }], 'exclusive'); held(); await gate; });
    holder.catch(() => undefined);
    try {
      await heldP;
      const r = await Promise.race([post(req.id, 'decline', { ceremonyId: p.json.signing.ceremonyId }, p.cookie), new Promise<'waited'>((res) => setTimeout(() => res('waited'), 4000))]);
      expect(r === 'waited' ? 'waited' : r.status).toBe(200);
    } finally { release(); await holder; }
  });

  // #8562 (folded into #8556): the two refusals of `lockIssuerRuleRows`, each reached by a real change between the unlocked naming read
  // and the locks. The writer holds the row the completion takes FIRST, changes the other, and commits: the completion then reads the
  // rows as they are under its locks and refuses the ceremony (the uniform 403), the grant stays pending.
  describe('rows that changed after they were named (the unlocked read) refuse the ceremony', () => {
    it('a named memory moved to an organization nobody anchored: refused, nothing activated', async () => {
      const g = await memoryRead();
      const req = await openRequest(g);
      const p = await prove(req.id, owner);
      const orgC = await db.organization.create({ data: { name: 'gc-orgc', urn: 'gc-orgc.example' } });
      const b = await blocker();
      try {
        await b.c.query('SELECT id FROM memories WHERE id = $1 FOR UPDATE', [memoryB]);
        const done = post(req.id, 'complete', signingBody(p, owner), p.cookie);
        expect(await waitingBehind(b.pid, /memories/), 'the completion must wait on the named memory\'s row').toBe(true);
        await b.c.query('UPDATE memories SET organization_id = $2 WHERE id = $1', [memoryB, orgC.id]);
        await b.c.query('COMMIT');
        const r = await done;
        expect([r.status, await r.json()]).toEqual([403, { error: 'forbidden' }]);
      } finally { await b.c.query('ROLLBACK').catch(() => undefined); await b.c.end(); }
      expect(await activatedAt(g)).toBeNull();
    });

    it('a named node moved to another memory: refused, nothing activated', async () => {
      const g = await sourceEdit();
      const req = await openRequest(g);
      const p = await prove(req.id, owner);
      const b = await blocker();
      try {
        await b.c.query('SELECT id FROM memories WHERE id = $1 FOR NO KEY UPDATE', [sysMemoryId]);
        const done = post(req.id, 'complete', signingBody(p, owner), p.cookie);
        expect(await waitingBehind(b.pid, /memories/), 'the completion must wait on the node\'s memory row first').toBe(true);
        await b.c.query('UPDATE nodes SET memory_id = $2 WHERE id = $1', [sysNodeId, memoryB]);
        await b.c.query('COMMIT');
        const r = await done;
        expect([r.status, await r.json()]).toEqual([403, { error: 'forbidden' }]);
      } finally { await b.c.query('ROLLBACK').catch(() => undefined); await b.c.end(); }
      expect(await activatedAt(g)).toBeNull();
    });
  });

  describe('secret.use (SECRET_READ_CLIENT)', () => {
    it('completion first: a write to the secret\'s row waits', async () => {
      await writerWaitsThenLands(await secretUse(), `UPDATE secrets SET name = 'renamed' WHERE id = $1`, [secretId], /secrets/);
    });
    // #8562 item 3 (BLIND F2): as `secret.reveal` always did, a deleted secret refuses the whole completion of a `secret.use` grant.
    it('a deleted secret refuses the completion, nothing activated', async () => {
      const g = await secretUse();
      const req = await openRequest(g);
      const p = await prove(req.id, owner);
      await db.$executeRawUnsafe('DELETE FROM secrets WHERE id = $1', secretId);
      const r = await post(req.id, 'complete', signingBody(p, owner), p.cookie);
      // The uniform ceremony refusal, not the typed SIGNER_NOT_ELIGIBLE the issuer judgement would give for a missing secret.
      expect([r.status, await r.json()]).toEqual([403, { error: 'forbidden' }]);
      expect(await activatedAt(g)).toBeNull();
    });
  });
});

// The pure naming the locks follow: what a grant's stored values name for its issuer rule, and when two reads of a grant name the same.
describe('#8417 item 2: what the issuer rule reads is named from the stored values', () => {
  it('names the node, the memories and the secret each rule reads, and nothing for a rule that reads only the App', async () => {
    const { issuerRuleNames } = await import('../lib/signing/issuerRuleRows.js');
    expect(issuerRuleNames([{ action: 'bootprompt.source.edit', action_values: { sourceNode: 'n1' } }])).toEqual({ nodeIds: ['n1'], memoryIds: [], secretIds: [] });
    expect(issuerRuleNames([{ action: 'bootprompt.source.edit', action_values: { sourceNode: ['n2', 'n1'] } }]).nodeIds).toEqual(['n1', 'n2']);
    expect(issuerRuleNames([{ action: 'memory.write', action_values: { memory: ['m2', 'm1'], prefix: '*' } }]).memoryIds).toEqual(['m1', 'm2']);
    expect(issuerRuleNames([{ action: 'memory.read', action_values: { memory: '*' } }]).memoryIds).toEqual([]);
    expect(issuerRuleNames([{ action: 'secret.use', action_values: { secret: 's1' } }]).secretIds).toEqual(['s1']);
    expect(issuerRuleNames([{ action: 'schedule.create', action_values: { entryNode: 'n0', sourceNode: 'n1', memory: 'm1' } }])).toEqual({ nodeIds: [], memoryIds: [], secretIds: [] });
    expect(issuerRuleNames([{ action: 'no.such.action', action_values: { sourceNode: 'n1' } }])).toEqual({ nodeIds: [], memoryIds: [], secretIds: [] });
  });
  it('two reads of a grant name the same inputs only when the action and every named id are equal', async () => {
    const { sameIssuerInputs } = await import('../lib/signing/issuerRuleRows.js');
    const a = { action: 'memory.read', action_values: { memory: 'm1' } };
    expect(sameIssuerInputs(a, { action: 'memory.read', action_values: { memory: 'm1', branch: 'x' } })).toBe(true);
    expect(sameIssuerInputs(a, { action: 'memory.read', action_values: { memory: 'm2' } })).toBe(false);
    expect(sameIssuerInputs(a, { action: 'memory.write', action_values: { memory: 'm1' } })).toBe(false);
  });
});

// #8417 (George, #8404 BLIND delta): the role change goes through the real GraphQL door, not a raw UPDATE. `ensureAppMember` takes the
// App anchor SHARED, as the completion does, so the two do not serialize on the anchor: the door's upsert reaches the signer's
// app_members row, which the paused completion holds FOR SHARE, and waits there.
describe('#8417: the real ensureAppMember door against a paused completion', () => {
  it('completion first: the demotion waits on the owner-member row, the grant activates, then the role changes', async () => {
    const agent = await db.agent.findFirstOrThrow({ where: { name: 'gc-agent' } });
    await db.agent.update({ where: { id: agent.id }, data: { installationPolicy: { maxMembers: 'unlimited', memberRoles: ['owner', 'guide'] } } });
    await db.appAgent.create({ data: { appId, agentId: agent.id } });
    const actor = await db.user.create({ data: { handle: 'gc-actor', roles: [] } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: actor.id, role: 'ADMIN' } });
    const gql = new ApolloServer({ typeDefs, resolvers });
    const g = await insertGrant();
    const req = await openRequest(g);
    const p = await prove(req.id, owner);
    const pause = pauseAfterGrantLock();
    const done = post(req.id, 'complete', signingBody(p, owner), p.cookie);
    try {
      const completionPid = await heldOrEnded(pause, done);
      const contextValue = { db, roles: ['READER'], userId: actor.id } as unknown as GqlContext;
      const demote = gql.executeOperation({
        query: 'mutation($appRef: ID!, $userRef: ID!, $role: String!) { ensureAppMember(appRef: $appRef, userRef: $userRef, role: $role) { role } }',
        variables: { appRef: appId, userRef: owner.id, role: 'guide' },
      }, { contextValue });
      demote.catch(() => undefined);
      expect(await waitingOnAppMembers(completionPid), 'the door\'s role change must wait for the completion holding the row').toBe(true);
      expect(await db.appMember.findFirstOrThrow({ where: { appId, userId: owner.id } })).toMatchObject({ role: 'owner' });
      pause.release();
      expect((await done).status).toBe(200);
      const res = (await demote).body as { kind: 'single'; singleResult: { errors?: unknown[]; data?: { ensureAppMember: { role: string } } } };
      expect(res.singleResult.errors).toBeUndefined();
      expect(res.singleResult.data?.ensureAppMember.role).toBe('guide');
    } finally { pause.release(); await gql.stop(); }
    expect(await activatedAt(g)).not.toBeNull();
    expect(await db.appMember.findFirstOrThrow({ where: { appId, userId: owner.id } })).toMatchObject({ role: 'guide' });
  });
});

// The null-org helper (George, #8404 BLIND delta): an App with no organization whose owner is the signer. The holder's backend pid is
// read inside the transaction and RACED against the transaction itself, so a transaction that fails before it reports its pid fails
// here with its own error instead of hanging the pin.
describe('#8417: lockAppManagerMemberships on an organization-less App owned by the signer', () => {
  it('holds the signer\'s app_members row and reads no org_members row', async () => {
    const userApp = await db.app.create({ data: { ownerUserId: owner.id, name: 'gc-user-app', urn: `user:${owner.id}:gc-user-app` } });
    await db.appMember.create({ data: { appId: userApp.id, userId: owner.id, role: 'owner' } });
    const b = await blocker();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let pid!: (n: number) => void;
    const pidP = new Promise<number>((r) => { pid = r; });
    const tx = db.$transaction(async (t) => {
      await lockAppManagerMemberships(t, owner.id, { id: userApp.id, organizationId: null, ownerUserId: owner.id });
      pid(await backendPid(t));
      await gate;
    });
    tx.catch(() => undefined);
    try {
      const holder = await Promise.race([pidP, tx.then((): never => { throw new Error('the transaction ended before it reported its pid'); })]);
      await b.c.query(`SET LOCAL lock_timeout = '1500ms'`);
      // The signer's org row (in the other organization) is free: no org lock was taken for an App with none.
      await b.c.query(`UPDATE org_members SET role = 'CONTRIBUTOR' WHERE organization_id = $1 AND user_id = $2`, [orgId, owner.id]);
      const removed = b.c.query(REMOVE_OWNER, [userApp.id, owner.id]);
      removed.catch(() => undefined);
      expect(await waitingOnAppMembers(holder), 'the app_members row must be held').toBe(true);
      release();
      await tx;
      await removed.catch(() => undefined);
    } finally { release(); await b.c.query('ROLLBACK').catch(() => undefined); await b.c.end(); }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// #8365 items 1 and 2 (QAAH = A, QAAP = B; gate issuecomment-8162398246). Red first.
// ---------------------------------------------------------------------------------------------------------------------

const V2 = 'amalit-grant-signature-v2';
const ceremonySpent = (id: string) => db.$queryRawUnsafe<Array<{ consumed_at: Date | null }>>('SELECT consumed_at FROM passkey_ceremonies WHERE id = $1', id)
  .then((r) => r[0]?.consumed_at !== null && r[0]?.consumed_at !== undefined);
const requestState = (id: string) => db.grantSigningRequest.findUniqueOrThrow({ where: { id } }).then((r) => r.state);

/** A boot-prompt source edit (APP_MANAGER) naming one node in a knowledge memory of the App's org, which the owner can read. */
async function nodeGrant(): Promise<{ grantId: string; nodeId: string }> {
  const mem = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `gc-org:src-${generateId()}`, name: 'src', class: 'knowledge' } });
  const node = await createDbNode(db, { loc: 'prompts:source', memoryId: mem.id });
  const grantId = generateId();
  await db.$executeRawUnsafe(`INSERT INTO grants (id, app_id, worker_id, action, action_values, reason, max_uses, created_at, updated_at)
    VALUES ($1, $2, $3, 'bootprompt.source.edit', $4::jsonb, 'fix the source', 1, (clock_timestamp() AT TIME ZONE 'UTC'), (clock_timestamp() AT TIME ZONE 'UTC'))`,
  grantId, appId, workerId, JSON.stringify({ sourceNode: node.id }));
  return { grantId, nodeId: node.id };
}

/** Moves the node into a memory of another organization, which the owner cannot read. */
async function makeUnreadable(nodeId: string): Promise<void> {
  const { graph } = await createDbOrgAndGraph(db, { orgName: `gc-other-${generateId().slice(0, 6)}`, graphName: 'other' });
  await db.node.update({ where: { id: nodeId }, data: { memoryId: graph.id } });
}

describe('#8365 item 1 (QAAH = A, cor:acl:140:07): completion re-judges that the signer can read the summary', () => {
  it('a node made unreadable between proof and completion: SIGNER_NOT_ELIGIBLE, nothing recorded, the grant pending, the request open', async () => {
    const { grantId, nodeId } = await nodeGrant();
    const req = await openRequest(grantId);
    const p = await prove(req.id, owner);
    expect(p.json.canSign).toBe(true);
    await makeUnreadable(nodeId);
    const r = await post(req.id, 'complete', signingBody(p, owner), p.cookie);
    expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([403, 'SIGNER_NOT_ELIGIBLE']);
    expect(await activatedAt(grantId)).toBeNull();
    expect(await db.grantSignature.count({ where: { grantId } })).toBe(0);
    expect(await requestState(req.id)).toBe('open');
  });
});

describe('#8365 item 2 (QAAP = B, cor:acl:140:09 v2): each attempt signs its own nonce', () => {
  /**
   * A request pinned to `tag`, inserted as an image that pins it writes one (a request is never updated: its guard). #9224 split
   * (Xabat, issuecomment-8165185861): #9224 accepted v2 and kept pinning amalit v1; the follow-up flips new requests to v2, so a v1 row is the previous image's.
   */
  async function requestPinned(g: string, tag: string, id: string): Promise<{ id: string }> {
    const { grantTermsFromRow, grantTermsHashForPayload } = await import('../lib/grants/terms.js');
    const [row] = await db.$queryRawUnsafe<Array<Record<string, unknown>>>('SELECT * FROM grants WHERE id = $1', g);
    const terms = grantTermsHashForPayload(grantTermsFromRow({
      appId: row!.app_id as string, userId: null, agentId: null, workerId: row!.worker_id as string, granteeAppId: null,
      action: row!.action as string, values: row!.action_values, startsAt: null, expiresAt: null, maxUses: row!.max_uses as number, reason: row!.reason as string,
    }), tag);
    await db.$executeRawUnsafe(`WITH n AS (SELECT hadron_signing_now() AS t)
      INSERT INTO grant_signing_requests (id, grant_id, version, terms_hash, payload_version, requester_user_id, created_at, expires_at)
      SELECT $1, $2, 1, $3, $4, $5, n.t, n.t + interval '1 hour' FROM n`, id, g, terms, tag, requester.id);
    return { id };
  }

  it('a v2 request (as the follow-up image pins it) completes; the record keeps the attempt (the signing ceremony\'s id) and re-verifies from what it keeps', async () => {
    const g = await insertGrant();
    const req = await requestPinned(g, V2, 'V2pinnedRequest0000001');
    const p = await prove(req.id, owner);
    const r = await post(req.id, 'complete', signingBody(p, owner), p.cookie);
    expect(r.status).toBe(200);
    const [rec] = await db.$queryRawUnsafe<Array<Record<string, unknown>>>('SELECT * FROM grant_signatures WHERE grant_id = $1', g);
    expect(rec!.payload_version).toBe(V2);
    expect(rec!.attempt_nonce).toBe(p.json.signing.ceremonyId);
    const { grantSignatureRecordVerifies } = await import('../lib/signing/grantRecordVerify.js');
    const cred = await db.passkeyCredential.findUniqueOrThrow({ where: { id: owner.passkeyId } });
    const kept = {
      id: rec!.id as string, payloadVersion: V2, grantId: g, recordVersion: rec!.version as number, termsHash: rec!.terms_hash as string,
      requestId: req.id, attempt: rec!.attempt_nonce as string,
      authenticatorData: Buffer.from(rec!.authenticator_data as Uint8Array), clientDataJson: Buffer.from(rec!.client_data_json as Uint8Array), signature: Buffer.from(rec!.signature as Uint8Array),
    };
    const verifier = { credentialId: Buffer.from(cred.credentialId), publicKey: Buffer.from(cred.publicKey), counter: 0n };
    expect(await grantSignatureRecordVerifies(kept, verifier, RP)).toBe(true);
    // Another attempt's nonce: the same assertion does not verify.
    expect(await grantSignatureRecordVerifies({ ...kept, id: `${kept.id}-x`, attempt: 'A'.repeat(43) }, verifier, RP)).toBe(false);
    // #9224 SECURITY P3-2: the status read re-verifies the v2 record from what it keeps, its attempt included.
    const { loadGrantSignatureStatuses } = await import('../lib/signing/grantStatus.js');
    const status = (await loadGrantSignatureStatuses(db, [g])).get(g)!;
    expect(status.integrityProblems).toBe(0);
    expect(status.signatures.map((v) => v.payloadVersion)).toEqual([V2]);
  });

  it('#9224 LOCAL (b), SECURITY P3-3: /challenge answers the live ceremony whose stored challenge is this request\'s attempt, not a newer one of the same browser', async () => {
    const g = await insertGrant();
    const req = await requestPinned(g, V2, 'V2pinnedRequest0000002');
    const p = await prove(req.id, owner);
    const mine = p.json.signing.ceremonyId as string;
    // A newer live GRANT_SIGN ceremony under the same browser nonce whose challenge is some other attempt's.
    await db.$executeRawUnsafe(`INSERT INTO passkey_ceremonies (id, purpose, browser_nonce_hash, challenge_hash, expires_at, user_id, kind, created_at)
      SELECT $2, purpose, browser_nonce_hash, $3, expires_at, user_id, kind, created_at + interval '1 second' FROM passkey_ceremonies WHERE id = $1`,
      mine, 'B'.repeat(43), 'c'.repeat(64));
    const again = await post(req.id, 'challenge', {}, p.cookie);
    expect(again.status).toBe(200);
    const body = await again.json() as { ceremonyId: string; challenge: string };
    expect(body.ceremonyId).toBe(mine);
    expect(body.challenge).toBe(p.json.signing.challenge);
    const ok = await post(req.id, 'complete', signingBody(p, owner), p.cookie);
    expect(ok.status).toBe(200);
  });

  it('the flip: a new request pins v2 and completes on v2 bytes; its record keeps this attempt\'s nonce', async () => {
    const g = await insertGrant();
    const req = await openRequest(g);
    expect(req.payloadVersion).toBe(V2);
    const p = await prove(req.id, owner);
    const r = await post(req.id, 'complete', signingBody(p, owner), p.cookie);
    expect(r.status).toBe(200);
    const [rec] = await db.$queryRawUnsafe<Array<Record<string, unknown>>>('SELECT payload_version, attempt_nonce FROM grant_signatures WHERE grant_id = $1', g);
    expect(rec).toEqual({ payload_version: V2, attempt_nonce: p.json.signing.ceremonyId });
  });

  it('mid-flight: an amalit v1 request the previous image opened still completes on v1 bytes after the flip; its record keeps no attempt', async () => {
    const g = await insertGrant();
    const req = await requestPinned(g, 'amalit-grant-signature-v1', 'V1midFlightRequest0001');
    const p = await prove(req.id, owner);
    const r = await post(req.id, 'complete', signingBody(p, owner), p.cookie);
    expect(r.status).toBe(200);
    const [rec] = await db.$queryRawUnsafe<Array<Record<string, unknown>>>('SELECT payload_version, attempt_nonce FROM grant_signatures WHERE grant_id = $1', g);
    expect(rec).toEqual({ payload_version: 'amalit-grant-signature-v1', attempt_nonce: null });
  });

  it('PASSKEY_COOLING_OFF spends the ceremony: the same assertion cannot complete once the window ends; a fresh proof signs on the same request', async () => {
    const fresh = await person('gc-fresh', 'CONTRIBUTOR', { firstWindow: true });
    await db.appMember.create({ data: { appId, userId: fresh.id, role: 'owner' } });
    const g = await insertGrant();
    const req = await openRequest(g);
    const p = await prove(req.id, fresh);
    const body = signingBody(p, fresh);
    const refused = await post(req.id, 'complete', body, p.cookie);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: 'PASSKEY_COOLING_OFF' });
    expect(await ceremonySpent(p.json.signing.ceremonyId)).toBe(true);
    await db.$executeRawUnsafe(`UPDATE passkey_credentials SET window_outcome = 'ended-early', window_ended_at = (clock_timestamp() AT TIME ZONE 'UTC') WHERE id = $1`, fresh.passkeyId);
    const replay = await post(req.id, 'complete', body, p.cookie);
    expect(replay.status).toBe(403);
    expect(await activatedAt(g)).toBeNull();
    expect(await requestState(req.id)).toBe('open');
    const again = await prove(req.id, fresh, 3);
    expect(again.json.signing.ceremonyId).not.toBe(p.json.signing.ceremonyId);
    const ok = await post(req.id, 'complete', signingBody(again, fresh, 4), again.cookie);
    expect(ok.status).toBe(200);
    expect(await activatedAt(g)).not.toBeNull();
  });

  it('#9224 BLIND P2-1: a spend that fails never replaces the typed refusal; the ceremony stays live and the failure is logged', async () => {
    const fresh = await person('gc-spendfail', 'CONTRIBUTOR', { firstWindow: true });
    await db.appMember.create({ data: { appId, userId: fresh.id, role: 'owner' } });
    const g = await insertGrant();
    const req = await openRequest(g);
    const p = await prove(req.id, fresh);
    const write = vi.spyOn(judgedSpend, 'write').mockRejectedValueOnce(new Error('spend-write-canary'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const refused = await post(req.id, 'complete', signingBody(p, fresh), p.cookie);
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([409, 'PASSKEY_COOLING_OFF']);
    expect(write).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('grant.signing.judged_ceremony_spend_failed');
    expect(await ceremonySpent(p.json.signing.ceremonyId)).toBe(false);
    expect(await activatedAt(g)).toBeNull();
    expect(await requestState(req.id)).toBe('open');
  });

  it('SIGNER_NOT_ELIGIBLE spends the ceremony: restored access does not revive the refused assertion; a fresh proof signs', async () => {
    const { grantId, nodeId } = await nodeGrant();
    const req = await openRequest(grantId);
    const p = await prove(req.id, owner);
    const body = signingBody(p, owner);
    const original = (await db.node.findUniqueOrThrow({ where: { id: nodeId } })).memoryId;
    await makeUnreadable(nodeId);
    const refused = await post(req.id, 'complete', body, p.cookie);
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([403, 'SIGNER_NOT_ELIGIBLE']);
    expect(await ceremonySpent(p.json.signing.ceremonyId)).toBe(true);
    await db.node.update({ where: { id: nodeId }, data: { memoryId: original } });
    const replay = await post(req.id, 'complete', body, p.cookie);
    expect(replay.status).toBe(403);
    expect(await activatedAt(grantId)).toBeNull();
    const again = await prove(req.id, owner, 3);
    const ok = await post(req.id, 'complete', signingBody(again, owner, 4), again.cookie);
    expect(ok.status).toBe(200);
  });

  it('a refusal before the ceremony is judged (another browser\'s nonce) spends nothing', async () => {
    const g = await insertGrant();
    const req = await openRequest(g);
    const p = await prove(req.id, owner);
    const other = await post(req.id, 'proof/challenge', {});
    const foreignCookie = (other.headers.get('set-cookie') ?? '').split(';')[0];
    const r = await post(req.id, 'complete', signingBody(p, owner), foreignCookie);
    expect(r.status).toBe(403);
    expect(await ceremonySpent(p.json.signing.ceremonyId)).toBe(false);
    expect((await post(req.id, 'complete', signingBody(p, owner, 3), p.cookie)).status).toBe(200);
  });
});
