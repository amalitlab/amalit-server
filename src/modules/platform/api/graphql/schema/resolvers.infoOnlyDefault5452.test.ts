/**
 * #5452 (hrn:node:hadronmemory.com:specs:cor:api:090:02) — an unqualified search includes `info` nodes only.
 *
 * Holger, 2026-11-28: "By default, the search should only include `info`." `record`, `task`, `parent`, `system`,
 * `chat-message` and any free-form type are reached by naming them. Pins, each red on main for the reason given:
 *  - the default, in every mode and on both surfaces (main returns every type but system and chat-message);
 *  - what does NOT change: an explicit type, `allNodeTypes`, an ask for instructions, access, memory-class SYSTEM,
 *    comments, soft-deleted rows;
 *  - the internal callers: the task matcher (no node-type filter), `findObjects` (no node-type default), the run
 *    search tool (info by default, `nodeTypes` names the rest);
 *  - the ONE helper: no source file reads the old constant any more.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { setEmbeddingClientForTests, resetEmbeddingClientForTests } from '../../../../core/lib/embedding/index.js';
import { upsertAbstractVector, upsertChunkVectors } from '../../../../core/services/embedding/vectors.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { runContext } from '../../../jobs/appRunDeps.js';
import { postgresRetrievalProvider } from '../../../../core/lib/retrieval/postgres.js';
import { listAgentTasks } from '../../../lib/agentDefinitionLists.js';
import { amalitFindNodes } from '../../../lib/runner/tools/memorySearchTools.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const Q = resolvers.Query as any;
const TYPES = ['info', 'record', 'task', 'parent', 'system', 'chat-message', 'widget'] as const;
let org: { id: string; urn: string };
let reader: string;
let kb: { id: string; urn: string };
let sysMem: { id: string };
const ctx = (): Context => ({ workerCredential: null, db, userId: reader, roles: ['READER'] });
const mcp = () => createTestableMcpServer({ userId: reader, roles: ['READER'], clientId: `user:${reader}` } as never);
const locsOf = (res: { hits: Array<{ node: { loc: string } }> }) => res.hits.map((h) => h.node.loc).sort();
const find = (args: Record<string, unknown>) => Q.findNodes(null, { limit: 100, ...args }, ctx());

const MODES: Array<[string, Record<string, unknown>]> = [
  ['browse', {}],
  ['keyword', { query: 'harbor', mode: 'keyword' }],
  ['regex', { query: 'harbor', mode: 'regex' }],
  ['vector', { query: 'harbor', mode: 'vector' }],
  ['hybrid', { query: 'harbor', mode: 'hybrid' }],
];
const DIM = 768;
const VECTOR = Array.from({ length: DIM }, (_, i) => (i === 0 ? 1 : 0));

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Info Only', urn: `infoonly5452-${n}.example` }, select: { id: true, urn: true } });
  reader = (await db.user.create({ data: { handle: `io-${n}`, githubId: 545200 + (n % 1000), githubUsername: `io-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'ADMIN' } });
  kb = await db.memory.create({ data: { class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id, name: 'kb', urn: `${org.urn}:kb`, vectorIndexEnabled: true }, select: { id: true, urn: true } });
  sysMem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: 'sys', urn: `${org.urn}:sys` }, select: { id: true } });
  for (const t of TYPES) {
    await db.node.create({ data: { memoryId: kb.id, loc: `n:${t}`, name: `harbor ${t}`, abstract: 'harbor', content: 'harbor body', nodeType: t, ...(t === 'chat-message' ? { seq: 1 } : {}) } });
  }
  await db.node.create({ data: { memoryId: kb.id, loc: 'n:gone', name: 'harbor gone', abstract: 'harbor', content: 'harbor body', nodeType: 'info', deletedAt: new Date() } });
  await db.node.create({ data: { memoryId: sysMem.id, loc: 'sysmem:info', name: 'harbor sysmem', abstract: 'harbor', content: 'harbor body', nodeType: 'info' } });
  vi.stubEnv('EMBEDDING_API_URL', 'http://stub.invalid');
  vi.stubEnv('EMBEDDING_BACKEND', 'http');
  setEmbeddingClientForTests({ provider: 'test', model: '5452', dim: DIM, embed: async (texts: string[]) => texts.map(() => VECTOR) } as never);
  for (const row of await db.node.findMany({ where: { memoryId: { in: [kb.id, sysMem.id] } }, select: { id: true, memoryId: true } })) {
    await upsertAbstractVector(db, { nodeId: row.id, memoryId: row.memoryId, provider: 'test', model: '5452', dim: DIM, embedding: VECTOR });
  }
});
afterEach(() => { vi.unstubAllEnvs(); resetEmbeddingClientForTests(); });

describe('#5452 the default is info only', () => {
  it.each(MODES)('%s: an unqualified findNodes returns only the info node', async (_m, args) => {
    const res = await find({ ...args, filter: { memoryRefs: [kb.id] } });
    expect(locsOf(res)).toEqual(['n:info']);
  });

  it.each(MODES)('%s: with no memory named, the memory-class SYSTEM default still leaves the system memory out', async (_m, args) => {
    const res = await find({ ...args, filter: { memoryClasses: undefined } });
    expect(locsOf(res)).toEqual(['n:info']);
  });

  it.each(MODES)('%s: GraphQL and MCP amalit_find_nodes answer the same unqualified search', async (_m, args) => {
    const gql = locsOf(await find({ ...args, filter: { memoryRefs: [kb.id] } }));
    const text = await mcp().callToolText('amalit_find_nodes', { query: (args.query as string) ?? '*', ...(args.mode ? { mode: args.mode } : {}), memoryUrn: kb.urn, limit: 100 });
    expect(gql).toEqual(['n:info']);
    for (const loc of gql) expect(text).toContain(loc);
    for (const t of TYPES.filter((x) => x !== 'info')) expect(text).not.toContain(`n:${t}`);
  });

  it('passage (chunk) search: an unqualified read returns passages of info nodes only, and a named type adds its own', async () => {
    // The info node's passage ranks LAST, so a passage statement without the default would fill a one-passage page with
    // another type, which hydration then drops: the page comes back empty.
    const farther = Array.from({ length: DIM }, (_, i) => (i < 2 ? 1 : 0));
    for (const row of await db.node.findMany({ where: { memoryId: kb.id }, select: { id: true, nodeType: true } })) {
      await upsertChunkVectors(db, row.id, [{ nodeId: row.id, memoryId: kb.id, provider: 'test', model: '5452', dim: DIM, chunkIndex: 0, charStart: 0, charEnd: 11, chunkText: 'harbor body', embedding: row.nodeType === 'info' ? farther : VECTOR }]);
    }
    const parents = async (filter: Record<string, unknown>) => {
      const res = await find({ query: 'harbor', mode: 'vector', granularity: 'chunk', limit: 1, filter: { memoryRefs: [kb.id], ...filter } });
      const nodes = await db.node.findMany({ where: { id: { in: res.passages.map((p: any) => p.parentNodeId) } }, select: { loc: true } });
      return nodes.map((x) => x.loc).sort();
    };
    expect(await parents({})).toEqual(['n:info']);
    expect(await parents({ nodeType: 'task' })).toEqual(['n:task']);
  });

  it.each(MODES)('%s: a COMMENTS or ALL content scope still returns comments, with no type named', async (_m, args) => {
    const target = await db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc: 'n:info', memoryId: kb.id } } });
    const made = await (resolvers.Mutation as any).createComment(null, { targetRef: target.id, body: 'harbor comment' }, ctx());
    await upsertAbstractVector(db, { nodeId: made.id, memoryId: kb.id, provider: 'test', model: '5452', dim: DIM, embedding: VECTOR });
    const types = async (filter: Record<string, unknown>) => (await find({ ...args, filter: { memoryRefs: [kb.id], ...filter } })).hits.map((h: any) => h.node.nodeType).sort();
    expect(await types({ contentScope: 'COMMENTS' })).toEqual(['comment']);
    expect(await types({ contentScope: 'ALL' })).toEqual(['comment', 'info']);
    expect(await types({})).toEqual(['info']);
  });

  it('childrenOf adds and removes no default: only the info child comes back', async () => {
    const res = await find({ filter: { memoryRefs: [kb.id], childrenOf: 'n' } });
    expect(locsOf(res)).toEqual(['n:info']);
  });

  it('locs and locPrefix narrow inside the info default, never outside it', async () => {
    const res = await find({ filter: { memoryRefs: [kb.id], locs: ['n:info', 'n:record', 'n:system'] } });
    expect(locsOf(res)).toEqual(['n:info']);
    expect(locsOf(await find({ filter: { memoryRefs: [kb.id], locPrefix: 'n:' } }))).toEqual(['n:info']);
  });
});

describe('#5452 explicit asks decide exactly as before', () => {
  it.each(MODES)('%s: nodeType names one type, including record, system and a free-form type', async (_m, args) => {
    for (const t of ['record', 'task', 'parent', 'system', 'widget', 'chat-message']) {
      expect(locsOf(await find({ ...args, filter: { memoryRefs: [kb.id], nodeType: t } })), t).toEqual([`n:${t}`]);
    }
  });

  it.each(MODES)('%s: nodeTypes is a union and is not widened by the default', async (_m, args) => {
    const res = await find({ ...args, filter: { memoryRefs: [kb.id], nodeTypes: ['task', 'info'] } });
    expect(locsOf(res)).toEqual(['n:info', 'n:task']);
  });

  it.each(MODES)('%s: allNodeTypes still lifts the whole node-type default; the deleted row stays out', async (_m, args) => {
    const res = await find({ ...args, filter: { memoryRefs: [kb.id], allNodeTypes: true } });
    expect(locsOf(res)).toEqual(TYPES.map((t) => `n:${t}`).sort());
  });

  it('a memory the caller cannot read gives the same empty answer', async () => {
    const stranger = (await db.user.create({ data: { handle: `st-${generateId()}`, roles: ['READER'] } })).id;
    const res = await Q.findNodes(null, { filter: { memoryRefs: [kb.id] }, limit: 10 }, { db, userId: stranger, roles: ['READER'] });
    expect(res.hits).toEqual([]);
  });
});

describe('#5452 asking for instructions keeps its all-types reach (#5485)', () => {
  it('isRunnable true returns a runnable node of any type but chat-message, and role task the same', async () => {
    for (const [loc, nodeType] of [['r:info', 'info'], ['r:system', 'system'], ['r:task', 'task'], ['r:chat', 'chat-message']] as const) {
      await db.node.create({ data: { memoryId: kb.id, loc, name: `harbor ${loc}`, abstract: 'harbor', nodeType, isRunnable: true, role: 'task', ...(nodeType === 'chat-message' ? { seq: 2 } : {}) } });
    }
    expect(locsOf(await find({ filter: { memoryRefs: [kb.id], isRunnable: true } }))).toEqual(['r:info', 'r:system', 'r:task']);
    expect(locsOf(await find({ filter: { memoryRefs: [kb.id], role: 'task' } }))).toEqual(['r:info', 'r:system', 'r:task']);
  });
});

describe('#5452 the internal callers name their types', () => {
  // A runnable task typed info, system and task, plus a runnable chat message, all linked into one tasks index.
  const seedMatcher = async () => {
    const agentMem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: 'bot system', urn: `${org.urn}:bot-system` } });
    const agent = await db.agent.create({ data: { organizationId: org.id, name: 'bot', urn: `${org.urn}:bot`, visibility: 'ORGANIZATION', systemMemoryId: agentMem.id } });
    const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    const index = await db.node.create({ data: { memoryId: agentMem.id, loc: 'tasks', name: 'tasks index', nodeType: 'system' } });
    const made: Record<string, string> = {};
    for (const t of ['info', 'system', 'task'] as const) {
      const row = await db.node.create({ data: { memoryId: agentMem.id, loc: `tasks:${t}`, name: `t-${t}`, nodeType: t, isRunnable: true, role: 'task', abstract: `Fix a failed deployment (${t})` } });
      made[t] = row.id;
      await db.edge.create({ data: { memoryId: agentMem.id, sourceId: row.id, targetId: index.id, name: `when deploying ${t}`, loc: `e-${t}` } });
    }
    // A runnable chat message linked into the index is not a task (the instruction ask keeps every type but chat-message).
    const chat = await db.node.create({ data: { memoryId: agentMem.id, loc: 'tasks:chat', name: 't-chat', nodeType: 'chat-message', seq: 9, isRunnable: true, role: 'task', abstract: 'Fix a failed deployment (chat)' } });
    await db.edge.create({ data: { memoryId: agentMem.id, sourceId: chat.id, targetId: index.id, name: 'when deploying chat', loc: 'e-chat' } });
    await db.agent.update({ where: { id: agent.id }, data: { tasksIndexRef: index.id } });
    return { agent, agentMem, made, chatId: chat.id };
  };

  it('the task matcher finds runnable tasks typed info, system and task by their abstract, in the keyword leg', async () => {
    const { agent, made } = await seedMatcher();
    const hits = await Q.agentTaskList({}, { ref: agent.id, phrase: 'deployment' }, ctx());
    expect(hits.map((h: any) => h.node.id).sort()).toEqual(Object.values(made).sort());
  });

  it('the task matcher scores runnable tasks typed info, system and task in the vector leg: the isRunnable filter lifts the info-only default there too', async () => {
    const { agent, agentMem, made, chatId } = await seedMatcher();
    // Every abstract carries a vector (the chat message too: it must still stay out), so the vector leg alone can score them.
    for (const id of [...Object.values(made), chatId]) {
      await upsertAbstractVector(db, { nodeId: id, memoryId: agentMem.id, provider: 'test', model: '5452', dim: DIM, embedding: VECTOR });
    }
    // The vector leg's own answer: the final ranking re-reads and drops the chat message whatever the leg returned, so
    // only the raw hits show the isRunnable filter (the instruction ask) at work on this leg.
    const spy = vi.spyOn(postgresRetrievalProvider, 'vectorSearch');
    try {
      const ranked = await listAgentTasks(db, ctx(), agent.id, agent.id, { phrase: 'deployment' });
      expect(spy).toHaveBeenCalledTimes(1);
      const legHits = (await spy.mock.results[0]!.value) as Array<{ nodeId: string }>;
      expect(legHits.map((h) => h.nodeId).sort()).toEqual(Object.values(made).sort()); // system and task kept, chat-message out
      expect(ranked.map((h) => h.node.id).sort()).toEqual(Object.values(made).sort());
      expect(ranked.every((h) => typeof h.score === 'number')).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('findObjects applies no node-type default: a record object counts, and so do system and chat-message objects', async () => {
    for (const t of TYPES) {
      await db.node.create({ data: { memoryId: kb.id, loc: `o:${t}`, name: `ticket ${t}`, nodeType: t, objectType: 'ticket', properties: {}, ...(t === 'chat-message' ? { seq: 3 } : {}) } });
    }
    const res = await Q.findObjects(null, { memoryRef: kb.id, type: 'ticket', limit: 50 }, ctx());
    expect(res.objects).toHaveLength(TYPES.length);
    expect(res.total).toBe(TYPES.length);
  });
});

describe('#5452 the run search tool', () => {
  it('returns info nodes by default; nodeTypes names the rest; an unknown key is still refused', async () => {
    const app = await db.app.create({ data: { id: generateId(), name: 'Run', urn: `${org.urn}:runapp`, organizationId: org.id } });
    const agent = await db.agent.create({ data: { id: generateId(), name: 'Run', urn: `${org.urn}:runagent`, organizationId: org.id } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });
    await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: kb.id, role: 'read' } });
    const run = await db.appRun.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, agentId: agent.id, userId: reader, triggerKind: 'MANUAL', entryNodeUrn: `hrn:node:${org.urn}:kb:flow`, status: 'RUNNING' } });
    const c = { db, run, principal: runContext(db, run), log: vi.fn() } as never;
    const urns = async (extra: Record<string, unknown>) => ((await amalitFindNodes.execute(c, { query: 'harbor', memoryUrn: `hrn:mem:${kb.urn}`, ...extra })) as { hits: Array<{ urn: string }> }).hits.map((h) => h.urn.split(':').pop());
    expect(await urns({})).toEqual(['info']);
    expect(await urns({ nodeTypes: ['record'] })).toEqual(['record']);
    await expect(amalitFindNodes.execute(c, { query: 'harbor', surprise: 1 } as never)).rejects.toThrow();
  });
});

describe('#5452 one helper, no second list', () => {
  // Anchored on this file, not on process.cwd(): the suite may run from any directory.
  const SRC = fileURLToPath(new URL('../../../../../', import.meta.url));
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? (f === 'generated' ? [] : walk(p)) : /\.ts$/.test(f) ? [p] : [];
  });
  // Comments may name the old constant (history); only code counts.
  const code = (p: string) => readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
  it('no source file keeps the old exclusion list or reads it; both default sites ask defaultNodeTypeClause', () => {
    for (const site of ['modules/core/lib/retrieval/postgres.ts', 'modules/core/api/graphql/schema/resolvers.query.node.ts']) {
      expect(code(join(SRC, site)), site).toContain('defaultNodeTypeClause(');
    }
    const readers = walk(SRC).filter((p) => !/\.test\.ts$/.test(p) && !p.endsWith('defaultNodeTypes.ts'))
      .filter((p) => /UNQUALIFIED_SEARCH_EXCLUDED_NODE_TYPES|defaultExcludedNodeTypes/.test(code(p)));
    expect(readers).toEqual([]);
  });
});
