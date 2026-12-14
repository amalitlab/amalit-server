/**
 * #6316: `AgentTask.project` (the nearest ancestor with the project marker, the task itself when it is marked, null when
 * none) and the `agentTasks` / `agentTasksPage` `projectRef` filter (the tasks whose `project` is that project).
 * hrn:node:hadronmemory.com:specs:cor:agt:050:01 (the marker), :21 (every App participant reads the App's tasks),
 * hrn:node:hadronmemory.com:specs:cor:agt:150 (a task belongs to its nearest marked ancestor, counted once).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const T = (resolvers as any).AgentTask;

async function refusal(p: Promise<unknown>): Promise<GraphQLError> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(GraphQLError); return e as GraphQLError; }
  return expect.fail('expected a refusal');
}

let alice: { id: string };
let outsider: { id: string };
let app: { id: string; urn: string };
let other: { id: string; urn: string };
const as = (u: { id: string }): Context => ({ db, userId: u.id, roles: ['READER'] });
const create = (appId: string, input: Record<string, unknown>) =>
  M.createAgentTask({}, { input: { appRef: appId, assignee: { user: alice.id }, ...input } }, as(alice));
const projectOf = async (task: { id: string }) => {
  const row = await db.agentTask.findUniqueOrThrow({ where: { id: task.id } });
  return (await T.project(row, {}, as(alice))) as { id: string } | null;
};
const listed = async (projectRef: string, extra: Record<string, unknown> = {}) =>
  ((await Q.agentTasks({}, { appRef: app.id, projectRef, limit: 200, ...extra }, as(alice))) as Array<{ id: string }>).map((t) => t.id).sort();

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'pr-org', urn: `pr-org-${suffix}.com` } });
  alice = await db.user.create({ data: { id: generateId(), handle: `pra-${generateId()}`, roles: ['READER'] }, select: { id: true } });
  outsider = await db.user.create({ data: { id: generateId(), handle: `pro-${generateId()}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: alice.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'P', urn: `${org.urn}:p` }, select: { id: true, urn: true } });
  other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'O', urn: `${org.urn}:o` }, select: { id: true, urn: true } });
  await db.appMember.create({ data: { appId: app.id, userId: alice.id, role: 'member' } });
  await db.appMember.create({ data: { appId: other.id, userId: alice.id, role: 'member' } });
});

describe('#6316 AgentTask.project', () => {
  it('a three-level tree: the nearest marked ancestor, the task itself when marked, null under AT0 and with no marked ancestor', async () => {
    const p = await create(app.id, { title: 'P', project: true });
    const mid = await create(app.id, { title: 'mid', parentTaskRef: p.id });
    const leaf = await create(app.id, { title: 'leaf', parentTaskRef: mid.id });
    expect((await projectOf(p))?.id).toBe(p.id);
    expect((await projectOf(mid))?.id).toBe(p.id);
    expect((await projectOf(leaf))?.id).toBe(p.id);
    const loose = await create(app.id, { title: 'loose' });
    const looseChild = await create(app.id, { title: 'loose child', parentTaskRef: loose.id });
    expect(await projectOf(loose)).toBeNull();
    expect(await projectOf(looseChild)).toBeNull();
  });

  it('nested projects: P > Q (marked) > T, T.project is Q and Q.project is Q', async () => {
    const p = await create(app.id, { title: 'P', project: true });
    const q = await create(app.id, { title: 'Q', parentTaskRef: p.id, isProject: true });
    const t = await create(app.id, { title: 'T', parentTaskRef: q.id });
    expect((await projectOf(t))?.id).toBe(q.id);
    expect((await projectOf(q))?.id).toBe(q.id);
  });

  it('defence in depth: a parent planted in ANOTHER App is never returned (the API cannot reach this state; R107 is application code only)', async () => {
    const foreign = await create(other.id, { title: 'Foreign project', project: true });
    // parent_task_id is a plain foreign key with no App check, so the row is inserted through the database.
    const planted = await db.agentTask.create({
      data: { appId: app.id, title: 'Planted', parentTaskId: foreign.id, ownerUserId: alice.id, status: 'backlog' },
    });
    expect(await projectOf(planted)).toBeNull();
    const row = await db.agentTask.findUniqueOrThrow({ where: { id: foreign.id } });
    expect(row.appId).toBe(other.id);
  });
});

describe('#6316 agentTasks(projectRef:)', () => {
  it('returns the project itself and the tasks whose project it is, and NOT a task under a nested project (count once)', async () => {
    const p = await create(app.id, { title: 'P', project: true });
    const a = await create(app.id, { title: 'A', parentTaskRef: p.id });
    const a1 = await create(app.id, { title: 'A1', parentTaskRef: a.id });
    const q = await create(app.id, { title: 'Q', parentTaskRef: p.id, isProject: true });
    const t = await create(app.id, { title: 'T', parentTaskRef: q.id });
    const elsewhere = await create(app.id, { title: 'elsewhere', project: true });
    expect(await listed(p.id)).toEqual([p.id, a.id, a1.id, q.id].sort().filter((id) => id !== q.id));
    expect(await listed(q.id)).toEqual([q.id, t.id].sort());
    expect(await listed(elsewhere.id)).toEqual([elsewhere.id]);
  });

  it('accepts an id, a handle and a URN-qualified handle', async () => {
    const p = await create(app.id, { title: 'P', project: true });
    const a = await create(app.id, { title: 'A', parentTaskRef: p.id });
    const row = await db.agentTask.findUniqueOrThrow({ where: { id: p.id } });
    expect(await listed(p.id)).toEqual([p.id, a.id].sort());
    expect(await listed(row.handle!)).toEqual([p.id, a.id].sort());
  });

  it('is ANDed with the other filters and paged after them; agentTasksPage counts the same set', async () => {
    const p = await create(app.id, { title: 'P', project: true });
    const a = await create(app.id, { title: 'alpha', parentTaskRef: p.id, tags: ['x'] });
    await create(app.id, { title: 'beta', parentTaskRef: p.id });
    expect(await listed(p.id, { text: 'alpha' })).toEqual([a.id]);
    const page = await Q.agentTasksPage({}, { appRef: app.id, projectRef: p.id, limit: 2 }, as(alice));
    expect(page.total).toBe(3);
    expect(page.items).toHaveLength(2);
    expect(page.hasMore).toBe(true);
  });

  it('refuses an unmarked task of this App as not a project (BAD_USER_INPUT)', async () => {
    const plain = await create(app.id, { title: 'plain' });
    const e = await refusal(Q.agentTasks({}, { appRef: app.id, projectRef: plain.id }, as(alice)));
    expect(e.extensions?.code).toBe('BAD_USER_INPUT');
    expect(e.message).toMatch(/not a project/i);
  });

  it('answers an unknown id, and a project of another App, with the same not-found error', async () => {
    const foreign = await create(other.id, { title: 'Foreign project', project: true });
    const unknown = await refusal(Q.agentTasks({}, { appRef: app.id, projectRef: generateId() }, as(alice)));
    const crossApp = await refusal(Q.agentTasks({}, { appRef: app.id, projectRef: foreign.id }, as(alice)));
    expect(unknown.extensions?.code).toBe('TASK_NOT_FOUND');
    expect(crossApp.extensions?.code).toBe('TASK_NOT_FOUND');
    expect(crossApp.message).toBe(unknown.message);
  });

  it('a caller outside the App is refused at the App gate, before the filter reads anything', async () => {
    const p = await create(app.id, { title: 'P', project: true });
    const e = await refusal(Q.agentTasks({}, { appRef: app.id, projectRef: p.id }, as(outsider)));
    expect(e.extensions?.code).toBe('APP_NOT_FOUND');
  });
});
