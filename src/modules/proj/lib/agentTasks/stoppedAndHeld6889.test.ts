/**
 * hadron-server#6889 (slice 25 of #6864): the matcher, the stall rules and the lead cadence ask `team` which workers
 * are stopped or held through `proj`'s slot `stoppedAndHeld` (`src/modules/proj/needs.ts`), and import none of `team`'s
 * stop-signal, host or ticker files.
 *
 * Each test wraps the record the setup filled the slot with (`team`'s own functions) in a recorder, under `team`'s
 * name as the composition does, and puts the setup's filler back afterwards. What the pins hold:
 *
 * - **the lock order (cor:agt:090:03).** An assignment takes the App's stop fence after its authority anchors and
 *   before the task graph, the reporting lines and every worker and task row; a stall raise takes it before anything
 *   else. The recorder reads, from the deciding transaction itself, the locks its backend holds at the moment the
 *   fence is asked for and at the first coverage read after it;
 * - **the refusal is unchanged.** A worker a live stop signal covers is refused under the fence
 *   (`worker-not-free`), and the task of a creator under a pause waits (`task-gone`), decided on the slot's answer;
 * - **a SQL member's answer is what the statement runs.** `proj` composes the predicate it is handed into its own
 *   statement and holds no copy of its text: with another predicate handed over, the statement answers by that one;
 * - **the reads take the caller's client**, the deciding transaction where there is one.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { projNeeds, type StopCover, type StoppedAndHeld } from '../../needs.js';
import { __matcherTesting, loadMatchRoster, loadWorkerWorkStates, recordStopHolds } from './matcher.js';
import { raiseStallAlarm, wakeDueOwners, type StallCandidate } from './stall.js';

const NOW = new Date('2026-12-20T01:00:00.000Z');
const SONNET = 'claude-sonnet-5-5';

/** Every member of the slot's record: a member added to `StoppedAndHeld` fails to compile here until it is listed. */
const MEMBERS: Record<keyof StoppedAndHeld, true> = {
  lockStopFence: true, coveringSignals: true, timeStoppedWorkers: true, liveSql: true, pendingSessionEndSql: true,
  heldWorkerSql: true, loadLaunchable: true, loadPendingReasons: true, exemptPending: true,
};

type Held = { advisory: string[]; rowLocked: string[] };
type Call = { member: string; args: unknown[]; held?: Held };

/** The locks the backend behind `tx` holds now: its advisory locks (key and mode), and the tables it holds row locks in. */
async function heldBy(tx: Prisma.TransactionClient): Promise<Held> {
  const rows = await tx.$queryRaw<{ kind: string; what: string }[]>`
    SELECT l.locktype AS kind,
           CASE WHEN l.locktype = 'advisory' THEN l.classid || ':' || l.objid || ':' || l.objsubid || ':' || l.mode
                ELSE c.relname::text END AS what
    FROM pg_locks l LEFT JOIN pg_class c ON c.oid = l.relation
    WHERE l.pid = pg_backend_pid() AND l.granted
      AND (l.locktype = 'advisory' OR (l.locktype = 'relation' AND l.mode = 'RowShareLock'))`;
  return {
    advisory: rows.filter((r) => r.kind === 'advisory').map((r) => r.what).sort(),
    rowLocked: rows.filter((r) => r.kind === 'relation').map((r) => r.what).sort(),
  };
}

let original: StoppedAndHeld;
let calls: Call[];
/** Puts the setup's filler back; set by `beforeEach`. */
let restore: () => void = () => {};
afterEach(() => restore());

/** Fill the slot with the setup's record, each function member recording its call; `replace` swaps members. */
function wrapSlot(replace: Partial<StoppedAndHeld> = {}): void {
  const record: Record<string, unknown> = {};
  for (const member of Object.keys(MEMBERS) as (keyof StoppedAndHeld)[]) {
    const own = (replace[member] ?? original[member]) as unknown;
    if (typeof own !== 'function') { record[member] = own; continue; }
    record[member] = (...args: unknown[]) => {
      const call: Call = { member, args };
      calls.push(call);
      if (member !== 'lockStopFence' && member !== 'coveringSignals') return (own as (...a: unknown[]) => unknown)(...args);
      // The two members an assignment calls inside its transaction: write down what the backend holds on the way in.
      return (async () => {
        const client = args[0] as Prisma.TransactionClient;
        // The shared client is not a transaction: its backend is whichever the pool hands out, so nothing is read from it.
        if (client !== (db as unknown)) call.held = await heldBy(client);
        return (own as (...a: unknown[]) => unknown)(...args);
      })();
    };
  }
  const filled = Object.freeze(record) as unknown as StoppedAndHeld;
  projNeeds.provide('stoppedAndHeld', 'team', async () => filled);
}

let app: { id: string };
let agent: { id: string };
let mia: { id: string };
let baloo: { id: string };
let liam: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  calls = [];
  const setupFiller = projNeeds.use('stoppedAndHeld');
  original = await setupFiller();
  restore = () => projNeeds.provide('stoppedAndHeld', 'team', setupFiller);
  // Fixed ids: `cleanDb` empties the tables above, so nothing else holds them.
  const n = 6889;
  const org = await db.organization.create({ data: { name: 'Slot', urn: `slot6889-${n}.example` } });
  mia = await db.user.create({ data: { githubId: 700_000 + n, githubUsername: `s25-mia-${n}`, roles: ['READER'] } });
  agent = await db.agent.create({ data: { organizationId: org.id, name: 'Team Agent', urn: `${org.urn}:agent` }, select: { id: true } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: mia.id, role: 'member' } });
  baloo = await worker('Baloo');
  liam = await worker('Liam');
});

function worker(name: string) {
  return db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), role: 'reviewer', heldByUserId: mia.id },
    select: { id: true },
  });
}

function bind(w: { id: string }) {
  return db.session.create({
    data: { id: generateId(), appId: app.id, workerId: w.id, agentId: agent.id, family: 'claude', llmModel: SONNET, startedAt: NOW, updatedAt: NOW },
    select: { id: true },
  });
}

function queued(extra: Record<string, unknown> = {}) {
  return db.agentTask.create({
    data: { appId: app.id, title: 'Review', ownerUserId: mia.id, createdAt: NOW, requirements: { role: 'reviewer' }, ...extra },
    select: { id: true, appId: true, requirements: true, closeSessionWhenDone: true, createdByWorkerId: true },
  });
}

const assigneeOf = async (taskId: string) => (await db.agentTask.findUnique({ where: { id: taskId }, select: { assigneeWorkerId: true } }))?.assigneeWorkerId ?? null;
const taskGraphKey = async () => (await db.$queryRaw<{ k: string }[]>`
  SELECT (((h >> 32) & 4294967295)::text || ':' || (h & 4294967295)::text || ':1:ShareLock') AS k
  FROM (SELECT hashtextextended(${'task-blockers:' + app.id}, 0) AS h) x`)[0]!.k;

describe('#6889 an assignment takes the stop fence through the slot, at its place in the lock order', () => {
  it('after the authority anchors, before the task graph, the reporting lines and every worker and task row', async () => {
    wrapSlot();
    await bind(baloo);
    const task = await queued();
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', NOW, {})).toBe('assigned');
    expect(await assigneeOf(task.id)).toBe(baloo.id);

    const fences = calls.filter((c) => c.member === 'lockStopFence');
    expect(fences.map((c) => c.args.slice(1))).toEqual([[app.id, 'shared']]);
    const atFence = fences[0]!.held!;
    const covers = calls.filter((c) => c.member === 'coveringSignals' && c.held);
    expect(covers.map((c) => c.args.slice(1, 3))).toEqual([[app.id, [baloo.id]]]);
    const atCover = covers[0]!.held!;
    const graph = await taskGraphKey();

    // On the way into the fence: the authority anchors are held, and nothing that comes after the fence is.
    expect(atFence.advisory.length).toBeGreaterThan(0);
    expect(atFence.advisory).not.toContain(graph);
    expect(atFence.rowLocked).not.toContain('workers');
    expect(atFence.rowLocked).not.toContain('agent_tasks');
    // At the coverage read: everything held at the fence, the fence itself (one shared advisory lock), the task
    // graph, the reporting lines, and by then the worker's lock.
    for (const lock of atFence.advisory) expect(atCover.advisory).toContain(lock);
    const added = atCover.advisory.filter((l) => !atFence.advisory.includes(l));
    expect(added).toContain(graph);
    // Exactly three shared ones: the fence, the task graph and the reporting lines. One more advisory lock is added
    // (the worker's own, not shared), and the worker's row is locked.
    expect(added.filter((l) => l.endsWith(':ShareLock'))).toHaveLength(3);
    expect(added).toHaveLength(4);
    expect(atCover.rowLocked.filter((r) => r === 'workers')).toHaveLength(1);
  });

  it('the fence member alone adds one shared advisory lock and nothing else', async () => {
    wrapSlot();
    const [before, after] = await db.$transaction(async (tx) => {
      const b = await heldBy(tx);
      await (await projNeeds.use('stoppedAndHeld')()).lockStopFence(tx, app.id, 'shared');
      return [b, await heldBy(tx)];
    });
    expect(before).toEqual({ advisory: [], rowLocked: [] });
    expect(after.rowLocked).toEqual([]);
    expect(after.advisory).toHaveLength(1);
    expect(after.advisory[0]).toMatch(/:ShareLock$/);
  });

  it('a stall raise takes the fence before anything else, through the slot', async () => {
    wrapSlot();
    const task = await queued();
    const candidate: StallCandidate = { rule: 'not-started', taskId: task.id, appId: app.id, episodeStart: NOW, dueAt: NOW, windowMinutes: 1, assignee: null };
    expect(await raiseStallAlarm(db, candidate, NOW)).toBeNull();
    const fences = calls.filter((c) => c.member === 'lockStopFence');
    expect(fences.map((c) => c.args.slice(1))).toEqual([[app.id, 'shared']]);
    expect(fences[0]!.held).toEqual({ advisory: [], rowLocked: [] });
  });
});

describe('#6889 the refusal is decided on the slot\'s answer, under the fence', () => {
  const cover = (id: string, level: StopCover['level']): StopCover => ({ id, level });

  it('a worker a stop signal covers is refused, at every level, and keeps no task', async () => {
    for (const level of ['pause-dispatch', 'pause', 'halt'] as const) {
      calls = [];
      wrapSlot({ coveringSignals: async (_db, _app, ids) => new Map((ids ?? []).filter((id) => id === baloo.id).map((id) => [id, [cover('sig', level)]])) });
      await db.session.deleteMany({ where: { workerId: baloo.id } });
      await bind(baloo);
      const task = await queued();
      expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', NOW, {}), level).toBe('worker-not-free');
      expect(await assigneeOf(task.id), level).toBeNull();
      // The decision was made inside the transaction that holds the fence: the read came after the lock, on its client.
      const order = calls.filter((c) => c.member === 'lockStopFence' || c.member === 'coveringSignals').map((c) => c.member);
      expect(order, level).toEqual(['lockStopFence', 'coveringSignals']);
      expect(calls.find((c) => c.member === 'coveringSignals')!.args[0], level).toBe(calls.find((c) => c.member === 'lockStopFence')!.args[0]);
    }
  });

  it('a task whose creator is under a pause waits; under pause-dispatch it is assigned', async () => {
    await bind(baloo);
    wrapSlot({ coveringSignals: async (_db, _app, ids) => new Map((ids ?? []).filter((id) => id === liam.id).map((id) => [id, [cover('sig', 'pause')]])) });
    const paused = await queued({ createdByWorkerId: liam.id });
    expect(await __matcherTesting.tryAssign(db, paused, baloo.id, 'claude', NOW, {})).toBe('task-gone');
    expect(await assigneeOf(paused.id)).toBeNull();
    // Both the worker and the creator were asked about, in one read.
    expect(calls.find((c) => c.member === 'coveringSignals')!.args[2]).toEqual([baloo.id, liam.id]);

    wrapSlot({ coveringSignals: async (_db, _app, ids) => new Map((ids ?? []).filter((id) => id === liam.id).map((id) => [id, [cover('sig', 'pause-dispatch')]])) });
    expect(await __matcherTesting.tryAssign(db, paused, baloo.id, 'claude', NOW, {})).toBe('assigned');
    expect(await assigneeOf(paused.id)).toBe(baloo.id);
  });

  it('the roster of a match on request carries the slot\'s coverage', async () => {
    const covering = new Map([[baloo.id, [cover('sig', 'halt')]]]);
    wrapSlot({ coveringSignals: async () => covering });
    expect((await loadMatchRoster(db, app.id, NOW)).covering).toBe(covering);
  });
});

describe('#6889 a SQL member\'s answer is what the statement runs', () => {
  it('pendingSessionEndSql: who waits on a session end is what the predicate says', async () => {
    await bind(baloo);
    wrapSlot();
    const real = await loadWorkerWorkStates(db, app.id, NOW);
    expect(real.map((w) => w.endingSession)).toEqual([false, false]);
    expect(calls.filter((c) => c.member === 'pendingSessionEndSql')).toHaveLength(1);

    wrapSlot({ pendingSessionEndSql: (workerColumn) => Prisma.sql`${workerColumn} = ${baloo.id}` });
    const swapped = await loadWorkerWorkStates(db, app.id, NOW);
    expect(Object.fromEntries(swapped.map((w) => [w.id, w.endingSession]))).toEqual({ [baloo.id]: true, [liam.id]: false });
  });

  it('liveSql: with no live signal and no open hold, recording stop holds asks once and reads no coverage', async () => {
    wrapSlot();
    await recordStopHolds(db, app.id, NOW);
    expect(calls.filter((c) => c.member === 'liveSql').map((c) => c.args)).toEqual([[NOW]]);
    expect(calls.filter((c) => c.member === 'coveringSignals')).toHaveLength(0);

    // The predicate handed over decides: one that holds for no row still reads nothing, and one that cannot run fails the statement.
    wrapSlot({ liveSql: () => Prisma.sql`s.id = 'no-such-signal'` });
    await recordStopHolds(db, app.id, NOW);
    expect(calls.filter((c) => c.member === 'coveringSignals')).toHaveLength(0);
    wrapSlot({ liveSql: () => Prisma.sql`s.no_such_column_6889 IS NULL` });
    await expect(recordStopHolds(db, app.id, NOW)).rejects.toThrow(/no_such_column_6889/);
  });

  it('heldWorkerSql: the wake of due owners composes the predicate it is handed', async () => {
    wrapSlot();
    expect(await wakeDueOwners(db, NOW)).toBe(0);
    const asked = calls.filter((c) => c.member === 'heldWorkerSql');
    expect(asked).toHaveLength(1);
    wrapSlot({ heldWorkerSql: () => Prisma.sql`d.no_such_column_6889 IS NULL` });
    await expect(wakeDueOwners(db, NOW)).rejects.toThrow(/no_such_column_6889/);
  });
});

describe('#6889 the launchable read', () => {
  it('a pass asks once for the App; an assignment of an unbound worker asks again inside its transaction, for that worker', async () => {
    wrapSlot();
    await loadWorkerWorkStates(db, app.id, NOW);
    expect(calls.filter((c) => c.member === 'loadLaunchable').map((c) => c.args.slice(1))).toEqual([[{ appId: app.id }, NOW]]);

    calls = [];
    const task = await queued();
    // Unbound and no host can launch it: nobody is free, decided on the slot's answer.
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', NOW, {})).toBe('worker-not-free');
    const again = calls.filter((c) => c.member === 'loadLaunchable');
    expect(again.map((c) => c.args[1])).toEqual([{ workerIds: [baloo.id] }]);
    expect(again[0]!.args[0]).toBe(calls.find((c) => c.member === 'lockStopFence')!.args[0]);
  });
});
