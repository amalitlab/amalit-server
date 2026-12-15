/**
 * #6248 — a memory that is part of an App, and a personal or private memory, takes no specs.
 *
 * Holger (2026-12-07): "No specs in app and personal memories", for "every memory that is part of an App, and every
 * personal or private memory". The test is the memory row: `app_id` set, or class `personal` / `private`. New arrivals
 * only, as in #6228: a spec such a memory already holds stays editable (steps 2 and 3 of the issue decide about those).
 *
 * Every door is asked through its real entry. The Git sync has its own file, because it replaces `child_process`:
 * `src/tools/gh/integrations/github/syncGraphFromGithub.specPlacement6248.test.ts`.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { assertSpecPlacement } from '../../modules/core/lib/specPlacement.js';
import { mergeMemoryGraph } from '../../modules/core/controller/operations/mergeMemories.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const CODE = 'SPEC_NOT_ALLOWED_IN_MEMORY';
const AGENT_CODE = 'SPEC_NOT_ALLOWED_IN_AGENT_MEMORY';
const MESSAGE = 'This memory can\'t hold specs: it is part of an App, or it is a personal or private memory. Keep specs in a knowledge or group memory that is not part of an App.';
const ORG_URN = 'spec-app.example';

/** The memories the rule covers. `appKnowledge` is also the shape of a memory attached before #5258: its row keeps the App. */
const COVERED = ['appShared', 'appKnowledge', 'appGroup', 'appPersonal', 'personal', 'private'] as const;
/** Free-standing memories; `attached` is linked to the App the way an attach has recorded it since #5258. */
const FREE = ['knowledge', 'group', 'attached'] as const;
const ALL = [...COVERED, ...FREE, 'install', 'system'] as const;
type Name = (typeof ALL)[number];
type Mem = { id: string; urn: string };

let orgId: string;
let adminId: string;
let outsiderId: string;
let m: Record<Name, Mem>;

const as = (userId: string): Context => ({ db, userId, roles: [], clientId: `user:${userId}` }) as unknown as Context;
const ctx = () => as(adminId);
const nodeUrn = (x: Mem, loc: string) => `hrn:node:${x.urn}:${loc}`;
const memUrn = (slug: string) => `hrn:mem:${ORG_URN}:${slug}`;
const stored = (x: Mem, loc: string) => db.node.findUnique({ where: { loc_memoryId: { loc, memoryId: x.id } } });
const count = (x: Mem) => db.node.count({ where: { memoryId: x.id, deletedAt: null } });
const row = (x: Mem) => db.memory.findUniqueOrThrow({ where: { id: x.id } });
const seed = (x: Mem, loc: string, data: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId: x.id, loc, name: loc, content: `body of ${loc}`, ...data } as never });
const gone = () => ({ deletedAt: new Date(), deletedBy: adminId });

async function gql(p: Promise<unknown>): Promise<string> {
  try { await p; return 'ADMITTED'; } catch (e) {
    if (e instanceof GraphQLError) return String(e.extensions?.code ?? `NO_CODE ${e.message.slice(0, 160)}`);
    return `THROWN ${(e as Error).name}: ${(e as Error).message.slice(0, 160)}`;
  }
}
async function mcpText(name: string, args: Record<string, unknown>): Promise<string> {
  const server = createTestableMcpServer({ userId: adminId, roles: [], clientId: `user:${adminId}` });
  const r = await server.callTool(name, args).catch((e: Error) => ({ isError: true, content: [{ text: `THROWN ${e.message}` }] })) as { isError?: boolean; content: Array<{ text: string }> };
  return r.isError ? r.content.map((c) => c.text).join('\n') : 'ADMITTED';
}
const MCP_REFUSAL = `[spec_not_allowed_in_memory] ${MESSAGE}`;

async function someoneWaits(otherwise: string): Promise<void> {
  for (let i = 0; ; i++) {
    const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (n > 0n) return;
    if (i > 200) throw new Error(otherwise);
    await new Promise((r) => setTimeout(r, 25));
  }
}

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'Spec App Org', urn: ORG_URN } })).id;
  const user = async (handle: string) => (await db.user.create({ data: { id: generateId(), handle, roles: [] } })).id;
  adminId = await user('sa-admin');
  outsiderId = await user('sa-outsider');
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  const appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, urn: `${ORG_URN}:app`, name: 'app' } as never })).id;
  await db.appMember.create({ data: { appId, userId: adminId, role: 'ADMIN' } });
  // A knowledge memory of an App is written by its owner, so this one belongs to a person and a person's App.
  const ownAppId = (await db.app.create({ data: { id: generateId(), ownerUserId: adminId, urn: 'sa-admin:app', name: 'own app' } as never })).id;
  const memory = async (name: string, data: Record<string, unknown>): Promise<Mem> => {
    const r = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `${ORG_URN}:${name.toLowerCase()}`, name, ...data } as never });
    if (data.class === 'group') await db.memoryMember.create({ data: { memoryId: r.id, userId: adminId, role: 'owner', createdBy: adminId } });
    return { id: r.id, urn: r.urn };
  };
  const system = await memory('system', { class: 'system', acceptsUploads: false });
  const agentId = (await db.agent.create({ data: { id: generateId(), organizationId: orgId, urn: `${ORG_URN}:agent`, name: 'agent', systemMemoryId: system.id } as never })).id;
  m = {
    appShared: await memory('appShared', { class: 'app', appId }),
    appKnowledge: await memory('appKnowledge', { class: 'knowledge', appId: ownAppId, organizationId: null, ownerUserId: adminId, urn: 'sa-admin:appknowledge' }),
    appGroup: await memory('appGroup', { class: 'group', visibility: 'GROUP', appId }),
    appPersonal: await memory('appPersonal', { class: 'personal', userId: adminId, appId, userMemoryOfAgentId: agentId }),
    personal: await memory('personal', { class: 'personal', userId: adminId }),
    private: await memory('private', { class: 'private', userId: adminId }),
    knowledge: await memory('knowledge', { class: 'knowledge' }),
    group: await memory('group', { class: 'group', visibility: 'GROUP' }),
    attached: await memory('attached', { class: 'knowledge' }),
    install: await memory('install', { class: 'system', acceptsUploads: false, appId, isInstallMemory: true, installOfAgentId: agentId }),
    system,
  };
  await db.appMemoryLink.create({ data: { appId, memoryId: m.attached.id, attachedBy: adminId } });
});
afterAll(async () => { await cleanDb(db); });

describe('#6248 which memories the rule covers', () => {
  it('the shared rule: App, personal, private and install memories refuse; an Agent\'s own keeps its own code; free-standing ones admit', async () => {
    const answers: Record<string, string> = {};
    for (const name of ALL) {
      answers[name] = await gql(assertSpecPlacement(db, { prior: null, next: { role: 'spec', tags: [], memoryId: m[name].id } }));
    }
    expect(answers).toEqual({
      ...Object.fromEntries(COVERED.map((n) => [n, CODE])),
      ...Object.fromEntries(FREE.map((n) => [n, 'ADMITTED'])),
      install: CODE,
      system: AGENT_CODE,
    });
  });

  it.each(FREE)('a %s memory takes specs through the real doors, as before', async (name) => {
    expect(await gql(M.createSpecNode(null, { input: { memoryRef: m[name].id, loc: 'cor', name: 'n', role: 'spec' } }, ctx()))).toBe('ADMITTED');
    expect(await mcpText('hadron_create_node', { urn: nodeUrn(m[name], 'tg'), name: 'n', content: 'x', tags: ['spec'] })).toBe('ADMITTED');
  });

  it('the refusal is fixed text with only a code: it names and counts nothing', async () => {
    await seed(m.personal, 'secret-loc', { role: 'spec', name: 'Secret name' });
    const e = await M.createNode(null, { input: { memoryRef: m.personal.id, loc: 'n', name: 'n', tags: ['spec'] } }, ctx()).then(() => null, (x: GraphQLError) => x);
    expect([e?.message, e?.extensions]).toEqual([MESSAGE, { code: CODE }]);
  });
});

describe('#6248 node doors, in every covered memory', () => {
  it.each(COVERED)('%s: create, reserve, allocate and mark refuse', async (name) => {
    const x = m[name];
    expect(await gql(M.createSpecNode(null, { input: { memoryRef: x.id, loc: 'cor', name: 'n', role: 'spec' } }, ctx()))).toBe(CODE);
    expect(await gql(M.createSpecNode(null, { input: { memoryRef: x.id, loc: 'cor', name: 'n', role: 'spec.law' } }, ctx()))).toBe(CODE);
    expect(await gql(M.reserveSpecCitation(null, { memoryRef: x.id, loc: 'cor:abc' }, ctx()))).toBe(CODE);
    expect(await gql(M.createNode(null, { input: { memoryRef: x.id, loc: 'c', name: 'n', tags: ['x', 'spec'] } }, ctx()))).toBe(CODE);
    const n = await seed(x, 'cor:xyz');
    expect(await gql(M.allocateSpecNode(null, { memoryRef: x.id, parentLoc: 'cor:xyz' }, ctx()))).toBe(CODE);
    expect(await gql(M.updateSpecNode(null, { input: { ref: n.id, role: 'spec' } }, ctx()))).toBe(CODE);
    expect(await gql(M.updateNode(null, { input: { ref: n.id, tags: ['spec'] } }, ctx()))).toBe(CODE);
    expect([await count(x), await stored(x, 'cor:xyz')]).toEqual([1, expect.objectContaining({ role: null, tags: [] })]);
  });

  it.each(COVERED)('%s: the MCP doors refuse in one wording', async (name) => {
    const x = m[name];
    await seed(x, 'u');
    await seed(x, 'rt', { tags: ['specx'] });
    await seed(m.knowledge, 'mv', { tags: ['spec'] });
    const dead = await seed(x, 'dead', { tags: ['spec'], ...gone() });
    const doors: Array<[string, Record<string, unknown>]> = [
      ['hadron_create_node', { urn: nodeUrn(x, 'c'), name: 'n', content: 'x', tags: ['spec'] }],
      ['hadron_update_node', { urn: nodeUrn(x, 'u'), tags: ['spec'] }],
      ['hadron_create_parent_node', { urn: nodeUrn(x, 'p'), name: 'n', tags: ['spec'] }],
      ['hadron_create_parent_node', { urn: nodeUrn(x, 'u'), name: 'n', tags: ['spec'] }],
      ['hadron_move_node', { urn: nodeUrn(m.knowledge, 'mv'), targetUrn: nodeUrn(x, 'mv') }],
      ['hadron_restore_node', { nodeRef: dead.id }],
      ['hadron_replace_text', { nodeUrns: [nodeUrn(x, 'rt')], fields: ['tags'], oldText: 'specx', newText: 'spec' }],
    ];
    for (const [tool, args] of doors) expect([tool, await mcpText(tool, args)]).toEqual([tool, MCP_REFUSAL]);
    expect([await count(x), (await stored(x, 'u'))?.tags, (await stored(x, 'rt'))?.tags]).toEqual([2, [], ['specx']]);
  });

  it.each(COVERED)('%s: move, clone, fold, replace, undelete and revision restore refuse', async (name) => {
    const x = m[name];
    const p = await seed(m.knowledge, 'tree');
    const leaf = await seed(m.knowledge, 'tree:leaf', { role: 'spec' });
    expect(await gql(M.moveNode(null, { sourceRef: p.id, targetUrn: nodeUrn(x, 'tree') }, ctx()))).toBe(CODE);
    const tagged = await seed(m.knowledge, 's', { tags: ['spec'] });
    expect(await gql(M.cloneNode(null, { sourceRef: tagged.id, targetMemoryRef: x.id }, ctx()))).toBe(CODE);
    expect((await db.node.findUniqueOrThrow({ where: { id: leaf.id } })).memoryId).toBe(m.knowledge.id);
    const tgt = await seed(x, 'tgt', { tags: ['specx'] });
    expect(await gql(M.mergeNodes(null, { input: { source: tagged.id, target: tgt.id } }, ctx()))).toBe(CODE);
    expect(await gql(M.searchReplaceInNodes(null, { input: { nodeRefs: [tgt.id], fields: ['tags'], oldText: 'specx', newText: 'spec' } }, ctx()))).toBe(CODE);
    const dead = await seed(x, 'dead', { tags: ['spec'], ...gone() });
    expect(await gql(M.restoreNode(null, { nodeRef: dead.id }, ctx()))).toBe(CODE);
    const r = await seed(x, 'r', { tags: ['spec'] });
    expect(await gql(M.updateNode(null, { input: { ref: r.id, tags: [] } }, ctx()))).toBe('ADMITTED');
    const rev = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: r.id, tags: { has: 'spec' } } });
    expect(await gql(M.restoreNodeRevision(null, { nodeRevRef: rev.id }, ctx()))).toBe(CODE);
    expect([await count(x), (await stored(x, 'tgt'))?.tags, (await stored(x, 'r'))?.tags]).toEqual([2, ['specx'], []]);
  });

  it('importNode and createChannel do not revive a deleted spec in a covered memory', async () => {
    await seed(m.personal, 'imp', { tags: ['spec'], ...gone() });
    expect(await gql(M.importNode(null, { input: { memoryRef: m.personal.id, loc: 'imp', content: 'text', contentType: 'text/markdown' } }, ctx()))).toBe(CODE);
    await seed(m.appShared, 'talk', { nodeType: 'chat', tags: ['spec'], ...gone() });
    expect(await gql(M.createChannel(null, { input: { memoryRef: m.appShared.id, loc: 'talk', name: 'Talk' } }, ctx()))).toBe(CODE);
  });

  it('a spec the memory already holds stays editable, movable inside it and out of it, and can be unmarked', async () => {
    const held = await seed(m.personal, 'h', { role: 'spec', tags: ['spec'] });
    expect(await gql(M.updateSpecNode(null, { input: { ref: held.id, content: 'edited' } }, ctx()))).toBe('ADMITTED');
    expect(await gql(M.moveNode(null, { sourceRef: held.id, targetUrn: nodeUrn(m.personal, 'h2') }, ctx()))).toBe('ADMITTED');
    expect(await gql(M.moveNode(null, { sourceRef: held.id, targetUrn: nodeUrn(m.private, 'h') }, ctx()))).toBe(CODE);
    expect(await gql(M.moveNode(null, { sourceRef: held.id, targetUrn: nodeUrn(m.knowledge, 'h') }, ctx()))).toBe('ADMITTED');
    const t = await seed(m.appShared, 'tg', { tags: ['spec'] });
    expect(await mcpText('hadron_update_node', { urn: nodeUrn(m.appShared, 'tg'), content: 'again' })).toBe('ADMITTED');
    expect(await gql(M.updateNode(null, { input: { ref: t.id, tags: [] } }, ctx()))).toBe('ADMITTED');
  });

  it('look-alikes are admitted', async () => {
    for (const [i, data] of [{ role: 'specification' }, { tags: ['specs', 'Spec'] }, { role: 'note', tags: ['x'] }].entries()) {
      expect(await gql(M.createNode(null, { input: { memoryRef: m.personal.id, loc: `l${i}`, name: 'n', ...data } }, ctx()))).toBe('ADMITTED');
    }
  });
});

describe('#6248 the refusal comes after the access gates', () => {
  it('a caller who cannot read the memory gets the same MEMORY_NOT_FOUND with and without the spec tag', async () => {
    for (const name of COVERED) {
      const ask = (tags: string[]) => M.createNode(null, { input: { memoryRef: m[name].id, loc: 'o', name: 'n', tags } }, as(outsiderId)).then(() => 'ADMITTED', (e) => [e.name, e.extensions?.code, e.message]);
      const without = await ask([]);
      expect([name, await ask(['spec'])]).toEqual([name, without]);
      expect([name, without[0]]).toEqual([name, 'MemoryNotFoundError']);
    }
  });

  it('a caller who can read but not write gets the write refusal, the same with and without the spec tag', async () => {
    await db.orgMember.create({ data: { organizationId: orgId, userId: outsiderId, role: 'READER' } });
    await db.memoryShare.create({ data: { memoryId: m.personal.id, granteeId: outsiderId, grantorId: adminId, role: 'reader' } as never });
    const ask = (tags: string[]) => M.createNode(null, { input: { memoryRef: m.personal.id, loc: 'o', name: 'n', tags } }, as(outsiderId)).then(() => 'ADMITTED', (e) => [e.name, e.extensions?.code, e.message]);
    const without = await ask([]);
    expect(await ask(['spec'])).toEqual(without);
    expect([without === ('ADMITTED' as never), without[0], without[1] === CODE]).toEqual([false, expect.not.stringMatching('MemoryNotFoundError'), false]);
  });
});

describe('#6248 whole-memory doors', () => {
  const PERSONAL = ['personal', 'private'] as const;

  it.each(PERSONAL)('cloneMemory of a %s memory that still holds a spec refuses and creates nothing; without one it clones', async (name) => {
    const n = await seed(m[name], 'a', { role: 'spec' });
    const before = await db.memory.count();
    expect(await gql(M.cloneMemory(null, { ref: m[name].id, targetUrn: memUrn('copy') }, ctx()))).toBe(CODE);
    expect(await db.memory.count()).toBe(before);
    await db.node.update({ where: { id: n.id }, data: { role: null } });
    expect(await gql(M.cloneMemory(null, { ref: m[name].id, targetUrn: memUrn('copy') }, ctx()))).toBe('ADMITTED');
  });

  it.each(PERSONAL)('extractParentNodeToMemory from a %s memory refuses a subtree with a spec, copied or moved, and creates nothing', async (name) => {
    await seed(m[name], 'other');
    const p = await seed(m[name], 'p');
    await seed(m[name], 'p:leaf', { tags: ['spec'] });
    const before = await db.memory.count();
    for (const move of [false, true]) {
      expect(await gql(M.extractParentNodeToMemory(null, { parentRef: p.id, targetUrn: memUrn('ex'), move }, ctx()))).toBe(CODE);
    }
    expect([await db.memory.count(), await count(m[name])]).toEqual([before, 3]);
    await db.node.updateMany({ where: { memoryId: m[name].id }, data: { tags: [] } });
    expect(await gql(M.extractParentNodeToMemory(null, { parentRef: p.id, targetUrn: memUrn('ex') }, ctx()))).toBe('ADMITTED');
  });

  it('a clone or an extract of an App\'s knowledge memory makes a free-standing one, which takes the spec', async () => {
    const p = await seed(m.appKnowledge, 'p', { role: 'spec' });
    expect(await gql(M.cloneMemory(null, { ref: m.appKnowledge.id, targetUrn: memUrn('copy') }, ctx()))).toBe('ADMITTED');
    expect(await gql(M.extractParentNodeToMemory(null, { parentRef: p.id, targetUrn: memUrn('ex') }, ctx()))).toBe('ADMITTED');
  });

  it.each(['appKnowledge', 'appGroup', 'appPersonal', 'personal', 'private'] as const)(
    'mergeMemories into %s refuses a spec that would move in, and moves nothing', async (name) => {
      for (let i = 0; i < 3; i++) await seed(m.knowledge, `a${i}`);
      await seed(m.knowledge, 'z', { tags: ['spec'] });
      expect(await gql(M.mergeMemories(null, { input: { source: m.knowledge.id, target: m[name].id } }, ctx()))).toBe(CODE);
      expect([await count(m.knowledge), await count(m[name])]).toEqual([4, 0]);
    });

  it('mergeMemories keeps answering ROLE_GOVERNED for a node with the spec role, whatever the target', async () => {
    await seed(m.knowledge, 'z', { role: 'spec' });
    for (const target of [m.personal, m.group]) expect(await gql(M.mergeMemories(null, { input: { source: m.knowledge.id, target: target.id } }, ctx()))).toBe('ROLE_GOVERNED');
  });

  it('mergeMemories refuses a fold that would bring the spec tag onto a plain node, and admits it when tags are not folded', async () => {
    await seed(m.knowledge, 'a', { tags: ['spec'] });
    await seed(m.personal, 'a', { tags: ['x'] });
    const merge = (include?: string[]) => gql(M.mergeMemories(null, { input: { source: m.knowledge.id, target: m.personal.id, ...(include ? { include } : {}) } }, ctx()));
    expect(await merge()).toBe(CODE);
    expect([await count(m.knowledge), (await stored(m.personal, 'a'))?.tags]).toEqual([1, ['x']]);
    expect(await merge(['CONTENT'])).toBe('ADMITTED');
    expect((await stored(m.personal, 'a'))?.tags).toEqual(['x']);
  });

  it('mergeMemories folds onto a spec the target already holds, and merges specs into a free-standing memory', async () => {
    await seed(m.knowledge, 'a', { tags: ['spec'] });
    await seed(m.personal, 'a', { tags: ['spec'] });
    expect(await gql(M.mergeMemories(null, { input: { source: m.knowledge.id, target: m.personal.id } }, ctx()))).toBe('ADMITTED');
    expect(await gql(M.mergeMemories(null, { input: { source: m.personal.id, target: m.group.id } }, ctx()))).toBe('ADMITTED');
    expect((await stored(m.group, 'a'))?.tags).toEqual(['spec']);
  });

  it('mergeMemories refuses before its first batch commits, whether the spec sits in a later batch or in the later fold phase', async () => {
    const merge = () => gql(mergeMemoryGraph(db, {
      sourceMemoryId: m.knowledge.id, targetMemoryId: m.personal.id, fields: new Set(['CONTENT', 'TAGS']), deleteSourceMem: false,
      editor: { userId: adminId, info: 'test' }, ownerLimitCaller: null, batchSize: 1,
    } as never));
    for (const loc of ['a', 'b']) await seed(m.knowledge, loc);
    const last = await seed(m.knowledge, 'z', { tags: ['spec'] });
    expect([await merge(), await count(m.knowledge), await count(m.personal)]).toEqual([CODE, 3, 0]);
    await db.node.update({ where: { id: last.id }, data: { loc: 'fold' } });
    await seed(m.personal, 'fold');
    expect([await merge(), await count(m.knowledge), await count(m.personal)]).toEqual([CODE, 3, 1]);
  });

  /** Run the merge and mark `loc` of the source as a spec once the preflight has read it and the batch waits for its row. */
  async function markedDuringMerge(loc: string): Promise<string> {
    let answer!: Promise<string>;
    const n = (await stored(m.knowledge, loc))!;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${n.id} FOR UPDATE`;
      answer = gql(mergeMemoryGraph(db, {
        sourceMemoryId: m.knowledge.id, targetMemoryId: m.personal.id, fields: new Set(['CONTENT', 'TAGS']), deleteSourceMem: false,
        editor: { userId: adminId, info: 'test' }, ownerLimitCaller: null,
      } as never));
      await someoneWaits('the merge never waited for the node row');
      await tx.node.update({ where: { id: n.id }, data: { tags: ['spec'] } });
    }, { timeout: 20_000 });
    return answer;
  }
  it('a relocate batch judges the locked rows: a spec marked after the preflight does not move in', async () => {
    await seed(m.knowledge, 'late');
    expect(await markedDuringMerge('late')).toBe(CODE);
    expect([await count(m.knowledge), await count(m.personal)]).toEqual([1, 0]);
  });
  it('a fold batch judges the locked rows: a tag added after the preflight does not fold in', async () => {
    await seed(m.knowledge, 'late');
    await seed(m.personal, 'late');
    expect(await markedDuringMerge('late')).toBe(CODE);
    expect([await count(m.knowledge), (await stored(m.personal, 'late'))?.tags]).toEqual([1, []]);
  });
});

describe('#6248 a memory\'s class changing while it holds a spec', () => {
  const toPerson = (x: Mem, targetClass: string, more: Record<string, unknown> = {}) =>
    M.transferMemoryOwnership(null, { memoryRef: x.id, userRef: adminId, targetClass, ...more }, ctx());

  it.each(['personal', 'private'])('transferMemoryOwnership of a knowledge memory to class %s refuses, and the preview names the blocker', async (targetClass) => {
    const n = await seed(m.knowledge, 'secret-loc', { role: 'spec' });
    const preview = await toPerson(m.knowledge, targetClass, { dryRun: true });
    expect(preview).toMatchObject({ canApply: false, blockers: [{ code: CODE, message: MESSAGE }] });
    expect(await gql(toPerson(m.knowledge, targetClass))).toBe(CODE);
    expect(await row(m.knowledge)).toMatchObject({ class: 'knowledge', organizationId: orgId, userId: null });
    await db.node.update({ where: { id: n.id }, data: gone() });
    expect(await gql(toPerson(m.knowledge, targetClass))).toBe('ADMITTED');
    expect(await row(m.knowledge)).toMatchObject({ class: targetClass, userId: adminId });
  });

  it('a group memory refuses too', async () => {
    await seed(m.group, 'a', { tags: ['spec'] });
    expect(await gql(toPerson(m.group, 'personal', { resetGroupMembers: true }))).toBe(CODE);
  });

  it('a personal memory that already holds a spec can be moved out to a knowledge memory', async () => {
    await seed(m.personal, 'a', { role: 'spec' });
    const mine = (await db.memory.update({ where: { id: m.personal.id }, data: { organizationId: null, ownerUserId: adminId, urn: 'sa-admin:mine' } })).id;
    expect(await gql(M.transferMemoryOwnership(null, { memoryRef: mine, orgRef: orgId, targetClass: 'knowledge' }, ctx()))).toBe('ADMITTED');
  });

  it('the transfer sees a spec that commits while it waits for the memory row', async () => {
    let answer!: Promise<string>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${m.knowledge.id} FOR SHARE`;
      await tx.node.create({ data: { id: generateId(), memoryId: m.knowledge.id, loc: 'late', name: 'late', tags: ['spec'] } as never });
      answer = gql(toPerson(m.knowledge, 'personal'));
      await someoneWaits('the transfer never waited for the writer');
    }, { timeout: 20_000 });
    expect(await answer).toBe(CODE);
    expect((await row(m.knowledge)).class).toBe('knowledge');
  });

  it('a caller without access to the memory learns nothing from the transfer', async () => {
    const ask = () => M.transferMemoryOwnership(null, { memoryRef: m.knowledge.id, userRef: outsiderId, targetClass: 'personal', dryRun: true }, as(outsiderId)).then(() => 'ADMITTED', (e) => [e.name, e.extensions?.code, e.message]);
    const without = await ask();
    await seed(m.knowledge, 'a', { role: 'spec' });
    expect(await ask()).toEqual(without);
    expect(without).not.toBe('ADMITTED');
  });
});
