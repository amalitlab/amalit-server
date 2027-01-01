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
const as = (u: { id: string }): Context => ({ workerCredential: null, db, userId: u.id, roles: ['READER'] });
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

describe('#6316 AgentTask.project batching', () => {
  it('one request context: several origins and a repeated origin each resolve their own project', async () => {
    const p = await create(app.id, { title: 'P', project: true });
    const a = await create(app.id, { title: 'A', parentTaskRef: p.id });
    const q = await create(app.id, { title: 'Q', parentTaskRef: p.id, isProject: true });
    const b = await create(app.id, { title: 'B', parentTaskRef: q.id });
    const loose = await create(app.id, { title: 'loose' });
    const c = as(alice);
    const rows = await Promise.all([a, b, loose, a].map((t) => db.agentTask.findUniqueOrThrow({ where: { id: t.id } })));
    const out = (await Promise.all(rows.map((r) => T.project(r, {}, c)))) as Array<{ id: string } | null>;
    expect(out.map((o) => o?.id ?? null)).toEqual([p.id, q.id, null, p.id]);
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
    const qualified = `hrn:agenttask:${app.urn}:${row.handle!.toLowerCase()}`;
    expect(await listed(qualified)).toEqual([p.id, a.id].sort());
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

  it('pages after BOTH filters: a newer non-matching row never fills the first page', async () => {
    const p = await create(app.id, { title: 'P', project: true });
    const a = await create(app.id, { title: 'alpha', parentTaskRef: p.id });
    await create(app.id, { title: 'beta', parentTaskRef: p.id });
    await create(app.id, { title: 'gamma', parentTaskRef: p.id });
    const page = await Q.agentTasksPage({}, { appRef: app.id, projectRef: p.id, text: 'alpha', limit: 1 }, as(alice));
    expect(page.items.map((t: { id: string }) => t.id)).toEqual([a.id]);
    expect(page.total).toBe(1);
    expect(page.hasMore).toBe(false);
    const first = await Q.agentTasksPage({}, { appRef: app.id, projectRef: p.id, limit: 1 }, as(alice));
    expect(first.total).toBe(4);
    expect(first.hasMore).toBe(true);
  });

  it('a chain at the deepest handle level (16) is still listed and still resolves its project', async () => {
    const p = await create(app.id, { title: 'P', project: true });
    let parent = p;
    const ids = [p.id];
    for (let i = 0; i < 15; i += 1) { parent = await create(app.id, { title: `L${i}`, parentTaskRef: parent.id }); ids.push(parent.id); }
    expect(await listed(p.id)).toEqual([...ids].sort());
    expect((await projectOf(parent))?.id).toBe(p.id);
  });

  // #6910: the rows, the ANALYZE and the reads share one transaction that is always rolled back, so `cleanDb` never meets
  // them. The limits nest (statement 8 s < the next hook's 10 s; transaction 30 s < test 60 s): a slow statement is cancelled
  // by the server and cannot keep running into the next test, as it did in CI when vitest abandoned this body at 5 s.
  it('a project above the old 5,000-task ceiling stays listable and pageable with a selective second filter (agentTasks and agentTasksPage)', async () => {
    const p = await create(app.id, { title: 'P', project: true });
    const prow = await db.agentTask.findUniqueOrThrow({ where: { id: p.id } });
    const mk = (i: number, title: string) => ({ appId: app.id, title, parentTaskId: p.id, ownerUserId: alice.id, status: 'backlog' as const, taskNumber: BigInt(10_000 + i), handle: `${prow.handle}.${10_000 + i}` });
    const rollback = new Error('rollback');
    await expect(db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '8s'`);
      await tx.agentTask.createMany({ data: Array.from({ length: 5_001 }, (_, i) => mk(i, i === 7 ? 'needle' : 'hay')) });
      // Without statistics for these rows the planner may pick any plan for the list's 15-level parent join.
      await tx.$executeRawUnsafe('ANALYZE agent_tasks');
      // The reads open their own read transaction; here that is this one (Prisma cannot nest them).
      const inTx = new Proxy(tx, { get: (t, key) => (key === '$transaction' ? (run: (c: typeof tx) => unknown) => run(t) : Reflect.get(t, key)) });
      const c: Context = { ...as(alice), db: inTx as unknown as Context['db'] };
      const list = await Q.agentTasks({}, { appRef: app.id, projectRef: p.id, text: 'needle', limit: 1 }, c);
      expect(list).toHaveLength(1);
      const page = await Q.agentTasksPage({}, { appRef: app.id, projectRef: p.id, text: 'needle', limit: 1 }, c);
      expect(page.total).toBe(1);
      expect(page.hasMore).toBe(false);
      const all = await Q.agentTasksPage({}, { appRef: app.id, projectRef: p.id, limit: 1 }, c);
      expect(all.total).toBe(5_002);
      expect(all.hasMore).toBe(true);
      throw rollback;
    }, { timeout: 30_000 })).rejects.toBe(rollback);
  }, 60_000);

  it('501 nested projects and one ordinary child: a selective filter still lists and pages (agentTasks and agentTasksPage)', async () => {
    const p = await create(app.id, { title: 'P', project: true });
    const prow = await db.agentTask.findUniqueOrThrow({ where: { id: p.id } });
    const mk = (i: number, title: string, isProject: boolean) => ({ appId: app.id, title, parentTaskId: p.id, ownerUserId: alice.id, status: 'backlog' as const, isProject, taskNumber: BigInt(1000 + i), handle: `${prow.handle}.${1000 + i}` });
    await db.agentTask.createMany({ data: [...Array.from({ length: 501 }, (_, i) => mk(i, `N${i}`, true)), mk(501, 'needle', false)] });
    const list = await Q.agentTasks({}, { appRef: app.id, projectRef: p.id, text: 'needle', limit: 1 }, as(alice));
    expect(list).toHaveLength(1);
    const page = await Q.agentTasksPage({}, { appRef: app.id, projectRef: p.id, text: 'needle', limit: 1 }, as(alice));
    expect(page.items).toHaveLength(1);
    expect(page.total).toBe(1);
    // the project itself and the ordinary child; the 501 nested projects are their own
    const all = await Q.agentTasksPage({}, { appRef: app.id, projectRef: p.id, limit: 1 }, as(alice));
    expect(all.total).toBe(2);
  });

  it('a task planted under another App\'s task (project -> other-App task -> this-App task) never joins the project (the API cannot reach this state)', async () => {
    const p = await create(app.id, { title: 'P', project: true });
    const foreign = await db.agentTask.create({ data: { appId: other.id, title: 'F', parentTaskId: p.id, ownerUserId: alice.id, status: 'backlog' } });
    const planted = await db.agentTask.create({ data: { appId: app.id, title: 'Planted', parentTaskId: foreign.id, ownerUserId: alice.id, status: 'backlog' } });
    // the fixture reaches the exclusion: the planted row's handle IS under the project's prefix, and its parent is in another App
    const prow = await db.agentTask.findUniqueOrThrow({ where: { id: p.id } });
    const plantedRow = await db.agentTask.findUniqueOrThrow({ where: { id: planted.id } });
    expect(plantedRow.handle!.startsWith(`${prow.handle}.`)).toBe(true);
    expect(plantedRow.parentTaskId).toBe(foreign.id);
    expect((await db.agentTask.findUniqueOrThrow({ where: { id: foreign.id } })).appId).toBe(other.id);
    expect(await listed(p.id)).toEqual([p.id]);
    expect(await projectOf(planted)).toBeNull();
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
