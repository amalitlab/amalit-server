/**
 * #7987 (account usage S2) — Query.accountUseByWorker: a use of an account is attributed to the worker whose session made
 * it and to the task that worker held, per the DRAFT rule proposed as cor:agt:140:06 (Vera's
 * hrn:node:hadronmemory.com:hadron-dev-team-shared:spec-drafts:agt:account-use-attribution, Proposed, unminted). The account
 * is the label the session recorded at its start (Holger, QWL answer A). Read gate: cor:agt:140:03, `withReadableApp`.
 *
 * Pins: the three acceptance cases of the issue (S1; S2/S3 unattributed, never dropped; S5 the gate), and the draft's S4, S6
 * and S7, the [start, finish) task bounds, a cancelled task's end, two accounts of one worker, the cross-App fences (another
 * App's worker ref, an event this App stamped from another App's session), the window and page refusals, and paging.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const server = new ApolloServer<Context>({ typeDefs, resolvers });
beforeAll(() => server.start());
afterAll(async () => { await server.stop(); await cleanDb(db); });

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ctx = (userId?: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

let org: { id: string; urn: string };
let app: { id: string; urn: string };
let appB: { id: string; urn: string };
let member: string;
let outsider: string;
let agentId: string;
let ada: string;
let bea: string;
let cid: string;
let t0: Date;

async function seed() {
  const n = Math.floor(Math.random() * 1_000_000_000);
  org = await db.organization.create({ data: { id: generateId(), name: 'AW', urn: `aw-${n}.example` }, select: { id: true, urn: true } });
  member = (await db.user.create({ data: { id: generateId(), githubId: 710_000 + n, githubUsername: `aw-m-${n}`, roles: ['READER'] } })).id;
  outsider = (await db.user.create({ data: { id: generateId(), githubId: 810_000 + n, githubUsername: `aw-o-${n}`, roles: ['READER'] } })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } })).id;
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  appB = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true, urn: true } });
  for (const a of [app, appB]) await db.appAgent.create({ data: { appId: a.id, agentId } });
  await db.appMember.create({ data: { appId: app.id, userId: member, role: 'member' } });
  const w = (appId: string, name: string) => db.worker.create({
    data: { id: generateId(), appId, agentId, name, slug: name.toLowerCase(), signature: '', trailer: '' }, select: { id: true },
  }).then((r) => r.id);
  ada = await w(app.id, 'Ada');
  bea = await w(app.id, 'Bea');
  cid = await w(appB.id, 'Cid');
  t0 = new Date(Date.now() - 10 * DAY);
}
beforeEach(async () => { await cleanDb(db); await seed(); });

const at = (minutes: number) => new Date(t0.getTime() + minutes * MIN);

async function session(o: { workerId?: string | null; appId?: string; label?: string | null; startedMin?: number; deleted?: boolean }) {
  const id = generateId();
  await db.session.create({
    data: {
      id, appId: o.appId ?? app.id, workerId: o.workerId ?? null, userId: member, accountLabel: o.label ?? null,
      startedAt: at(o.startedMin ?? 0), deletedAt: o.deleted ? new Date() : null,
    } as any,
  });
  return id;
}

async function use(o: { sessionId?: string | null; appId?: string | null; min: number; tokensIn?: number; tokensOut?: number }) {
  await db.usageEvent.create({
    data: {
      id: generateId(), type: 'read', sessionId: o.sessionId ?? null, appId: o.appId === undefined ? null : o.appId,
      createdAt: at(o.min), tokensIn: o.tokensIn ?? null, tokensOut: o.tokensOut ?? null,
    },
  });
}

/** A history event of a task, at minute `min` (the read replays these: draft "the task that worker held when"). */
async function ev(taskId: string, type: string, min: number, payload: Record<string, unknown> = {}, appId = app.id) {
  await db.agentTeamEvent.create({ data: { appId, taskId, type, payload: payload as any, createdAt: at(min) } });
}

/**
 * A task with the history its row implies: assigned to the worker and started at startedMin, then finished or cancelled.
 * `history: false` writes the row alone (a task whose history cannot prove it).
 */
async function task(o: { workerId: string; startedMin: number; finishedMin?: number; cancelledMin?: number; appId?: string; title?: string; history?: false }) {
  const appId = o.appId ?? app.id;
  const row = await db.agentTask.create({
    data: {
      id: generateId(), appId, title: o.title ?? 'T', ownerUserId: member, assigneeWorkerId: o.workerId,
      status: o.finishedMin != null ? 'finished' : o.cancelledMin != null ? 'cancelled' : 'started',
      assignedAt: at(o.startedMin), startedAt: at(o.startedMin),
      resultOutcome: o.finishedMin != null ? 'succeeded' : null,
      finishedAt: o.finishedMin != null ? at(o.finishedMin) : null,
      cancelledAt: o.cancelledMin != null ? at(o.cancelledMin) : null,
    },
    select: { id: true, handle: true },
  });
  if (o.history !== false) {
    await ev(row.id, 'task.assigned', o.startedMin, { assignee: { workerId: o.workerId } }, appId);
    await ev(row.id, 'task.started', o.startedMin, {}, appId);
    if (o.finishedMin != null) await ev(row.id, 'task.finished', o.finishedMin, { outcome: 'succeeded' }, appId);
    if (o.cancelledMin != null) await ev(row.id, 'task.cancelled', o.cancelledMin, { fromStatus: 'started', openChildCount: 0 }, appId);
  }
  return row;
}

/** A task row in any state, with exactly the history given (the caller writes it with ev). */
async function bareTask(data: Record<string, unknown>) {
  return db.agentTask.create({ data: { id: generateId(), appId: app.id, title: 'T', ownerUserId: member, ...data } as any, select: { id: true } });
}

const QUERY = `query Q($appRef: ID!, $from: DateTime!, $to: DateTime!, $account: String, $workerRef: ID, $first: Int, $after: String) {
  accountUseByWorker(appRef: $appRef, from: $from, to: $to, account: $account, workerRef: $workerRef, first: $first, after: $after) {
    rows { account worker { id name } task { id title } events taskAmbiguousEvents tokensIn tokensOut }
    nextCursor
    since
  }
}`;

type Vars = { appRef?: string; from?: Date; to?: Date; account?: string; workerRef?: string; first?: number; after?: string };
async function read(who: string | undefined, v: Vars = {}) {
  const res = await server.executeOperation({
    query: QUERY,
    variables: {
      appRef: v.appRef ?? app.id, from: (v.from ?? t0).toISOString(), to: (v.to ?? new Date(t0.getTime() + 5 * DAY)).toISOString(),
      account: v.account, workerRef: v.workerRef, first: v.first, after: v.after,
    },
  }, { contextValue: ctx(who) });
  if (res.body.kind !== 'single') throw new Error('expected a single result');
  const { data, errors } = res.body.singleResult as { data?: any; errors?: any[] };
  if (errors?.length) return { error: { message: errors[0].message, code: errors[0].extensions?.code } };
  return data.accountUseByWorker as { rows: any[]; nextCursor: string | null; since: string | null };
}
const rowsOf = async (v: Vars = {}) => {
  const r = await read(member, v);
  if ('error' in r) throw new Error(`refused: ${JSON.stringify(r.error)}`);
  return r.rows.map((x: any) => ({
    account: x.account, worker: x.worker?.name ?? null, task: x.task?.id ?? null, events: x.events, ambiguous: x.taskAmbiguousEvents,
  }));
};

describe('the acceptance cases', () => {
  it('S1: one session holding one task: the use is reported under that worker, task and account', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    const t = await task({ workerId: ada, startedMin: 10 });
    await use({ sessionId: s, min: 20, tokensIn: 5, tokensOut: 7 });
    await use({ sessionId: s, min: 30 });
    const r = await read(member);
    expect(r).toMatchObject({ rows: [{ account: 'team-a', worker: { id: ada, name: 'Ada' }, task: { id: t.id, title: 'T' }, events: 2, taskAmbiguousEvents: 0, tokensIn: '5', tokensOut: '7' }] });
  });

  it('S2: a session with no started task: reported under the worker with no task', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    await use({ sessionId: s, min: 20 });
    expect(await rowsOf()).toEqual([{ account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 }]);
  });

  it('S3: a session deleted after the use is reported unattributed on its account, never dropped, never another worker\'s', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    const other = await session({ workerId: bea, label: 'team-a' });
    await task({ workerId: ada, startedMin: 0 });
    await use({ sessionId: s, min: 20 });
    await use({ sessionId: other, min: 25 });
    await db.session.update({ where: { id: s }, data: { deletedAt: new Date() } });
    expect(await rowsOf()).toEqual([
      { account: 'team-a', worker: 'Bea', task: null, events: 1, ambiguous: 0 },
      { account: 'team-a', worker: null, task: null, events: 1, ambiguous: 0 },
    ]);
  });

  it('S3: a session deleted after the use (ordinary deletion, soft) is reported unattributed, never dropped, never to another worker', async () => {
    // Only erasure and the miscast-worker delete remove a session for good; that use is the draft's S8 (pinned below).
    const s = await session({ workerId: ada, label: 'team-a' });
    const t = await task({ workerId: ada, startedMin: 0 });
    await use({ sessionId: s, appId: app.id, min: 20 });
    await use({ sessionId: s, min: 21 });
    await db.session.update({ where: { id: s }, data: { deletedAt: new Date() } });
    const rows = await rowsOf();
    expect(rows).toEqual([{ account: 'team-a', worker: null, task: null, events: 2, ambiguous: 0 }]);
    expect(JSON.stringify(rows)).not.toContain(t.id);
  });

  it('S8: a session removed for good takes its use from every App, stamped or not; ordinary (soft) deletion keeps it', async () => {
    // Erasure and the miscast-worker delete are the only hard deletes of a session (draft S8, "what an erasure takes with it").
    const gone = await session({ workerId: ada, label: 'team-a' });
    const soft = await session({ workerId: bea, label: 'team-a' });
    await use({ sessionId: gone, min: 20 }); // a worker's own request: no App on the event
    await use({ sessionId: gone, appId: app.id, min: 21 }); // stamped with the App: gone as well
    await use({ sessionId: soft, min: 22 });
    await db.session.delete({ where: { id: gone } });
    await db.session.update({ where: { id: soft }, data: { deletedAt: new Date() } });
    expect(await rowsOf()).toEqual([{ account: 'team-a', worker: null, task: null, events: 1, ambiguous: 0 }]);
  });

  it('a session with no worker is unattributed under its account', async () => {
    const s = await session({ workerId: null, label: 'team-a' });
    await use({ sessionId: s, min: 20 });
    expect(await rowsOf()).toEqual([{ account: 'team-a', worker: null, task: null, events: 1, ambiguous: 0 }]);
  });

  it('a session that recorded no label is reported under no account (null), with its worker and task', async () => {
    const s = await session({ workerId: ada, label: null });
    const t = await task({ workerId: ada, startedMin: 0 });
    await use({ sessionId: s, min: 20 });
    expect(await rowsOf()).toEqual([{ account: null, worker: 'Ada', task: t.id, events: 1, ambiguous: 0 }]);
  });

  it('S5: a caller who may not read the team\'s usage reads none of it: APP_NOT_FOUND, also for a malformed argument', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    await use({ sessionId: s, min: 20 });
    const missing = await read(outsider, { appRef: generateId() });
    const refused = await read(outsider);
    const malformed = await read(outsider, { first: 0, from: new Date(t0.getTime() + DAY), to: t0 });
    expect(refused).toEqual({ error: { message: expect.any(String), code: 'APP_NOT_FOUND' } });
    expect(malformed).toEqual(refused);
    expect((missing as any).error.code).toBe('APP_NOT_FOUND');
    expect(await read(undefined)).toMatchObject({ error: { code: 'APP_NOT_FOUND' } });
  });
});

describe('the task part of the rule', () => {
  it('S4: a task another worker started after the use does not receive it', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    await use({ sessionId: s, min: 20 });
    await task({ workerId: bea, startedMin: 30 });
    expect(await rowsOf()).toEqual([{ account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 }]);
  });

  it('S6: two started tasks at the use: reported under the worker with no task and counted as several, neither task gets it', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    const one = await task({ workerId: ada, startedMin: 0, finishedMin: 100 });
    await task({ workerId: ada, startedMin: 10 });
    await use({ sessionId: s, min: 5 });
    await use({ sessionId: s, min: 20 });
    await use({ sessionId: s, min: 21 });
    expect(await rowsOf()).toEqual([
      { account: 'team-a', worker: 'Ada', task: null, events: 2, ambiguous: 2 },
      { account: 'team-a', worker: 'Ada', task: one.id, events: 1, ambiguous: 0 },
    ].sort((a, b) => String(a.task ?? '').localeCompare(String(b.task ?? ''))));
  });

  it('a use at exactly startedAt counts to the task; one at exactly finishedAt does not', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    const t = await task({ workerId: ada, startedMin: 10, finishedMin: 20 });
    await use({ sessionId: s, min: 10 });
    await use({ sessionId: s, min: 20 });
    expect(await rowsOf()).toEqual([
      { account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 },
      { account: 'team-a', worker: 'Ada', task: t.id, events: 1, ambiguous: 0 },
    ]);
  });

  it('S9: a reassigned started task is the new holder\'s only from its reassignment; the earlier holder\'s use reads with no task', async () => {
    // A reassignment keeps the task started and its startedAt (Ada started it at 0) and stamps assignedAt (Bea at 20).
    const a = await session({ workerId: ada, label: 'team-a' });
    const b = await session({ workerId: bea, label: 'team-a' });
    const t = await bareTask({ assigneeWorkerId: bea, status: 'started', assignedAt: at(20), startedAt: at(0) });
    await ev(t.id, 'task.assigned', 0, { assignee: { workerId: ada } });
    await ev(t.id, 'task.started', 0);
    await ev(t.id, 'task.reassigned', 20, { from: { workerId: ada }, to: { workerId: bea } });
    await use({ sessionId: a, min: 10 }); // Ada held it; the row no longer says so: no task (the draft's limit), never Bea's
    await use({ sessionId: b, min: 15 }); // Bea did not hold it yet
    await use({ sessionId: b, min: 25 }); // Bea holds it
    expect(await rowsOf()).toEqual([
      { account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 },
      { account: 'team-a', worker: 'Bea', task: null, events: 1, ambiguous: 0 },
      { account: 'team-a', worker: 'Bea', task: t.id, events: 1, ambiguous: 0 },
    ]);
  });

  it('the guard: a task the worker held then and handed back since keeps the use from the task it still holds', async () => {
    // Bridget's case (#201437): the rows show only `other` at 15, but Ada also held `back` then: several, so no task.
    const s = await session({ workerId: ada, label: 'team-a' });
    const back = await bareTask({ status: 'pending' });
    await ev(back.id, 'task.assigned', 0, { assignee: { workerId: ada } });
    await ev(back.id, 'task.started', 0);
    await ev(back.id, 'task.handed-back', 20, { code: 'WRONG_ROLE' });
    const other = await task({ workerId: ada, startedMin: 10 });
    await use({ sessionId: s, min: 5 }); // only `back` held, which the rows no longer show: no task
    await use({ sessionId: s, min: 15 }); // both held: several
    await use({ sessionId: s, min: 25 }); // only `other` held
    expect(await rowsOf()).toEqual([
      { account: 'team-a', worker: 'Ada', task: null, events: 2, ambiguous: 1 },
      { account: 'team-a', worker: 'Ada', task: other.id, events: 1, ambiguous: 0 },
    ]);
  });

  it('the guard: a task moved to another worker since keeps the use from the task its earlier holder still holds', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    const moved = await bareTask({ assigneeWorkerId: bea, status: 'started', assignedAt: at(20), startedAt: at(0) });
    await ev(moved.id, 'task.assigned', 0, { assignee: { workerId: ada } });
    await ev(moved.id, 'task.started', 0);
    await ev(moved.id, 'task.reassigned', 20, { from: { workerId: ada }, to: { workerId: bea } });
    const kept = await task({ workerId: ada, startedMin: 10 });
    await use({ sessionId: s, min: 15 });
    await use({ sessionId: s, min: 25 });
    expect(await rowsOf()).toEqual([
      { account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 1 },
      { account: 'team-a', worker: 'Ada', task: kept.id, events: 1, ambiguous: 0 },
    ]);
  });

  it('a task handed back and started again counts from its new start only', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    const t = await bareTask({ assigneeWorkerId: ada, status: 'started', assignedAt: at(20), startedAt: at(30) });
    await ev(t.id, 'task.assigned', 0, { assignee: { workerId: ada } });
    await ev(t.id, 'task.started', 0);
    await ev(t.id, 'task.handed-back', 10, { code: 'WRONG_ROLE' });
    await ev(t.id, 'task.assigned', 20, { assignee: { workerId: ada } });
    await ev(t.id, 'task.started', 30);
    await use({ sessionId: s, min: 5 });
    await use({ sessionId: s, min: 15 });
    await use({ sessionId: s, min: 35 });
    expect(await rowsOf()).toEqual([
      { account: 'team-a', worker: 'Ada', task: null, events: 2, ambiguous: 0 },
      { account: 'team-a', worker: 'Ada', task: t.id, events: 1, ambiguous: 0 },
    ]);
  });

  it('the guard: a task whose history cannot prove who held it when still keeps the use from another task', async () => {
    // The history says Ada started `unproven`, the row says it is back in the queue: they disagree, so the history proves
    // nothing, and Ada may have held it at any time since its start.
    const s = await session({ workerId: ada, label: 'team-a' });
    const unproven = await bareTask({ status: 'pending' });
    await ev(unproven.id, 'task.assigned', 0, { assignee: { workerId: ada } });
    await ev(unproven.id, 'task.started', 0);
    await task({ workerId: ada, startedMin: 10 });
    await use({ sessionId: s, min: 15 });
    expect(await rowsOf()).toEqual([{ account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 }]);
  });

  it('the guard: a history that contradicts itself (moved away from someone who did not hold it) proves nothing', async () => {
    // Read at face value Ada's hold on `odd` ended at 20; but the move names Cid as its holder, so the history proves no
    // interval, and Ada may still have held `odd` when she used `kept`.
    const s = await session({ workerId: ada, label: 'team-a' });
    const odd = await bareTask({ assigneeWorkerId: bea, status: 'started', assignedAt: at(20), startedAt: at(0) });
    await ev(odd.id, 'task.assigned', 0, { assignee: { workerId: ada } });
    await ev(odd.id, 'task.started', 0);
    await ev(odd.id, 'task.reassigned', 20, { from: { workerId: cid }, to: { workerId: bea } });
    await task({ workerId: ada, startedMin: 25 });
    await use({ sessionId: s, min: 30 });
    expect(await rowsOf()).toEqual([{ account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 }]);
  });

  it('a cancelled task ends at its cancellation', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    const t = await task({ workerId: ada, startedMin: 10, cancelledMin: 20 });
    await use({ sessionId: s, min: 15 });
    await use({ sessionId: s, min: 25 });
    expect(await rowsOf()).toEqual([
      { account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 },
      { account: 'team-a', worker: 'Ada', task: t.id, events: 1, ambiguous: 0 },
    ]);
  });

  it('a task of another App never receives a use', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    await task({ workerId: ada, startedMin: 0, appId: appB.id });
    await use({ sessionId: s, min: 20 });
    expect(await rowsOf()).toEqual([{ account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 }]);
  });

  it('a task of another App held at the same time neither receives the use nor makes it ambiguous', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    const ours = await task({ workerId: ada, startedMin: 0 });
    await task({ workerId: ada, startedMin: 0, appId: appB.id });
    await use({ sessionId: s, min: 20 });
    expect(await rowsOf()).toEqual([{ account: 'team-a', worker: 'Ada', task: ours.id, events: 1, ambiguous: 0 }]);
  });
});

describe('accounts', () => {
  it('two sessions of one worker on two accounts split by account', async () => {
    const x = await session({ workerId: ada, label: 'team-a' });
    const y = await session({ workerId: ada, label: 'team-b', startedMin: 100 });
    await use({ sessionId: x, min: 20 });
    await use({ sessionId: y, min: 120 });
    await use({ sessionId: y, min: 130 });
    expect(await rowsOf()).toEqual([
      { account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 },
      { account: 'team-b', worker: 'Ada', task: null, events: 2, ambiguous: 0 },
    ]);
    expect(await rowsOf({ account: 'team-b' })).toEqual([{ account: 'team-b', worker: 'Ada', task: null, events: 2, ambiguous: 0 }]);
  });

  it('S7: the use stays under the account the session recorded at its start', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    await use({ sessionId: s, min: 20 });
    expect(await rowsOf()).toEqual([{ account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 }]);
  });

  it('since is the start of the App\'s earliest session that recorded a label', async () => {
    expect((await read(member) as any).since).toBeNull();
    await session({ workerId: ada, label: null, startedMin: 1 });
    await session({ workerId: ada, label: 'team-a', startedMin: 50 });
    await session({ workerId: bea, label: 'team-b', startedMin: 70 });
    await session({ workerId: cid, appId: appB.id, label: 'team-c', startedMin: 2 });
    expect((await read(member) as any).since).toBe(at(50).toISOString());
  });
});

describe('the App fence', () => {
  it('another App\'s sessions are never read, and an event this App stamped from another App\'s session names neither worker nor account', async () => {
    const theirs = await session({ workerId: cid, appId: appB.id, label: 'team-c' });
    await use({ sessionId: theirs, min: 20 });
    await use({ sessionId: theirs, appId: app.id, min: 21 });
    expect(await rowsOf()).toEqual([{ account: null, worker: null, task: null, events: 1, ambiguous: 0 }]);
  });

  it('an event another App stamped, with no session or one of that App, is never counted here', async () => {
    const theirs = await session({ workerId: cid, appId: appB.id, label: 'team-b' });
    await use({ sessionId: null, appId: appB.id, min: 10 });
    await use({ sessionId: theirs, appId: appB.id, min: 11 });
    const ours = await session({ workerId: ada, label: 'team-a' });
    await use({ sessionId: ours, min: 12 });
    expect(await rowsOf()).toEqual([{ account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 }]);
  });

  it('an event this App stamped that never had a session is outside the rule and not reported', async () => {
    await use({ sessionId: null, appId: app.id, min: 10 });
    const ours = await session({ workerId: ada, label: 'team-a' });
    await use({ sessionId: ours, min: 12 });
    expect(await rowsOf()).toEqual([{ account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 }]);
  });

  it('an event both stamped with the App and made in its session counts once, under the session', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    await use({ sessionId: s, appId: app.id, min: 20 });
    expect(await rowsOf()).toEqual([{ account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 }]);
  });

  it('a session of this App bound to another App\'s worker names no worker, in the row or in a cursor', async () => {
    // A start refuses this (the worker must be the session's App's), but no constraint holds it, so the read does too.
    const s = await session({ workerId: cid, label: 'team-a' });
    const own = await session({ workerId: ada, label: 'team-a' });
    await use({ sessionId: s, min: 10 });
    await use({ sessionId: own, min: 10 });
    expect(await rowsOf()).toEqual([
      { account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 },
      { account: 'team-a', worker: null, task: null, events: 1, ambiguous: 0 },
    ]);
    const page = await read(member, { first: 1 }) as { nextCursor: string };
    expect(Buffer.from(page.nextCursor, 'base64url').toString('utf8')).not.toContain(cid);
    expect(JSON.stringify(await read(member, {}))).not.toContain(cid);
  });

  it('a worker ref of another App answers like a worker that does not exist', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    await use({ sessionId: s, min: 20 });
    const theirs = await read(member, { workerRef: cid });
    const unknown = await read(member, { workerRef: generateId() });
    expect(theirs).toEqual({ error: { message: expect.any(String), code: 'BAD_USER_INPUT' } });
    expect(theirs).toEqual(unknown);
    expect(await rowsOf({ workerRef: ada })).toEqual([{ account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 }]);
    expect(await rowsOf({ workerRef: bea })).toEqual([]);
  });

  it('a worker ref by URN resolves within the App', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    await use({ sessionId: s, min: 20 });
    const [root, slug] = app.urn.split(':');
    const workerUrn = `hrn:worker:${root}:${slug}:ada`;
    expect(await rowsOf({ workerRef: workerUrn })).toEqual([{ account: 'team-a', worker: 'Ada', task: null, events: 1, ambiguous: 0 }]);
  });
});

describe('window and page', () => {
  it('reads only the window [from, to)', async () => {
    const s = await session({ workerId: ada, label: 'team-a' });
    await use({ sessionId: s, min: 10, tokensIn: 1 });
    await use({ sessionId: s, min: 20, tokensIn: 2 });
    await use({ sessionId: s, min: 30, tokensIn: 4 });
    expect(await rowsOf({ from: at(10), to: at(30) })).toEqual([{ account: 'team-a', worker: 'Ada', task: null, events: 2, ambiguous: 0 }]);
    // [from, to): the use at from counts, the one at to does not (1 + 2, never 2 + 4).
    expect((await read(member, { from: at(10), to: at(30) }) as any).rows[0].tokensIn).toBe('3');
  });

  it('refuses a window over 31 days, an empty or reversed one, and a page size outside 1-200', async () => {
    const over = await read(member, { from: t0, to: new Date(t0.getTime() + 31 * DAY + 1) });
    expect(over).toMatchObject({ error: { code: 'BAD_USER_INPUT' } });
    expect(await read(member, { from: t0, to: new Date(t0.getTime() + 31 * DAY) })).not.toHaveProperty('error');
    expect(await read(member, { from: t0, to: t0 })).toMatchObject({ error: { code: 'BAD_USER_INPUT' } });
    expect(await read(member, { from: at(10), to: t0 })).toMatchObject({ error: { code: 'BAD_USER_INPUT' } });
    expect(await read(member, { first: 0 })).toMatchObject({ error: { code: 'BAD_USER_INPUT' } });
    expect(await read(member, { first: 201 })).toMatchObject({ error: { code: 'BAD_USER_INPUT' } });
    expect(await read(member, { first: 200 })).not.toHaveProperty('error');
    expect(await read(member, { after: 'not-a-cursor' })).toMatchObject({ error: { code: 'BAD_USER_INPUT' } });
  });

  it('pages by a cursor: every row once, in order', async () => {
    const a = await session({ workerId: ada, label: 'team-a' });
    const b = await session({ workerId: bea, label: 'team-a' });
    const c = await session({ workerId: ada, label: 'team-b' });
    for (const s of [a, b, c]) await use({ sessionId: s, min: 20 });
    const all = await rowsOf();
    expect(all).toHaveLength(3);
    const seen: any[] = [];
    let after: string | undefined;
    for (let i = 0; i < 4; i++) {
      const page = await read(member, { first: 1, after }) as any;
      seen.push(...page.rows.map((x: any) => ({ account: x.account, worker: x.worker?.name ?? null })));
      if (!page.nextCursor) break;
      after = page.nextCursor;
    }
    expect(seen).toEqual(all.map((x) => ({ account: x.account, worker: x.worker })));
  });
});
