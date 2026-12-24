/**
 * #6702: a FAILED open-child count read must not read as "no open child". `loadOpenChildCounts` still answers an empty map
 * (every task weighs 1, by design, #6113) but marks it unavailable; `teamWorkerLoad` words the reason of a started task
 * `started: open-child count unavailable` then, and `started: no open child` only for a real zero.
 *
 * The other callers (`loadWorkerWorkStates` for the roster and the lead cadence, `stillFreeAs`, the match preview) read the
 * map as before: on a failed read their results equal those of a healthy read of the same started tasks with no children,
 * apart from the one marker.
 */
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { __matcherTesting, loadWorkerWorkStates } from './matcher.js';
import { previewMatches } from './matchPreview.js';
import { loadTeamRoster } from './roster.js';

const M = resolvers.Mutation as any;

const DAY = '2026-12-01';
const at = (hhmm: string): Date => new Date(`${DAY}T${hhmm}:00Z`);
const SONNET = 'claude-sonnet-5-5';

// Asserted, not annotated: a Context that carries no worker credential (the field is optional now, required once #8170 lands).
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

// A counter, not Math.random, so a failing run's names are the same on the next run.
let seq = 0;
let org: { id: string };
let admin: { id: string };
let app: { id: string };
let agentId: string;
let mia: { id: string };
let baloo: { id: string };
let liam: { id: string };

beforeEach(async () => {
  refused = 0;
  await cleanDb(db);
  const n = ++seq;
  org = await db.organization.create({ data: { name: 'Unread', urn: `unread6702-${n}.example` } });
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


/** `client` with every open-children read refused by the DATABASE, which aborts the transaction it runs in. */
/** How many child reads `refusingChildReads` refused: a test that expects a failed read asserts it is above zero, so a changed query cannot turn it into a healthy-vs-healthy comparison. */
let refused = 0;
function refusingChildReads<T extends object>(client: T): T {
  return new Proxy(client, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as any;
      if (prop === '$transaction') return value && ((body: any, opts: any) => (target as any).$transaction((tx: object) => body(refusingChildReads(tx)), opts));
      if (prop === 'agentTask') {
        return new Proxy(value, {
          get: (model, op) => op === 'groupBy'
            ? (args: any) => (args.by[0] === 'parentTaskId' ? (refused++, (target as any).$queryRaw`SELECT 1 / 0`) : model.groupBy(args))
            : model[op],
        });
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const Q = resolvers.Query as any;
const reasons = async (c: Context) => (await Q.teamWorkerLoad({}, { appRef: app.id, workerRef: baloo.id }, c)).tasks.map((t: any) => [t.weight, t.reason]);
/** The states with the #6702 marker removed, as a string: what every other caller sees. */
const bare = (states: unknown) => JSON.stringify(states, (k, v) => (k === 'openChildrenUnavailable' ? undefined : v));

describe('#6702 teamWorkerLoad words a failed child read as unavailable', () => {
  it('a failed read: "open-child count unavailable", weight 1, never "no open child"', async () => {
    await bind(baloo);
    await holds(baloo, 'started');
    expect(await reasons({ ...ctx(mia.id), db: refusingChildReads(db) })).toEqual([[1, 'started: open-child count unavailable']]);
    expect(refused).toBeGreaterThan(0);
  });
  it('a failed read leaves a pending task as pending', async () => {
    await bind(baloo);
    await holds(baloo, 'pending');
    expect(await reasons({ ...ctx(mia.id), db: refusingChildReads(db) })).toEqual([[1, 'pending']]);
  });
  it('a real zero still says "no open child"', async () => {
    await bind(baloo);
    await holds(baloo, 'started');
    expect(await reasons(ctx(mia.id))).toEqual([[1, 'started: no open child']]);
  });
  it('a real count still says waiting, and a waiting weight is not hidden by the new wording', async () => {
    await setWeight(25);
    await bind(baloo);
    await waiting(baloo);
    expect(await reasons(ctx(mia.id))).toEqual([[0.25, 'waiting: 1 open child']]);
  });
});

describe('#6702 the other callers read a failed read as before (weight stays 1)', () => {
  const states = (client: typeof db) => loadWorkerWorkStates(client, app.id, at('11:01'), { bySession: true });
  beforeEach(async () => {
    await setWeight(25);
    await setLimit(3);
    await bind(baloo);
    await holds(baloo, 'started');
    await holds(baloo, 'started');
  });

  it('loadWorkerWorkStates (the roster and the lead cadence read it): equal to a healthy read of the same tasks, but the marker', async () => {
    const healthy = await states(db);
    const failed = await states(refusingChildReads(db));
    expect(refused).toBeGreaterThan(0);
    expect(bare(failed)).toBe(bare(healthy));
    expect(failed.find((w) => w.id === baloo.id)).toMatchObject({ openTaskLoadHundredths: 200, openTaskCount: 2 });
    expect(failed.find((w) => w.id === baloo.id)!.openTasks.map((t) => t.openChildrenUnavailable)).toEqual([true, true]);
    expect(healthy.find((w) => w.id === baloo.id)!.openTasks.map((t) => t.openChildrenUnavailable)).toEqual([undefined, undefined]);
  });
  it('only a task whose count was asked for carries the marker: a pending task beside a started one does not', async () => {
    await holds(baloo, 'pending');
    const failed = (await states(refusingChildReads(db))).find((w) => w.id === baloo.id)!;
    expect(refused).toBeGreaterThan(0);
    expect(failed.openTasks.map((t) => [t.status, t.openChildrenUnavailable])).toEqual(
      expect.arrayContaining([['started', true], ['started', true], ['pending', undefined]]));
  });
  it('an Agent whose weight expression reads task.openChildren asks for every open task, so a failed read marks the pending one too', async () => {
    await db.agent.update({ where: { id: agentId }, data: { weightExpression: JSON.stringify({ or: [{ and: [{ '>': [{ var: 'task.openChildren' }, 0] }, 0.5] }, 1] }) } });
    await holds(baloo, 'pending');
    const failed = (await states(refusingChildReads(db))).find((w) => w.id === baloo.id)!;
    expect(refused).toBeGreaterThan(0);
    expect(failed.openTasks.map((t) => t.openChildrenUnavailable)).toEqual([true, true, true]);
    expect(failed.openTaskLoadHundredths).toBe(300);
  });
  it('the lock-time check (stillFreeAs through tryAssign): the same answer on a failed and on a healthy read', async () => {
    await setLimit(2);
    const task = await queued();
    expect(await __matcherTesting.tryAssign(refusingChildReads(db), task, baloo.id, 'claude', at('11:01'), {})).toBe('worker-not-free');
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('worker-not-free');
    await setLimit(3);
    expect(await __matcherTesting.tryAssign(refusingChildReads(db), task, baloo.id, 'claude', at('11:01'), {})).toBe('assigned');
  });
  it('the team roster (the lead cadence reads the same states): the same rows on a failed and on a healthy read', async () => {
    expect(bare(await loadTeamRoster(refusingChildReads(db), app.id, at('11:01')))).toBe(bare(await loadTeamRoster(db, app.id, at('11:01'))));
  });
  it('the match preview: the same items on a failed and on a healthy read', async () => {
    const subject = { appId: app.id, requirements: { role: 'reviewer' }, closeSessionWhenDone: false };
    const ask = (client: typeof db) => previewMatches(client, app.id, [{ subject, named: false, namedWorkerId: null }], false, at('11:01'));
    expect(JSON.stringify(await ask(refusingChildReads(db)))).toBe(JSON.stringify(await ask(db)));
  });
});
