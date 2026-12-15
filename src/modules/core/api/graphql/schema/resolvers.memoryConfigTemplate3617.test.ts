/**
 * #3617 — a large MemoryConfigTemplate save must fit Prisma's default 5 s interactive transaction. `lockRuleRefs`
 * re-asks the fresh read gate inside the transaction, under the node share lock; it now asks once per DISTINCT
 * memory, not once per reference. Contract: Vera's Ask and Acceptance (issue comment 7735336589), adopted by the
 * CHECKED T2 gate. No rule cap, no raised timeout, no new error code.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { formatGraphQLError } from '../../../../../composition/api/graphql/formatError.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

// Every fresh read-gate question asked while `lockRuleRefs` runs, by memory id; and a hook run just before it.
const probe: { inLock: boolean; freshAsked: string[]; beforeLockRefs: (() => Promise<void>) | null } = {
  inLock: false,
  freshAsked: [],
  beforeLockRefs: null,
};
vi.mock('./resolvers.helpers.js', async (orig) => {
  const m = await orig<typeof import('./resolvers.helpers.js')>();
  return {
    ...m,
    isMemoryReadableFresh: (...a: Parameters<typeof m.isMemoryReadableFresh>) => {
      if (probe.inLock) probe.freshAsked.push(a[1]);
      return m.isMemoryReadableFresh(...a);
    },
  };
});
vi.mock('./resolvers.memoryConfig.js', async (orig) => {
  const m = await orig<typeof import('./resolvers.memoryConfig.js')>();
  return {
    ...m,
    lockRuleRefs: async (...a: Parameters<typeof m.lockRuleRefs>) => {
      const hook = probe.beforeLockRefs;
      probe.beforeLockRefs = null;
      if (hook) await hook();
      probe.inLock = true;
      try {
        return await m.lockRuleRefs(...a);
      } finally {
        probe.inLock = false;
      }
    },
  };
});

const originalErrors: string[] = [];
const server = new ApolloServer<Context>({
  typeDefs,
  resolvers,
  formatError: formatGraphQLError,
  plugins: [{
    async requestDidStart() {
      return { async didEncounterErrors(rc) { for (const e of rc.errors) originalErrors.push(String((e.originalError ?? e).message)); } };
    },
  }],
});
interface Gql {
  data: Record<string, any> | null;
  errors: { message: string; extensions?: Record<string, unknown> }[] | undefined;
}
async function gql(ctx: Partial<Context>, query: string, variables: Record<string, unknown> = {}): Promise<Gql> {
  const res = await server.executeOperation({ query, variables }, { contextValue: { db, roles: [], ...ctx } as Context });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  return res.body.singleResult as unknown as Gql;
}
const as = (userId: string): Partial<Context> => ({ userId });
const errCode = (r: Gql) => r.errors?.[0]?.extensions?.code;
const ok = (r: Gql) => expect(r.errors, JSON.stringify({ errors: r.errors, originalErrors })).toBeUndefined();

const CREATE = `mutation($t: MemoryConfigTemplateOwnerType!, $o: ID, $i: CreateMemoryConfigTemplateInput!) {
  createMemoryConfigTemplate(ownerType: $t, ownerRef: $o, input: $i) { template { id revision } } }`;
const UPDATE = `mutation($r: ID!, $i: UpdateMemoryConfigTemplateInput!) { updateMemoryConfigTemplate(ref: $r, input: $i) { template { id revision } } }`;

let org: { id: string; urn: string };
let admin: string;
let users = 0;

async function mkUser(orgRole?: 'ADMIN' | 'CONTRIBUTOR') {
  users += 1;
  const u = await db.user.create({ data: { githubId: 36170 + users, githubUsername: `s${users}` } });
  if (orgRole) await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: orgRole } });
  return u.id;
}
const mkMem = (slug: string, data: Record<string, unknown> = {}) =>
  db.memory.create({
    data: { id: generateId(), name: slug, urn: `${org.urn}:${slug}`, organizationId: org.id, class: 'knowledge', visibility: 'ORGANIZATION', ...data } as never,
    select: { id: true },
  });
async function mkTask(memoryId: string, slug: string, loc: string, runnable = true) {
  const n = await db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, isRunnable: runnable } });
  return { id: n.id, urn: `hrn:node:${org.urn}:${slug}:${loc}` };
}
const createTpl = (ctx: Partial<Context>, name: string, rules: Record<string, unknown>[]) =>
  gql(ctx, CREATE, { t: 'ORGANIZATION', o: org.id, i: { name, rules } });

beforeEach(async () => {
  probe.inLock = false;
  probe.freshAsked = [];
  probe.beforeLockRefs = null;
  originalErrors.length = 0;
  users = 0;
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'acme', urn: 'acme.com' }, select: { id: true, urn: true } });
  admin = await mkUser('ADMIN');
  await db.hadronServer.create({ data: { id: generateId(), url: 'https://hc.test' } });
});

describe('#3617 lockRuleRefs asks the fresh read gate once per distinct memory', () => {
  it('pins: the fresh check count follows distinct memories, not references', async () => {
    const kbA = await mkMem('kba');
    const kbB = await mkMem('kbb');
    const a = [await mkTask(kbA.id, 'kba', 'tasks:a1'), await mkTask(kbA.id, 'kba', 'tasks:a2')];
    const b = [await mkTask(kbB.id, 'kbb', 'tasks:b1'), await mkTask(kbB.id, 'kbb', 'tasks:b2')];
    // Six rules, twelve references, two memories.
    const rules = Array.from({ length: 6 }, (_, i) => ({
      role: `spec.r${i}`,
      authorTaskRef: (i % 2 ? a : b)[i % 2].urn,
      validationTaskRef: (i % 2 ? b : a)[(i + 1) % 2].urn,
    }));
    const c = await createTpl(as(admin), 'pin', rules);
    ok(c);
    expect(probe.freshAsked.sort()).toEqual([kbA.id, kbB.id].sort());

    probe.freshAsked = [];
    const u = await gql(as(admin), UPDATE, { r: c.data!.createMemoryConfigTemplate.template.id, i: { rules } });
    ok(u);
    expect(probe.freshAsked.sort()).toEqual([kbA.id, kbB.id].sort());
  });

  it('a node moved to a memory the saver cannot read after the pre-check is still refused, though its first memory was judged readable', async () => {
    const kb = await mkMem('kb');
    const t1 = await mkTask(kb.id, 'kb', 'tasks:one');
    const t2 = await mkTask(kb.id, 'kb', 'tasks:two');
    const hidden = await mkMem('hidden', { class: 'group', visibility: 'GROUP' });
    probe.beforeLockRefs = async () => {
      await db.node.update({ where: { id: t2.id }, data: { memoryId: hidden.id } });
    };
    const r = await createTpl(as(admin), 'moved', [
      { role: 'spec.a', authorTaskRef: t1.urn },
      { role: 'spec.b', authorTaskRef: t2.urn },
    ]);
    expect(errCode(r)).toBe('NODE_NOT_FOUND');
    expect(await db.memoryConfigTemplate.count()).toBe(0);
  });

  it('a node deleted after the pre-check is still refused', async () => {
    const kb = await mkMem('kb');
    const t1 = await mkTask(kb.id, 'kb', 'tasks:one');
    const t2 = await mkTask(kb.id, 'kb', 'tasks:two');
    probe.beforeLockRefs = async () => {
      await db.node.update({ where: { id: t2.id }, data: { deletedAt: new Date() } });
    };
    const r = await createTpl(as(admin), 'deleted', [
      { role: 'spec.a', authorTaskRef: t1.urn },
      { role: 'spec.b', authorTaskRef: t2.urn },
    ]);
    expect(errCode(r)).toBe('NODE_NOT_FOUND');
    expect(await db.memoryConfigTemplate.count()).toBe(0);
  });

  it('a task made non-runnable after the pre-check is still refused, and NODE_NOT_FOUND is judged before NOT_A_TASK', async () => {
    const kb = await mkMem('kb');
    const t1 = await mkTask(kb.id, 'kb', 'tasks:one');
    const t2 = await mkTask(kb.id, 'kb', 'tasks:two');
    probe.beforeLockRefs = async () => {
      await db.node.update({ where: { id: t2.id }, data: { isRunnable: false } });
    };
    const r = await createTpl(as(admin), 'demoted', [
      { role: 'spec.a', authorTaskRef: t1.urn },
      { role: 'spec.b', authorTaskRef: t2.urn },
    ]);
    expect(errCode(r)).toBe('NOT_A_TASK');

    // Same rule demoted AND another later rule's node deleted: the earlier reference in order is judged first.
    const t3 = await mkTask(kb.id, 'kb', 'tasks:three');
    const t4 = await mkTask(kb.id, 'kb', 'tasks:four');
    probe.beforeLockRefs = async () => {
      await db.node.update({ where: { id: t3.id }, data: { deletedAt: new Date() } });
      await db.node.update({ where: { id: t4.id }, data: { isRunnable: false } });
    };
    const r2 = await createTpl(as(admin), 'order', [
      { role: 'spec.a', authorTaskRef: t3.urn },
      { role: 'spec.b', authorTaskRef: t4.urn },
    ]);
    expect(errCode(r2)).toBe('NODE_NOT_FOUND');
    expect(await db.memoryConfigTemplate.count()).toBe(0);
  });

  it('the 1,000-rule S4 shape saves through create and update within the default 5 s transaction', { timeout: 180_000 }, async () => {
    // Colette's retained S4: 10 org-visible knowledge task memories; 50 group memories, each with 49 shared readers
    // plus the admin as owner; 1,000 rules whose author and validation refs cycle through the 10 tasks.
    const tasks: { urn: string }[] = [];
    for (let i = 0; i < 10; i++) {
      const m = await mkMem(`tasks${i}`);
      tasks.push(await mkTask(m.id, `tasks${i}`, 'tasks:t'));
    }
    const readers: string[] = [];
    for (let i = 0; i < 49; i++) readers.push(await mkUser('CONTRIBUTOR'));
    for (let i = 0; i < 50; i++) {
      const g = await mkMem(`target${i}`, { class: 'group', visibility: 'GROUP' });
      await db.memoryMember.createMany({
        data: [{ memoryId: g.id, userId: admin, role: 'owner' }, ...readers.map((userId) => ({ memoryId: g.id, userId, role: 'reader' as const }))],
      });
    }
    const rules = Array.from({ length: 1000 }, (_, i) => ({
      role: `spec.r${i}`,
      authorTaskRef: tasks[i % 10]!.urn,
      validationTaskRef: tasks[(i + 1) % 10]!.urn,
    }));
    const c = await createTpl(as(admin), 'p', rules);
    ok(c);
    expect(new Set(probe.freshAsked).size).toBe(10);
    expect(probe.freshAsked).toHaveLength(10);
    expect(await db.memoryConfigTemplateRule.count()).toBe(1000);

    const u = await gql(as(admin), UPDATE, { r: c.data!.createMemoryConfigTemplate.template.id, i: { rules } });
    ok(u);
  });
});
