/**
 * #6961: the memory manage gate (`requireMemoryManageAccess`) refuses a run principal on an Agent's definition memory,
 * whoever the run acts for. A run with an on-behalf-of user holds the CONJUNCTION of its App's authority and its user's
 * (cor:agt:010:01, cor:acl:040:02), and an App that installs an Agent does not make its managers the Agent's managers
 * (cor:dmo:050:13): the App has no right to manage the Agent, so its run has none either. Index health is for managers only
 * (QJF answer A). The same run on an ordinary organization memory is unchanged.
 *
 * The same two people, signed in as themselves, keep every door. The gate's other doors answer a run as they answer any
 * non-manager: here, a plain contributor of the organization.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { requireMemoryManageAccess } from './resolvers.helpers.js';
import { vectorIndexForList } from './resolvers.memoryVectorIndex.js';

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

  it.each(cases())('%s: the memory config read and retryFailedEmbeddings answer as they answer a plain contributor', async (_n, memory, who) => {
    expect(await config(memory(), run(who()))).toBeNull();
    expect(await config(memory(), run(who()))).toEqual(await config(memory(), direct(contributor)));
    const retry = (ctx: Context) => codeOf(M.retryFailedEmbeddings({}, { memoryRef: memory() }, ctx));
    const asContributor = await retry(direct(contributor));
    expect(asContributor).not.toBe('NO_ERROR');
    expect(await retry(run(who()))).toBe(asContributor);
    // The refusal restamped nothing, and the manager's own call is not refused.
    expect(await retry(direct(who()))).toBe('NO_ERROR');
    const memoryConfigAnswer = (ctx: Context) => codeOf(Q.memoryConfig({}, { memoryRef: memory() }, ctx));
    expect(await memoryConfigAnswer(run(who()))).toBe(await memoryConfigAnswer(direct(contributor)));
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
