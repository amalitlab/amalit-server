/**
 * #6961: the memory manage gate (`requireMemoryManageAccess`) refuses a run principal on an Agent's definition memory,
 * whoever the run acts for. A run with an on-behalf-of user holds the CONJUNCTION of its App's authority and its user's
 * (cor:agt:010:01, cor:acl:040:02), and an App that installs an Agent does not make its managers the Agent's managers
 * (cor:dmo:050:13): the App has no right to manage the Agent, so its run has none either. Index health is for managers only
 * (QJF answer A). The same run on an ordinary organization memory is unchanged.
 *
 * The same two people, signed in as themselves, keep every door. The gate's other doors answer a run as they answer any
 * non-manager: here, a plain contributor of the organization.
 *
 * The second block (#7361) adds a plain contributor's run, a role rule's ADMIN writer level, and a person with an App selected.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { requireMemoryManageAccess } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { vectorIndexForList } from '../../modules/core/api/graphql/schema/resolvers.memoryVectorIndex.js';
import { roleWritersRefusal } from '../../modules/core/lib/nodeRoleWriters.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

type User = { id: string };
let org: { id: string };
let admin: User, owner: User, contributor: User, ana: User;
let agentR: { systemMemoryId: string };
let agentN: { systemMemoryId: string };
let ordinary: { id: string };

const direct = (u: User): Context => ({ db, userId: u.id, roles: ['READER'], clientId: `user:${u.id}` }) as unknown as Context;
/** An AppRun principal acting on behalf of `u`: a user id and an App, no session, a `run:` client (runAuthContext). */
const run = (u: User): Context =>
  ({ db, userId: u.id, appId: generateId(), roles: [], clientId: `run:${generateId()}` }) as unknown as Context;

async function user(name: string): Promise<User> {
  return { id: (await db.user.create({ data: { id: generateId(), name, handle: `${name}-${generateId().slice(-6).toLowerCase()}` } })).id };
}

/** One pending node, so the memory has something for the index counts to say. */
async function indexed(memoryId: string): Promise<void> {
  await db.memory.update({ where: { id: memoryId }, data: { vectorIndexEnabled: true } });
  await db.node.create({ data: { id: generateId(), memoryId, loc: 'n', name: 'N', content: 'x', embeddingPendingAt: new Date() } });
}

const vectorIndex = (memoryId: string, ctx: Context) => (resolvers.Memory as any).vectorIndex({ id: memoryId }, {}, ctx);
const config = (memoryId: string, ctx: Context) => (resolvers.Memory as any).config({ id: memoryId }, {}, ctx);
const codeOf = (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e: { code?: string; extensions?: { code?: string }; message?: string }) => e.extensions?.code ?? e.code ?? String(e.message));

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'Acme', urn: `acme-${generateId().toLowerCase()}.example` } });
  [admin, owner, contributor, ana] = [await user('adm'), await user('own'), await user('con'), await user('ana')];
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: owner.id, role: 'OWNER' },
    { organizationId: org.id, userId: contributor.id, role: 'CONTRIBUTOR' },
  ] });
  const r = await M.createAgent({}, { orgRef: org.id, name: 'Agent R' }, direct(admin));
  agentR = { systemMemoryId: r.systemMemoryId };
  const n = await M.createAgent({}, { name: 'Agent N' }, direct(ana));
  agentN = { systemMemoryId: n.systemMemoryId };
  ordinary = await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'k', urn: `${org.id.toLowerCase()}:k`, organizationId: org.id, visibility: 'ORGANIZATION' } });
  await Promise.all([agentR.systemMemoryId, agentN.systemMemoryId, ordinary.id].map(indexed));
});

const cases = () => [
  ['an org ADMIN\'s run, Agent in the organization', () => agentR.systemMemoryId, () => admin],
  ['an org OWNER\'s run, Agent in the organization', () => agentR.systemMemoryId, () => owner],
  ['the owner\'s run, person-owned Agent', () => agentN.systemMemoryId, () => ana],
] as const;

describe('#6961: a run is refused index health on an Agent\'s definition memory', () => {
  it.each(cases())('%s gets null from Memory.vectorIndex; the person signed in as themselves still gets the counts', async (_n, memory, who) => {
    expect(await vectorIndex(memory(), run(who()))).toBeNull();
    expect((await vectorIndex(memory(), direct(who())))?.waiting).toBeGreaterThan(0);
  });

  it.each(cases())('%s is left out of vectorIndexForList; the person signed in is in it', async (_n, memory, who) => {
    expect((await vectorIndexForList(run(who()), [memory()])).has(memory())).toBe(false);
    expect((await vectorIndexForList(direct(who()), [memory()])).get(memory())?.waiting).toBeGreaterThan(0);
  });

  it.each(cases())('%s is refused at the gate itself, as Forbidden', async (_n, memory, who) => {
    const row = await db.memory.findUniqueOrThrow({ where: { id: memory() } });
    await expect(requireMemoryManageAccess(run(who()), row)).rejects.toThrow('Forbidden');
    await expect(requireMemoryManageAccess(direct(who()), row)).resolves.toBeUndefined();
  });

  // A caller who may open the memory's record but not manage it keeps the Forbidden (#1316); one who cannot open it is told
  // the memory is not there. The run reads the record as its user does, so it gets the first of the two.
  it.each(cases())('%s: the memory config read is null, and retryFailedEmbeddings and memoryConfig refuse as they do a non-manager', async (_n, memory, who) => {
    expect(await config(memory(), run(who()))).toBeNull();
    expect(await config(memory(), direct(who()))).not.toBeNull();
    const retry = (ctx: Context) => codeOf(M.retryFailedEmbeddings({}, { memoryRef: memory() }, ctx));
    expect(await retry(run(who()))).toBe('FORBIDDEN');
    // The refusal restamped nothing, and the manager's own call is not refused.
    expect(await retry(direct(who()))).toBe('NO_ERROR');
    // The config query answers every non-manager as for a memory that is not there (H4).
    expect(await codeOf(Q.memoryConfig({}, { memoryRef: memory() }, run(who())))).toBe('MEMORY_NOT_FOUND');
    expect(await codeOf(Q.memoryConfig({}, { memoryRef: memory() }, direct(who())))).toBe('NO_ERROR');
  });
});

describe('#6961: unchanged, and pinned', () => {
  it('the same run on an ordinary organization memory still manages it', async () => {
    const row = await db.memory.findUniqueOrThrow({ where: { id: ordinary.id } });
    await expect(requireMemoryManageAccess(run(admin), row)).resolves.toBeUndefined();
    expect(await vectorIndex(ordinary.id, run(admin))).toMatchObject({ waiting: 1 });
    expect((await vectorIndexForList(run(admin), [ordinary.id])).get(ordinary.id)).toMatchObject({ waiting: 1 });
  });

  it('the ADMIN writer level still admits an admin\'s run on an ordinary organization memory (inAdminAudience)', async () => {
    const row = await db.memory.findUniqueOrThrow({ where: { id: ordinary.id } });
    await expect(requireMemoryManageAccess(run(admin), row, 'ADMIN')).resolves.toBeUndefined();
    await expect(requireMemoryManageAccess(run(contributor), row, 'ADMIN')).rejects.toThrow('Forbidden');
  });

  it('a memory that is not an Agent\'s: an unattached system row keeps the gate it had for a run on an admin\'s behalf', async () => {
    const stray = await db.memory.create({ data: { id: generateId(), class: 'system', name: 's', urn: `${org.id.toLowerCase()}:stray`, organizationId: org.id } });
    await expect(requireMemoryManageAccess(run(admin), stray)).resolves.toBeUndefined();
  });
});

describe('#7361: a contributor\'s run, the ADMIN writer level, and a selected App', () => {
  const definition = () => db.memory.findUniqueOrThrow({ where: { id: agentR.systemMemoryId } });

  // The default level refuses a plain contributor whoever they are, so ask at CONTRIBUTOR: there the person passes and
  // only the run rule can refuse their run.
  it("a plain contributor's run is refused at a level the contributor passes signed in", async () => {
    const row = await definition();
    await expect(requireMemoryManageAccess(direct(contributor), row, 'CONTRIBUTOR')).resolves.toBeUndefined();
    await expect(requireMemoryManageAccess(run(contributor), row, 'CONTRIBUTOR')).rejects.toThrow('Forbidden');
  });

  // Asks the role-rule decision itself (`roleWritersRefusal`, what the write doors and their previews consult), not a node
  // write end to end. The ordinary memory is the control: there the same run is inside the level.
  it("an admin's run is outside a role rule's ADMIN writer level on a definition memory, and inside it elsewhere", async () => {
    const refusal = async (memoryId: string, ctx: Context) => {
      const memoryConfig = await db.memoryConfig.upsert({ where: { memoryId }, update: {}, create: { id: generateId(), memoryId } });
      await db.nodeRoleRule.upsert({
        where: { configId_role: { configId: memoryConfig.id, role: 'policy' } },
        update: {},
        create: { id: generateId(), configId: memoryConfig.id, role: 'policy', writers: 'ADMIN' },
      });
      return roleWritersRefusal(db, ctx, memoryId, { priorRole: null, nextRole: 'policy' });
    };
    for (const [_name, memory, who] of cases()) {
      expect(await refusal(memory(), direct(who()))).toBeNull();
      expect(await refusal(memory(), run(who()))).toMatchObject({ extensions: { code: 'ROLE_WRITER_LEVEL_REQUIRED' } });
    }
    expect(await refusal(ordinary.id, run(admin))).toBeNull();
  });

  // A person with an App selected: a user id and an App, not a run. A selection is not a credential
  // (hrn:node:hadronmemory.com:specs:cor:acl:020:01), so the two-authority conjunction of a run does not apply and the
  // person keeps their own authority, no more and no less. BUILT AS, NOT RULED (spec FIT on #7361): cor:acl:040:02 does not
  // say whether a merely selected App is a layer of the permission chain; if it is ruled one, this pin changes.
  it('a person with an App selected, not a run, is judged by their own authority', async () => {
    const app = await db.app.create({
      data: { id: generateId(), urn: `selected-${generateId().toLowerCase()}`, name: 'Selected', organizationId: org.id },
    });
    const selected = (u: User): Context => ({ ...direct(u), appId: app.id }) as Context;
    const row = await definition();
    await expect(requireMemoryManageAccess(selected(admin), row)).resolves.toBeUndefined();
    await expect(requireMemoryManageAccess(selected(contributor), row)).rejects.toThrow('Forbidden');
    await expect(requireMemoryManageAccess(selected(contributor), row, 'CONTRIBUTOR')).resolves.toBeUndefined();
    expect((await vectorIndex(row.id, selected(admin)))?.waiting).toBeGreaterThan(0);
    expect(await vectorIndex(row.id, selected(contributor))).toBeNull();
  });
});
