/**
 * #1885 (cor:dmo:050:14) — a search of an Agent's effective system memory ranks and pages the effective memory.
 *
 * An effective memory is the Agent's own nodes plus what it inherits from its bases; a base's boot prompts and the
 * nodes the child overrides are left out. Every leg of `findNodes` applies that inside its statement, before ranking
 * and paging, so a page holds `limit` rows whenever that many match, and `hasMore` (#7093) is the effective memory's
 * answer: the same with and without a match that the memory leaves out.
 *
 * Same fixture and reader as `resolvers.effectiveSystemMemory1885.test.ts`.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { EmbeddingClient } from '../../../core/lib/embedding/index.js';
import { setEmbeddingClientForTests, resetEmbeddingClientForTests } from '../../../core/lib/embedding/index.js';
import { embedNode } from '../../../core/jobs/embedNodes.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';

const Q = resolvers.Query as any;

let org: { id: string; urn: string };
let reader: string;
let engineer: { mem: string };
let backend: { mem: string };
const ids: Record<string, string> = {};
const names = () => Object.fromEntries(Object.entries(ids).map(([name, id]) => [id, name]));

const ctx = (): Context => ({ workerCredential: null, db, userId: reader, roles: ['READER'] });

async function agent(slug: string, base?: { id: string }) {
  const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: `${slug} system`, urn: `${org.urn}:${slug}-system` } });
  const a = await db.agent.create({
    data: { organizationId: org.id, name: slug, urn: `${org.urn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: base?.id ?? null },
  });
  return { id: a.id, mem: mem.id };
}

async function node(key: string, memoryId: string, loc: string, data: { role?: string; isRunnable?: boolean } = {}) {
  ids[key] = (await db.node.create({ data: {
    memoryId, loc, name: key, content: key, role: data.role ?? null, isRunnable: data.isRunnable ?? null, properties: { rank: loc },
  } })).id;
}

type Answer = {
  hits: Array<{ node: { id: string } }>; passages: Array<{ parentNodeId: string }>;
  total: number | null; hasMore: boolean | null; reason: string | null; degraded: string | null;
};
/** One `findNodes` call over the child's system memory, every node type, in loc order unless the call says otherwise. */
async function find(args: Record<string, unknown>, filter: Record<string, unknown> = {}) {
  const res: Answer = await Q.findNodes({}, { sort: 'loc', ...args, filter: { memoryRefs: [backend.mem], allNodeTypes: true, ...filter } }, ctx());
  const name = names();
  return {
    page: res.hits.map((h) => name[h.node.id] ?? h.node.id),
    passages: res.passages.map((p) => name[p.parentNodeId] ?? p.parentNodeId),
    total: res.total, hasMore: res.hasMore, reason: res.reason, degraded: res.degraded,
  };
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Eff', urn: `effpage-${n}.example` }, select: { id: true, urn: true } });
  reader = (await db.user.create({ data: { handle: `effpage-reader-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
  const eng = await agent('engineer');
  const back = await agent('backend-engineer', eng);
  engineer = eng;
  backend = back;
  const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: back.id } });
  await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });

  // In loc order: notes:own (own), prompts:boot (the base's boot prompt, left out), tasks:open-pr (the base's, overridden,
  // left out; and the child's own), tasks:ship (inherited).
  await node('backOwn', backend.mem, 'notes:own');
  await node('engBoot', engineer.mem, 'prompts:boot', { role: 'boot-prompt' });
  await node('engOpenPr', engineer.mem, 'tasks:open-pr', { isRunnable: true });
  await node('backOpenPr', backend.mem, 'tasks:open-pr', { isRunnable: true });
  await node('engShip', engineer.mem, 'tasks:ship', { isRunnable: true });
});

describe('#1885 a search of an effective memory pages the effective memory', () => {
  it('the footing: the effective memory is three nodes', async () => {
    expect(await Q.memory({}, { ref: engineer.mem }, ctx())).toBeNull();
    expect((await find({ limit: 20 })).page).toEqual(['backOwn', 'backOpenPr', 'engShip']);
  });

  it.each([
    ['keyword', 'backOwn OR backOpenPr OR engShip OR engBoot', 'backOwn OR backOpenPr OR engShip OR zzznothing'],
    ['keyword', 'backOwn OR backOpenPr OR engShip OR engOpenPr', 'backOwn OR backOpenPr OR engShip OR zzznothing'],
    ['regex', 'backOwn|backOpenPr|engShip|engBoot', 'backOwn|backOpenPr|engShip|zzznothing'],
    ['regex', 'backOwn|backOpenPr|engShip|engOpenPr', 'backOwn|backOpenPr|engShip|zzznothing'],
  ])('%s: every page is full and is a page of the effective memory (%s)', async (mode, withLeftOut, without) => {
    // A regex search is admitted ten times a minute per caller (#5486): eight calls here, twelve for keyword.
    for (const limit of mode === 'regex' ? [1, 2] : [1, 2, 3]) {
      for (const offset of [0, 1]) {
        const expected = ['backOwn', 'backOpenPr', 'engShip'].slice(offset, offset + limit);
        const answer = await find({ query: withLeftOut, mode, limit, offset });
        // Three rows match in the effective memory: more remain exactly while the page ends before the third.
        expect([mode, limit, offset, answer.page, answer.hasMore]).toEqual([mode, limit, offset, expected, offset + limit < 3]);
        // The whole answer, hasMore included, is the one a query gets that matches no left-out node.
        expect([mode, limit, offset, answer]).toEqual([mode, limit, offset, await find({ query: without, mode, limit, offset })]);
      }
    }
  });

  it.each([
    'backOwn OR backOpenPr OR engShip OR engBoot',
    'backOwn OR backOpenPr OR engShip OR engOpenPr',
  ])('hybrid, here its keyword half (no embedding service answers): full pages of the effective memory (%s)', async (query) => {
    const effective = ['backOpenPr', 'backOwn', 'engShip'];
    const whole = await find({ sort: undefined, query, mode: 'hybrid', limit: 3 });
    expect([whole.degraded, whole.hasMore]).toEqual(['embedding_unavailable', null]); // the keyword half alone answered; hybrid does not say whether more rows exist
    expect([...whole.page].sort()).toEqual(effective);
    const control = await find({ sort: undefined, query: 'backOwn OR backOpenPr OR engShip OR zzznothing', mode: 'hybrid', limit: 3 });
    expect({ ...whole, page: [...whole.page].sort() }).toEqual({ ...control, page: [...control.page].sort() });
    for (const limit of [1, 2]) {
      const answer = await find({ sort: undefined, query, mode: 'hybrid', limit });
      expect([limit, answer.page.length, answer.page.every((name) => effective.includes(name))]).toEqual([limit, limit, true]);
    }
  });

  it('the filtered list (direct children, a property sort, a where predicate): full pages of the effective memory', async () => {
    // Direct children of `tasks`: the child's own open-pr and the inherited ship; the base's overridden open-pr is left out.
    // `hasMore` counts those two rows: a third child, the left-out one, is never the row past the page.
    const children = async (limit: number, offset = 0) => { const a = await find({ limit, offset }, { childrenOf: 'tasks' }); return [a.page, a.hasMore]; };
    expect(await children(2)).toEqual([['backOpenPr', 'engShip'], false]);
    expect(await children(1)).toEqual([['backOpenPr'], true]);
    expect(await children(1, 1)).toEqual([['engShip'], false]);
    // A property sort and a where predicate, page by page.
    for (const limit of [1, 2, 3]) {
      for (const offset of [0, 1]) {
        const expected = ['backOwn', 'backOpenPr', 'engShip'].slice(offset, offset + limit);
        const sorted = await find({ sort: undefined, sortProperty: { path: ['rank'] }, limit, offset });
        expect(['sortProperty', limit, offset, sorted.page, sorted.hasMore]).toEqual(['sortProperty', limit, offset, expected, offset + limit < 3]);
        const where = await find({ limit, offset }, { where: { path: ['rank'], exists: true } });
        expect(['where', limit, offset, where.page, where.hasMore]).toEqual(['where', limit, offset, expected, offset + limit < 3]);
      }
    }
    // The count (given for a list without a query only) agrees with the pages, in each form of the list.
    expect((await find({ limit: 1, includeTotal: true }, { where: { path: ['rank'], exists: true } })).total).toBe(3);
    expect((await find({ limit: 1, includeTotal: true, sort: undefined, sortProperty: { path: ['rank'] } })).total).toBe(3);
    expect((await find({ limit: 1, includeTotal: true }, { childrenOf: 'tasks' })).total).toBe(2);
    expect((await find({ limit: 1, includeTotal: true })).total).toBe(3);
  });

  it('the plain list pages the same three rows', async () => {
    for (const limit of [1, 2, 3]) {
      for (const offset of [0, 1]) {
        const answer = await find({ limit, offset });
        expect([limit, offset, answer.page, answer.hasMore]).toEqual([limit, offset, ['backOwn', 'backOpenPr', 'engShip'].slice(offset, offset + limit), offset + limit < 3]);
      }
    }
  });
});

describe('#1885 the vector legs page the effective memory too', () => {
  // The two left-out nodes embed exactly where every query does; the three nodes of the effective memory a little farther
  // off. So the left-out two are the nearest rows, and a page that ranked them would hold them or come back short.
  const ofEffective = (text: string) => /backOwn|backOpenPr|engShip/.test(text) && !/ OR /.test(text);
  const embedded: string[] = [];
  const stub: EmbeddingClient = {
    provider: 'test', model: 'stub-model', dim: 768,
    async embed(texts: string[]) {
      embedded.push(...texts);
      return texts.map((text) => { const v = new Array(768).fill(0); v[1] = 1; if (ofEffective(text)) v[2] = 0.2; return v; });
    },
  };
  const effective = ['backOpenPr', 'backOwn', 'engShip'];
  const embeddingUrlBefore = process.env.EMBEDDING_API_URL;

  beforeEach(async () => {
    process.env.EMBEDDING_API_URL = 'http://stub.local/api/embed';
    setEmbeddingClientForTests(stub);
    embedded.length = 0;
    await db.memory.updateMany({ where: { id: { in: [engineer.mem, backend.mem] } }, data: { vectorIndexEnabled: true, embeddingSource: 'contentChunks' } });
    for (const id of Object.values(ids)) {
      await db.node.update({ where: { id }, data: { embeddingWorkToken: randomUUID(), embeddingPendingAt: new Date() } });
      expect(await embedNode(db, id)).toBe('embedded');
    }
  });
  afterAll(() => {
    resetEmbeddingClientForTests();
    if (embeddingUrlBefore === undefined) delete process.env.EMBEDDING_API_URL; else process.env.EMBEDDING_API_URL = embeddingUrlBefore;
  });

  it('the footing: three of the five node texts embed farther off, the two left-out ones at the query', async () => {
    const nodeTexts = embedded.filter((text) => !/ OR /.test(text) && text !== 'q');
    expect([nodeTexts.filter(ofEffective).length, nodeTexts.filter((text) => !ofEffective(text)).length]).toEqual([3, 2]);
  });

  it('passages: every page is full and holds passages of the effective memory only', async () => {
    const whole = await find({ sort: undefined, query: 'q', mode: 'vector', granularity: 'chunk', limit: 20 });
    expect([...whole.passages].sort()).toEqual(effective);
    for (const limit of [1, 2, 3]) {
      const answer = await find({ sort: undefined, query: 'q', mode: 'vector', granularity: 'chunk', limit });
      expect([limit, answer.passages.length, answer.passages.every((name) => effective.includes(name))]).toEqual([limit, limit, true]);
    }
  });

  it.each(['vector', 'hybrid'])('%s over nodes, both halves answering: full pages of the effective memory', async (mode) => {
    const query = 'backOwn OR backOpenPr OR engShip OR engBoot OR engOpenPr';
    const whole = await find({ sort: undefined, query, mode, limit: 20 });
    expect([mode, whole.degraded, [...whole.page].sort()]).toEqual([mode, null, effective]);
    for (const limit of [1, 2, 3]) {
      const answer = await find({ sort: undefined, query, mode, limit });
      expect([mode, limit, answer.page.length, answer.page.every((name) => effective.includes(name))]).toEqual([mode, limit, limit, true]);
    }
  });
});
