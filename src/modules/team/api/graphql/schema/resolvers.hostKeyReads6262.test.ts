/**
 * #6262 — the three host-key reads hadron-cli#3740's verify-then-wake needs: which alarm a TASK wake carries and which
 * worker it is about (`DueTaskReason.alarm`), the App's host window (`HostDesiredState.hostAlarmWindowSeconds`), and
 * each worker's dormancy and wake pause (`WorkerDesiredState.dormant` / `wakePausedUntil`).
 *
 * Everything runs through the real schema, so what a caller may SELECT is pinned as well as what it is answered.
 *
 * Cast: the App `team` with Liam (owns the tasks, so an alarm wakes him) and Rook (their assignee, the stalled one),
 * both on host `hx`. `hx` and `hy` are host keys of `team`; `foreign` is a host key of the App `other`, whose worker
 * is Mallory.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { evaluateStalls } from '../../../../proj/lib/agentTasks/stall.js';
import { loadDueAlarms } from '../../../../proj/lib/agentTasks/taskWakes.js';
import { registerHost } from '../../../lib/agentTasks/hosts.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const MIN = 60_000;
const DAY = 86_400_000;

let org: { id: string; urn: string };
let manager: { id: string };
let holder: { id: string };
let agent: { id: string };
let app: { id: string };
let other: { id: string };
let liam: { id: string };
let rook: { id: string };
let mallory: { id: string };
let hx: string;
let hy: string;
let foreign: string;

const user = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const key = (appKeyId: string, appId = app.id): Context => ({ db, roles: [], appId, appKeyId, organizationId: org.id }) as Context;

const api = new ApolloServer<Context>({ typeDefs, resolvers });
async function gql(query: string, variables: Record<string, unknown>, contextValue: Context) {
  const r = await api.executeOperation({ query, variables }, { contextValue });
  if (r.body.kind !== 'single') throw new Error('unexpected incremental response');
  const { data, errors } = r.body.singleResult;
  return { data: data as any, errors: errors?.map((e) => ({ message: e.message, code: e.extensions?.code })) };
}

const DUE = `query($appRef: String!) { dueWakes(appRef: $appRef) { wakes {
  worker { id } reasons { kind task { eventId event title alarm { type subjectWorker { id name } } } } } } }`;
type Reason = { kind: string; task: { eventId: string; event: string; title: string; alarm: unknown } | null };
async function taskReasons(c: Context, workerId: string): Promise<NonNullable<Reason['task']>[]> {
  const r = await gql(DUE, { appRef: app.id }, c);
  expect(r.errors).toBeUndefined();
  const wake = r.data.dueWakes.wakes.find((w: { worker: { id: string } }) => w.worker.id === workerId);
  return ((wake?.reasons ?? []) as Reason[]).flatMap((x) => (x.task ? [x.task] : []));
}

const STATE = `query($appRef: String!, $hostId: String!) { hostDesiredState(appRef: $appRef, hostId: $hostId) {
  hostAlarmWindowSeconds workers { workerId dormant wakePausedUntil } } }`;
async function hostState(c: Context = key(hx), hostId = 'hx') {
  const r = await gql(STATE, { appRef: app.id, hostId }, c);
  expect(r.errors).toBeUndefined();
  return r.data.hostDesiredState as {
    hostAlarmWindowSeconds: number;
    workers: Array<{ workerId: string; dormant: boolean; wakePausedUntil: string | null }>;
  };
}
const rowOf = async (workerId: string) => (await hostState()).workers.find((w) => w.workerId === workerId)!;

const task = (data: Record<string, unknown> = {}) =>
  db.agentTask.create({
    data: { appId: app.id, title: 'Review #42', ownerWorkerId: liam.id, assigneeWorkerId: rook.id, assignedAt: new Date(), ...data },
    select: { id: true },
  });

/** An alarm with no task, woken at Liam, naming `subjectWorkerId`. */
async function tasklessAlarm(subjectWorkerId: string) {
  const e = await db.agentTeamEvent.create({
    data: { appId: app.id, type: 'alarm.post-limit', severity: 'alarm', subjectWorkerId, chain: [{ workerId: liam.id }], payload: { limit: 'burst' } },
    select: { id: true },
  });
  await db.agentTeamAlarmSchedule.create({ data: { eventId: e.id, chainIndex: 0, dueAt: new Date(), wokenAt: new Date() } });
  return e.id;
}

const session = (workerId: string, lastActive: Date) =>
  db.session.create({ data: { id: generateId(), appId: app.id, workerId, agentId: agent.id, userId: holder.id, startedAt: lastActive, updatedAt: lastActive } });

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-10).toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'hkr', urn: `hkr6262-${suffix}.com` } });
  const mkUser = (n: number) =>
    db.user.create({ data: { id: generateId(), githubId: 62_620_000 + n * 1000 + Math.floor(Math.random() * 1000), githubUsername: `hkr-${n}-${suffix}`, roles: ['READER'] }, select: { id: true } });
  [manager, holder] = [await mkUser(1), await mkUser(2)];
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Role', urn: `${org.urn}:role`, visibility: 'ORGANIZATION' } });
  const mkApp = async (name: string) => {
    const a = await db.app.create({ data: { id: generateId(), organizationId: org.id, name, urn: `${org.urn}:${name}` }, select: { id: true } });
    await db.appAgent.create({ data: { appId: a.id, agentId: agent.id } });
    await db.appMember.create({ data: { appId: a.id, userId: holder.id, role: 'member' } });
    return a;
  };
  app = await mkApp('team');
  other = await mkApp('other');
  const mkWorker = (appId: string, name: string) =>
    db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId: agent.id, name, slug: name.toLowerCase(), heldByUserId: holder.id, heldAt: new Date() }, select: { id: true } });
  liam = await mkWorker(app.id, 'Liam');
  rook = await mkWorker(app.id, 'Rook');
  mallory = await mkWorker(other.id, 'Mallory');
  const mkKey = async (appId: string, hostId: string) => {
    const id = generateId();
    await db.appKey.create({ data: { id, appId, label: hostId, keyHash: id, keyPreview: id.slice(-4) } });
    for (const [scope, host] of [['attention:deliver', null], ['host:operate', hostId]] as const) {
      await db.appKeyScope.create({ data: { id: generateId(), appKeyId: id, scope, hostId: host, grantedByUserId: manager.id } });
    }
    return id;
  };
  hx = await mkKey(app.id, 'hx');
  hy = await mkKey(app.id, 'hy');
  foreign = await mkKey(other.id, 'hx');
  const on = (workerId: string) => ({ workerId, family: 'claude' });
  await registerHost(db, { appId: app.id, hostId: 'hx', label: 'hx', pollIntervalSeconds: 600, workers: [on(liam.id), on(rook.id)] });
  await registerHost(db, { appId: app.id, hostId: 'hy', label: 'hy', pollIntervalSeconds: 600, workers: [] });
  await registerHost(db, { appId: other.id, hostId: 'hx', label: 'hx', pollIntervalSeconds: 600, workers: [on(mallory.id)] });
});

describe('#6262 DueTaskReason.alarm', () => {
  it('a host key tells a no-progress alarm from a finish-by one, and reads whom each concerns', async () => {
    const ago = new Date(Date.now() - 90 * MIN);
    // A child task: a root task is a project, which raises no no-progress alarm (cor:agt:050:15).
    const parent = await task({ title: 'parent', assigneeWorkerId: liam.id });
    await task({ title: 'quiet', status: 'started', parentTaskId: parent.id, createdAt: ago, assignedAt: ago, startedAt: ago });
    await task({ title: 'late', status: 'started', startedAt: new Date(), finishBy: new Date(Date.now() - MIN) });
    await evaluateStalls(db, new Date());

    const alarms = (await taskReasons(key(hx), liam.id)).filter((t) => t.event === 'ALARM');

    const subjectWorker = { id: rook.id, name: 'Rook' };
    expect(Object.fromEntries(alarms.map((t) => [t.title, t.alarm]))).toEqual({
      quiet: { type: 'stall.no-progress', subjectWorker },
      late: { type: 'stall.finish-by', subjectWorker },
    });
  });

  it('is null on a reason that is not an alarm', async () => {
    const t = await task();
    await db.agentTeamEvent.create({ data: { appId: app.id, taskId: t.id, type: 'task.assigned', subjectWorkerId: rook.id, actorUserId: manager.id } });

    expect(await taskReasons(key(hx), rook.id)).toEqual([expect.objectContaining({ event: 'ASSIGNED', alarm: null })]);
  });

  it('answers a person who may read the App\'s tasks the same way', async () => {
    const eventId = await tasklessAlarm(rook.id);

    expect(await taskReasons(user(manager.id), liam.id)).toEqual([
      expect.objectContaining({ eventId, alarm: { type: 'alarm.post-limit', subjectWorker: { id: rook.id, name: 'Rook' } } }),
    ]);
  });

  it('names no worker of another App: the type is answered, the subject is null', async () => {
    const eventId = await tasklessAlarm(mallory.id);

    expect(await taskReasons(key(hx), liam.id)).toEqual([
      expect.objectContaining({ eventId, alarm: { type: 'alarm.post-limit', subjectWorker: null } }),
    ]);
  });

  it('is part of the task reason: no task reason, no alarm (cor:agt:080:23)', async () => {
    await tasklessAlarm(rook.id);
    // Liam's holder no longer takes part in the App, so his wakes carry no task reason for anyone.
    await db.appMember.deleteMany({ where: { appId: app.id, userId: holder.id } });

    expect(await taskReasons(key(hx), liam.id)).toEqual([]);
  });

  it('the lookup reads the alarms of the App asked about only', async () => {
    const eventId = await tasklessAlarm(rook.id);

    expect(await loadDueAlarms(db, other.id, [eventId])).toEqual(new Map());
    expect([...(await loadDueAlarms(db, app.id, [eventId])).keys()]).toEqual([eventId]);
  });

  it('a host key of another App is refused the whole read', async () => {
    await tasklessAlarm(rook.id);

    const r = await gql(DUE, { appRef: app.id }, key(foreign, other.id));

    expect(r.errors?.map((e) => e.code)).toEqual(['APP_NOT_FOUND']);
  });

  it('the subject is an id and a name, never a Worker: nothing else can be selected', async () => {
    const r = await gql(
      `query($appRef: String!) { dueWakes(appRef: $appRef) { wakes { reasons { task { alarm { subjectWorker { heldByUserId } } } } } } }`,
      { appRef: app.id },
      key(hx),
    );

    expect(r.errors?.map((e) => e.message)).toEqual(['Cannot query field "heldByUserId" on type "DueAlarmSubject".']);
  });
});

describe('#6262 HostDesiredState.hostAlarmWindowSeconds', () => {
  it('is the App\'s delivery setting: the default, then what the App set', async () => {
    expect((await hostState()).hostAlarmWindowSeconds).toBe(600);
    await db.app.update({ where: { id: app.id }, data: { deliveryHostAlarmWindowSeconds: 900 } });
    expect((await hostState()).hostAlarmWindowSeconds).toBe(900);
  });

  it('is answered with a host that runs no worker', async () => {
    expect(await hostState(key(hy), 'hy')).toEqual({ hostAlarmWindowSeconds: 600, workers: [] });
  });

  it('is read for the key\'s own host and App only', async () => {
    const otherHost = await gql(STATE, { appRef: app.id, hostId: 'hx' }, key(hy));
    expect(otherHost.errors?.map((e) => e.code)).toEqual(['HOST_NOT_FOUND']);
    expect(otherHost.data).toBeNull();

    const otherApp = await gql(STATE, { appRef: app.id, hostId: 'hx' }, key(foreign, other.id));
    expect(otherApp.errors?.map((e) => e.code)).toEqual(['APP_NOT_FOUND']);
    expect(otherApp.data).toBeNull();
  });
});

describe('#6262 WorkerDesiredState.dormant and wakePausedUntil', () => {
  it('dormant is the due-wake rule: idle past the App\'s dormancy period, never for a worker that had no session', async () => {
    await session(rook.id, new Date(Date.now() - 100 * DAY));

    expect((await rowOf(rook.id)).dormant).toBe(true);
    expect((await rowOf(liam.id)).dormant).toBe(false);

    await db.app.update({ where: { id: app.id }, data: { sessionDormancyDays: 200 } });
    expect((await rowOf(rook.id)).dormant).toBe(false);
  });

  it('a recent session makes the worker not dormant, whatever its older ones', async () => {
    await session(rook.id, new Date(Date.now() - 100 * DAY));
    await session(rook.id, new Date());

    expect((await rowOf(rook.id)).dormant).toBe(false);
  });

  it('wakePausedUntil is a pause still running; null when there is none or it is over', async () => {
    const until = new Date(Date.now() + 60 * MIN);
    await db.workerWakeSettings.create({ data: { workerId: rook.id, pausedUntil: until } });
    expect((await rowOf(rook.id)).wakePausedUntil).toBe(until.toISOString());
    expect((await rowOf(liam.id)).wakePausedUntil).toBeNull();

    await db.workerWakeSettings.update({ where: { workerId: rook.id }, data: { pausedUntil: new Date(Date.now() - MIN) } });
    expect((await rowOf(rook.id)).wakePausedUntil).toBeNull();
  });

  it('the activity read still ends a reset mark that waits for it (cor:agt:050:27)', async () => {
    await db.workerAvailability.create({
      data: { workerId: rook.id, state: 'unavailable', reason: 'resetting', setAt: new Date(Date.now() - 10 * MIN), setBy: 'context-reset', contextResetId: generateId(), clearsOnActivityAfter: new Date(Date.now() - 10 * MIN) },
    });
    const reason = async () =>
      (await gql(`query($appRef: String!) { hostDesiredState(appRef: $appRef, hostId: "hx") { workers { workerId wouldBeReason } } }`, { appRef: app.id }, key(hx)))
        .data.hostDesiredState.workers.find((w: { workerId: string }) => w.workerId === rook.id).wouldBeReason;
    expect(await reason()).toBe('RESETTING');

    await session(rook.id, new Date());

    expect(await reason()).toBe('LONG_LIVED');
  });
});
