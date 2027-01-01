/**
 * #7059: a reader that asks only WHICH alarms ended (`endedAlarmEpisodes`: the roster and the team metrics) does not
 * pay for WHEN each one ended. The instants are worked out from four history reads and a walk over the assignment
 * events; on a local stack with 17,200 unacknowledged alarms that discarded work was about 3 s of server CPU a roster.
 *
 * The classification must not move: the fixture holds, for every stall rule, an alarm still running, one whose episode
 * ended while its task is open, and one whose task finished, and pins the roster and the metrics on it.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { umbrellaProjectOf } from '../../../../shared/test/umbrellaProject.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { loadTeamRoster } from '../../../proj/lib/agentTasks/roster.js';
import { STALL_EVENT_TYPE, alarmEpisodeKey, endedAlarmEpisodeInstants, endedAlarmEpisodes } from '../../../proj/lib/agentTasks/stall.js';
import { loadWorkerCounts } from './teamMetrics.js';

const now = new Date();
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

let appId: string;
let agentId: string;
let userId: string;
let lead: string;
let umbrella: string;

type Alarm = { id: string; label: string; appId: string; taskId: string; type: string; episodeStart: Date };

const worker = async (name: string): Promise<string> =>
  (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId, name, slug: name.toLowerCase(), heldByUserId: userId }, select: { id: true } })).id;

const task = async (data: Record<string, unknown>): Promise<string> =>
  (await db.agentTask.create({
    data: { id: generateId(), appId, title: 'T', parentTaskId: umbrella, ownerWorkerId: lead, createdAt: ago(300), ...(data.status === 'finished' ? { resultOutcome: 'succeeded' } : {}), ...data } as never,
    select: { id: true },
  })).id;

const event = (taskId: string, type: string, at: Date, payload: unknown = {}) =>
  db.agentTeamEvent.create({ data: { id: generateId(), appId, taskId, type, createdAt: at, payload: payload as never } });

const session = (workerId: string, at: Date) =>
  db.session.create({ data: { id: generateId(), appId, workerId, agentId, userId, startedAt: at, updatedAt: at } });

/** An unacknowledged alarm whose first wake went to the lead. */
async function alarm(label: string, taskId: string, type: string, episodeStart: Date): Promise<Alarm> {
  const id = generateId();
  await db.agentTeamEvent.create({
    data: { id, appId, taskId, type, severity: 'alarm', chain: [{ workerId: lead }], episodeStart, createdAt: episodeStart, payload: {} },
  });
  await db.agentTeamAlarmSchedule.create({ data: { eventId: id, chainIndex: 0, dueAt: episodeStart, wokenAt: episodeStart } });
  return { id, label, appId, taskId, type, episodeStart };
}

/** For every stall rule: `running`, `moved` (its episode ended, the task is open) and `finished` (the task ended), as `only` picks. */
async function everyRule(only: (label: string) => boolean = () => true): Promise<Alarm[]> {
  const out: Alarm[] = [];
  const add = async (label: string, taskId: string, type: string, start: Date) => { if (only(label)) out.push(await alarm(label, taskId, type, start)); };
  const done = { status: 'finished', startedAt: ago(230), finishedAt: ago(20) };

  const notStarted = STALL_EVENT_TYPE['not-started'];
  await add('not-started running', await task({ assigneeWorkerId: await worker('NsRun'), assignedAt: ago(200) }), notStarted, ago(200));
  await add('not-started moved', await task({ assigneeWorkerId: await worker('NsMoved'), assignedAt: ago(200), status: 'started', startedAt: ago(10) }), notStarted, ago(200));
  await add('not-started finished', await task({ assigneeWorkerId: await worker('NsDone'), assignedAt: ago(200), ...done }), notStarted, ago(200));

  const noProgress = STALL_EVENT_TYPE['no-progress'];
  const started = { status: 'started', assignedAt: ago(240), startedAt: ago(200) };
  await add('no-progress running', await task({ assigneeWorkerId: await worker('NpRun'), ...started }), noProgress, ago(200));
  const noted = await task({ assigneeWorkerId: await worker('NpMoved'), ...started });
  await event(noted, 'task.progress', ago(10));
  await add('no-progress moved', noted, noProgress, ago(200));
  const npDone = await worker('NpDone');
  const worked = await task({ assigneeWorkerId: npDone, assignedAt: ago(240), ...done });
  await event(worked, 'task.assigned', ago(240), { assignee: { workerId: npDone } });
  await session(npDone, ago(90));
  await add('no-progress finished', worked, noProgress, ago(200));

  const unreactive = STALL_EVENT_TYPE['owner-unreactive'];
  for (const [label, name, active, extra] of [['running', 'OuRun', null, started], ['moved', 'OuMoved', ago(5), started], ['finished', 'OuDone', null, { assignedAt: ago(240), ...done }]] as const) {
    const owner = await worker(name);
    const parent = await task({ assigneeWorkerId: owner, ...extra });
    await task({ parentTaskId: parent, ownerWorkerId: owner, assigneeWorkerId: lead, assignedAt: ago(150), status: 'finished', startedAt: ago(140), finishedAt: ago(100) });
    if (active) await session(owner, active);
    await add(`owner-unreactive ${label}`, parent, unreactive, ago(100));
  }

  const unassignable = STALL_EVENT_TYPE.unassignable;
  await add('unassignable running', await task({ createdAt: ago(200) }), unassignable, ago(200));
  await add('unassignable moved', await task({ createdAt: ago(200), assigneeWorkerId: await worker('UaMoved'), assignedAt: ago(5) }), unassignable, ago(200));
  await add('unassignable finished', await task({ createdAt: ago(200), assigneeWorkerId: await worker('UaDone'), assignedAt: ago(235), ...done }), unassignable, ago(200));

  const finishBy = STALL_EVENT_TYPE['finish-by'];
  await add('finish-by running', await task({ assigneeWorkerId: await worker('FbRun'), ...started, finishBy: ago(60) }), finishBy, ago(60));
  const extended = await task({ assigneeWorkerId: await worker('FbMoved'), ...started, finishBy: ago(-60) });
  await event(extended, 'task.edited', ago(10), { fields: ['finishBy'] });
  await add('finish-by moved', extended, finishBy, ago(60));
  await add('finish-by finished', await task({ assigneeWorkerId: await worker('FbDone'), assignedAt: ago(240), ...done, finishBy: ago(60) }), finishBy, ago(60));
  return out;
}

const HISTORY = ['first transitions', 'child ends', 'assignment events', 'first activity'] as const;

/** `db` with every history read of `endedAlarmEpisodeInstants` noted by name, and every call by model or raw. */
function recording(): { tapped: PrismaClient; history: Set<string>; calls: string[] } {
  const history = new Set<string>();
  const calls: string[] = [];
  const tapped = new Proxy(db, {
    get(target, prop) {
      const value = (target as any)[prop];
      if (prop === '$queryRaw') {
        return (query: any, ...values: unknown[]) => {
          const sql = (Array.isArray(query) ? query : query.strings).join('?') as string;
          calls.push('$queryRaw');
          if (sql.includes('AS "waitingSet"')) history.add('first transitions');
          if (sql.includes('c.parent_task_id = p.task_id')) history.add('child ends');
          if (sql.includes('session_activity_marks')) history.add('first activity');
          return value.call(target, query, ...values);
        };
      }
      if (typeof value === 'function') return value.bind(target);
      if (typeof prop !== 'string' || typeof value !== 'object' || value === null) return value;
      return new Proxy(value, {
        get(model, method) {
          const fn = (model as any)[method];
          if (typeof fn !== 'function') return fn;
          return (args: any) => {
            calls.push(`${prop}.${String(method)}`);
            if (prop === 'agentTeamEvent' && method === 'findMany' && args?.where?.type?.in?.includes('task.reassigned')) history.add('assignment events');
            return fn.call(model, args);
          };
        },
      });
    },
  }) as PrismaClient;
  return { tapped, history, calls };
}

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Ended', urn: `ended-${suffix}.test` } });
  userId = (await db.user.create({ data: { id: generateId(), handle: `u-${suffix}` } })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Agent', urn: `${org.urn}:agent`, visibility: 'ORGANIZATION' } })).id;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } })).id;
  lead = await worker('Lead');
  umbrella = await umbrellaProjectOf(db, appId, lead, ago(400));
});

describe('#7059: which alarms ended is answered without reading when', () => {
  it('endedAlarmEpisodes runs none of the history reads; endedAlarmEpisodeInstants runs all four', async () => {
    const alarms = await everyRule();
    const when = recording();
    await endedAlarmEpisodeInstants(when.tapped, alarms, now);
    // The control: the recorder sees each of the four, so their absence below means they did not run.
    expect([...when.history].sort()).toEqual([...HISTORY].sort());

    const which = recording();
    await endedAlarmEpisodes(which.tapped, alarms, now);
    expect([...which.history]).toEqual([]);
  });

  it('alarms whose tasks all finished cost one read: the tasks themselves', async () => {
    const alarms = await everyRule((label) => label.endsWith('finished'));
    const which = recording();
    expect((await endedAlarmEpisodes(which.tapped, alarms, now)).size).toBe(5);
    expect(which.calls).toEqual(['agentTask.findMany']);
  });
});

describe('#7059: the answers are the ones before the split', () => {
  it('every rule: the running alarm is not ended, the moved and the finished one are, and both readers agree', async () => {
    const alarms = await everyRule();
    const keyOf = (a: Alarm) => alarmEpisodeKey(a.taskId, a.type, a.episodeStart);
    const ended = await endedAlarmEpisodes(db, alarms, now);
    expect(alarms.filter((a) => !ended.has(keyOf(a))).map((a) => a.label)).toEqual(
      ['not-started running', 'no-progress running', 'owner-unreactive running', 'unassignable running', 'finish-by running']);
    expect(ended.size).toBe(10);
    expect([...(await endedAlarmEpisodeInstants(db, alarms, now)).keys()].sort()).toEqual([...ended].sort());
  });

  it('an open task the evaluator no longer loads (it ended between the two reads) is unknown, not ended', async () => {
    const alarms = await everyRule((label) => label === 'not-started moved');
    expect((await endedAlarmEpisodes(db, alarms, now)).size).toBe(1);
    let reads = 0;
    const agentTask = new Proxy(db.agentTask, {
      get: (model, method) => method === 'findMany'
        ? (args: any) => (++reads === 1 ? model.findMany(args) : Promise.resolve([]))
        : (model as any)[method],
    });
    const raced = new Proxy(db, { get: (target, prop) => (prop === 'agentTask' ? agentTask : (target as any)[prop]) }) as PrismaClient;
    expect((await endedAlarmEpisodes(raced, alarms, now)).size).toBe(0);
    expect(reads).toBe(2);
  });

  it('the roster holds the lead to the running alarms only, and the metrics count their assignees overdue', async () => {
    const alarms = await everyRule();
    const running = alarms.filter((a) => a.label.endsWith('running'));
    const roster = await loadTeamRoster(db, appId, now);
    const leadRow = roster.find((r) => r.workerId === lead)!;
    expect(leadRow.state).toBe('YOUR_MOVE');
    expect([...leadRow.alarmEventIds].sort()).toEqual(running.map((a) => a.id).sort());

    const nameOf = new Map(roster.map((r) => [r.workerId, r.name]));
    const { overdue } = await loadWorkerCounts(db, appId, now);
    expect(overdue.ids.map((id) => nameOf.get(id)).sort()).toEqual(['FbRun', 'NpRun', 'NsRun']);
  });

  it('with every alarm ended the lead has no move', async () => {
    expect(await everyRule((label) => !label.endsWith('running'))).toHaveLength(10);
    const leadRow = (await loadTeamRoster(db, appId, now)).find((r) => r.workerId === lead)!;
    expect(leadRow.alarmEventIds).toEqual([]);
    expect(leadRow.state).not.toBe('YOUR_MOVE');
  });
});

describe('#7059: the assignment events are grouped by task for the instants', () => {
  it("another task's hand-over in the same read does not become a stint on this one", async () => {
    const [xan, yara] = [await worker('Xan'), await worker('Yara')];
    const done = { status: 'finished', startedAt: ago(230), finishedAt: ago(10) };
    // Xan handed the OTHER task to Yara 60 minutes ago and was active before that; Yara's first activity is later.
    const own = await task({ assigneeWorkerId: yara, assignedAt: ago(240), ...done });
    const other = await task({ assigneeWorkerId: yara, assignedAt: ago(60), ...done });
    await event(own, 'task.assigned', ago(240), { assignee: { workerId: yara } });
    await event(other, 'task.assigned', ago(240), { assignee: { workerId: xan } });
    await event(other, 'task.reassigned', ago(60), { from: { workerId: xan }, to: { workerId: yara } });
    await session(xan, ago(150));
    await session(yara, ago(40));
    const alarms = [await alarm('own', own, 'stall.no-progress', ago(200)), await alarm('other', other, 'stall.no-progress', ago(200))];
    const ends = await endedAlarmEpisodeInstants(db, alarms, now);
    expect(alarms.map((a) => ends.get(alarmEpisodeKey(a.taskId, a.type, a.episodeStart))?.toISOString())).toEqual(
      [ago(40).toISOString(), ago(150).toISOString()]);
  });
});
