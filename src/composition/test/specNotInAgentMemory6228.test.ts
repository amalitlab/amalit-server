/**
 * #6228 — an Agent's own system memory holds no specs: what every door that could put one there answers.
 *
 * The owner's ruling (QEF, answer A): "every spec node, draft or minted: an Agent's memory holds no spec at all". A spec
 * node is one tagged `spec`, or with the role `spec` or `spec.*`. Scope (Proposed): the Agent's OWN system memory, not an
 * App's install memory; new arrivals only, so what such a memory already holds stays editable (#6229 counts it).
 *
 * Every door is asked through its real entry. The Git sync has its own file, because it replaces `child_process`:
 * `src/tools/gh/integrations/github/syncGraphFromGithub.specPlacement6228.test.ts`.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { assertSpecPlacement, isSpecArrival, SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_MESSAGE } from '../../modules/core/lib/specPlacement.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const CODE = 'SPEC_NOT_ALLOWED_IN_AGENT_MEMORY';
const ORG_URN = 'spec-place.example';

/** The three shapes of a spec node (cor:dmo:120: a draft has no approval; an approved one was signed off). */
const SPECS = {
  draft: { role: 'spec' },
  'draft sub-role': { role: 'spec.law' },
  approved: { role: 'spec', approvedRevNo: 1, approvedByInfo: 'test', approvedAt: new Date('2026-01-01T00:00:00Z'), approvalHash: 'a'.repeat(64) },
  tagged: { tags: ['spec'] },
} as const;
const KINDS = Object.entries(SPECS) as Array<[keyof typeof SPECS, Record<string, unknown>]>;
/** Look-alikes: neither is a spec. */
const NOT_SPECS = [{ role: 'specification' }, { tags: ['specs', 'Spec'] }, { role: 'note', tags: ['x'] }];

type Mem = { id: string; urn: string };
let orgId: string;
let adminId: string;
let outsiderId: string;
let knowledge: Mem;
let other: Mem;
let system: Mem;
let system2: Mem;
let install: Mem;
let agentId: string;
let bareAgentId: string;

const as = (userId: string): Context => ({ db, userId, roles: [], clientId: `user:${userId}` }) as unknown as Context;
const ctx = () => as(adminId);
const nodeUrn = (m: Mem, loc: string) => `hrn:node:${m.urn}:${loc}`;
const stored = (m: Mem, loc: string) => db.node.findUnique({ where: { loc_memoryId: { loc, memoryId: m.id } } });
const seed = (m: Mem, loc: string, data: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId: m.id, loc, name: loc, content: `body of ${loc}`, ...data } as never });
const gone = () => ({ deletedAt: new Date(), deletedBy: adminId });
const classOf = async (m: Mem) => (await db.memory.findUniqueOrThrow({ where: { id: m.id } })).class;

async function gql(p: Promise<unknown>): Promise<string> {
  try { await p; return 'ADMITTED'; } catch (e) {
    if (e instanceof GraphQLError) return String(e.extensions?.code ?? 'NO_CODE');
    return `THROWN ${(e as Error).name}: ${(e as Error).message.slice(0, 160)}`;
  }
}
async function mcp(name: string, args: Record<string, unknown>): Promise<string> {
  const server = createTestableMcpServer({ workerCredential: null, userId: adminId, roles: [], clientId: `user:${adminId}` });
  let r: { content: Array<{ text: string }>; isError?: boolean };
  try { r = await server.callTool(name, args) as typeof r; } catch (e) {
    return e instanceof GraphQLError ? String(e.extensions?.code ?? 'NO_CODE') : `THROWN ${(e as Error).message.slice(0, 160)}`;
  }
  const text = r.content.map((c) => c.text).join('\n');
  if (!r.isError) return 'ADMITTED';
  return /^\[([a-z_]+)\]/.exec(text)?.[1]?.toUpperCase() ?? `REFUSED ${text.slice(0, 160)}`;
}

/** Wait until a session of this test database waits for a lock. */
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
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'Spec Org', urn: ORG_URN } })).id;
  const user = async (handle: string) => (await db.user.create({ data: { id: generateId(), handle, roles: [] } })).id;
  adminId = await user('sp-admin');
  outsiderId = await user('sp-outsider');
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  const memory = async (name: string, data: Record<string, unknown> = {}): Promise<Mem> => {
    const row = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `${ORG_URN}:${name}`, name, class: 'knowledge', ...data } as never });
    return { id: row.id, urn: row.urn };
  };
  const agent = async (name: string, systemMemoryId: string | null) =>
    (await db.agent.create({ data: { id: generateId(), organizationId: orgId, urn: `${ORG_URN}:${name}`, name, systemMemoryId } as never })).id;
  knowledge = await memory('know');
  other = await memory('know2');
  system = await memory('sys', { class: 'system', acceptsUploads: false });
  system2 = await memory('sys2', { class: 'system', acceptsUploads: false });
  agentId = await agent('agent', system.id);
  await agent('agent2', system2.id);
  bareAgentId = await agent('bare', null);
  const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, urn: `${ORG_URN}:app`, name: 'app' } as never });
  install = await memory('inst', { class: 'system', acceptsUploads: false, appId: app.id, isInstallMemory: true, installOfAgentId: agentId });
});
afterAll(async () => { await cleanDb(db); });

describe('#6228 promotion: a memory that holds a spec does not become an Agent\'s memory', () => {
  it.each(KINDS)('createAgent systemMemoryRef refuses a memory holding a %s spec, and changes nothing', async (_k, data) => {
    await seed(knowledge, 'a');
    await seed(knowledge, 'a:b', data);
    expect(await gql(M.createAgent(null, { orgRef: orgId, name: 'New', systemMemoryRef: knowledge.id }, ctx()))).toBe(CODE);
    expect(await classOf(knowledge)).toBe('knowledge');
    expect(await db.agent.count({ where: { systemMemoryId: knowledge.id } })).toBe(0);
  });

  it.each(KINDS)('updateAgent first attach refuses a memory holding a %s spec, and changes nothing', async (_k, data) => {
    await seed(knowledge, 'a', data);
    expect(await gql(M.updateAgent(null, { ref: bareAgentId, systemMemoryRef: knowledge.id }, ctx()))).toBe(CODE);
    expect(await classOf(knowledge)).toBe('knowledge');
    expect((await db.agent.findUniqueOrThrow({ where: { id: bareAgentId } })).systemMemoryId).toBeNull();
  });

  it('the message names no spec and gives no count', async () => {
    await seed(knowledge, 'secret-loc', { role: 'spec', name: 'Secret name' });
    const e = await M.createAgent(null, { orgRef: orgId, name: 'New', systemMemoryRef: knowledge.id }, ctx()).then(() => null, (x: GraphQLError) => x);
    expect(e?.extensions?.code).toBe(CODE);
    expect(e?.message).not.toMatch(/secret|\d/i);
    expect(Object.keys(e?.extensions ?? {})).toEqual(['code']);
  });

  it('a caller who cannot read the memory gets MEMORY_NOT_FOUND, the same answer with and without a spec', async () => {
    const own = (await db.organization.create({ data: { id: generateId(), name: 'Out', urn: 'spec-out.example' } })).id;
    await db.orgMember.create({ data: { organizationId: own, userId: outsiderId, role: 'ADMIN' } });
    const bare = (await db.agent.create({ data: { id: generateId(), organizationId: own, urn: 'spec-out.example:bare', name: 'bare' } as never })).id;
    const ask = async () => [
      await M.createAgent(null, { orgRef: own, name: 'New', systemMemoryRef: knowledge.id }, as(outsiderId)).catch((e) => [e.name, e.extensions?.code, e.message]),
      await M.updateAgent(null, { ref: bare, systemMemoryRef: knowledge.id }, as(outsiderId)).catch((e) => [e.name, e.extensions?.code, e.message]),
    ];
    const without = await ask();
    await seed(knowledge, 'a', { role: 'spec' });
    const withSpec = await ask();
    expect(withSpec).toEqual(without);
    // The typed error the wire answers as MEMORY_NOT_FOUND (resolvers.systemMemoryPromotionGate.test.ts pins its bytes).
    expect(withSpec.map((a) => a[0])).toEqual(['MemoryNotFoundError', 'MemoryNotFoundError']);
  });

  it('a caller who can read the memory but not write it gets the write refusal, the same with and without a spec', async () => {
    const own = (await db.organization.create({ data: { id: generateId(), name: 'Out', urn: 'spec-out.example' } })).id;
    await db.orgMember.create({ data: { organizationId: own, userId: outsiderId, role: 'ADMIN' } });
    await db.memory.update({ where: { id: knowledge.id }, data: { visibility: 'PUBLIC' } });
    const ask = () => M.createAgent(null, { orgRef: own, name: 'New', systemMemoryRef: knowledge.id }, as(outsiderId)).catch((e) => [e.name, e.extensions?.code, e.message]);
    const without = await ask();
    await seed(knowledge, 'a', { role: 'spec' });
    expect(await ask()).toEqual(without);
    expect(without[1]).not.toBe(CODE);
    expect(without[0]).not.toBe('MemoryNotFoundError');
  });

  it('a spec-free memory is promoted, look-alikes and a deleted spec included', async () => {
    for (const [i, data] of NOT_SPECS.entries()) await seed(knowledge, `n${i}`, data);
    await seed(knowledge, 'old', { role: 'spec', ...gone() });
    expect(await gql(M.createAgent(null, { orgRef: orgId, name: 'New', systemMemoryRef: knowledge.id }, ctx()))).toBe('ADMITTED');
    expect(await gql(M.updateAgent(null, { ref: bareAgentId, systemMemoryRef: other.id }, ctx()))).toBe('ADMITTED');
    expect([await classOf(knowledge), await classOf(other)]).toEqual(['system', 'system']);
  });

  /** Hold an uncommitted spec write (as a node writer does: memory row FOR SHARE), start `promote`, let it wait, commit. */
  async function raced(promote: () => Promise<unknown>): Promise<string> {
    let answer!: Promise<string>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${knowledge.id} FOR SHARE`;
      await tx.node.create({ data: { id: generateId(), memoryId: knowledge.id, loc: 'late', name: 'late', tags: ['spec'] } as never });
      answer = gql(promote());
      await someoneWaits('the promotion never waited for the writer');
    }, { timeout: 20_000 });
    return answer;
  }
  it('createAgent sees a spec that commits while the promotion waits', async () => {
    expect(await raced(() => M.createAgent(null, { orgRef: orgId, name: 'New', systemMemoryRef: knowledge.id }, ctx()))).toBe(CODE);
    expect(await classOf(knowledge)).toBe('knowledge');
  });
  it('updateAgent\'s locked re-check sees a spec that commits after its first check', async () => {
    expect(await raced(() => M.updateAgent(null, { ref: bareAgentId, systemMemoryRef: knowledge.id }, ctx()))).toBe(CODE);
    expect(await classOf(knowledge)).toBe('knowledge');
  });
});

describe('#6228 node doors: a spec does not arrive in an Agent\'s memory', () => {
  it('createSpecNode, reserveSpecCitation and allocateSpecNode refuse', async () => {
    expect(await gql(M.createSpecNode(null, { input: { memoryRef: system.id, loc: 'cor', name: 'n', role: 'spec' } }, ctx()))).toBe(CODE);
    expect(await gql(M.createSpecNode(null, { input: { memoryRef: system.id, loc: 'cor', name: 'n', role: 'spec.law' } }, ctx()))).toBe(CODE);
    expect(await gql(M.reserveSpecCitation(null, { memoryRef: system.id, loc: 'cor:abc' }, ctx()))).toBe(CODE);
    await seed(system, 'cor:xyz');
    expect(await gql(M.allocateSpecNode(null, { memoryRef: system.id, parentLoc: 'cor:xyz' }, ctx()))).toBe(CODE);
    expect(await db.node.count({ where: { memoryId: system.id } })).toBe(1);
  });

  it('updateSpecNode marking a plain node refuses', async () => {
    const n = await seed(system, 'p');
    expect(await gql(M.updateSpecNode(null, { input: { ref: n.id, role: 'spec' } }, ctx()))).toBe(CODE);
    expect((await stored(system, 'p'))?.role).toBeNull();
  });

  it('createNode and updateNode with the spec tag refuse; so does a create over a tombstone', async () => {
    expect(await gql(M.createNode(null, { input: { memoryRef: system.id, loc: 'c', name: 'n', tags: ['x', 'spec'] } }, ctx()))).toBe(CODE);
    await seed(system, 't', { tags: ['spec'], ...gone() });
    expect(await gql(M.createNode(null, { input: { memoryRef: system.id, loc: 't', name: 'n', tags: ['spec'] } }, ctx()))).toBe(CODE);
    const n = await seed(system, 'u');
    expect(await gql(M.updateNode(null, { input: { ref: n.id, tags: ['spec'] } }, ctx()))).toBe(CODE);
    expect([await stored(system, 'c'), (await stored(system, 't'))?.deletedAt, (await stored(system, 'u'))?.tags]).toEqual([null, expect.any(Date), []]);
  });

  it('a caller who cannot read, or cannot write, the Agent\'s memory gets that refusal, the same with and without the spec tag', async () => {
    const ask = (tags: string[]) => M.createNode(null, { input: { memoryRef: system.id, loc: 'o', name: 'n', tags } }, as(outsiderId)).then(() => 'ADMITTED', (e) => [e.name, e.extensions?.code, e.message]);
    const unreadable = await ask([]);
    expect(await ask(['spec'])).toEqual(unreadable);
    // A member of an App that has the Agent reads the Agent's memory and does not manage the Agent.
    const { appId } = await db.memory.findUniqueOrThrow({ where: { id: install.id } });
    await db.appAgent.create({ data: { appId: appId!, agentId } });
    await db.appMember.create({ data: { appId: appId!, userId: outsiderId, role: 'MEMBER' } });
    const unwritable = await ask([]);
    expect(await ask(['spec'])).toEqual(unwritable);
    expect([unreadable[0], unwritable[0] === 'MemoryNotFoundError']).toEqual(['MemoryNotFoundError', false]);
    for (const answer of [unreadable, unwritable]) {
      expect(answer).not.toBe('ADMITTED');
      expect(answer[1]).not.toBe(CODE);
    }
  });

  it('a writer that waits on a promotion sees the memory is an Agent\'s once it commits', async () => {
    let answer!: Promise<string>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${knowledge.id} FOR UPDATE`;
      await tx.memory.update({ where: { id: knowledge.id }, data: { class: 'system', acceptsUploads: false } });
      await tx.agent.update({ where: { id: bareAgentId }, data: { systemMemoryId: knowledge.id } });
      answer = gql(M.createNode(null, { input: { memoryRef: knowledge.id, loc: 'late', name: 'n', tags: ['spec'] } }, ctx()));
      await someoneWaits('the writer never waited for the promotion');
    }, { timeout: 20_000 });
    expect(await answer).toBe(CODE);
    expect(await stored(knowledge, 'late')).toBeNull();
  });

  it('importNode, which takes no role or tag, refuses to revive a deleted spec and imports anywhere else', async () => {
    const into = (loc: string) => gql(M.importNode(null, { input: { memoryRef: system.id, loc, content: 'text', contentType: 'text/markdown' } }, ctx()));
    await seed(system, 'imp', { tags: ['spec'], ...gone() });
    expect(await into('imp')).toBe(CODE);
    expect((await stored(system, 'imp'))?.deletedAt).toEqual(expect.any(Date));
    expect(await into('imp2')).toBe('ADMITTED');
  });

  it('MCP amalit_create_node, amalit_update_node and amalit_create_parent_node with the spec tag refuse', async () => {
    expect(await mcp('amalit_create_node', { urn: nodeUrn(system, 'mc'), name: 'n', content: 'x', tags: ['spec'] })).toBe(CODE);
    await seed(system, 'mu');
    expect(await mcp('amalit_update_node', { urn: nodeUrn(system, 'mu'), tags: ['spec'] })).toBe(CODE);
    expect(await mcp('amalit_create_parent_node', { urn: nodeUrn(system, 'mp'), name: 'Section', tags: ['spec'] })).toBe(CODE);
    await seed(system, 'mp2');
    expect(await mcp('amalit_create_parent_node', { urn: nodeUrn(system, 'mp2'), name: 'Section', tags: ['spec'] })).toBe(CODE);
    expect([await stored(system, 'mc'), (await stored(system, 'mu'))?.tags, await stored(system, 'mp'), (await stored(system, 'mp2'))?.tags]).toEqual([null, [], null, []]);
  });

  it('every MCP door answers the refusal as a typed text result, in the same words', async () => {
    const server = createTestableMcpServer({ workerCredential: null, userId: adminId, roles: [], clientId: `user:${adminId}` });
    await seed(system, 'x');
    await seed(system, 'rt', { tags: ['specx'] });
    await seed(knowledge, 'm', { tags: ['spec'] });
    const dead = await seed(system, 'dead', { tags: ['spec'], ...gone() });
    for (const [name, args] of [
      ['amalit_create_node', { urn: nodeUrn(system, 'y'), name: 'n', content: 'x', tags: ['spec'] }],
      ['amalit_update_node', { urn: nodeUrn(system, 'x'), tags: ['spec'] }],
      ['amalit_create_parent_node', { urn: nodeUrn(system, 'z'), name: 'n', tags: ['spec'] }],
      ['amalit_move_node', { urn: nodeUrn(knowledge, 'm'), targetUrn: nodeUrn(system, 'm') }],
      ['amalit_restore_node', { nodeRef: dead.id }],
      ['amalit_replace_text', { nodeUrns: [nodeUrn(system, 'rt')], fields: ['tags'], oldText: 'specx', newText: 'spec' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const r = await server.callTool(name, args).catch((e: Error) => ({ isError: 'THROWN', content: [{ text: e.message }] })) as { isError: unknown; content: Array<{ text: string }> };
      expect([name, r.isError, r.content.map((c) => c.text).join('\n')]).toEqual([name, true, `[spec_not_allowed_in_agent_memory] ${SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_MESSAGE}`]);
    }
  });

  it.each(KINDS)('GraphQL moveNode and MCP amalit_move_node refuse a %s spec, also under a plain parent', async (_k, data) => {
    const a = await seed(knowledge, 'a', data);
    expect(await gql(M.moveNode(null, { sourceRef: a.id, targetUrn: nodeUrn(system, 'a') }, ctx()))).toBe(CODE);
    expect(await mcp('amalit_move_node', { urn: nodeUrn(knowledge, 'a'), targetUrn: nodeUrn(system, 'a') })).toBe(CODE);
    const p = await seed(knowledge, 'tree');
    await seed(knowledge, 'tree:leaf', data);
    expect(await gql(M.moveNode(null, { sourceRef: p.id, targetUrn: nodeUrn(system, 'tree') }, ctx()))).toBe(CODE);
    expect(await db.node.count({ where: { memoryId: system.id } })).toBe(0);
  });

  it('a move between two Agents\' memories is an arrival in the second', async () => {
    const a = await seed(system2, 'a', { tags: ['spec'] });
    expect(await gql(M.moveNode(null, { sourceRef: a.id, targetUrn: nodeUrn(system, 'a') }, ctx()))).toBe(CODE);
  });

  it('mergeNodes folding the spec tag in, and searchReplaceInNodes rewriting a tag into it, refuse', async () => {
    const src = await seed(knowledge, 's', { tags: ['spec'] });
    const tgt = await seed(system, 'tgt', { tags: ['specx'] });
    expect(await gql(M.mergeNodes(null, { input: { source: src.id, target: tgt.id } }, ctx()))).toBe(CODE);
    expect(await gql(M.searchReplaceInNodes(null, { input: { nodeRefs: [tgt.id], fields: ['tags'], oldText: 'specx', newText: 'spec' } }, ctx()))).toBe(CODE);
    expect(await stored(system, 'tgt')).toMatchObject({ tags: ['specx'], content: 'body of tgt' });
  });

  it('restoreNodeRevision bringing the tag back refuses', async () => {
    const n = await seed(system, 'r', { tags: ['spec'] });
    await M.updateNode(null, { input: { ref: n.id, tags: [] } }, ctx());
    const rev = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: n.id, tags: { has: 'spec' } } });
    expect(await gql(M.restoreNodeRevision(null, { nodeRevRef: rev.id }, ctx()))).toBe(CODE);
    expect((await stored(system, 'r'))?.tags).toEqual([]);
  });

  it('an undelete refuses: a spec deleted before the memory was promoted does not come back in it', async () => {
    const n = await seed(knowledge, 'd', { tags: ['spec'], ...gone() });
    await M.createAgent(null, { orgRef: orgId, name: 'New', systemMemoryRef: knowledge.id }, ctx());
    expect(await gql(M.restoreNode(null, { nodeRef: n.id }, ctx()))).toBe(CODE);
    expect(await mcp('amalit_restore_node', { nodeRef: n.id })).toBe(CODE);
    expect((await stored(knowledge, 'd'))?.deletedAt).toEqual(expect.any(Date));
  });

  it('createChannel at a deleted chat root refuses when the root is a spec, and admits it when it is not', async () => {
    const make = (loc: string) => gql(M.createChannel(null, { input: { memoryRef: system.id, loc, name: 'Talk' } }, ctx()));
    await seed(system, 'talk', { nodeType: 'chat', tags: ['spec'], ...gone() });
    expect(await make('talk')).toBe(CODE);
    expect((await stored(system, 'talk'))?.deletedAt).toEqual(expect.any(Date));
    expect(await db.channel.count({ where: { memoryId: system.id } })).toBe(0);
    await seed(system, 'plain', { nodeType: 'chat', ...gone() });
    expect(await make('plain')).toBe('ADMITTED');
    await seed(system, 'up', { tags: ['spec'], ...gone() });
    expect(await make('up:talk')).toBe('ADMITTED');
    expect((await stored(system, 'up'))?.tags).toEqual([]);
  });
});

describe('#6228 Agent doors: clone and snapshot restore', () => {
  it.each(KINDS)('cloneAgent refuses to copy a %s spec into the new Agent\'s memory, and creates nothing', async (_k, data) => {
    await seed(system, 'a', data);
    const before = await db.memory.count();
    expect(await gql(M.cloneAgent(null, { source: agentId, target: orgId, slug: 'copy' }, ctx()))).toBe(CODE);
    expect([await db.memory.count(), await db.agent.count({ where: { urn: `${ORG_URN}:copy` } })]).toEqual([before, 0]);
  });

  /** Save a revision whose snapshot holds exactly `nodes`. */
  async function savedWith(nodes: Array<Record<string, unknown>>): Promise<string> {
    const { revisionLoc } = await M.createRevision({}, { agentRef: agentId }, ctx());
    const row = (await stored(system, revisionLoc))!;
    const data = row.data as { snapshot: Record<string, unknown> };
    await db.node.update({ where: { id: row.id }, data: { data: { ...data, snapshot: { ...data.snapshot, nodes, edges: [] } } as never } });
    return revisionLoc;
  }
  it('restoreRevision refuses a spec the memory does not hold now: made anew, revived, or retagged', async () => {
    const snap = (loc: string, x: Record<string, unknown>) => ({ loc, name: loc, nodeType: 'info', content: 'snap', tags: [], ...x });
    await seed(system, 'revived', { tags: ['spec'], ...gone() });
    await seed(system, 'live', { content: 'now' });
    for (const n of [snap('anew', { role: 'spec' }), snap('anew', { tags: ['spec'] }), snap('revived', { tags: ['spec'] }), snap('live', { tags: ['spec'] })]) {
      const revisionLoc = await savedWith([n]);
      expect([n.loc, await gql(M.restoreRevision({}, { agentRef: agentId, revisionLoc }, ctx()))]).toEqual([n.loc, CODE]);
    }
    expect(await stored(system, 'live')).toMatchObject({ content: 'now', deletedAt: null });
  });
  it('restoreRevision of a memory that holds no spec works as before', async () => {
    await seed(system, 'plain');
    const { revisionLoc } = await M.createRevision({}, { agentRef: agentId }, ctx());
    await db.node.updateMany({ where: { memoryId: system.id, loc: 'plain' }, data: { content: 'later' } });
    expect(await gql(M.restoreRevision({}, { agentRef: agentId, revisionLoc }, ctx()))).toBe('ADMITTED');
    expect(await stored(system, 'plain')).toMatchObject({ content: 'body of plain', deletedAt: null });
  });
  it('restoreRevision of a memory that holds the same spec today works as before', async () => {
    await seed(system, 'plain');
    await seed(system, 'held', { role: 'spec', tags: ['spec'] });
    const { revisionLoc } = await M.createRevision({}, { agentRef: agentId }, ctx());
    await db.node.updateMany({ where: { memoryId: system.id, loc: { in: ['plain', 'held'] } }, data: { content: 'later' } });
    expect(await gql(M.restoreRevision({}, { agentRef: agentId, revisionLoc }, ctx()))).toBe('ADMITTED');
    expect((await stored(system, 'plain'))?.content).toBe('body of plain');
    expect(await stored(system, 'held')).toMatchObject({ role: 'spec', tags: ['spec'], deletedAt: null });
  });
});

describe('#6228 doors that already cannot reach an Agent\'s memory keep their own refusal', () => {
  it('mergeMemories, cloneMemory and extractParentNodeToMemory refuse a system memory by class', async () => {
    await seed(knowledge, 'a', { role: 'spec' });
    const p = await seed(system, 'p', { tags: ['spec'] });
    expect(await gql(M.mergeMemories(null, { input: { source: knowledge.id, target: system.id } }, ctx()))).toBe('UNSUPPORTED_MEMORY_CLASS');
    expect(await gql(M.cloneMemory(null, { ref: system.id, targetUrn: `hrn:mem:${ORG_URN}:copy` }, ctx()))).toBe('UNSUPPORTED_MEMORY_CLASS');
    expect(await gql(M.extractParentNodeToMemory(null, { parentRef: p.id, targetUrn: `hrn:mem:${ORG_URN}:copy` }, ctx()))).toBe('UNSUPPORTED_MEMORY_CLASS');
  });
  it('a generic door naming the spec role keeps answering ROLE_GOVERNED', async () => {
    expect(await gql(M.createNode(null, { input: { memoryRef: system.id, loc: 'g', name: 'n', role: 'spec' } }, ctx()))).toBe('ROLE_GOVERNED');
    expect(await mcp('amalit_create_node', { urn: nodeUrn(system, 'g'), name: 'n', content: 'x', role: 'spec' })).toBe('ROLE_GOVERNED');
    const n = await seed(system, 'g2');
    for (const role of ['spec', 'spec.law']) expect(await gql(M.updateNode(null, { input: { ref: n.id, role } }, ctx()))).toBe('ROLE_GOVERNED');
    expect(await mcp('amalit_update_node', { urn: nodeUrn(system, 'g2'), role: 'spec' })).toBe('ROLE_GOVERNED');
    expect((await stored(system, 'g2'))?.role).toBeNull();
  });
});

describe('#6228 what stays as it was', () => {
  it('specs are written, moved and reserved in a knowledge memory', async () => {
    await M.createSpecNode(null, { input: { memoryRef: knowledge.id, loc: 'cor', name: 'n', role: 'spec', tags: ['spec'] } }, ctx());
    await M.reserveSpecCitation(null, { memoryRef: knowledge.id, loc: 'cor:abc' }, ctx());
    const n = (await stored(knowledge, 'cor'))!;
    expect(await gql(M.moveNode(null, { sourceRef: n.id, targetUrn: nodeUrn(other, 'cor') }, ctx()))).toBe('ADMITTED');
  });

  it('an App\'s install memory is not under this rule: it answers with #6248\'s code, the Agent\'s own with this one', async () => {
    const into = (m: Mem) => gql(assertSpecPlacement(db, { prior: null, next: { role: 'spec', tags: [], memoryId: m.id } }));
    expect([await into(install), await into(knowledge), await into(system)]).toEqual(['SPEC_NOT_ALLOWED_IN_MEMORY', 'ADMITTED', CODE]);
  });

  it('only a live spec of the same memory counts as already held', () => {
    const next = { role: 'spec', tags: [], memoryId: 'm' };
    const prior = { role: null, tags: ['spec'], memoryId: 'm', deletedAt: null };
    expect(isSpecArrival({ prior, next })).toBe(false);
    for (const p of [null, { ...prior, memoryId: 'other' }, { ...prior, deletedAt: new Date() }, { ...prior, tags: [] }]) expect(isSpecArrival({ prior: p, next })).toBe(true);
    expect(isSpecArrival({ prior, next: { ...next, role: null } })).toBe(false);
  });

  it('a spec an Agent\'s memory already holds stays editable, movable inside it, movable out, and can be unmarked', async () => {
    const held = await seed(system, 'h', { role: 'spec', tags: ['spec'] });
    expect(await gql(M.updateSpecNode(null, { input: { ref: held.id, content: 'edited' } }, ctx()))).toBe('ADMITTED');
    expect(await gql(M.moveNode(null, { sourceRef: held.id, targetUrn: nodeUrn(system, 'h2') }, ctx()))).toBe('ADMITTED');
    const t = await seed(system, 'tg', { tags: ['spec'] });
    expect(await gql(M.updateNode(null, { input: { ref: t.id, content: 'edited', tags: ['spec', 'more'] } }, ctx()))).toBe('ADMITTED');
    expect(await mcp('amalit_update_node', { urn: nodeUrn(system, 'tg'), content: 'again' })).toBe('ADMITTED');
    expect(await mcp('amalit_create_parent_node', { urn: nodeUrn(system, 'tg'), name: 'Section', tags: ['spec'] })).toBe('ADMITTED');
    expect(await gql(M.updateNode(null, { input: { ref: t.id, tags: [] } }, ctx()))).toBe('ADMITTED');
    expect(await gql(M.moveNode(null, { sourceRef: held.id, targetUrn: nodeUrn(knowledge, 'h') }, ctx()))).toBe('ADMITTED');
  });

  it('look-alikes are admitted in an Agent\'s memory', async () => {
    for (const [i, data] of NOT_SPECS.entries()) {
      expect(await gql(M.createNode(null, { input: { memoryRef: system.id, loc: `l${i}`, name: 'n', ...data } }, ctx()))).toBe('ADMITTED');
    }
  });
});
