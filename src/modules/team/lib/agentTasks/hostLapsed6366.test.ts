/**
 * #6366 (Holger QGD A, 2026-12-13) — a task whose assignee's host lapsed is HELD (never reassigned), its owner chain is
 * alarmed ONCE per episode naming the host (`alarm.host-lapsed`), and the worker is started again when the host registers
 * again. The red pin on `main`: no alarm names the host.
 *
 * Driven through the real writers: `registerHost`, the minute sweep (`sweepLostHosts`), `endRemovedHost` and the alarm reads
 * (`agentTeamEvents`). Time is explicit: every writer takes `now`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { alarmEpisodeKey, endedAlarmEpisodes, evaluateStalls, recordEndedEscalations } from '../../../proj/lib/agentTasks/stall.js';
import { settledTeamEventQueries, useTeamEventHorizonTimeout } from '../../../../shared/test/teamEventHorizon.js';
import { endRemovedHost } from '../hostOperations/teamHosts.js';
import { registerHost, sweepLostHosts } from './hosts.js';
import { evaluateHostLapsed, type HostLapsedEndReason } from './hostLapsed.js';
import { readFileSync } from 'node:fs';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

useTeamEventHorizonTimeout(); // #4316: the alarm reads wait on the commit-safe horizon.
const Q = settledTeamEventQueries(resolvers.Query, db) as any;
const MIN = 60_000;
const TYPE = 'alarm.host-lapsed';
/** A fixed origin, in the future of any row `cleanDb` leaves, so every pass is at `at(n)`. */
const T0 = new Date(Date.now() + 10 * MIN);
const at = (minutes: number) => new Date(T0.getTime() + minutes * MIN);
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let app: { id: string };
let owner: { id: string };
let outsider: { id: string };
let kit: { id: string };
let ada: { id: string };

const reg = (hostId: string, workers: { id: string }[], minutes: number, label = hostId) =>
  registerHost(db, {
    appId: app.id, hostId, label, pollIntervalSeconds: 60,
    workers: workers.map((x) => ({ workerId: x.id, family: 'claude', worktrees: [`wt-${x.id.slice(-4)}`] })),
  }, at(minutes));
/** The host's registration lapses after 3 poll intervals (3 min): a pass at 5 minutes stamps it. */
const sweep = (minutes: number) => sweepLostHosts(db, at(minutes));
const task = (assignee: { id: string } | null, minutes = 0, title = 'Build it') =>
  db.agentTask.create({ data: { appId: app.id, title, ownerUserId: owner.id, ...(assignee ? { assigneeWorkerId: assignee.id, assignedAt: at(minutes) } : {}) }, select: { id: true } });
const alarms = () => db.agentTeamEvent.findMany({ where: { appId: app.id, type: TYPE }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const episodes = () => db.hostLapsedEpisode.findMany({ orderBy: { openedAt: 'asc' } });
const bind = (w: { id: string }) =>
  db.session.create({ data: { id: generateId(), appId: app.id, userId: owner.id, workerId: w.id, type: 'DEVELOPER', startedAt: at(-30) } });

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'Lapsed', urn: `lapsed-${n}.example` }, select: { id: true, urn: true } });
  const u = (k: number, name: string) => db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `hl-${name}-${n}`, roles: ['READER'] }, select: { id: true } });
  owner = await u(61, 'owner');
  outsider = await u(62, 'outsider');
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
  const agent = await (resolvers.Mutation as any).createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(owner.id));
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  const mk = (name: string) => db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), heldByUserId: owner.id, heldAt: new Date() }, select: { id: true } });
  kit = await mk('Kit');
  ada = await mk('Ada');
  await db.agentTeamHost.createMany({ data: [{ id: generateId(), appId: app.id, hostId: 'orca1', label: 'orca1', createdByUserId: owner.id }, { id: generateId(), appId: app.id, hostId: 'orca2', label: 'orca2', createdByUserId: owner.id }] });
  await reg('orca1', [kit, ada], 0);
});

describe('the alarm', () => {
  it('leaves the task untouched at the lapse and raises ONE alarm to the owner chain, naming the host', async () => {
    const t = await task(kit);
    expect(await sweep(5)).toBe(1);
    const [alarm, ...rest] = await alarms();
    expect(rest).toEqual([]);
    expect(alarm).toMatchObject({ taskId: t.id, severity: 'alarm', subjectWorkerId: kit.id, chain: [{ userId: owner.id }] });
    expect(alarm!.payload).toMatchObject({ hostId: 'orca1' });
    expect(await db.agentTask.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({ assigneeWorkerId: kit.id, status: 'pending' });
    const [ep] = await episodes();
    expect(ep).toMatchObject({ taskId: t.id, hostId: 'orca1', eventId: alarm!.id, endedAt: null });
    expect((await db.agentTeamAlarmSchedule.findMany({ where: { eventId: alarm!.id } })).map((r) => r.wokenAt !== null)).toEqual([true]);
  });

  it('raises once per episode: later and concurrent passes add none', async () => {
    await task(kit);
    await sweep(5);
    await Promise.all([sweep(6), sweep(7)]);
    await sweep(60);
    expect(await alarms()).toHaveLength(1);
    expect(await episodes()).toHaveLength(1);
  });

  it('never reassigns, however long the host stays lapsed', async () => {
    const t = await task(kit);
    await sweep(5);
    await sweep(24 * 60);
    expect((await db.agentTask.findUniqueOrThrow({ where: { id: t.id } })).assigneeWorkerId).toBe(kit.id);
    expect(await db.agentTeamEvent.count({ where: { appId: app.id, type: { in: ['task.reassigned', 'task.assigned'] } } })).toBe(0);
  });

  it('alarms a task assigned to the worker DURING the episode at the next pass', async () => {
    await sweep(5);
    expect(await alarms()).toHaveLength(0);
    const late = await task(kit, 6, 'Late');
    await sweep(7);
    expect((await alarms()).map((a) => a.taskId)).toEqual([late.id]);
  });

  it('alarms each qualifying task, and none for a task nobody holds or an ended one', async () => {
    const a = await task(kit, 0, 'A');
    const b = await task(ada, 0, 'B');
    await task(null, 0, 'Unassigned');
    const done = await task(kit, 0, 'Done');
    await db.agentTask.update({ where: { id: done.id }, data: { status: 'cancelled', cancelledAt: at(1) } });
    await sweep(5);
    expect((await alarms()).map((x) => x.taskId).sort()).toEqual([a.id, b.id].sort());
  });

  it('raises none when the worker has an open session (V16: silence is not abandonment)', async () => {
    await task(kit);
    await bind(kit);
    await sweep(5);
    expect(await alarms()).toHaveLength(0);
  });

  it('raises none while the worker is launchable through another live registration', async () => {
    await reg('orca2', [kit], 4);
    await task(kit);
    await sweep(5);
    expect(await alarms()).toHaveLength(0);
  });

  it('coexists with the not-started stall alarm: independent rows, neither suppresses the other', async () => {
    await task(kit);
    await sweep(5);
    await evaluateStalls(db, at(40));
    expect(await alarms()).toHaveLength(1);
    expect(await db.agentTeamEvent.count({ where: { appId: app.id, type: 'stall.not-started' } })).toBe(1);
  });
});

describe('the episode ends (D3)', () => {
  const ended = async () => (await episodes())[0]!;

  it('when the task ends (cancelled)', async () => {
    const t = await task(kit);
    await sweep(5);
    await db.agentTask.update({ where: { id: t.id }, data: { status: 'cancelled', cancelledAt: at(6) } });
    await sweep(7);
    expect(await ended()).toMatchObject({ endedReason: 'task-ended' });
    expect((await ended()).endedAt).not.toBeNull();
  });

  it('when the task is reassigned', async () => {
    const t = await task(kit);
    await sweep(5);
    await db.agentTask.update({ where: { id: t.id }, data: { assigneeWorkerId: ada.id, assignedAt: at(6) } });
    await sweep(7);
    expect(await ended()).toMatchObject({ endedReason: 'reassigned' });
  });

  it('when the worker binds a session', async () => {
    await task(kit);
    await sweep(5);
    await bind(kit);
    await sweep(7);
    expect(await ended()).toMatchObject({ endedReason: 'session' });
  });

  it('when the worker becomes launchable through another live host', async () => {
    await task(kit);
    await sweep(5);
    await reg('orca2', [kit], 6);
    await sweep(7);
    expect(await ended()).toMatchObject({ endedReason: 'launchable' });
  });

  it('when the host registers again, and the alarm drops out of the alarms in effect', async () => {
    await task(kit);
    await sweep(5);
    expect(await Q.agentTeamEvents({}, { appRef: app.id, alarmsInEffect: true, types: [TYPE] }, ctx(owner.id))).toHaveLength(1);
    await reg('orca1', [kit, ada], 6);
    expect(await ended()).toMatchObject({ endedReason: 'host-returned' });
    // The stall pass records the end of an escalation (#3934); the read then drops the alarm from those in effect.
    await recordEndedEscalations(db, at(7));
    expect(await Q.agentTeamEvents({}, { appRef: app.id, alarmsInEffect: true, types: [TYPE] }, ctx(owner.id))).toHaveLength(0);
  });

  it('the roster and metrics reader (endedAlarmEpisodes) sees the end, and only the end', async () => {
    await task(kit);
    await sweep(5);
    const [alarm] = await alarms();
    const ref = { taskId: alarm!.taskId, type: alarm!.type, episodeStart: alarm!.episodeStart, appId: app.id };
    expect((await endedAlarmEpisodes(db, [ref], at(6))).size).toBe(0);
    await reg('orca1', [kit, ada], 6);
    expect([...(await endedAlarmEpisodes(db, [ref], at(7)))]).toEqual([alarmEpisodeKey(ref.taskId!, ref.type, ref.episodeStart!)]);
  });

  it('a new lapse of the same host opens a new episode and a second alarm', async () => {
    await task(kit);
    await sweep(5);
    await reg('orca1', [kit, ada], 6);
    await sweep(20);
    expect(await alarms()).toHaveLength(2);
    expect((await episodes()).map((e) => e.endedAt !== null)).toEqual([true, false]);
  });
});

describe('a removed host (D2)', () => {
  const remove = (minutes: number) => db.$transaction(async (tx) => {
    await endRemovedHost(tx, { appId: app.id, hostId: 'orca1', now: at(minutes) });
    await tx.agentTeamHost.updateMany({ where: { appId: app.id, hostId: 'orca1' }, data: { removedAt: at(minutes), removedByUserId: owner.id } });
  });

  it('raises the same alarm for its qualifying tasks, naming the host', async () => {
    await task(kit);
    await remove(1);
    await sweep(2);
    const [alarm] = await alarms();
    expect(alarm!.payload).toMatchObject({ hostId: 'orca1' });
  });

  it('is not ended by the host registering again; only the task, a reassign, a session or another host ends it', async () => {
    await task(kit);
    await remove(1);
    await sweep(2);
    await reg('orca1', [kit], 3);
    await sweep(4);
    expect((await episodes())[0]!.endedAt).toBeNull();
    await bind(kit);
    await sweep(5);
    expect((await episodes())[0]).toMatchObject({ endedReason: 'session' });
  });
});

describe('the restart when the host registers again (QGD A)', () => {
  const starts = () => db.hostOperation.findMany({ where: { appId: app.id, type: 'worker.start' }, orderBy: { id: 'asc' } });

  it('re-issues the held task\'s start once, through launchForAssignment', async () => {
    const t = await task(kit);
    await sweep(5);
    expect(await starts()).toHaveLength(0);
    await reg('orca1', [kit, ada], 6);
    const ops = await starts();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ hostId: 'orca1', workerId: kit.id, issuedBy: 'platform', args: expect.objectContaining({ taskId: t.id }) });
    // An ordinary refresh later starts nothing more.
    await reg('orca1', [kit, ada], 7);
    expect(await starts()).toHaveLength(1);
  });

  it('starts nobody for a worker that has a session, or whose task has no episode', async () => {
    await task(ada);
    await sweep(5);
    await bind(ada);
    await reg('orca1', [kit, ada], 6);
    expect(await starts()).toHaveLength(0);
  });

  it('starts nobody when the host was removed', async () => {
    await task(kit);
    await db.$transaction(async (tx) => {
      await endRemovedHost(tx, { appId: app.id, hostId: 'orca1', now: at(1) });
      await tx.agentTeamHost.updateMany({ where: { appId: app.id, hostId: 'orca1' }, data: { removedAt: at(1), removedByUserId: owner.id } });
    });
    await sweep(2);
    await reg('orca1', [kit], 3);
    expect(await starts()).toHaveLength(0);
  });

  it('a host that returns WITHOUT the worker leaves the task held, its episode open and no start (blind F1)', async () => {
    await task(kit);
    await sweep(5);
    await reg('orca1', [ada], 6);
    expect((await episodes())[0]!.endedAt).toBeNull();
    expect(await starts()).toHaveLength(0);
    // The worker listed later releases it.
    await reg('orca1', [kit, ada], 7);
    expect((await episodes())[0]).toMatchObject({ endedReason: 'host-returned' });
    expect(await starts()).toHaveLength(1);
  });

  it('gives the one restart to a LIVE task, never to a cancelled one (blind F2)', async () => {
    const dead = await task(kit, 0, 'Dead');
    const live = await task(kit, 1, 'Live');
    await sweep(5);
    await db.agentTask.update({ where: { id: dead.id }, data: { status: 'cancelled', cancelledAt: at(5) } });
    await reg('orca1', [kit, ada], 6);
    const ops = await starts();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ args: expect.objectContaining({ taskId: live.id }) });
  });

  it('a failing start never rejects the committed registration (blind F3)', async () => {
    await task(kit);
    await sweep(5);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const launch = await import('../hostOperations/launch.js');
    const boom = vi.spyOn(launch, 'launchForAssignment').mockRejectedValue(new Error('boom'));
    try {
      await expect(reg('orca1', [kit, ada], 6)).resolves.toMatchObject({ registered: expect.anything() });
    } finally {
      boom.mockRestore();
      spy.mockRestore();
    }
    expect((await episodes())[0]).toMatchObject({ endedReason: 'host-returned' });
  });

  it('the payload is the host id and the window only, never the renameable label (security F1)', async () => {
    await reg('orca1', [kit, ada], 1, 'Secret Renamed Box');
    await task(kit, 1);
    await sweep(6);
    const [alarm] = await alarms();
    expect(Object.keys(alarm!.payload as object).sort()).toEqual(['hostId', 'windowMinutes']);
    expect(JSON.stringify(alarm)).not.toContain('Secret Renamed Box');
  });

  it('a host with the same id returning in ANOTHER App ends nothing here (security F2)', async () => {
    await task(kit);
    await sweep(5);
    const other = await db.app.create({ data: { organizationId: (await db.app.findUniqueOrThrow({ where: { id: app.id } })).organizationId, name: 'Other', urn: `other-${generateId()}.example:team` }, select: { id: true } });
    await db.agentTeamHost.create({ data: { id: generateId(), appId: other.id, hostId: 'orca1', label: 'orca1', createdByUserId: owner.id } });
    await registerHost(db, { appId: other.id, hostId: 'orca1', label: 'orca1', pollIntervalSeconds: 60, workers: [] }, at(6));
    expect((await episodes())[0]!.endedAt).toBeNull();
    expect(await starts()).toHaveLength(0);
  });

  it('one alarm per task even when its worker is on two lost hosts (blind F8)', async () => {
    await reg('orca2', [kit], 0);
    await task(kit);
    await sweep(5);
    await sweep(6);
    expect(await alarms()).toHaveLength(1);
  });
});

describe('who reads it', () => {
  it('a reader outside the App never sees the alarm', async () => {
    await task(kit);
    await sweep(5);
    const read = async (c: Context) => {
      try {
        return (await Q.agentTeamEvents({}, { appRef: app.id, types: [TYPE] }, c)).length as number;
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        return 0;
      }
    };
    expect(await read(ctx(owner.id))).toBe(1);
    expect(await read(ctx(outsider.id))).toBe(0);
  });
});

/**
 * #7229: the guards of #6983 that no test named, each a mutant that survived: the raise cap, the empty owner chain, the
 * returned-host end of a task that is no longer the worker's live task, the open-session race in the raise, the App filter
 * of the returned host's episodes, and the end-reason set against its CHECK. Each pin was shown red against its mutant.
 */
describe('the guards #6983 left unpinned (#7229)', () => {
  const starts = () => db.hostOperation.findMany({ where: { appId: app.id, type: 'worker.start' } });

  it('RAISE_LIMIT: a pass raises at most 100 alarms and the next pass raises the rest', async () => {
    for (let i = 0; i < 101; i += 1) await task(kit, 0, `T${i}`);
    await sweep(5);
    expect(await alarms()).toHaveLength(100);
    expect(await evaluateHostLapsed(db, at(6))).toHaveLength(1);
    expect(await alarms()).toHaveLength(101);
    expect(await evaluateHostLapsed(db, at(7))).toEqual([]);
  });

  it('an owner chain with nobody in it raises no alarm and opens no episode, and the next pass decides again', async () => {
    // chk_agent_tasks_shape gives every task an owner, so the guard is defensive: the chain is emptied at its source.
    const stall = await import('../../../proj/lib/agentTasks/stall.js');
    const empty = vi.spyOn(stall, 'ownerChain').mockResolvedValue([]);
    const t = await task(kit);
    try {
      await sweep(5);
      expect(await alarms()).toHaveLength(0);
      expect(await episodes()).toHaveLength(0);
    } finally {
      empty.mockRestore();
    }
    await sweep(6);
    expect((await alarms()).map((a) => a.taskId)).toEqual([t.id]);
  });

  it('the host returning ends the episode of a task that is no longer live as task-ended, and starts nothing for it', async () => {
    const t = await task(kit);
    await sweep(5);
    await db.agentTask.update({ where: { id: t.id }, data: { status: 'cancelled', cancelledAt: at(5) } });
    await reg('orca1', [kit, ada], 6); // before any sweep has ended it
    expect((await episodes())[0]).toMatchObject({ endedReason: 'task-ended' });
    expect(await starts()).toHaveLength(0);
  });

  it('the current-assignee term of live: a pending task handed to another worker is task-ended on the return, not restarted', async () => {
    const t = await task(kit);
    await sweep(5);
    await db.agentTask.update({ where: { id: t.id }, data: { assigneeWorkerId: ada.id, assignedAt: at(5) } }); // still pending
    await reg('orca1', [kit, ada], 6);
    expect((await episodes())[0]).toMatchObject({ endedReason: 'task-ended' });
    expect(await starts()).toHaveLength(0);
  });

  it('the App filter of the returned host: a host of the same id returning in ANOTHER App cannot end this App\'s episode, even a dead task\'s', async () => {
    const t = await task(kit);
    await sweep(5);
    // Cancelled first and not swept: without the App filter the other App's return would end it as task-ended.
    await db.agentTask.update({ where: { id: t.id }, data: { status: 'cancelled', cancelledAt: at(5) } });
    const other = await db.app.create({ data: { organizationId: (await db.app.findUniqueOrThrow({ where: { id: app.id } })).organizationId, name: 'Other', urn: `other-${generateId()}.example:team` }, select: { id: true } });
    await db.agentTeamHost.create({ data: { id: generateId(), appId: other.id, hostId: 'orca1', label: 'orca1', createdByUserId: owner.id } });
    await registerHost(db, { appId: other.id, hostId: 'orca1', label: 'orca1', pollIntervalSeconds: 60, workers: [] }, at(6));
    expect((await episodes())[0]!.endedAt).toBeNull();
  });

  it('the open-session race: a session that binds after the candidate was read stops the raise', async () => {
    await sweep(5); // stamps the lapse while no task is held
    await task(kit, 5);
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === '$transaction') {
          return async (...args: unknown[]) => {
            await bind(kit); // lands between readCandidates and the raise's transaction
            return (target.$transaction as (...a: unknown[]) => unknown)(...args);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as typeof db;
    expect(await evaluateHostLapsed(racing, at(6))).toEqual([]);
    expect(await alarms()).toHaveLength(0);
    expect(await episodes()).toHaveLength(0);
  });

  it('chk_host_lapsed_episodes_shape accepts exactly the HostLapsedEndReason set', async () => {
    const all: Record<HostLapsedEndReason, true> = { 'task-ended': true, reassigned: true, session: true, launchable: true, 'host-returned': true, 'app-gone': true };
    const sql = readFileSync(new URL('../../../../../prisma/host-lapsed-invariants.sql', import.meta.url), 'utf8');
    const list = /ended_reason IN \(([^)]*)\)/.exec(sql)![1]!.split(',').map((x) => x.trim().replace(/'/g, '')).sort();
    expect(list).toEqual(Object.keys(all).sort());
    await task(kit);
    await sweep(5);
    const [ep] = await episodes();
    for (const reason of Object.keys(all)) {
      await db.$executeRaw`UPDATE host_lapsed_episodes SET ended_at = opened_at, ended_reason = ${reason} WHERE id = ${ep!.id}`;
    }
    await expect(db.$executeRaw`UPDATE host_lapsed_episodes SET ended_at = opened_at, ended_reason = 'bogus' WHERE id = ${ep!.id}`).rejects.toThrow(/chk_host_lapsed_episodes_shape/);
  });
});
