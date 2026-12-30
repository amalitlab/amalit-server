/**
 * #9341 (#2213 S5, cor:api:120:04): `agentTaskTreePage`, `agentModelGroupsPage` and `effectiveModelGroupsPage`, the additive
 * pages of `agentTaskTree`, `agentModelGroups` and `effectiveModelGroups`.
 *
 * agentTaskTreePage: a tree of more than TASK_TREE_MAX (1000) tasks is read to the end, each task once, the root first, in
 * depth / created_at / id (code-unit) order; for a tree of at most 1000 the pages joined equal the old field, creation-time
 * ties included; null exactly where the old field is null; a host key's read records one use counting the rows on the page.
 * Model groups: the old fields' gates (FORBIDDEN, absent Agent, APP_NOT_FOUND), the old rows in the old order, the real total.
 * Depth: a create below MAX_HANDLE_DEPTH levels is refused, which is why the tree's `depth < 64` guard cuts nothing real.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../../team/test/agentTeamHost.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { MAX_HANDLE_DEPTH } from '../../../lib/agentTasks/handle.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
type Page<T> = { items: T[]; total: number; hasMore: boolean };

const ctx = (userId?: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] }) as Context;
async function code(p: Promise<unknown>): Promise<unknown> {
  try { await p; } catch (e) { const err = e as { code?: string; extensions?: { code?: string } }; return err.extensions?.code ?? err.code; }
  return expect.fail('expected a refusal');
}

let org: { id: string; urn: string };
let admin: { id: string };
let contrib: { id: string };
let member: { id: string };
let outsider: { id: string };
let app: { id: string; urn: string };
let teamAgent: { id: string; systemMemoryId: string };

const user = (k: number, name: string) =>
  db.user.create({ data: { id: generateId(), githubId: 93_410_000 + k, githubUsername: `p9341-${name}-${generateId().slice(0, 6)}`, roles: ['READER'] }, select: { id: true } });

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'p9341', urn: `p9341-${suffix}.com` } });
  admin = await user(1, 'admin');
  contrib = await user(2, 'contrib');
  member = await user(3, 'member');
  outsider = await user(4, 'outsider');
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: contrib.id, role: 'CONTRIBUTOR' } });
  const team = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id));
  teamAgent = { id: team.id, systemMemoryId: team.systemMemoryId };
  await db.node.create({ data: { id: generateId(), memoryId: teamAgent.systemMemoryId, loc: 'roles:engineer', name: 'engineer', content: '', data: { names: ['Iris'] } } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team App', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: teamAgent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
});

/** A project root and `count` children under it (and `grand` grandchildren under the first child), created in bulk. */
async function seedTree(count: number, grand = 0, createdAt: (i: number) => Date = (i) => new Date(Date.UTC(2026, 0, 1, 0, 0, i))) {
  const root = await db.agentTask.create({ data: { appId: app.id, title: 'root', ownerUserId: admin.id } });
  await db.agentTask.createMany({
    data: Array.from({ length: count }, (_, i) => ({ appId: app.id, title: `c${i}`, ownerUserId: admin.id, parentTaskId: root.id, createdAt: createdAt(i) })),
  });
  const kids = await db.agentTask.findMany({ where: { parentTaskId: root.id }, orderBy: { createdAt: 'asc' }, select: { id: true } });
  if (grand) {
    await db.agentTask.createMany({
      data: Array.from({ length: grand }, (_, i) => ({ appId: app.id, title: `g${i}`, ownerUserId: admin.id, parentTaskId: kids[0]!.id, createdAt: new Date(Date.UTC(2025, 0, 1, 0, 0, i)) })),
    });
  }
  return root;
}
const treePage = (root: string, a: Record<string, unknown> = {}, c = ctx(admin.id)): Promise<Page<any> | null> => Q.agentTaskTreePage({}, { root, ...a }, c);

describe('agentTaskTreePage', () => {
  it('a tree of more than 1000 tasks is read to the end, each task once, the root first, depth then created_at then id', async () => {
    const root = await seedTree(1100, 5);
    const ids: string[] = [];
    for (let offset = 0; ; offset += 200) {
      const p = (await treePage(root.id, { limit: 200, offset }))!;
      expect(p.total).toBe(1106);
      expect(p.hasMore).toBe(offset + p.items.length < 1106);
      ids.push(...p.items.map((t) => t.id));
      if (!p.hasMore) break;
    }
    expect(ids).toHaveLength(1106);
    expect(new Set(ids).size).toBe(1106);
    expect(ids[0]).toBe(root.id);
    const rows = await db.agentTask.findMany({ where: { appId: app.id }, select: { id: true, parentTaskId: true, createdAt: true } });
    const parent = new Map(rows.map((r) => [r.id, r.parentTaskId]));
    const at = new Map(rows.map((r) => [r.id, r.createdAt.getTime()]));
    const depth = (id: string): number => (parent.get(id) ? 1 + depth(parent.get(id)!) : 0);
    const keys = ids.map((id) => [depth(id), at.get(id)!]);
    expect(keys).toEqual([...keys].sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!));
    expect(await treePage(root.id, { limit: 0 })).toEqual({ items: [], total: 1106, hasMore: true });
    // The old field still cuts silently at 1000.
    expect(await Q.agentTaskTree({}, { root: root.id }, ctx(admin.id))).toHaveLength(1000);
  });

  it('for a tree of at most 1000 the pages joined equal the old field, creation-time ties included', async () => {
    const root = await seedTree(24, 3, (i) => new Date(Date.UTC(2026, 0, 1, 0, 0, Math.floor(i / 6)))); // 6 children share each instant
    const first = (await treePage(root.id))!;
    expect(first).toMatchObject({ total: 28, hasMore: true });
    expect(first.items).toHaveLength(20);
    const second = (await treePage(root.id, { offset: 20 }))!;
    expect(second).toMatchObject({ total: 28, hasMore: false });
    const old = await Q.agentTaskTree({}, { root: root.id }, ctx(admin.id));
    expect([...first.items, ...second.items].map((t) => t.id)).toEqual(old.map((t: any) => t.id));
    // The size edges are the shared rules.
    expect((await treePage(root.id, { limit: null }))!.items).toHaveLength(20);
    expect(await treePage(root.id, { limit: -2 })).toEqual({ items: [], total: 28, hasMore: true });
    expect((await treePage(root.id, { limit: 100_000 }))!.items).toHaveLength(28);
    expect(await treePage(root.id, { limit: 5, offset: 900 })).toEqual({ items: [], total: 28, hasMore: false });
  });

  it('is null exactly where the old field is null: a missing root, an unreadable one and the AT0 bucket', async () => {
    const root = await seedTree(2);
    for (const [ref, c] of [[generateId(), ctx(admin.id)], [root.id, ctx(outsider.id)], [`hrn:agenttask:${app.urn}:AT0`, ctx(admin.id)]] as const) {
      expect(await Q.agentTaskTree({}, { root: ref }, c)).toBeNull();
      expect(await treePage(ref, {}, c)).toBeNull();
    }
    await M.createAgentTask({}, { input: { appRef: app.id, title: 'no project' } }, ctx(admin.id)); // makes AT0 exist
    expect(await treePage(`hrn:agenttask:${app.urn}:AT0`)).toBeNull();
  });

  it('a create below the depth bound is refused, so the tree\'s depth < 64 guard cuts nothing real', async () => {
    let parent = await db.agentTask.create({ data: { appId: app.id, title: 'root', ownerUserId: admin.id, assigneeUserId: admin.id, assignedAt: new Date(), status: 'started', startedAt: new Date() } });
    for (let i = 1; i < MAX_HANDLE_DEPTH; i += 1) {
      parent = await db.agentTask.create({ data: { appId: app.id, title: `l${i}`, ownerUserId: admin.id, assigneeUserId: admin.id, assignedAt: new Date(), status: 'started', startedAt: new Date(), parentTaskId: parent.id } });
    }
    expect(await code(M.createAgentTask({}, { input: { parentTaskRef: parent.id, title: 'too deep' } }, ctx(admin.id)))).toBe('TASK_TOO_DEEP');
  });

  // #9421 item 3: a `parent_task_id` cycle (corrupted data; a create cannot make one) must not loop. The `depth < 64` guard is what stops it:
  // without it the recursive query never ends. The walk goes round the two tasks until the guard, so the page is bounded (65 rows: depths 0 to 64).
  it('a parent_task_id cycle in corrupted data ends at the depth guard instead of looping', async () => {
    const root = await db.agentTask.create({ data: { appId: app.id, title: 'root', ownerUserId: admin.id } });
    const child = await db.agentTask.create({ data: { appId: app.id, title: 'child', ownerUserId: admin.id, parentTaskId: root.id } });
    // The immutability trigger and the handle CHECK are what keep a real cycle out; both are off for this one update, in one transaction,
    // and the CHECK is put back from its own catalog definition, to build the corrupted row.
    const [{ def }] = await db.$queryRaw<{ def: string }[]>`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chk_agent_tasks_handle' AND conrelid = 'agent_tasks'::regclass`;
    await db.$transaction([
      db.$executeRaw`ALTER TABLE agent_tasks DISABLE TRIGGER trg_agent_tasks_number_immutable`,
      db.$executeRaw`ALTER TABLE agent_tasks DROP CONSTRAINT chk_agent_tasks_handle`,
      db.$executeRaw`UPDATE agent_tasks SET parent_task_id = ${child.id} WHERE id = ${root.id}`,
      db.$executeRawUnsafe(`ALTER TABLE agent_tasks ADD CONSTRAINT chk_agent_tasks_handle ${def} NOT VALID`),
      db.$executeRaw`ALTER TABLE agent_tasks ENABLE TRIGGER trg_agent_tasks_number_immutable`,
    ]);
    try {
      const p = (await treePage(root.id, { limit: 200 }))!;
      expect(p.total).toBe(65);
      expect(p.items).toHaveLength(65);
      expect(p.hasMore).toBe(false);
      expect(p.items[0]!.id).toBe(root.id);
    } finally {
      // The cycle leaves no row behind, so the CHECK can be validated again for the tests after this one.
      await cleanDb(db);
      await db.$executeRaw`ALTER TABLE agent_tasks VALIDATE CONSTRAINT chk_agent_tasks_handle`;
    }
  }, 30_000);

  it('a host key\'s read records one use counting the rows on the page, a limit of 0 included', async () => {
    const root = await seedTree(24);
    const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
    const key = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: 'orca1' }, select: { id: true } });
    await joinHostForKey(db, key.id, 'orca1');
    await M.grantAppKeyScope({}, { id: key.id, scope: 'host:operate', hostId: 'orca1' }, ctx(admin.id));
    const kc = { workerCredential: null, db, appId: app.id, appKeyId: key.id, organizationId: org.id, roles: [] } as Context;
    await db.hostKeyUse.deleteMany({});
    expect((await treePage(root.id, { limit: 7 }, kc))!.items).toHaveLength(7);
    await treePage(root.id, { limit: 0 }, kc);
    const uses = await db.hostKeyUse.findMany({ where: { appKeyId: key.id }, orderBy: { usedAt: 'asc' } });
    expect(uses.map((u) => [u.action, u.count])).toEqual([['read', 7], ['read', 0]]);
  });
});

describe('agentModelGroupsPage', () => {
  const page = (c: Context, a: Record<string, unknown> = {}): Promise<Page<any>> => Q.agentModelGroupsPage({}, { agentRef: teamAgent.id, ...a }, c);
  beforeEach(async () => {
    await db.modelGroup.createMany({ data: Array.from({ length: 25 }, (_, i) => ({ agentId: teamAgent.id, name: `g${String(24 - i).padStart(2, '0')}`, patterns: [`m${i}*`] })) });
  });

  it('25 groups: the default page has 20, total 25, hasMore; the pages joined equal the old field in name order', async () => {
    const c = ctx(admin.id);
    const first = await page(c);
    expect(first).toMatchObject({ total: 25, hasMore: true });
    expect(first.items).toHaveLength(20);
    const second = await page(c, { offset: 20 });
    expect(second).toMatchObject({ total: 25, hasMore: false });
    const old = await Q.agentModelGroups({}, { agentRef: teamAgent.id }, c);
    expect([...first.items, ...second.items]).toEqual(old);
    expect(old.map((g: any) => g.name)).toEqual([...old.map((g: any) => g.name)].sort());
    expect(await page(c, { limit: 0 })).toEqual({ items: [], total: 25, hasMore: true });
    expect(await page(c, { limit: -1 })).toEqual({ items: [], total: 25, hasMore: true });
    expect((await page(c, { limit: 100_000 })).items).toHaveLength(25);
    expect(await page(c, { limit: 3, offset: 30 })).toEqual({ items: [], total: 25, hasMore: false });
  });

  it('refuses as the old field does: FORBIDDEN for a reader who does not manage, an absent Agent for an outsider', async () => {
    for (const who of [contrib.id, outsider.id]) {
      const old = await code(Q.agentModelGroups({}, { agentRef: teamAgent.id }, ctx(who)));
      expect(await code(page(ctx(who)))).toBe(old);
    }
    expect(await code(page(ctx(contrib.id)))).toBe('FORBIDDEN');
    expect(await code(Q.agentModelGroupsPage({}, { agentRef: generateId() }, ctx(admin.id)))).toBe(await code(Q.agentModelGroups({}, { agentRef: generateId() }, ctx(admin.id))));
  });
});

describe('effectiveModelGroupsPage', () => {
  const page = (c: Context, a: Record<string, unknown> = {}): Promise<Page<any>> => Q.effectiveModelGroupsPage({}, { appRef: app.id, ...a }, c);
  beforeEach(async () => {
    // 15 of the Team Agent's, 10 App-only and 2 App overrides of the Agent's: 25 distinct names.
    await db.modelGroup.createMany({ data: Array.from({ length: 15 }, (_, i) => ({ agentId: teamAgent.id, name: `a${String(i).padStart(2, '0')}`, patterns: ['x*'] })) });
    await db.modelGroup.createMany({ data: [
      ...Array.from({ length: 10 }, (_, i) => ({ appId: app.id, name: `b${String(i).padStart(2, '0')}`, patterns: ['y*'] })),
      { appId: app.id, name: 'a00', patterns: ['o*'] }, { appId: app.id, name: 'a01', patterns: [] },
    ] });
  });

  it('25 effective groups: default page 20, total 25; the pages joined equal the old field, origins included', async () => {
    const c = ctx(member.id);
    const first = await page(c);
    expect(first).toMatchObject({ total: 25, hasMore: true });
    expect(first.items).toHaveLength(20);
    const second = await page(c, { offset: 20 });
    const old = await Q.effectiveModelGroups({}, { appRef: app.id }, c);
    expect(old).toHaveLength(25);
    expect([...first.items, ...second.items]).toEqual(old);
    expect(old.find((g: any) => g.name === 'a00').origin).toBe('APP_OVERRIDE');
    expect(await page(c, { limit: 0 })).toEqual({ items: [], total: 25, hasMore: true });
    expect((await page(c, { limit: 100_000 })).items).toHaveLength(25);
    expect(await page(c, { limit: 3, offset: 99 })).toEqual({ items: [], total: 25, hasMore: false });
  });

  it('refuses as the old field does: APP_NOT_FOUND for an outsider, and the ambiguous Team Agent', async () => {
    expect(await code(page(ctx(outsider.id)))).toBe('APP_NOT_FOUND');
    expect(await code(Q.effectiveModelGroups({}, { appRef: app.id }, ctx(outsider.id)))).toBe('APP_NOT_FOUND');
    const second = await M.createAgent({}, { orgRef: org.id, name: 'Second Team' }, ctx(admin.id));
    await db.node.create({ data: { id: generateId(), memoryId: second.systemMemoryId, loc: 'roles:engineer', name: 'engineer', content: '', data: { names: ['Ana'] } } });
    await db.appAgent.create({ data: { appId: app.id, agentId: second.id } });
    const old = await code(Q.effectiveModelGroups({}, { appRef: app.id }, ctx(admin.id)));
    expect(old).toBe('TEAM_AGENT_AMBIGUOUS');
    expect(await code(page(ctx(admin.id)))).toBe(old);
  });
});
