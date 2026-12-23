/**
 * hadron-server#6890 (slice 26 of #6864): `proj`'s task doors ask `team` through `proj`'s slots
 * (`src/modules/proj/needs.ts`, "The task doors' slots") and import none of `team`'s files. Each test wraps the records
 * the setup filled the slots with (`team`'s own functions) in a recorder, under `team`'s name as the composition does,
 * and puts the setup's fillers back afterwards. What the pins hold:
 *
 * - **the lock order (cor:agt:090:03).** A create with an assignee takes the App's stop fence (shared) in its
 *   transaction, and asks the stopped-assignee check after it, in the SAME transaction, while the fence is held;
 * - **the refusal is unchanged.** A worker a live stop signal covers is refused `TASK_STOPPED` and no task is written;
 * - **each in-transaction call takes the write's own transaction**: the stopped-assignee check, the withdrawal of an
 *   open session-end request, the session end and the context reset of a finish;
 * - **the launch is asked after the commit**, on the root client, never inside the write;
 * - **a host key's host is read in the read's own transaction**, and the dark-worker payload view is `team`'s answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { randomBytes } from 'node:crypto';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { runAsActor } from '../../../../shared/lib/requestActor.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../auth/middleware/auth.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { projNeeds } from '../../../proj/needs.js';
import { matchQueuedTasks } from '../../../proj/lib/agentTasks/matcher.js';
import { platformNeeds } from '../../../platform/needs.js';
import { inHostKeyTickerReadTx } from '../../../proj/api/graphql/schema/resolvers.agentTask.js';
import { declareAllStopLanes } from '../stopLanes.js';
import { joinHostForKey } from '../agentTeamHost.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const F = resolvers as any;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

/** The slots this file records, and `stoppedAndHeld`, whose `lockStopFence` the task write takes. */
const RECORDED = ['assigneeStops', 'wakeBudget', 'assignmentLaunch', 'sessionEnds', 'contextResets', 'hostKeyDoors', 'eventPayloads', 'stoppedAndHeld'] as const;
type Slot = (typeof RECORDED)[number];
/** The members whose first argument is the caller's client, and for which the recorder notes the locks held. */
const LOCK_WATCHED = new Set(['lockStopFence', 'refuseStoppedAssignee', 'lockWakeBudget']);

type Held = { advisory: string[] };
type Call = { member: string; args: unknown[]; inTx: boolean | null; held?: Held; heldAfter?: Held; workerRowFree?: boolean };

/** The advisory locks the backend behind `tx` holds now (key and mode). */
async function heldBy(tx: Prisma.TransactionClient): Promise<Held> {
  const rows = await tx.$queryRaw<{ what: string }[]>`
    SELECT l.classid || ':' || l.objid || ':' || l.objsubid || ':' || l.mode AS what
    FROM pg_locks l WHERE l.pid = pg_backend_pid() AND l.granted AND l.locktype = 'advisory'`;
  return { advisory: rows.map((r) => r.what).sort() };
}
/** A transaction client has no `$transaction` of its own; the root client does. */
const isTx = (client: unknown): boolean | null =>
  client && typeof client === 'object' && '$queryRaw' in client ? !('$transaction' in client) : null;

let calls: Call[];
const restore: Array<() => void> = [];

/**
 * #7497: the task write transaction is platform's now and takes the stop fence through platform's slot `stopSignals`,
 * which `team` fills with the same `lockStopFence`; it is recorded under the same member name, so a task write's fence
 * is seen whichever register the door asked.
 */
const RECORDED_PLATFORM = ['stopSignals'] as const;
function recordSlots(): void {
  for (const slot of RECORDED_PLATFORM) {
    const fill = (platformNeeds.use as (s: string) => () => Promise<Record<string, unknown>>)(slot);
    restore.push(() => (platformNeeds.provide as (s: string, p: string, f: unknown) => void)(slot, 'team', fill));
    (platformNeeds.provide as (s: string, p: string, f: unknown) => void)(slot, 'team', async () => {
      const own = await fill();
      const record: Record<string, unknown> = {};
      for (const [member, fn] of Object.entries(own)) {
        if (typeof fn !== 'function' || member !== 'lockStopFence') { record[member] = fn; continue; }
        record[member] = async (...args: unknown[]) => {
          const call: Call = { member, args, inTx: isTx(args[0]) };
          calls.push(call);
          if (call.inTx) call.held = await heldBy(args[0] as Prisma.TransactionClient);
          const out = await (fn as (...a: unknown[]) => unknown)(...args);
          if (call.inTx) call.heldAfter = await heldBy(args[0] as Prisma.TransactionClient);
          return out;
        };
      }
      return Object.freeze(record);
    });
  }
  for (const slot of RECORDED) {
    const fill = (projNeeds.use as (s: Slot) => () => Promise<Record<string, unknown>>)(slot);
    restore.push(() => (projNeeds.provide as (s: Slot, p: string, f: unknown) => void)(slot, 'team', fill));
    (projNeeds.provide as (s: Slot, p: string, f: unknown) => void)(slot, 'team', async () => {
      const own = await fill();
      const record: Record<string, unknown> = {};
      for (const [member, fn] of Object.entries(own)) {
        if (typeof fn !== 'function') { record[member] = fn; continue; }
        record[member] = (...args: unknown[]) => {
          const call: Call = { member, args, inTx: isTx(args[0]) };
          calls.push(call);
          // A member that is not a lock is passed straight through, so a synchronous one (a SQL builder) stays synchronous.
          if (!LOCK_WATCHED.has(member)) return (fn as (...a: unknown[]) => unknown)(...args);
          return (async () => {
            if (call.inTx) call.held = await heldBy(args[0] as Prisma.TransactionClient);
            if (member === 'lockWakeBudget') call.workerRowFree = await workerRowIsFree(boundWorkerId);
            const out = await (fn as (...a: unknown[]) => unknown)(...args);
            if (call.inTx) call.heldAfter = await heldBy(args[0] as Prisma.TransactionClient);
            return out;
          })();
        };
      }
      return Object.freeze(record);
    });
  }
}
/** The worker the call under test runs as: its row is the last lock a ticker end takes (after the wake budget). */
let boundWorkerId = '';
/** Whether another connection can take the worker's row right now: false while the write's transaction holds it FOR SHARE. */
async function workerRowIsFree(workerId: string): Promise<boolean> {
  try {
    await db.$transaction(async (t) => { await t.$queryRaw`SELECT 1 FROM workers WHERE id = ${workerId} FOR UPDATE NOWAIT`; });
    return true;
  } catch (e) {
    if (/could not obtain lock/i.test(String((e as Error).message))) return false;
    throw e;
  }
}
/** The `pg_locks` entry (key and mode, as `heldBy` prints it) of the App's reports-to lock, taken shared as a task write takes it. */
async function reportsToLockKey(appId: string): Promise<string> {
  return db.$transaction(async (tx) => {
    const before = (await heldBy(tx)).advisory;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${'worker-reports-to:' + appId}))`;
    const added = (await heldBy(tx)).advisory.filter((l) => !before.includes(l));
    if (added.length !== 1) throw new Error(`expected one new advisory lock, saw ${added.length}`);
    return added[0];
  });
}
const callsOf = (member: string) => calls.filter((c) => c.member === member);

let app: { id: string };
let agentId: string;
let manager: { id: string };
let holder: { id: string };
let ada: { id: string };
let kit: { id: string };
let orca1: { id: string };

const asWorker = <T>(w: { id: string }, fn: () => Promise<T>): Promise<T> => runAsActor({ workerId: w.id, agentId }, fn);
const keyCtx = (k: { id: string }): Context => ({ workerCredential: null, db, appId: app.id, appKeyId: k.id, roles: [] }) as Context;
async function refusal(p: Promise<unknown>): Promise<GraphQLError> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(GraphQLError); return e as GraphQLError; }
  throw new Error('expected a refusal');
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'Slots', urn: `slots6890-${n}.example` } });
  const u = (k: number, name: string) =>
    db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `s26-${name}-${n}`, roles: ['READER'] }, select: { id: true } });
  manager = await u(61, 'manager');
  holder = await u(62, 'holder');
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(manager.id));
  agentId = agent.id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'member' } });
  ada = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Ada', slug: 'ada', heldByUserId: holder.id, heldAt: new Date() }, select: { id: true } });
  kit = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Kit', slug: 'kit', heldByUserId: holder.id, heldAt: new Date(), reportsToWorkerId: ada.id }, select: { id: true } });
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  orca1 = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4) }, select: { id: true } });
  await joinHostForKey(db, orca1.id, 'orca1');
  await M.grantAppKeyScope({}, { id: orca1.id, scope: 'host:operate', hostId: 'orca1' }, ctx(manager.id));
  await M.registerHost({}, { input: { appRef: app.id, label: 'Orca', pollIntervalSeconds: 600, workers: [{ worker: kit.id, family: 'claude', worktrees: ['hadron-server/kit'] }] } }, keyCtx(orca1));
  await declareAllStopLanes(db, app.id);
  calls = [];
  recordSlots();
});

afterEach(() => {
  while (restore.length) restore.pop()!();
});

describe('task doors ask team through proj\'s slots, in the write\'s own transaction (#6890)', () => {
  it('cor:agt:090:03: a create with a stopped assignee takes the fence, then asks the check under it, and is refused as before', async () => {
    await M.setTeamStopSignal({}, { input: { appRef: app.id, level: 'PAUSE', scope: 'WORKER', worker: 'Kit' } }, ctx(manager.id));
    calls = [];
    const e = await refusal(M.createAgentTask({}, { input: { appRef: app.id, title: 'Stopped', assignee: { worker: 'Kit' } } }, ctx(manager.id)));
    expect(e.extensions?.code).toBe('TASK_STOPPED');
    expect(e.extensions?.workerId).toBe(kit.id);
    expect(await db.agentTask.count({ where: { appId: app.id, title: 'Stopped' } })).toBe(0);

    const fence = callsOf('lockStopFence');
    const check = callsOf('refuseStoppedAssignee');
    expect(fence).toHaveLength(1);
    expect(check).toHaveLength(1);
    expect(fence[0].args.slice(1)).toEqual([app.id, 'shared']);
    expect(check[0].args.slice(1, 3)).toEqual([app.id, kit.id]);
    // The same transaction, the fence first, and the fence still held when the check reads the signals.
    expect(fence[0].inTx).toBe(true);
    expect(check[0].args[0]).toBe(fence[0].args[0]);
    expect(calls.indexOf(fence[0])).toBeLessThan(calls.indexOf(check[0]));
    const fenceLock = fence[0].heldAfter!.advisory.filter((l) => !fence[0].held!.advisory.includes(l));
    expect(fenceLock).toHaveLength(1);
    expect(check[0].held!.advisory).toEqual(expect.arrayContaining(fenceLock));
    // A refused write asks nothing more of team: no launch, no session-end withdrawal.
    expect(callsOf('launchForAssignment')).toHaveLength(0);
    expect(callsOf('withdrawSessionEndRequests')).toHaveLength(0);
  });

  it('a create with a free assignee asks the check and the withdrawal in its transaction, and the launch after it commits', async () => {
    const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Free', assignee: { worker: 'Kit' } } }, ctx(manager.id));
    expect(t.assigneeWorkerId).toBe(kit.id);

    const [fence] = callsOf('lockStopFence');
    const [check] = callsOf('refuseStoppedAssignee');
    const [withdraw] = callsOf('withdrawSessionEndRequests');
    expect(check.inTx).toBe(true);
    expect(check.args[0]).toBe(fence.args[0]);
    expect(withdraw.inTx).toBe(true);
    expect(withdraw.args[0]).toBe(fence.args[0]);
    expect(withdraw.args[1]).toBe(kit.id);

    const launches = callsOf('launchForAssignment');
    expect(launches).toHaveLength(1);
    expect(launches[0].inTx).toBe(false);
    expect(launches[0].args[0]).toBe(db);
    expect(launches[0].args[1]).toEqual({ appId: app.id, taskId: t.id, workerId: kit.id });
    expect(calls.indexOf(launches[0])).toBeGreaterThan(calls.indexOf(withdraw));
  });

  it('a finish asks the session end and the context reset in its transaction, and team\'s answer stands', async () => {
    const task = await db.agentTask.create({
      data: { appId: app.id, title: 'Close me', ownerUserId: manager.id, assigneeWorkerId: kit.id, status: 'started', assignedAt: new Date(), startedAt: new Date(), closeSessionWhenDone: true },
      select: { id: true },
    });
    await db.session.create({ data: { id: generateId(), appId: app.id, workerId: kit.id, agentId, userId: holder.id } });
    calls = [];
    await asWorker(kit, () => M.finishAgentTask({}, { taskRef: task.id, result: { outcome: 'succeeded' } }, ctx(holder.id)));

    const [end] = callsOf('requestSessionEnd');
    const [reset] = callsOf('requestContextResetSafely');
    expect(end.inTx).toBe(true);
    expect(reset.args[0]).toBe(end.args[0]);
    expect(end.args[1]).toMatchObject({ appId: app.id, task: { id: task.id, assigneeWorkerId: kit.id, closeSessionWhenDone: true } });
    // The session end was asked, so the reset is told so (R119), exactly as when proj called team's function.
    expect(reset.args[1]).toMatchObject({ appId: app.id, wasStarted: true, sessionEndRequested: true });
    expect(await db.taskSessionEndRequest.count({ where: { taskId: task.id } })).toBe(1);
  });

  it('a host key\'s ticker read asks which host the key operates as, in the read\'s own transaction', async () => {
    const hostId = await inHostKeyTickerReadTx(keyCtx(orca1), app.id, () => null, async (_c, _a, host) => host);
    expect(hostId).toBe('orca1');
    const [read] = callsOf('keyHostId');
    expect(read.inTx).toBe(true);
    expect(read.args[1]).toEqual({ appKeyId: orca1.id, appId: app.id });
  });

  it('an event\'s payload is the view team answers', async () => {
    const e = { type: 'task.created', appId: app.id, payload: { title: 'x' } };
    const c = ctx(manager.id);
    expect(await F.AgentTeamEvent.payload(e, {}, c)).toEqual({ title: 'x' });
    const [view] = callsOf('eventPayloadFor');
    expect(view.args[0]).toBe(e);
    expect(view.args[1]).toBe(c);
  });
});

describe('the order and the causes the task doors ask team about (#7500, from #7494\'s blind seat)', () => {
  it('wakeBudget: a worker ending its own ticker takes the wake-budget lock after the reports-to lock and before the worker row', async () => {
    const ticker = await db.ticker.create({
      data: { id: generateId(), appId: app.id, name: 'Beat', slug: `beat-${generateId().slice(-8)}`, ownerUserId: manager.id, tickCode: 'tick.t7500', cadenceSeconds: 600, anchorAt: new Date(Date.now() - 3_600_000), reasons: ['every-tick'] },
    });
    await asWorker(kit, () => M.subscribeWorker({}, { tickerRef: ticker.id, workerRef: kit.id }, ctx(holder.id)));
    // The wake budget is `platform`'s own lock now (tie A of slice 17, #7497): the write takes it straight from
    // `platform`'s appLocks, not through the `wakeBudget` slot, so no slot call shows it. Observe it where it bites:
    // another transaction holds the budget lock, the ticker end waits on it, and what it already holds at that moment
    // is the order. Behind the budget it holds the reports-to lock, and the worker row is not taken yet.
    const reportsTo = await reportsToLockKey(app.id);
    let release!: () => void;
    const released = new Promise<void>((r) => { release = r; });
    let budgetKey = '';
    let heldReady!: () => void;
    const ready = new Promise<void>((r) => { heldReady = r; });
    const holderTx = db.$transaction(async (tx) => {
      const before = (await heldBy(tx)).advisory;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'wakebudget:' + app.id}, 0))`;
      budgetKey = (await heldBy(tx)).advisory.filter((l) => !before.includes(l))[0];
      heldReady();
      await released;
    }, { timeout: 60_000 });
    await ready;
    const [classid, objid] = budgetKey.split(':');
    boundWorkerId = kit.id;
    const ending = asWorker(kit, () => M.unsubscribeWorker({}, { tickerRef: ticker.id, workerRef: kit.id }, ctx(holder.id)));
    try {
      let waiter: number | null = null;
      for (let i = 0; i < 200 && waiter === null; i++) {
        const rows = await db.$queryRaw<{ pid: number }[]>`
          SELECT l.pid FROM pg_locks l
          WHERE l.locktype = 'advisory' AND NOT l.granted AND l.classid::text = ${classid} AND l.objid::text = ${objid}`;
        if (rows.length) waiter = rows[0].pid;
        else await new Promise((r) => setTimeout(r, 50));
      }
      expect(waiter, 'a worker ending its own subscription waits on the wake budget').not.toBeNull();
      const held = await db.$queryRaw<{ what: string }[]>`
        SELECT l.classid || ':' || l.objid || ':' || l.objsubid || ':' || l.mode AS what
        FROM pg_locks l WHERE l.pid = ${waiter} AND l.granted AND l.locktype = 'advisory'`;
      // Before it: the App's reports-to lock is held (a task write takes it ahead of the worker locks and the member row).
      expect(held.map((r) => r.what)).toContain(reportsTo);
      // ... and the worker's own row is not taken yet.
      expect(await workerRowIsFree(kit.id)).toBe(true);
      // A self-end takes no worker-assignment lock (it names no worker to assign), so the "after the worker locks" half of the
      // order is not this path's to show: it is pinned where the write takes them, in platform's taskWriteTx7497.test.ts.
      // Stated here so the comment on `wakeBudget` (`proj/needs.ts`) stays true: if this path ever takes them, the order must
      // be pinned here too.
      const [{ cls }] = await db.$queryRaw<{ cls: string }[]>`SELECT hashtext('agent-task-matcher:worker')::text AS cls`;
      expect(held.filter((r) => r.what.startsWith(`${cls}:`)), 'a self-end holds no worker-assignment lock').toEqual([]);
    } finally {
      release();
      await holderTx;
      await ending;
    }
  });

  it('the worker-row probe sees a row another transaction holds FOR SHARE (it is not vacuous)', async () => {
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM workers WHERE id = ${kit.id} FOR SHARE`;
      expect(await workerRowIsFree(kit.id)).toBe(false);
    });
    expect(await workerRowIsFree(kit.id)).toBe(true);
  });

  const startedTask = async (title: string) => {
    const task = await db.agentTask.create({
      data: { appId: app.id, title, ownerUserId: manager.id, assigneeWorkerId: kit.id, status: 'started', assignedAt: new Date(), startedAt: new Date() },
      select: { id: true },
    });
    await db.session.create({ data: { id: generateId(), appId: app.id, workerId: kit.id, agentId, userId: holder.id } });
    calls = [];
    return task;
  };
  const endsOf = () => callsOf('requestSessionEnd').map((c) => ({ inTx: c.inTx, input: c.args[1] as { appId: string; task: { assigneeWorkerId: string | null }; cause?: string } }));

  it('a rejection asks the session end with the cause rejected, in the write\'s transaction', async () => {
    const task = await startedTask('Reject me');
    await asWorker(kit, () => M.rejectAgentTask({}, { taskRef: task.id, reason: { code: 'CANNOT_DO' } }, ctx(holder.id)));
    const [end] = endsOf();
    expect(endsOf()).toHaveLength(1);
    expect(end.inTx).toBe(true);
    expect(end.input).toMatchObject({ appId: app.id, cause: 'rejected', task: { assigneeWorkerId: kit.id } });
  });

  it('a hand-back asks the session end with the cause handed-back, in the write\'s transaction', async () => {
    const task = await startedTask('Hand me back');
    await asWorker(kit, () => M.handBackAgentTask({}, { taskRef: task.id, reason: { code: 'CANNOT_DO' } }, ctx(holder.id)));
    const [end] = endsOf();
    expect(endsOf()).toHaveLength(1);
    expect(end.inTx).toBe(true);
    expect(end.input).toMatchObject({ appId: app.id, cause: 'handed-back', task: { assigneeWorkerId: kit.id } });
  });

  it('a reassignment away asks the session end of the worker that lost the task with the cause reassigned, then withdraws the new assignee\'s', async () => {
    const task = await startedTask('Move me');
    await M.reassignAgentTask({}, { taskRef: task.id, assignee: { worker: 'Ada' } }, ctx(manager.id));
    const [end] = endsOf();
    expect(endsOf()).toHaveLength(1);
    expect(end.inTx).toBe(true);
    expect(end.input).toMatchObject({ appId: app.id, cause: 'reassigned', task: { assigneeWorkerId: kit.id } });
    const withdrawals = callsOf('withdrawSessionEndRequests');
    expect(withdrawals.map((w) => w.args[1])).toContain(ada.id);
    expect(calls.indexOf(callsOf('requestSessionEnd')[0])).toBeLessThan(calls.indexOf(withdrawals[withdrawals.length - 1]));
  });

  it('the matcher\'s queue pass asks the launch for the worker it matched, on the root client', async () => {
    const task = await db.agentTask.create({
      data: { appId: app.id, title: 'Queued', ownerUserId: manager.id, status: 'pending', matchPending: false },
      select: { id: true },
    });
    calls = [];
    const matched = await matchQueuedTasks(db as never, new Date(), { appId: app.id });
    expect(matched).toEqual([expect.objectContaining({ taskId: task.id, workerId: kit.id })]);
    const launches = callsOf('launchForAssignment');
    expect(launches).toHaveLength(1);
    expect(launches[0].inTx).toBe(false);
    expect(launches[0].args[0]).toBe(db);
    expect(launches[0].args[1]).toMatchObject({ appId: app.id, taskId: task.id, workerId: kit.id });
  });

  it('the matcher asks the launch after the match commits, on the root client, for the worker it chose', async () => {
    const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Match me', match: true } }, ctx(manager.id));
    const launches = callsOf('launchForAssignment');
    expect(launches).toHaveLength(1);
    expect(launches[0].inTx).toBe(false);
    expect(launches[0].args[0]).toBe(db);
    expect(launches[0].args[1]).toMatchObject({ appId: app.id, taskId: t.id, workerId: kit.id });
    expect(typeof (launches[0].args[1] as { family: string }).family).toBe('string');
  });
});
