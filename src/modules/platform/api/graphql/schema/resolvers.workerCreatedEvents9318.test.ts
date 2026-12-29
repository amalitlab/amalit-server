/**
 * #9318 (#6382 W3, follow-up of #9112 item 4): an install or a reinstall that makes a Worker writes one `worker.created`, and one
 * that revives a retired Worker writes one `worker.revived`, in the same transaction as the Worker write (cor:agt:050:11, the
 * staffing bullet). Red-first pins for the issue's acceptance as amended for Vera's Spec FIT (Xan's amended conditions): ids only,
 * no name and no actorUserId; a cast keeps `worker.cast` and writes no `worker.created`; both join SELF_BOOKKEEPING_EVENT_TYPES, so a Worker's own
 * creation is not use; the readers are cor:agt:050:21's.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { reconcileInstallWorkers } from '../../../lib/installWorkers.js';
import { SELF_BOOKKEEPING_EVENT_TYPES, STAFFING_EVENT_TYPES } from '../../../lib/agentTasks/events.js';
import { releaseMainAgent } from '../../../test/releaseMainAgent.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
let admin: { id: string }, org: { id: string; urn: string }, app: { id: string };
const ctx = (userId = admin.id): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
const agent = (name: string): Promise<{ id: string }> =>
  M.createAgent({}, { orgRef: org.id, name, personaRole: name.toLowerCase() }, ctx());
const install = (agentId: string) => M.installAgentIntoApp({}, { appRef: app.id, agentRef: agentId }, ctx());
const uninstall = async (agentId: string) => {
  await releaseMainAgent(db, app.id, agentId);
  return M.uninstallAgentFromApp({}, { appRef: app.id, agentRef: agentId }, ctx());
};
const cast = (agentId: string, name: string) => M.castWorker({}, { appRef: app.id, agentRef: agentId, name }, ctx());
const NEW_TYPES = ['worker.created', 'worker.revived'];
const events = (types = NEW_TYPES) =>
  db.agentTeamEvent.findMany({ where: { appId: app.id, type: { in: types } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const liveOf = async (agentId: string) =>
  db.worker.findMany({ where: { appId: app.id, agentId, retiredAt: null }, orderBy: { id: 'asc' } });
async function importEdge(parentId: string, childId: string) {
  await db.agentOrgGrant.upsert({
    where: { orgId_agentId: { orgId: org.id, agentId: childId } },
    create: { orgId: org.id, agentId: childId, activatedAt: new Date(), revokedAt: null },
    update: { activatedAt: new Date(), revokedAt: null },
  });
  await db.agentImport.create({
    data: { parentAgentId: parentId, importedAgentId: childId, position: 100, required: true, agentOrgGrantOrgId: org.id, agentOrgGrantAgentId: childId },
  });
}
/**
 * The payload, exactly: ids, the path and when. Never a name, and no `actorUserId` (Xan's check on #9318): who acted is the
 * event's own actor columns, which the `actor` field shows by its own rule (the person only when no worker acted); a user id in
 * the payload would show the holder behind a worker's act, which no other staffing event does.
 */
const payloadOf = (e: { payload: unknown }) => e.payload as Record<string, unknown>;
const expectedPayload = (workerId: string, agentId: string, via: string) =>
  ({ appId: app.id, workerId, agentId, via, createdAt: expect.any(String) });

/**
 * Backends of this database waiting on `pg_advisory_xact_lock(hashtextextended(key, 0))` (the 64-bit form: high half in classid,
 * low half in objid, objsubid 1), read from pg_locks. The same query as #9112's `extendedAdvisoryWaiters`
 * (src/shared/test/advisoryWaiter.ts on that branch); use that helper once it is on main.
 */
async function advisoryWaiters(key: string): Promise<number> {
  const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM pg_locks, (SELECT hashtextextended(${key}, 0) AS h) k
      WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND classid::text::bigint = ((k.h >> 32) & 4294967295) AND objid::text::bigint = (k.h & 4294967295)`;
  return n;
}
/** Backends of this database waiting on any lock (an advisory key of either form, a row, a relation), read from pg_locks. */
async function blockedBackends(): Promise<number> {
  const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`
    SELECT count(DISTINCT l.pid)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted AND a.datname = current_database()`;
  return n;
}
async function until(cond: () => Promise<boolean>, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await cond()) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
}

beforeEach(async () => {
  await cleanDb(db);
  admin = await db.user.create({ data: { handle: `wc-${generateId()}`, roles: ['READER'] } });
  org = await db.organization.create({ data: { name: 'Worker events', urn: `wc-${generateId().toLowerCase()}.example` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
});
afterAll(async () => { await cleanDb(db); });

describe('acceptance 1: an install writes one worker.created per Worker it makes; a rolled-back one writes none', () => {
  it('a fresh install of an Agent that brings two Workers (its own and its import\'s) writes two, ids only, via install', async () => {
    const [p, b] = [await agent('Parent'), await agent('Beta')];
    await importEdge(p.id, b.id);
    await install(p.id);
    const [pw] = await liveOf(p.id);
    const [bw] = await liveOf(b.id);
    const got = await events();
    expect(got.map((e) => [e.type, e.subjectWorkerId]).sort()).toEqual([['worker.created', bw.id], ['worker.created', pw.id]].sort());
    for (const e of got) {
      const w = e.subjectWorkerId === pw.id ? pw : bw;
      expect(payloadOf(e)).toEqual(expectedPayload(w.id, w.agentId, 'install'));
      expect(new Date(payloadOf(e).createdAt as string).getTime()).toBe(e.createdAt.getTime());
      expect(e).toMatchObject({ actorUserId: admin.id, actorWorkerId: null, taskId: null, severity: null });
      expect(JSON.stringify(e.payload)).not.toMatch(/"(workerName|name|actorUserId)"/);
    }
  });

  it('a pair whose Workers were all retired for good (none revivable) gets a new one, via reinstall', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const [first] = await liveOf(a.id);
    await uninstall(a.id);
    // A retirement no reinstall revives (MANUAL: the previous image's retire, #8876 acceptance 5).
    await db.worker.update({ where: { id: first.id }, data: { retiredReason: 'MANUAL' } });
    await install(a.id);
    const [made] = await liveOf(a.id);
    expect(made.id).not.toBe(first.id);
    const got = await events();
    expect(got.map((e) => [e.type, e.subjectWorkerId])).toEqual([['worker.created', first.id], ['worker.created', made.id]]);
    expect(payloadOf(got[1])).toEqual(expectedPayload(made.id, a.id, 'reinstall'));
  });

  it('a rolled-back install writes none; inside its transaction the event was there', async () => {
    const a = await agent('Alpha');
    let seen = -1;
    await expect(db.$transaction(async (tx) => {
      await tx.appAgent.create({ data: { appId: app.id, agentId: a.id } });
      const out = await reconcileInstallWorkers(tx, { appId: app.id, agentId: a.id, byUserId: admin.id, make: true, onNoWitness: 'strand' });
      seen = await tx.agentTeamEvent.count({ where: { appId: app.id, type: 'worker.created', subjectWorkerId: out.created! } });
      throw new Error('roll back');
    })).rejects.toThrow('roll back');
    expect(seen).toBe(1);
    expect(await events()).toEqual([]);
    expect(await db.worker.count({ where: { appId: app.id } })).toBe(0);
  });

  it('a rolled-back reinstall writes no worker.revived and leaves the Worker retired; inside its transaction the event was there', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const [w] = await liveOf(a.id);
    await uninstall(a.id);
    let seen = -1;
    await expect(db.$transaction(async (tx) => {
      await tx.appAgent.create({ data: { appId: app.id, agentId: a.id } });
      const out = await reconcileInstallWorkers(tx, { appId: app.id, agentId: a.id, byUserId: admin.id, make: true, onNoWitness: 'strand' });
      expect(out).toMatchObject({ created: null, revived: [w.id] });
      seen = await tx.agentTeamEvent.count({ where: { appId: app.id, type: 'worker.revived', subjectWorkerId: w.id } });
      throw new Error('roll back');
    })).rejects.toThrow('roll back');
    expect(seen).toBe(1);
    expect(await events(['worker.revived'])).toEqual([]);
    expect(await db.worker.findUniqueOrThrow({ where: { id: w.id } })).toMatchObject({ retiredReason: 'UNINSTALL' });
  });

  it('via says whether the pair has Worker rows from before: after its only Worker was deleted, a new install reads install', async () => {
    // The build's rule (PR body): `reinstall` when the pair had Workers, all retired for good; a deleted Worker leaves no row (its
    // history is the worker.deleted event), so the next Worker of that pair is made by an install.
    const a = await agent('Alpha');
    await install(a.id);
    const [first] = await liveOf(a.id);
    await uninstall(a.id);
    await M.deleteWorker({}, { workerRef: first.id, confirmNoExternalAttribution: true }, ctx());
    await install(a.id);
    const [made] = await liveOf(a.id);
    expect((await events(['worker.created'])).map((e) => [e.subjectWorkerId, payloadOf(e).via])).toEqual([[first.id, 'install'], [made.id, 'install']]);
  });

  it('a system path (a backfill: no person, no worker) writes the event with no actor at all', async () => {
    const a = await agent('Alpha');
    await db.appAgent.create({ data: { appId: app.id, agentId: a.id } });
    const out = await db.$transaction((tx) => reconcileInstallWorkers(tx, { appId: app.id, agentId: a.id, byUserId: null, make: true, onNoWitness: 'strand' }));
    const [e] = await events(['worker.created']);
    expect(e).toMatchObject({ subjectWorkerId: out.created, actorUserId: null, actorWorkerId: null, actorAgentId: null, actorRunId: null, actorAppKeyId: null });
    expect(payloadOf(e)).toEqual(expectedPayload(out.created!, a.id, 'install'));
  });

  it('an install that makes nothing (the pair already has a live Worker) writes nothing', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const before = (await events()).length;
    await db.$transaction((tx) => reconcileInstallWorkers(tx, { appId: app.id, agentId: a.id, byUserId: admin.id, make: true, onNoWitness: 'strand' }));
    expect((await events()).length).toBe(before);
  });
});

describe('acceptance 2: a reinstall that revives a retired Worker writes one worker.revived and no worker.created for it', () => {
  it('the named Worker the uninstall retired comes back: one worker.revived, via revive', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const iris = await cast(a.id, 'Iris');
    await uninstall(a.id);
    await install(a.id);
    const forIris = (await events()).filter((e) => e.subjectWorkerId === iris.id);
    expect(forIris.map((e) => e.type)).toEqual(['worker.revived']);
    expect(payloadOf(forIris[0])).toEqual(expectedPayload(iris.id, a.id, 'revive'));
    // Both revived: the install's nameless Worker and Iris, one event each, and nothing made.
    const revived = (await events()).filter((e) => e.type === 'worker.revived').map((e) => e.subjectWorkerId).sort();
    expect(revived).toEqual((await liveOf(a.id)).map((w) => w.id).sort());
    expect((await events()).filter((e) => e.type === 'worker.created')).toHaveLength(1); // the first install's only
  });
});

describe('acceptance 3: two reinstalls racing on one pair write exactly one worker.revived', () => {
  it('two installAgentIntoApp calls, both queued: the first revives; the second, behind it, is refused DUPLICATE_APP_AGENT and writes nothing', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const [w] = await liveOf(a.id);
    await uninstall(a.id);
    const other = new Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`install-workers:${app.id}:${a.id}`]);
      const racing = [install(a.id), install(a.id)].map((p: Promise<unknown>) => p.then(() => 'OK', (e) => e?.extensions?.code ?? String(e)));
      // Both queued, read from pg_locks: one on the pair lock held here, the other behind the first on the install structure's own
      // lock (lockAppInstallation, a two-key advisory lock). Recorded, so a failure says which shape it saw.
      const pairKey = `install-workers:${app.id}:${a.id}`; // lockInstallWorkers' key
      let seen = { pair: 0, blocked: 0 };
      const queued = await until(async () => {
        seen = { pair: await advisoryWaiters(pairKey), blocked: await blockedBackends() };
        return seen.pair === 1 && seen.blocked >= 2;
      }, 4_000);
      expect({ queued, seen }).toMatchObject({ queued: true });
      await other.query('COMMIT');
      expect((await Promise.all(racing)).sort()).toEqual(['DUPLICATE_APP_AGENT', 'OK']);
    } finally {
      await other.end();
    }
    expect((await events(['worker.revived'])).map((e) => e.subjectWorkerId)).toEqual([w.id]);
    expect((await events(['worker.created'])).map((e) => e.subjectWorkerId)).toEqual([w.id]); // the first install's only
  }, 20_000);

  it('two reconciles of the pair (two acts that each found the witness), both queued on the pair lock: one worker.revived', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const [w] = await liveOf(a.id);
    await uninstall(a.id);
    await db.appAgent.create({ data: { appId: app.id, agentId: a.id } }); // the witness both acts see
    const pairKey = `install-workers:${app.id}:${a.id}`;
    const other = new Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    let outs: Array<{ created: string | null; revived: string[] }> = [];
    try {
      await other.query('BEGIN');
      await other.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [pairKey]);
      const reconcile = () => db.$transaction((tx) => reconcileInstallWorkers(tx, { appId: app.id, agentId: a.id, byUserId: admin.id, make: true, onNoWitness: 'strand' }));
      const racing = [reconcile(), reconcile()];
      expect(await until(async () => (await advisoryWaiters(pairKey)) === 2, 4_000)).toBe(true);
      await other.query('COMMIT');
      outs = await Promise.all(racing);
    } finally {
      await other.end();
    }
    expect(outs.map((o) => o.revived).sort((x, y) => x.length - y.length)).toEqual([[], [w.id]]);
    expect(outs.every((o) => o.created === null)).toBe(true);
    expect((await events(['worker.revived'])).map((e) => e.subjectWorkerId)).toEqual([w.id]);
  }, 20_000);
});

describe('acceptance 4: the readers are cor:agt:050:21\'s', () => {
  it('a participant reads them on the stream; a caller outside the App is answered as for an App that does not exist', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const read = (userId: string) => Q.agentTeamEvents({}, { appRef: app.id, types: NEW_TYPES }, ctx(userId));
    expect((await read(admin.id)).map((e: { type: string }) => e.type)).toEqual(['worker.created']);
    const outsider = await db.user.create({ data: { handle: `wc-out-${generateId()}`, roles: ['READER'] } });
    const code = await read(outsider.id).then(() => 'OK', (e: { extensions?: { code?: string } }) => e.extensions?.code);
    expect(code).toBe('APP_NOT_FOUND');
  });
});

describe('acceptance 5: no existing event type changes; a cast writes exactly one worker.cast', () => {
  it('a cast writes one worker.cast, payload unchanged, and no worker.created', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const iris = await cast(a.id, 'Iris');
    const forIris = await db.agentTeamEvent.findMany({ where: { appId: app.id, subjectWorkerId: iris.id, type: { startsWith: 'worker.' } } });
    expect(forIris.filter((e) => e.type !== 'worker.reports-to').map((e) => e.type)).toEqual(['worker.cast']);
    expect(Object.keys(forIris.find((e) => e.type === 'worker.cast')!.payload as object).sort()).toEqual(['agentId', 'reportsToWorkerId', 'role', 'workerId']);
  });

  it('the existing staffing and bookkeeping types stay, in order; the two new ones are added to both', () => {
    expect(STAFFING_EVENT_TYPES.slice(0, 8)).toEqual([
      'member.added', 'member.role-changed', 'member.removed', 'worker.cast', 'worker.retired', 'worker.deleted', 'worker.instruction-claimed',
      'worker.renamed',
    ]);
    expect(SELF_BOOKKEEPING_EVENT_TYPES.slice(0, 4)).toEqual(['worker.cast', 'worker.retired', 'worker.renamed', 'worker.instruction-claimed']);
    for (const t of NEW_TYPES) {
      expect(STAFFING_EVENT_TYPES).toContain(t);
      expect(SELF_BOOKKEEPING_EVENT_TYPES).toContain(t);
    }
  });
});

describe('a Worker\'s own creation or revival is bookkeeping, not use (SELF_BOOKKEEPING_EVENT_TYPES)', () => {
  it('a made Worker never used may be deleted (its worker.created is not a reference)', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const [made] = await liveOf(a.id);
    await cast(a.id, 'Iris'); // so the made one is not the pair's last
    await expect(M.deleteWorker({}, { workerRef: made.id, confirmNoExternalAttribution: true }, ctx())).resolves.toBeTruthy();
  });

  it('a revived Worker never used may be deleted (its worker.revived is not a reference)', async () => {
    const a = await agent('Alpha');
    await install(a.id);
    const iris = await cast(a.id, 'Iris');
    await uninstall(a.id);
    await install(a.id);
    await expect(M.deleteWorker({}, { workerRef: iris.id, confirmNoExternalAttribution: true }, ctx())).resolves.toBeTruthy();
  });
});
