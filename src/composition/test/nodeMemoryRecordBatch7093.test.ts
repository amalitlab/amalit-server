/**
 * #7093 — `Node.memory` on a page of nodes gates the page's memories with ONE shared batch, the batch the memories list
 * already hands the same record gate, instead of asking the whole gate once per distinct memory.
 *
 * Pinned here, on the world of the access gate pin (every caller shape, every memory shape):
 * - the answer about each memory is the point gate's, for every caller, in any order, alone and in a mixed list;
 * - a list answers exactly what it answers without the batch, nulls and refusals included;
 * - the batch is a query's alone, for a caller with a user, on the context it was made for: a mutation, a pure App key,
 *   a userless run and a copy of the context all keep the point gate;
 * - the next request judges afresh;
 * - the cost of the field no longer grows with the number of `system` memories on the page.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { PrismaClient } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { withoutRequestCaches } from '../../modules/auth/lib/auth/authRequest.js';
import {
  canReadMemoryRecord, filterReadableMemoryRecords, loadReadableMemoryRecord, MEMORY_RECORD_GATE_SELECT, type Context,
} from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { requestReadCachesPlugin } from '../api/graphql/requestReadCachesPlugin.js';
import { callers, gctx, ids, memories, seedWorld, users } from './accessGateWorld6153.js';

const SLOW_MS = 240_000;
/** The server as it is assembled: a query gets its request memos, the batch among them. */
const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [requestReadCachesPlugin] });
/** The same schema with no request memo at all: every nested record takes the point gate, as before #7093. */
const pointServer = new ApolloServer<Context>({ typeDefs, resolvers });

/** One node in every memory of the world. */
const nodeOf: Record<string, string> = {};
const names = () => Object.keys(memories).sort();

/** A query's context as the request plugin leaves it. */
function queryCtx(auth: AuthContext, extra: Partial<Context> = {}): Context {
  const ctx = gctx(auth, extra);
  ctx.membershipReadsCache = new Map();
  ctx.memoryRecordBatchCache = { owner: ctx, batch: {} };
  return ctx;
}
/** What `Node.memory` answered before: the record gate asked about this one memory, on a context of its own. */
async function pointReads(auth: AuthContext, name: string): Promise<boolean> {
  const row = await db.memory.findUniqueOrThrow({ where: { id: memories[name]!.id }, select: { ...MEMORY_RECORD_GATE_SELECT, deletedAt: true } });
  return row.deletedAt === null && await canReadMemoryRecord(gctx(auth), row);
}
const reads = async (ctx: Context, name: string) => (await loadReadableMemoryRecord(ctx, memories[name]!.id)) !== null;

async function ask(on: ApolloServer<Context>, ctx: Context, query: string, variables: Record<string, unknown> = {}) {
  const res = await on.executeOperation({ query, variables }, { contextValue: ctx });
  if (res.body.kind !== 'single') throw new Error('incremental response');
  return { data: res.body.singleResult.data ?? null, codes: (res.body.singleResult.errors ?? []).map((e) => String(e.extensions?.code)) };
}
const BATCH = 'query($refs: [ID!]) { nodeBatch(refs: $refs) { unavailable nodes { id memory { id name } } } }';
const FIND = 'query($memories: [ID!]) { findNodes(filter: { memoryRefs: $memories, allNodeTypes: true }, sort: loc, limit: 200) { hits { node { id memory { id name } } } } }';

beforeAll(async () => {
  await seedWorld();
  for (const [name, memory] of Object.entries(memories)) {
    nodeOf[name] = generateId();
    await db.node.create({ data: { id: nodeOf[name]!, memoryId: memory.id, loc: 'n:one', name: 'One', content: name } });
  }
}, SLOW_MS);
afterAll(async () => {
  await server.stop();
  await pointServer.stop();
});

describe('#7093 a nested memory record: the shared batch answers what the point gate answers', () => {
  it('for every caller of the world and every memory, in either order, on one query context', async () => {
    let admitted = 0;
    let refused = 0;
    for (const caller of Object.keys(callers).sort()) {
      const auth = callers[caller]!;
      const expected = new Map<string, boolean>();
      for (const name of names()) expected.set(name, await pointReads(auth, name));
      for (const order of [names(), names().reverse()]) {
        const ctx = queryCtx(auth); // one request: every memory below shares its batch
        for (const name of order) expect([caller, name, await reads(ctx, name)]).toEqual([caller, name, expected.get(name)]);
      }
      // A memory asked alone, first on its context, answers the same as inside the list.
      for (const name of names()) expect([caller, name, await reads(queryCtx(auth), name)]).toEqual([caller, name, expected.get(name)]);
      admitted += [...expected.values()].filter(Boolean).length;
      refused += [...expected.values()].filter((v) => !v).length;
    }
    // Not vacuous: the world holds both answers many times, and a platform admin and an App member are among the callers.
    expect(admitted).toBeGreaterThan(200);
    expect(refused).toBeGreaterThan(600);
    expect(Object.keys(callers)).toEqual(expect.arrayContaining(['padmin', 'app-member', 'o1-contrib+app1', 'po-member-in', 'po-member-out', 'key:app1', 'run:app1:userless']));
  }, SLOW_MS);

  it('a mixed list answers exactly what it answers without the batch, nulls and refusals included', async () => {
    const refs = names().map((name) => nodeOf[name]!);
    const memoryIds = names().map((name) => memories[name]!.id);
    let nulls = 0;
    let records = 0;
    for (const caller of Object.keys(callers).sort()) {
      const auth = callers[caller]!;
      for (const [query, variables] of [[BATCH, { refs }], [FIND, { memories: memoryIds }]] as const) {
        const withBatch = await ask(server, gctx(auth), query, variables);
        const withPointGate = await ask(pointServer, gctx(auth), query, variables);
        expect([caller, withBatch]).toEqual([caller, withPointGate]);
        const nodes: Array<{ id: string; memory: { id: string } | null }> =
          ((withBatch.data as any)?.nodeBatch?.nodes ?? (withBatch.data as any)?.findNodes?.hits.map((h: { node: unknown }) => h.node) ?? []);
        for (const node of nodes) {
          const name = names().find((n) => nodeOf[n] === node.id)!;
          expect([caller, name, node.memory !== null]).toEqual([caller, name, await pointReads(auth, name)]);
          if (node.memory === null) nulls++; else records++;
        }
      }
    }
    // A node whose memory record the caller may not open is still served, with a null memory: both occur.
    expect(nulls).toBeGreaterThan(0);
    expect(records).toBeGreaterThan(100);
  }, SLOW_MS);
});

describe('#7093 where the batch is not used, the point gate answers as before', () => {
  it('only a query gets the batch, bound to its own context', async () => {
    // The plugin's own hook, given each kind of operation (identities are compared as booleans: a context does not print).
    const started = async (operation: string) => {
      const contextValue = gctx(callers['o1-owner']!);
      const listener = await requestReadCachesPlugin.requestDidStart!({} as never);
      await (listener as { executionDidStart: (o: unknown) => Promise<void> }).executionDidStart({ operation: { operation }, contextValue });
      return contextValue;
    };
    const query = await started('query');
    expect(query.memoryRecordBatchCache?.owner === query).toBe(true);
    expect(query.memoryRecordBatchCache?.batch).toEqual({});
    for (const kind of ['mutation', 'subscription']) {
      const other = await started(kind);
      expect([kind, other.memoryRecordBatchCache === undefined, other.membershipReadsCache === undefined]).toEqual([kind, true, true]);
    }
    // A context for a re-check carries no batch either: the key ends in Cache, so it is stripped with the others.
    expect('memoryRecordBatchCache' in withoutRequestCaches(query)).toBe(false);
  }, SLOW_MS);

  it('a caller without a user keeps the point gate, which admits a PUBLIC memory it names; the list form would not', async () => {
    for (const caller of ['key:app1', 'run:app1:userless']) {
      const auth = callers[caller]!;
      const ctx = queryCtx(auth);
      expect([caller, await reads(ctx, 'k:o1:public')]).toEqual([caller, true]);
      expect(ctx.memoryRecordBatchCache!.batch).toEqual({}); // never touched
      // Why: the same gate asked as a list refuses that row for this caller.
      const row = await db.memory.findUniqueOrThrow({ where: { id: memories['k:o1:public']!.id }, select: MEMORY_RECORD_GATE_SELECT });
      expect([caller, await filterReadableMemoryRecords(gctx(auth), [row])]).toEqual([caller, []]);
    }
  }, SLOW_MS);

  it('a copy of the context is not answered from the original\'s batch', async () => {
    const auth = callers['o1-owner']!;
    const ctx = queryCtx(auth);
    const system = names().filter((n) => n.startsWith('sys:'));
    expect(system.length).toBeGreaterThan(1);
    for (const name of system) await reads(ctx, name); // the batch now holds lookups built from ctx
    expect(Object.keys(ctx.memoryRecordBatchCache!.batch).length).toBeGreaterThan(0);
    const before = JSON.stringify(Object.keys(ctx.memoryRecordBatchCache!.batch).sort());
    const copy = { ...ctx, memoryRecordCache: undefined } as Context;
    for (const name of names()) expect([name, await reads(copy, name)]).toEqual([name, await pointReads(auth, name)]);
    expect(JSON.stringify(Object.keys(ctx.memoryRecordBatchCache!.batch).sort())).toBe(before);
    // And another caller's context that came to hold this batch gets its own answers, never the first caller's.
    for (const other of ['nobody', 'o2-contrib', 'padmin']) {
      const foreign = { ...gctx(callers[other]!), memoryRecordBatchCache: ctx.memoryRecordBatchCache } as Context;
      for (const name of names()) expect([other, name, await reads(foreign, name)]).toEqual([other, name, await pointReads(callers[other]!, name)]);
    }
  }, SLOW_MS);

  it('the next request judges afresh: a membership that ended between two requests no longer opens the record', async () => {
    const auth = callers['o1-contrib']!;
    const first = queryCtx(auth);
    expect(await reads(first, 'k:o1:org')).toBe(true);
    const membership = await db.orgMember.findFirstOrThrow({ where: { userId: users['o1-contrib']!, organizationId: memories['k:o1:org']!.organizationId!, deletedAt: null } });
    await db.orgMember.update({ where: { id: membership.id }, data: { deletedAt: new Date() } });
    try {
      // The request that already asked keeps its one answer per memory, as it did before (#2193).
      expect(await reads(first, 'k:o1:org')).toBe(true);
      expect(await reads(queryCtx(auth), 'k:o1:org')).toBe(await pointReads(auth, 'k:o1:org'));
      expect(await reads(queryCtx(auth), 'k:o1:org')).toBe(false);
    } finally {
      await db.orgMember.update({ where: { id: membership.id }, data: { deletedAt: null } });
    }
    expect(await reads(queryCtx(auth), 'k:o1:org')).toBe(true);
  }, SLOW_MS);
});

describe('#7093 the cost of the field', () => {
  const logged = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
  let statements = 0;
  logged.$on('query', (event) => { if (event.query !== 'SELECT 1') statements++; });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 250));
  afterAll(() => logged.$disconnect());

  it('does not grow with the number of system memories on the page, nor with the caller\'s Apps', async () => {
    const auth = callers['o1-owner']!;
    const readable: string[] = [];
    for (const name of names().filter((n) => n.startsWith('sys:'))) if (await pointReads(auth, name)) readable.push(name);
    expect(readable.length).toBeGreaterThanOrEqual(3);
    /** The statements of the page with the field, less those of the same page without it: the field's own. */
    const fieldCost = async (system: string[]) => {
      const variables = { memories: system.map((name) => memories[name]!.id) };
      const count = async (query: string) => {
        await ask(server, gctx(auth, { db: logged as unknown as Context['db'] }), query, variables); // first-use reads are not counted
        await settle();
        statements = 0;
        const answer = await ask(server, gctx(auth, { db: logged as unknown as Context['db'] }), query, variables);
        await settle();
        return { statements, hits: (answer.data as any).findNodes.hits as Array<{ node: { memory?: unknown } }> };
      };
      const withField = await count(FIND);
      expect([withField.hits.length >= system.length, withField.hits.every((h) => h.node.memory !== null)]).toEqual([true, true]);
      return withField.statements - (await count(FIND.replace(' memory { id name }', ''))).statements;
    };
    const perMemory = async () => {
      const one = await fieldCost(readable.slice(0, 1));
      return { one, further: (await fieldCost(readable) - one) / (readable.length - 1) };
    };
    // The caller's Apps are gone through once for the page, not once per memory (17.4 statements per further memory before).
    const before = await perMemory();
    expect([before.one > 0, before.further <= 5]).toEqual([true, true]);
    // Three more Apps of the caller: what a further memory costs stays what it was.
    for (let i = 0; i < 3; i++) {
      const app = await db.app.create({ data: { id: generateId(), name: `extra7093-${i}`, urn: `gp-o1:extra7093-${i}`, organizationId: ids.o1! } });
      await db.appMember.create({ data: { appId: app.id, userId: users['o1-owner']!, role: 'member' } });
    }
    expect((await perMemory()).further).toBe(before.further);
  }, SLOW_MS);
});
