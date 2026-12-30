import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
/**
 * #6113 (slice 1 of #6106): the waiting-task weight. A started task that only waits on an open child (cor:agt:050:04)
 * counts the Agent's `waitingTaskWeight` (hundredths in `waitingTaskWeightHundredths`) toward its open-task limit; every
 * other open task counts 1; a worker has room while the sum is BELOW the limit (cor:agt:060:05), judged exactly.
 *
 * What these pin: the default is the count rule as it was; the worked example (limit 1, weight 0.25, four waiting tasks);
 * a waiting task whose children finish, are cancelled or sit in backlog weighs 1; the session-ending solo rule stays on the
 * COUNT; one pin per site (`loadWorkerWorkStates`, `stillFreeAs`); the roster reads the same free state; lowering the
 * limit or raising the weight takes nothing away; the setting's range; and the load preview.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import type { Request } from 'express';
import { hashAppKey, resolveCredentialContextWithStatus } from '../../../auth/middleware/auth.js';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';
import { __matcherTesting, loadWorkerWorkStates, matchQueuedTasks, parseRequirements, skipReasonsOf } from './matcher.js';
import { loadTeamRoster } from './roster.js';

const M = resolvers.Mutation as any;

const DAY = '2026-12-01';
const at = (hhmm: string): Date => new Date(`${DAY}T${hhmm}:00Z`);
const SONNET = 'claude-sonnet-5-5';

const ctx = (userId?: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

let org: { id: string };
let admin: { id: string };
let app: { id: string };
let agentId: string;
let mia: { id: string };
let baloo: { id: string };
let liam: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Limit', urn: `limit-${n}.example` } });
  admin = await db.user.create({ data: { githubId: 800_000 + n, githubUsername: `ol-admin-${n}`, roles: ['READER'] } });
  mia = await db.user.create({ data: { githubId: 900_000 + n, githubUsername: `ol-mia-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `limit-${n}.example:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: mia.id, role: 'member' } });
  baloo = await worker('Baloo', 'reviewer');
  liam = await worker('Liam', 'reviewer');
});

function worker(name: string, role: string, ofAgent: string = agentId) {
  return db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: ofAgent, name, slug: name.toLowerCase(), role, heldByUserId: mia.id },
    select: { id: true },
  });
}

function bind(w: { id: string }, extra: Record<string, unknown> = {}) {
  return db.session.create({
    data: { id: generateId(), appId: app.id, workerId: w.id, agentId, family: 'claude', llmModel: SONNET, startedAt: at('11:00'), updatedAt: at('11:00'), ...extra },
    select: { id: true },
  });
}

function queued(requirements: Prisma.InputJsonObject = { role: 'reviewer' }, extra: Record<string, unknown> = {}) {
  return db.agentTask.create({
    data: { appId: app.id, title: 'Review', ownerUserId: mia.id, createdAt: at('10:00'), requirements, ...extra },
    select: { id: true, appId: true, requirements: true, closeSessionWhenDone: true, createdByWorkerId: true },
  });
}

/** An open task the worker already holds: pending by default, or started. */
const holds = (w: { id: string }, status: 'pending' | 'started' = 'pending', extra: Record<string, unknown> = {}) =>
  db.agentTask.create({
    data: {
      appId: app.id, title: 'Held', ownerUserId: mia.id, assigneeWorkerId: w.id, assignedAt: at('10:30'), createdAt: at('10:30'),
      status, ...(status === 'started' ? { startedAt: at('10:40') } : {}), ...extra,
    },
  });

const setLimit = (n: number, ofAgent: string = agentId) => db.agent.update({ where: { id: ofAgent }, data: { openTaskLimit: n } });
const assigneeOf = async (taskId: string) =>
  (await db.agentTask.findUniqueOrThrow({ where: { id: taskId }, select: { assigneeWorkerId: true } })).assigneeWorkerId;
const openCount = (w: { id: string }) => db.agentTask.count({ where: { assigneeWorkerId: w.id, status: { in: ['pending', 'started'] } } });
const run = () => matchQueuedTasks(db, at('11:01'), { appId: app.id });


const setWeight = (hundredths: number, ofAgent: string = agentId) => db.agent.update({ where: { id: ofAgent }, data: { waitingTaskWeightHundredths: hundredths } });
/** A child of `parent`, held by Liam (never bound) so the matcher does not hand it to Baloo; the shape check wants each status's columns. */
const childShape = (status: string): Record<string, unknown> => {
  const held = { assigneeWorkerId: liam.id, assignedAt: at('10:50') };
  switch (status) {
    case 'backlog': return {};
    case 'pending': return held;
    case 'started': return { ...held, startedAt: at('10:55') };
    case 'finished': return { ...held, startedAt: at('10:55'), finishedAt: at('11:00'), resultOutcome: 'done' };
    case 'cancelled': return { ...held, cancelledAt: at('11:00') };
    default: throw new Error(status);
  }
};
const child = (parent: { id: string }, status = 'pending') =>
  db.agentTask.create({ data: { appId: app.id, title: 'Child secret title', ownerUserId: mia.id, parentTaskId: parent.id, createdAt: at('10:50'), status, ...childShape(status) } });
const stateOf = async (w: { id: string }) => (await loadWorkerWorkStates(db, app.id, at('11:01'), { bySession: true })).find((x) => x.id === w.id)!;
const rosterFree = async (w: { id: string }) => (await loadTeamRoster(db, app.id, at('11:01'))).find((r) => r.workerId === w.id)!.free;

/** A started task that waits on one pending child. */
async function waiting(w: { id: string }, childStatus = 'pending') {
  const parent = await holds(w, 'started');
  const kid = await child(parent, childStatus);
  return { parent, kid };
}

describe('waiting-task weight: the default is the count rule as it was (acceptance 1)', () => {
  it('a new Agent weighs a waiting task 1.00', async () => {
    expect((await db.agent.findUniqueOrThrow({ where: { id: agentId }, select: { waitingTaskWeightHundredths: true } })).waitingTaskWeightHundredths).toBe(100);
  });
  it('limit 1, default weight: a worker with a waiting task is given no other', async () => {
    await bind(baloo);
    await waiting(baloo);
    const task = await queued();
    await run();
    expect(await assigneeOf(task.id)).toBeNull();
    expect(await stateOf(baloo)).toMatchObject({ openTaskCount: 1, openTaskLoadHundredths: 100, free: false });
  });
  it('limit 2, default weight: stops at the old boundary, a waiting task counting 1', async () => {
    await setLimit(2);
    await bind(baloo);
    await waiting(baloo);
    await holds(baloo);
    await run();
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 200, free: false });
  });
});

describe('waiting-task weight 0.25 at limit 1: the worked example (acceptance 2)', () => {
  it('no room with one started task and no child; room once it waits; a second arrives at 1.25 and waits for room; four waiting fit', async () => {
    await setWeight(25);
    await bind(baloo);
    const first = await holds(baloo, 'started');
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 100, free: false });
    await child(first);
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 25, free: true });
    // a second task arrives: judged at 0.25 (room), added at 1 → 1.25, no room until it waits too
    const second = await queued();
    await run();
    expect(await assigneeOf(second.id)).toBe(baloo.id);
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 125, free: false });
    const third = await queued();
    await run();
    expect(await assigneeOf(third.id)).toBeNull();
    await db.agentTask.update({ where: { id: second.id }, data: { status: 'started', startedAt: at('11:00') } });
    await child({ id: second.id });
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 50, free: true });
  });
  it('four waiting tasks fit at limit 1: 0.75 is room, 1.00 is not (the sum equal to the limit is exact)', async () => {
    await setWeight(25);
    await bind(baloo);
    for (let i = 0; i < 3; i++) await waiting(baloo);
    expect(await stateOf(baloo)).toMatchObject({ openTaskCount: 3, openTaskLoadHundredths: 75, free: true });
    await waiting(baloo);
    expect(await stateOf(baloo)).toMatchObject({ openTaskCount: 4, openTaskLoadHundredths: 100, free: false });
  });
  it('0.1 + 0.2-style drift cannot happen: weight 0.10 ten times is exactly the limit', async () => {
    await setWeight(10);
    await bind(baloo);
    for (let i = 0; i < 9; i++) await waiting(baloo);
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 90, free: true });
    await waiting(baloo);
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 100, free: false });
  });
});

describe('a task stops waiting (acceptance 3)', () => {
  it.each(['finished', 'cancelled', 'backlog'])('its only child is %s: the parent weighs 1 again', async (status) => {
    await setWeight(25);
    await bind(baloo);
    await waiting(baloo, status);
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 100, free: false });
  });
  it('a started child counts as open; a pending task is never waiting', async () => {
    await setWeight(25);
    await bind(baloo);
    await waiting(baloo, 'started');
    const pending = await holds(baloo, 'pending');
    await child(pending);
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 125 });
  });
});

describe('the session-ending solo rule stays on the count (acceptance 4)', () => {
  it('limit 1: one waiting task (0.25) plus a queued closeSessionWhenDone task is no match', async () => {
    await setWeight(25);
    await bind(baloo);
    await waiting(baloo);
    const ending = await queued({ role: 'reviewer' }, { closeSessionWhenDone: true });
    await run();
    expect(await assigneeOf(ending.id)).toBeNull();
    expect(await __matcherTesting.tryAssign(db, ending, baloo.id, 'claude', at('11:01'), {})).toBe('worker-not-free');
    // an ordinary task still fits at that load
    const ordinary = await queued();
    await run();
    expect(await assigneeOf(ordinary.id)).toBe(baloo.id);
  });
  it('a worker holding a session-ending task has no room at any weight', async () => {
    await setWeight(10);
    await setLimit(5);
    await bind(baloo);
    await holds(baloo, 'pending', { closeSessionWhenDone: true });
    const task = await queued();
    await run();
    expect(await assigneeOf(task.id)).toBeNull();
    expect(await stateOf(baloo)).toMatchObject({ free: false, holdsSessionEndingTask: true });
  });
});

describe('one pin per site (acceptance 5, 6)', () => {
  it('loadWorkerWorkStates: a worker at 0.75 of limit 1 reads free here, in the roster, and the preview says so', async () => {
    await setWeight(25);
    await bind(baloo);
    for (let i = 0; i < 3; i++) await waiting(baloo);
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 75, free: true, freeApartFromFamily: true });
    expect(await rosterFree(baloo)).toBe(true);
  });
  it('stillFreeAs: the deciding re-read computes the weight from the children it reads, not the pass snapshot', async () => {
    await setWeight(25);
    await bind(baloo);
    const { parent } = await waiting(baloo);
    const task = await queued();
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 25, free: true }); // what a pass sees
    // the child finishes after the pass: the parent, the only held task, counts 1.00 again
    await db.agentTask.updateMany({ where: { parentTaskId: parent.id }, data: { status: 'finished', ...childShape('finished') } });
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('worker-not-free');
    await child(parent);
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('assigned');
  });
  it('the weight and the limit are read from the Agent the open session was bound under', async () => {
    const other = (await M.createAgent({}, { orgRef: org.id, name: 'Other Agent' }, ctx(admin.id))).id as string;
    await setWeight(25, other);
    await bind(baloo, { agentId: other, role: 'reviewer' });
    await waiting(baloo);
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 25, waitingTaskWeightHundredths: 25 });
  });
});

describe('the match preview counts the weight of a task it gives out (#6431 merged with #6113)', () => {
  // The preview's own `holding` raised only the count. The room test reads the weighted load first, so a worker kept its old
  // load and every later item of the batch saw room it would not have: the preview named a pick the real batch never makes.
  it('limit 2, weight 0.25, one waiting task (0.25): a batch of three gives the worker two, and the preview says the same', async () => {
    await setLimit(2);
    await setWeight(25);
    await bind(baloo);
    await waiting(baloo);
    const tasks = [{}, {}, {}];
    const preview = await (resolvers.Query as any).previewAgentTaskMatch({}, { appRef: app.id, tasks }, ctx(admin.id));
    const previewed = preview.items.map((i: { pick: { workerId: string } | null }) => i.pick?.workerId ?? null);
    const real = await M.createAgentTasks({}, { appRef: app.id, tasks: tasks.map(() => ({ task: { title: 'Seat', match: true } })) }, ctx(admin.id));
    expect(real.map((t: { assigneeWorkerId: string | null }) => t.assigneeWorkerId)).toEqual([baloo.id, baloo.id, null]);
    expect(previewed).toEqual([baloo.id, baloo.id, null]);
    expect(preview.items[2].failureReason).toBe('NOBODY_FREE');
  });
});

describe('nothing is taken away (acceptance 7)', () => {
  it('raising the weight so the worker is over its limit removes no task and stops further matches', async () => {
    await setWeight(25);
    await setLimit(2);
    await bind(baloo);
    await waiting(baloo);
    await waiting(baloo);
    await waiting(baloo);
    await setWeight(100);
    const task = await queued();
    await run();
    expect(await openCount(baloo)).toBe(3);
    expect(await assigneeOf(task.id)).toBeNull();
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 300, free: false });
  });
  it('lowering the limit below the load takes nothing away and stops further matches', async () => {
    await setWeight(25);
    await setLimit(3);
    await bind(baloo);
    for (let i = 0; i < 5; i++) await waiting(baloo); // 1.25
    const heldBy = async () => (await db.agentTask.findMany({ where: { assigneeWorkerId: baloo.id }, select: { id: true }, orderBy: { id: 'asc' } })).map((x) => x.id);
    const before = await heldBy();
    await M.updateAgent({}, { ref: agentId, openTaskLimit: 1 }, ctx(admin.id));
    const task = await queued();
    await run();
    expect(await heldBy()).toEqual(before);
    expect(await assigneeOf(task.id)).toBeNull();
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 125, openTaskLimit: 1, free: false });
  });
  it('a direct assignment is unaffected by the weight and the limit', async () => {
    await bind(baloo);
    await waiting(baloo);
    const task = await queued();
    await M.assignAgentTask({}, { taskRef: task.id, assignee: { worker: baloo.id } }, ctx(admin.id));
    expect(await assigneeOf(task.id)).toBe(baloo.id);
    expect(await openCount(baloo)).toBe(2);
  });
});

/** `client` with every open-children read refused by the DATABASE, which aborts the transaction it runs in. */
function refusingChildReads<T extends object>(client: T): T {
  return new Proxy(client, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as any;
      if (prop === '$transaction') return value && ((body: any, opts: any) => (target as any).$transaction((tx: object) => body(refusingChildReads(tx)), opts));
      if (prop === 'agentTask') {
        return new Proxy(value, {
          get: (model, op) => op === 'groupBy'
            ? (args: any) => (args.by[0] === 'parentTaskId' ? (target as any).$queryRaw`SELECT 1 / 0` : model.groupBy(args))
            : model[op],
        });
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('a refused child read weighs every task 1 and leaves the transaction usable', () => {
  it('the shared reader, inside a transaction', async () => {
    await setWeight(25);
    await bind(baloo);
    await waiting(baloo);
    await db.$transaction(async (tx) => {
      const states = await loadWorkerWorkStates(refusingChildReads(tx), app.id, at('11:01'), { bySession: true });
      expect(states.find((x) => x.id === baloo.id)).toMatchObject({ openTaskLoadHundredths: 100, free: false });
      expect(await tx.agentTask.count({ where: { assigneeWorkerId: baloo.id } })).toBe(1);
    });
  });
  it('the lock-time check: refused at limit 1, assigned at limit 2', async () => {
    await setWeight(25);
    await bind(baloo);
    await waiting(baloo);
    const task = await queued();
    const attempt = () => __matcherTesting.tryAssign(refusingChildReads(db), task, baloo.id, 'claude', at('11:01'), {});
    expect(await attempt()).toBe('worker-not-free');
    await setLimit(2);
    expect(await attempt()).toBe('assigned');
  });
});

describe('the setting (acceptance 8)', () => {
  const create = (w: unknown, name: string) => M.createAgent({}, { orgRef: org.id, name, waitingTaskWeight: w }, ctx(admin.id));
  it.each([0, -0.5, 0.05, 1.01, 0.255, Number.NaN, 2, 0.099999999, 1.000000001, 0.250000001, Number.POSITIVE_INFINITY])('refuses %s with BAD_USER_INPUT, on create and on update', async (bad) => {
    await expect(create(bad, `Bad ${String(bad)}`)).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    await expect(M.updateAgent({}, { ref: agentId, waitingTaskWeight: bad }, ctx(admin.id))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  });
  it.each([[0.1, 10], [1, 100], [0.25, 25], [0.29, 29], [0.35, 35], [0.57, 57]])('accepts %s and stores %s hundredths; the Agent reads it back as a decimal', async (v, h) => {
    const a = await create(v, `Ok ${h}`);
    expect((await db.agent.findUniqueOrThrow({ where: { id: a.id }, select: { waitingTaskWeightHundredths: true } })).waitingTaskWeightHundredths).toBe(h);
    expect(await (resolvers as any).Agent.waitingTaskWeight({ waitingTaskWeightHundredths: h })).toBe(h / 100);
    await M.updateAgent({}, { ref: agentId, waitingTaskWeight: v }, ctx(admin.id));
    expect((await db.agent.findUniqueOrThrow({ where: { id: agentId }, select: { waitingTaskWeightHundredths: true } })).waitingTaskWeightHundredths).toBe(h);
  });
  it('over GraphQL, a value the schema refuses and one the resolver refuses are both BAD_USER_INPUT, on create and update', async () => {
    const server = new ApolloServer<Context>({ typeDefs, resolvers });
    const codeOf = async (query: string, variables: Record<string, unknown>) => {
      const res = await server.executeOperation({ query, variables }, { contextValue: ctx(admin.id) });
      if (res.body.kind !== 'single') throw new Error(res.body.kind);
      return res.body.singleResult.errors?.[0]?.extensions?.code;
    };
    const create = 'mutation($o: ID, $w: Float) { createAgent(orgRef: $o, name: "Over the wire", waitingTaskWeight: $w) { waitingTaskWeight } }';
    const update = 'mutation($r: ID!, $w: Float) { updateAgent(ref: $r, waitingTaskWeight: $w) { waitingTaskWeight } }';
    try {
      for (const w of ['half', true, 1.000000001]) {
        expect(await codeOf(create, { o: org.id, w })).toBe('BAD_USER_INPUT');
        expect(await codeOf(update, { r: agentId, w })).toBe('BAD_USER_INPUT');
      }
      expect(await codeOf(update, { r: agentId, w: 0.25 })).toBeUndefined();
    } finally {
      await server.stop();
    }
  });
  it('omitted or null leaves it unchanged; the column refuses a value outside 10 to 100 too', async () => {
    await setWeight(40);
    await M.updateAgent({}, { ref: agentId, waitingTaskWeight: null }, ctx(admin.id));
    await M.updateAgent({}, { ref: agentId, name: 'Renamed' }, ctx(admin.id));
    expect((await db.agent.findUniqueOrThrow({ where: { id: agentId }, select: { waitingTaskWeightHundredths: true } })).waitingTaskWeightHundredths).toBe(40);
    await expect(setWeight(9)).rejects.toThrow(/chk_agents_waiting_task_weight/);
    await expect(setWeight(101)).rejects.toThrow(/chk_agents_waiting_task_weight/);
  });
});

describe('the load preview (acceptance 9)', () => {
  const Q = resolvers.Query as any;
  it('shows the sum the matcher used, each task weight and its reason, never a child title, to a participant', async () => {
    await setWeight(25);
    await bind(baloo);
    await waiting(baloo);
    const two = await waiting(baloo);
    await child({ id: two.parent.id });
    await holds(baloo, 'pending');
    const state = await stateOf(baloo);
    const r = await Q.teamWorkerLoad({}, { appRef: app.id, workerRef: baloo.id }, ctx(mia.id));
    expect(r.load).toBe(state.openTaskLoadHundredths / 100);
    expect(r).toMatchObject({ openTaskLimit: 1, waitingTaskWeight: 0.25, openTaskCount: 3, load: 1.5, hasRoom: false });
    expect(r.tasks.map((t: any) => `${t.weight} ${t.reason}`).sort()).toEqual(['0.25 waiting: 1 open child', '0.25 waiting: 2 open children', '1 pending']);
    expect(JSON.stringify(r)).not.toContain('Child secret title');
  });
  it("the App's own key reads the load and its breakdown; another App's key gets the missing-App answer", async () => {
    await setWeight(25);
    await bind(baloo);
    await waiting(baloo);
    await holds(baloo, 'pending');
    // A real key per App, each authenticated as a request's bearer credential is.
    const signIn = async (appId: string): Promise<Context> => {
      const raw = `hdr_app_${generateId()}`;
      await db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4) } });
      const { auth, credentialStatus } = await resolveCredentialContextWithStatus({ headers: { authorization: `Bearer ${raw}` } } as unknown as Request, db);
      expect(credentialStatus).toBe('authenticated');
      return { db, ...auth } as Context;
    };
    const r = await Q.teamWorkerLoad({}, { appRef: app.id, workerRef: baloo.id }, await signIn(app.id));
    expect(r).toMatchObject({ load: 1.25, openTaskCount: 2, openTaskLimit: 1, waitingTaskWeight: 0.25, hasRoom: false });
    expect(r.tasks.map((t: any) => `${t.weight} ${t.reason}`).sort()).toEqual(['0.25 waiting: 1 open child', '1 pending']);
    const other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `other-${generateId()}.example:team` }, select: { id: true } });
    await expect(Q.teamWorkerLoad({}, { appRef: app.id, workerRef: baloo.id }, await signIn(other.id))).rejects.toMatchObject({ extensions: { code: 'APP_NOT_FOUND' } });
  });
  it('a non-participant gets the missing-App answer', async () => {
    const stranger = await db.user.create({ data: { githubId: 1_900_000 + Math.floor(Math.random() * 1e6), githubUsername: `stranger-${Date.now()}`, roles: ['READER'] } });
    await expect(Q.teamWorkerLoad({}, { appRef: app.id, workerRef: baloo.id }, ctx(stranger.id))).rejects.toMatchObject({ extensions: { code: 'APP_NOT_FOUND' } });
    await expect(Q.teamWorkerLoad({}, { appRef: 'no-such-app', workerRef: baloo.id }, ctx(stranger.id))).rejects.toMatchObject({ extensions: { code: 'APP_NOT_FOUND' } });
  });
  it('a worker outside the App is WORKER_NOT_FOUND', async () => {
    await expect(Q.teamWorkerLoad({}, { appRef: app.id, workerRef: 'nope' }, ctx(mia.id))).rejects.toMatchObject({ extensions: { code: 'WORKER_NOT_FOUND' } });
  });
});
