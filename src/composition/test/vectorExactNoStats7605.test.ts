/**
 * #7605 — the exact ranking statement's cost must not grow with the square of the memory's node count when `nodes` and
 * `node_embeddings` have no planner statistics (a fresh bulk load, before autovacuum's analyze). Measured as buffer hits of
 * `EXPLAIN (ANALYZE, BUFFERS)` on the statement a real `findNodes` call sent, never as elapsed time. Without statistics the
 * planner took a nested loop that scanned `nodes` once per candidate: 206,404 hits at 1,300 nodes, against 4,012 planned
 * with statistics (#7570).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Prisma, PrismaClient } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { EmbeddingClient } from '../../modules/core/lib/embedding/index.js';
import { setEmbeddingClientForTests, resetEmbeddingClientForTests } from '../../modules/core/lib/embedding/index.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const DIM = 768;
const N = 1300;
const BOUND = 20_000;
const qvec = () => { const q = new Array(DIM).fill(0); q[1] = 1; return q; };
const stub: EmbeddingClient = { provider: 'test', model: 'stub-model', dim: DIM, async embed(texts: string[]) { return texts.map(() => qvec()); } };
const TABLES = ['nodes', 'node_embeddings'];
let mem: string;
let savedUrl: string | undefined;

beforeAll(async () => {
  await cleanDb(db);
  savedUrl = process.env.EMBEDDING_API_URL;
  process.env.EMBEDDING_API_URL = 'http://stub.local/api/embed';
  setEmbeddingClientForTests(stub);
  // Keep autovacuum from analyzing the two tables while the measurement runs.
  for (const t of TABLES) await db.$executeRawUnsafe(`ALTER TABLE ${t} SET (autovacuum_enabled = false)`);
  const made = await createDbOrgAndGraph(db, { orgName: 'r7605-org', graphName: 'r7605/mem' });
  mem = made.graph.id;
  await db.memory.update({ where: { id: mem }, data: { vectorIndexEnabled: true, embeddingSource: 'contentChunks' } });
  await db.node.createMany({ data: Array.from({ length: N }, (_, i) => ({ id: generateId(), memoryId: mem, loc: `t${i}`, name: `t${i}`, content: 'body', role: 'review' })) });
  await db.$executeRawUnsafe(`
    INSERT INTO node_embeddings (id, node_id, memory_id, kind, provider, model, dim, chunk_index, char_start, char_end, chunk_text, embedding, created_at)
    SELECT md5(id), id, memory_id, 'chunk', 'test', 'stub-model', ${DIM}, 0, 0, 4, 'body',
      ('[' || array_to_string(array_fill(0::real, ARRAY[1]) || ARRAY[1::real] || array_fill(0::real, ARRAY[${DIM - 2}]), ',') || ']')::vector, now()
    FROM nodes WHERE memory_id = '${mem}'`);
}, 180_000);

afterAll(async () => {
  for (const t of TABLES) await db.$executeRawUnsafe(`ALTER TABLE ${t} RESET (autovacuum_enabled)`);
  resetEmbeddingClientForTests();
  if (savedUrl === undefined) delete process.env.EMBEDDING_API_URL; else process.env.EMBEDDING_API_URL = savedUrl;
});

describe('#7605 exact ranking without planner statistics', () => {
  it('reads a bounded number of buffers, not one scan of nodes per candidate', async () => {
    const base = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
    const sent: { text: string; values: unknown[] }[] = [];
    const rec = ({ args, query }: { args: unknown; query: (a: never) => Promise<unknown> }) => { sent.push(args as never); return query(args as never); };
    const recUnsafe = ({ args, query }: { args: unknown; query: (a: never) => Promise<unknown> }) => { const [text, ...values] = args as [string, ...unknown[]]; sent.push({ text, values }); return query(args as never); };
    const client = base.$extends({ query: { $queryRaw: rec as never, $executeRaw: rec as never, $executeRawUnsafe: recUnsafe as never } });
    const savedTimeout = process.env.VECTOR_SEARCH_TIMEOUT_MS;
    process.env.VECTOR_SEARCH_TIMEOUT_MS = '60000';
    try {
      const ctx = { db: client, roles: ['ADMIN'], userId: 'admin-7605' } as unknown as Context;
      const res = await (resolvers.Query as any).findNodes(null, { query: 'q', mode: 'vector', limit: 20, offset: 1100, filter: { memoryRefs: [mem] } }, ctx);
      const want = (await db.node.findMany({ where: { memoryId: mem }, select: { id: true }, orderBy: { id: 'asc' }, skip: 1100, take: 20 })).map((r) => r.id);
      expect(res.hits.map((h: any) => h.node.id)).toEqual(want);
      const at = sent.findIndex((q) => q.text.includes('AS MATERIALIZED') && q.text.includes('GROUP BY node_id'));
      expect(at).toBeGreaterThanOrEqual(0);
      expect(sent.filter((q) => q.text.includes('AS MATERIALIZED') && q.text.includes('GROUP BY node_id'))).toHaveLength(1);
      // Replay, on a fresh connection, the session settings the search put in force before the statement (set_config / SET LOCAL),
      // then the statement under EXPLAIN: its plan is the one the search ran, whatever mechanism keeps it linear.
      const settings = sent.slice(0, at).filter((q) => /set_config|^\s*SET /i.test(q.text));
      const explain = (withSettings: boolean) => base.$transaction(async (tx: Prisma.TransactionClient) => {
        if (withSettings) for (const q of settings) await tx.$executeRawUnsafe(q.text, ...q.values);
        const plan = await tx.$queryRawUnsafe<{ 'QUERY PLAN': unknown }[]>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sent[at]!.text}`, ...sent[at]!.values);
        const root = (plan[0]!['QUERY PLAN'] as any)[0].Plan;
        return Number(root['Shared Hit Blocks'] ?? 0) + Number(root['Shared Read Blocks'] ?? 0);
      });
      // The premise, asserted: planned WITHOUT the search's own settings, this fixture's statement must be the quadratic plan. If
      // statistics reached these tables (an earlier test's analyze in this database), it is not, and the test says so instead of
      // passing without testing anything.
      const control = await explain(false);
      expect(control, 'the fixture no longer reproduces the no-statistics plan (statistics on nodes / node_embeddings?)').toBeGreaterThan(BOUND);
      const hits = await explain(true);
      expect(hits).toBeLessThan(BOUND);
    } finally {
      await base.$disconnect();
      if (savedTimeout === undefined) delete process.env.VECTOR_SEARCH_TIMEOUT_MS;
      else process.env.VECTOR_SEARCH_TIMEOUT_MS = savedTimeout;
    }
  }, 120_000);
});
