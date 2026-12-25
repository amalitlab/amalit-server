/**
 * #6313 (Refs #3781; ruling QGC A, Holger 2026-12-13): `teamMetrics` gains the manager's view of a project, three
 * server-computed fields (hrn:node:hadronmemory.com:specs:cor:agt:150):
 *  1. `blockers` on each started project: one entry per (blocked member task, open blocker) pair, newest blocker first;
 *  2. `projectsNotStarted`: PENDING projects with at least one open, assigned member task;
 *  3. `lastActivityAt` on each started project: the latest counted task or assignment event of a member task.
 * Membership is the nearest marked ancestor, the project itself excluded. All three ride the task-report gate: null,
 * never empty, for a reader who may see the roster but not the App's tasks.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import * as taskModule from '../../../../proj/api/graphql/schema/resolvers.agentTask.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { METRICS_GROUP_CAP, METRICS_IDS_CAP } from '../../../lib/agentTasks/teamMetrics.js';

const M = resolvers.Mutation as any;
const server = new ApolloServer<Context>({ typeDefs, resolvers });
beforeAll(() => server.start());
afterAll(() => server.stop());

const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const ctx = (userId?: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

let appId: string, agentId: string, memberId: string;
const w: Record<string, string> = {};

const REF = 'id handle name assignee { kind id name }';
const QUERY = `query($app: ID!) { teamMetrics(appRef: $app) {
  projects { truncated items { project { handle taskId title }
    blockers { total truncated entries { blocked { ${REF} } blocker { ${REF} } } }
    lastActivityAt } }
  projectsNotStarted { total truncated items { project { handle taskId title } createdAt ageSeconds } }
} }`;
async function run(userId: string | null = memberId) {
  const r = await server.executeOperation({ query: QUERY, variables: { app: appId } }, { contextValue: ctx(userId ?? undefined) });
  if (r.body.kind !== 'single') throw new Error('Expected single GraphQL result');
  return r.body.singleResult;
}
async function ok() {
  const r = await run();
  expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  return (r.data as any).teamMetrics;
}
const rowOf = (d: any, id: string) => d.projects.items.find((i: any) => i.project.taskId === id);

async function worker(name: string) {
  const id = generateId();
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id, appId, agentId, name, slug: name.toLowerCase(), role: 'engineer', heldByUserId: memberId } });
  return id;
}
type TaskOpts = { status?: string; parent?: string | null; assignee?: string | null; title?: string; isProject?: boolean; createdAt?: Date };
async function task(o: TaskOpts = {}) {
  const status = o.status ?? 'pending';
  return db.agentTask.create({ data: {
    appId, title: o.title ?? 'Synthetic', ownerWorkerId: w.ada, parentTaskId: o.parent ?? null, status, isProject: o.isProject ?? false,
    ...(o.createdAt ? { createdAt: o.createdAt } : {}),
    ...(o.assignee ? { assigneeWorkerId: o.assignee, assignedAt: ago(48 * HOUR) } : {}),
    ...(status === 'started' || status === 'finished' ? { startedAt: ago(2 * HOUR) } : {}),
    ...(status === 'finished' ? { finishedAt: ago(HOUR), resultOutcome: 'succeeded' } : {}),
    ...(status === 'cancelled' ? { cancelledAt: ago(HOUR) } : {}),
  } });
}
const project = (title: string, status = 'started', createdAt?: Date) => task({ title, status, isProject: true, assignee: status === 'pending' ? null : w.ada, createdAt });
const block = (taskId: string, blockerTaskId: string, createdAt?: Date) => db.agentTaskBlocker.create({ data: { taskId, blockerTaskId, ...(createdAt ? { createdAt } : {}) } });
const event = (taskId: string, type: string, createdAt: Date, extra: Record<string, unknown> = {}) =>
  db.agentTeamEvent.create({ data: { appId, taskId, type, createdAt, ...extra } });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Metrics', urn: `metrics-${generateId()}.test` } });
  const admin = await db.user.create({ data: { handle: `ma-${generateId()}` } });
  memberId = (await db.user.create({ data: { handle: `mm-${generateId()}` } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Metrics Agent' }, ctx(admin.id))).id;
  appId = (await db.app.create({ data: { organizationId: org.id, name: 'Metrics', urn: `metrics-${generateId()}.test:team` } })).id;
  await db.appMember.create({ data: { appId, userId: memberId, role: 'member' } });
  w.ada = await worker('Ada');
  w.dev1 = await worker('Dev1');
  w.dev2 = await worker('Dev2');
});

describe('#6313 blockers per project', () => {
  it('a task with two open blockers gives two entries (newest blocker first) and total 2, named, with both assignees', async () => {
    const p = await project('Proj');
    const blocked = await task({ parent: p.id, assignee: w.dev1, title: 'Blocked one' });
    const b1 = await task({ parent: p.id, assignee: w.dev2, title: 'Older blocker' });
    const b2 = await task({ parent: p.id, assignee: w.dev1, title: 'Newer blocker' });
    await block(blocked.id, b1.id, ago(3 * HOUR));
    await block(blocked.id, b2.id, ago(HOUR));
    const row = rowOf(await ok(), p.id);
    expect(row.blockers.total).toBe(2);
    expect(row.blockers.truncated).toBe(false);
    expect(row.blockers.entries.map((e: any) => e.blocker.id)).toEqual([b2.id, b1.id]);
    const first = row.blockers.entries[0];
    expect(first.blocked).toMatchObject({ id: blocked.id, handle: blocked.handle, name: 'Blocked one', assignee: { kind: 'WORKER', id: w.dev1, name: 'Dev1' } });
    expect(first.blocker).toMatchObject({ id: b2.id, handle: b2.handle, name: 'Newer blocker', assignee: { id: w.dev1 } });
  });

  it('a finished blocker no longer counts, and unblocking removes the entry', async () => {
    const p = await project('Proj');
    const blocked = await task({ parent: p.id });
    const done = await task({ parent: p.id, status: 'finished', assignee: w.dev1 });
    const open = await task({ parent: p.id });
    await block(blocked.id, done.id);
    await block(blocked.id, open.id);
    expect(rowOf(await ok(), p.id).blockers.total).toBe(1);
    await db.agentTaskBlocker.deleteMany({ where: { taskId: blocked.id } });
    const row = rowOf(await ok(), p.id);
    expect(row.blockers).toEqual({ total: 0, truncated: false, entries: [] });
  });

  it('a project with no blocked task has an empty list, not null', async () => {
    const p = await project('Proj');
    await task({ parent: p.id });
    expect(rowOf(await ok(), p.id).blockers).toEqual({ total: 0, truncated: false, entries: [] });
  });

  it('counts a task under its nearest marked ancestor only, never the project itself, never another App', async () => {
    const outer = await project('Outer');
    const inner = await task({ parent: outer.id, status: 'started', isProject: true, assignee: w.ada, title: 'Inner' });
    const deep = await task({ parent: inner.id });
    const other = await task({ parent: inner.id });
    await block(deep.id, other.id);
    const d = await ok();
    expect(rowOf(d, outer.id).blockers.total).toBe(0);
    expect(rowOf(d, inner.id).blockers.total).toBe(1);
  });

  it('a cancelled blocker and a blocker under another project are not counted', async () => {
    const p = await project('Proj');
    const q = await project('Other');
    const t = await task({ parent: p.id });
    const cancelled = await task({ parent: p.id, status: 'cancelled' });
    const foreign = await task({ parent: q.id });
    await block(t.id, cancelled.id);
    await block(foreign.id, t.id); // blocked task belongs to the other project
    const d = await ok();
    expect(rowOf(d, p.id).blockers.total).toBe(0);
    expect(rowOf(d, q.id).blockers.total).toBe(1);
    expect(rowOf(d, q.id).blockers.entries[0].blocked.id).toBe(foreign.id);
  });

  it('cuts at METRICS_IDS_CAP pairs with the exact total and truncated true', async () => {
    const p = await project('Proj');
    const blocked = await task({ parent: p.id });
    const blockers = [];
    for (let i = 0; i < METRICS_IDS_CAP + 3; i++) blockers.push(await task({ parent: p.id }));
    await db.agentTaskBlocker.createMany({ data: blockers.map((b, i) => ({ taskId: blocked.id, blockerTaskId: b.id, createdAt: ago((i + 1) * 1000) })) });
    const row = rowOf(await ok(), p.id);
    expect(row.blockers.total).toBe(METRICS_IDS_CAP + 3);
    expect(row.blockers.entries).toHaveLength(METRICS_IDS_CAP);
    expect(row.blockers.truncated).toBe(true);
    expect(row.blockers.entries[0].blocker.id).toBe(blockers[0].id);
  }, 60_000);
});

describe('#6313 projects not started', () => {
  it('lists a pending project with an open assigned member, with its age from createdAt', async () => {
    const created = ago(5 * HOUR);
    const p = await project('Waiting', 'pending', created);
    await task({ parent: p.id, assignee: w.dev1, status: 'pending' });
    const d = await ok();
    expect(d.projectsNotStarted.total).toBe(1);
    expect(d.projectsNotStarted.truncated).toBe(false);
    const item = d.projectsNotStarted.items[0];
    expect(item.project).toMatchObject({ taskId: p.id, handle: p.handle, title: 'Waiting' });
    expect(new Date(item.createdAt).getTime()).toBe(created.getTime());
    expect(item.ageSeconds).toBeGreaterThanOrEqual(5 * 3600);
    expect(item.ageSeconds).toBeLessThan(5 * 3600 + 120);
  });

  it('a finished or cancelled assigned member does not count; an unassigned one does not; a started one does count; an (unassignable) backlog one does not', async () => {
    const onlyDone = await project('Only done', 'pending');
    await task({ parent: onlyDone.id, status: 'finished', assignee: w.dev1 });
    await task({ parent: onlyDone.id, status: 'cancelled', assignee: w.dev1 });
    const unassigned = await project('Unassigned', 'pending');
    await task({ parent: unassigned.id, status: 'pending' });
    const none = await project('No members', 'pending');
    const withStarted = await project('With started', 'pending');
    await task({ parent: withStarted.id, status: 'started', assignee: w.dev1 });
    const withBacklog = await project('With backlog', 'pending');
    await task({ parent: withBacklog.id, status: 'backlog' }); // the shape check forbids an assigned backlog task, so it never counts
    const handles = (await ok()).projectsNotStarted.items.map((i: any) => i.project.taskId);
    expect(handles).toEqual([withStarted.id]);
    expect(handles).not.toContain(withBacklog.id);
    expect(handles).not.toContain(none.id);
  });

  it('starting a project removes it, and a started project is never listed; membership is the nearest marked ancestor', async () => {
    const outer = await project('Outer', 'pending');
    const inner = await task({ parent: outer.id, status: 'pending', isProject: true });
    await task({ parent: inner.id, status: 'pending', assignee: w.dev1 });
    // the only assigned task sits under the inner project: it makes the inner project listed, not the outer one
    let ids = (await ok()).projectsNotStarted.items.map((i: any) => i.project.taskId);
    expect(ids).toEqual([inner.id]);
    await db.agentTask.update({ where: { id: inner.id }, data: { status: 'started', startedAt: new Date(), assigneeWorkerId: w.ada, assignedAt: new Date() } });
    ids = (await ok()).projectsNotStarted.items.map((i: any) => i.project.taskId);
    // the started inner project is itself an open, assigned member of the outer one (its nearest marked ancestor): the outer is now listed
    expect(ids).toEqual([outer.id]);
  });

  it('is ordered by creation then id, with total and truncated beside the list', async () => {
    const older = await project('Older', 'pending', ago(3 * HOUR));
    const newer = await project('Newer', 'pending', ago(HOUR));
    for (const p of [newer, older]) await task({ parent: p.id, assignee: w.dev1 });
    const d = await ok();
    expect(d.projectsNotStarted.items.map((i: any) => i.project.taskId)).toEqual([older.id, newer.id]);
  });

  it('more eligible projects than METRICS_GROUP_CAP: exact total, the cap returned, truncated, oldest first', async () => {
    const n = METRICS_GROUP_CAP + 3;
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push((await project(`P${i}`, 'pending', ago((n - i) * 60_000))).id);
    for (const id of ids) await task({ parent: id, assignee: w.dev1 });
    const d = (await ok()).projectsNotStarted;
    expect(d.total).toBe(n);
    expect(d.items).toHaveLength(METRICS_GROUP_CAP);
    expect(d.truncated).toBe(true);
    expect(d.items.map((i: any) => i.project.taskId)).toEqual(ids.slice(0, METRICS_GROUP_CAP));
  }, 120_000);
});

describe('#6313 last activity', () => {
  it('is the latest counted event of a member task; edits, alarms and pr events do not move it; null when none', async () => {
    const p = await project('Proj');
    const t = await task({ parent: p.id, assignee: w.dev1 });
    expect(rowOf(await ok(), p.id).lastActivityAt).toBeNull();
    const counted = ago(4 * HOUR);
    await event(t.id, 'task.progress', counted);
    expect(new Date(rowOf(await ok(), p.id).lastActivityAt).getTime()).toBe(counted.getTime());
    await event(t.id, 'task.edited', ago(HOUR));
    await event(t.id, 'task.warning', ago(HOUR));
    await event(t.id, 'stall.no-progress', ago(HOUR), { severity: 'alarm' });
    await event(t.id, 'pr.frozen', ago(HOUR));
    expect(new Date(rowOf(await ok(), p.id).lastActivityAt).getTime()).toBe(counted.getTime());
    const later = ago(30 * 60_000);
    await event(t.id, 'assignment.matched', later);
    expect(new Date(rowOf(await ok(), p.id).lastActivityAt).getTime()).toBe(later.getTime());
  });

  it('counts blocker and priority events, and ignores the project\'s own events and another project\'s members', async () => {
    const p = await project('Proj');
    const q = await project('Other');
    const t = await task({ parent: p.id });
    const other = await task({ parent: q.id });
    await event(p.id, 'task.progress', ago(HOUR)); // the project itself is not a member
    const otherAt = ago(2 * HOUR);
    await event(other.id, 'task.progress', otherAt);
    expect(rowOf(await ok(), p.id).lastActivityAt).toBeNull();
    const at = ago(3 * HOUR);
    await event(t.id, 'task.blocker-added', at);
    expect(new Date(rowOf(await ok(), p.id).lastActivityAt).getTime()).toBe(at.getTime());
    const prioAt = ago(90 * 60_000);
    await event(t.id, 'task.priority', prioAt);
    expect(new Date(rowOf(await ok(), p.id).lastActivityAt).getTime()).toBe(prioAt.getTime());
    expect(new Date(rowOf(await ok(), q.id).lastActivityAt).getTime()).toBe(otherAt.getTime());
  });
});

describe('#6313 another App', () => {
  it('its blockers, events and pending project never appear in this App\'s reports', async () => {
    const org2 = await db.organization.create({ data: { name: 'Other', urn: `other-${generateId()}.test` } });
    const app2 = (await db.app.create({ data: { organizationId: org2.id, name: 'Other', urn: `other-${generateId()}.test:team` } })).id;
    const w2 = generateId();
    const agent2 = (await db.agent.findFirstOrThrow({ where: { id: agentId } })).id;
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: w2, appId: app2, agentId: agent2, name: 'Zed', slug: 'zed', role: 'engineer', heldByUserId: memberId } });
    const mk = (o: Record<string, unknown>) => db.agentTask.create({ data: { appId: app2, title: 'Foreign', ownerWorkerId: w2, ...o } as any });
    const fp = await mk({ status: 'started', isProject: true, assigneeWorkerId: w2, assignedAt: new Date(), startedAt: new Date() });
    const a = await mk({ parentTaskId: fp.id });
    const b = await mk({ parentTaskId: fp.id });
    await db.agentTaskBlocker.create({ data: { taskId: a.id, blockerTaskId: b.id } });
    await db.agentTeamEvent.create({ data: { appId: app2, taskId: a.id, type: 'task.progress', createdAt: new Date() } });
    const pp = await mk({ status: 'pending', isProject: true });
    await mk({ parentTaskId: pp.id, assigneeWorkerId: w2, assignedAt: new Date() });
    // this App: one project with nothing in it
    const p = await project('Mine');
    const d = await ok();
    expect(d.projects.items.map((i: any) => i.project.taskId)).toEqual([p.id]);
    expect(rowOf(d, p.id).blockers.total).toBe(0);
    expect(rowOf(d, p.id).lastActivityAt).toBeNull();
    expect(d.projectsNotStarted.total).toBe(0);
    expect(JSON.stringify(d)).not.toContain('Foreign');
  });
});

describe('#6313 audience: the task-report gate', () => {
  it('a reader who may see the roster but not the tasks gets null for the project fields, never an empty list', async () => {
    const p = await project('Proj');
    await task({ parent: p.id, assignee: w.dev1 });
    const spy = vi.spyOn(taskModule, 'mayReadAppTasks').mockResolvedValue(false);
    try {
      const d = await ok();
      expect(d.projects).toBeNull();
      expect(d.projectsNotStarted).toBeNull();
      expect(JSON.stringify(d)).not.toContain('Proj');
    } finally { spy.mockRestore(); }
  });
});
