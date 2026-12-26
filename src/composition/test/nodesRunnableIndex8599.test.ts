/**
 * #8599 (slice of #7093): the runnable-nodes read (`findNodes` / `appNodes` with `isRunnable: true`, the portal's Task Nodes
 * page at `limit: 20`) walked `nodes_loc_idx` and discarded about 190,000 non-runnable rows to find 20. It now reads the
 * top of `nodes_runnable_memory_loc_idx`, a partial index Prisma's schema language can't model (post-push.sql and
 * migration 20261225180000). The plan test fails if the index is dropped or its predicate stops matching the read.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { Prisma, PrismaClient } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { Context } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { requestReadCachesPlugin } from '../api/graphql/requestReadCachesPlugin.js';

const INDEX = 'nodes_runnable_memory_loc_idx';

// The fixture is committed (the read goes through the schema, which opens its own transactions): clean it, and analyse the
// emptied table again so later files in this worker database do not plan with this file's fixture size.
afterAll(async () => {
  await server.stop();
  await logged.$disconnect();
  await cleanDb(db);
  await db.$executeRawUnsafe('ANALYZE nodes');
  // The fixture is large: emptying it and analysing the table took longer than the 10 s hook default on a loaded CI shard
  // (test-related (3) of #8816, "Hook timed out in 10000ms").
}, 120_000);

// The read under test is the one `findNodes` sends (the portal's Task Nodes page: `isRunnable: true`, `limit: 20`), asked through the
// assembled schema on a client that reports each statement; the plan is the plan of that statement with its own parameters.
type Reported = { query: string; params: string };
const logged = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let reported: Reported[] = [];
logged.$on('query', (event) => { reported.push({ query: event.query, params: event.params }); });
const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [requestReadCachesPlugin] });
const MARKER = 'SELECT 8648 AS "end_of_operation"';

describe('#8599 the index on runnable nodes', () => {
  it('exists and is valid, with this exact shape', async () => {
    const rows = await db.$queryRaw<{ def: string; valid: boolean }[]>(Prisma.sql`
      SELECT pg_get_indexdef(i.indexrelid) AS def, i.indisvalid AS valid FROM pg_index i WHERE i.indexrelid = to_regclass(${INDEX})`);
    expect(rows).toEqual([{
      def: `CREATE INDEX ${INDEX} ON public.nodes USING btree (memory_id, loc) WHERE (is_runnable AND (deleted_at IS NULL))`,
      valid: true,
    }]);
  });
});

describe('#8599 the read, planned with statistics', () => {
  /**
   * Fixture shaped like production's table (#7093): one memory holding most of the rows, one in two hundred runnable, a
   * few runnable rows elsewhere. The memory is the test's own (with its own organization and reader), so rows other files left in
   * the worker database change neither the expected locs nor the plan. The read is `findNodes`'s, asked through the schema:
   * live, runnable, by loc, 20 rows. Nothing is priced out: the planner chooses. It must read the new index, and the rows
   * must be the same ones the table holds.
   */
  it('reads 20 runnable nodes of a memory through the index, and returns the same rows', async () => {
    const tag = generateId().slice(-10).toLowerCase();
    const user = await logged.user.create({ data: { handle: `nri-${tag}`, name: 'Reader', email: `nri-${tag}@test.invalid`, roles: ['READER'] } });
    const org = await logged.organization.create({ data: { name: 'nri-org', urn: `nri-${tag}.com` } });
    await logged.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' } });
    const memoryId = (await logged.memory.create({ data: { name: 'nri', urn: `${org.urn}:nri`, class: 'knowledge', organizationId: org.id, visibility: 'ORGANIZATION' } })).id;
    await logged.$executeRaw`
      INSERT INTO nodes (id, memory_id, loc, name, node_type, is_runnable, deleted_at, content, created_at, updated_at)
      SELECT 'nri8599-' || g, ${memoryId}, 'l' || lpad(g::text, 6, '0'), 'n' || g, 'info',
             CASE WHEN g % 200 = 0 THEN true WHEN g % 1000 = 1 THEN NULL ELSE false END,
             CASE WHEN g % 400 = 0 THEN now() END, '', now(), now()
      FROM generate_series(1, 60000) AS g`;
    await logged.$executeRawUnsafe('ANALYZE nodes');

    reported = [];
    const response = await server.executeOperation({
      query: `query Runnable($memory: ID!) { findNodes(filter: { memoryRefs: [$memory], isRunnable: true }, limit: 20) { hits { node { loc } } } }`,
      variables: { memory: memoryId },
    }, { contextValue: { userId: user.id, roles: ['READER'], credentialStatus: 'authenticated', db: logged } as unknown as Context });
    if (response.body.kind !== 'single') throw new Error('incremental response');
    expect(response.body.singleResult.errors).toBeUndefined();
    const locs = (response.body.singleResult.data as { findNodes: { hits: Array<{ node: { loc: string } }> } }).findNodes.hits.map((h) => h.node.loc);
    // Query events arrive after the answer: a statement sent now is reported after every statement of the operation.
    await logged.$queryRawUnsafe(MARKER);
    for (let waited = 0; !reported.some((r) => r.query === MARKER); waited += 25) {
      if (waited > 30_000) throw new Error('the marker statement was never reported');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const read = reported.filter((r) => /FROM "public"\."nodes"/.test(r.query) && /"is_runnable"/.test(r.query) && /ORDER BY/.test(r.query));
    expect(read.map((r) => r.query), 'the one runnable-nodes read').toHaveLength(1);

    // The plan of that statement with its own parameters, as the planner chooses; then the same read with the index gone
    // (DDL rolls back with the transaction), the control that shows the assertion can fail.
    class Rollback extends Error {}
    let plan = '';
    let planWithoutIndex = '';
    await logged.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL max_parallel_workers_per_gather = 0');
      const explain = async () => (await tx.$queryRawUnsafe<Record<string, string>[]>(`EXPLAIN ${read[0]!.query}`, ...JSON.parse(read[0]!.params) as unknown[]))
        .map((r) => r['QUERY PLAN']).join('\n');
      plan = await explain();
      await tx.$executeRawUnsafe(`DROP INDEX ${INDEX}`);
      planWithoutIndex = await explain();
      throw new Rollback();
    }, { timeout: 60_000 }).catch((err) => { if (!(err instanceof Rollback)) throw err; });

    expect(plan, plan).toContain(INDEX);
    expect(planWithoutIndex, planWithoutIndex).not.toContain(INDEX);
    // 200, 600, 1000, ... (every 200th that is not also every 400th): 20 live runnable rows in loc order.
    expect(locs).toEqual(Array.from({ length: 20 }, (_, i) => `l${String(200 * (2 * i + 1)).padStart(6, '0')}`));
  }, 120_000);
});
