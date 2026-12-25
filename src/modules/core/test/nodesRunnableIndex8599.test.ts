/**
 * #8599 (slice of #7093): the runnable-nodes read (`findNodes` / `appNodes` with `isRunnable: true`, the portal's Task Nodes
 * page at `limit: 20`) walked `nodes_loc_idx` and discarded about 190,000 non-runnable rows to find 20. It now reads the
 * top of `nodes_runnable_memory_loc_idx`, a partial index Prisma's schema language can't model (post-push.sql and
 * migration 20261225180000). The plan test fails if the index is dropped or its predicate stops matching the read.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { Prisma } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';

const INDEX = 'nodes_runnable_memory_loc_idx';

// The fixture's ANALYZE writes the table's row estimate in place, which a rollback does not undo; analyse the emptied table
// again so later files in this worker database do not plan with this file's fixture size.
afterAll(async () => {
  await cleanDb(db);
  await db.$executeRawUnsafe('ANALYZE nodes');
});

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
   * few runnable rows elsewhere. The read is findNodes's for one memory: live, runnable, by loc, 20 rows. Nothing is priced
   * out: the planner chooses. It must read the new index, and the rows must be the same ones the table holds.
   */
  it('reads 20 runnable nodes of a memory through the index, and returns the same rows', async () => {
    class Rollback extends Error {}
    let plan = '';
    let locs: string[] = [];
    await db.$transaction(async (tx) => {
      const [m] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM memories LIMIT 1`;
      let memoryId = m?.id;
      if (!memoryId) {
        const org = await tx.organization.create({ data: { name: 'nri-org', urn: `nri-${Date.now()}.com` } });
        memoryId = (await tx.memory.create({ data: { name: 'nri', urn: `${org.urn}:nri`, class: 'knowledge', organizationId: org.id, visibility: 'ORGANIZATION' } })).id;
      }
      await tx.$executeRaw`
        INSERT INTO nodes (id, memory_id, loc, name, node_type, is_runnable, deleted_at, content, created_at, updated_at)
        SELECT 'nri8599-' || g, ${memoryId}, 'l' || lpad(g::text, 6, '0'), 'n' || g, 'info',
               CASE WHEN g % 200 = 0 THEN true WHEN g % 1000 = 1 THEN NULL ELSE false END,
               CASE WHEN g % 400 = 0 THEN now() END, '', now(), now()
        FROM generate_series(1, 60000) AS g`;
      await tx.$executeRawUnsafe('ANALYZE nodes');
      await tx.$executeRawUnsafe('SET LOCAL max_parallel_workers_per_gather = 0');
      const read = Prisma.sql`
        SELECT loc FROM nodes WHERE memory_id = ${memoryId} AND is_runnable = true AND deleted_at IS NULL AND node_type <> 'system'
        ORDER BY loc ASC LIMIT 20`;
      const rows = await tx.$queryRaw<Record<string, string>[]>(Prisma.sql`EXPLAIN ${read}`);
      plan = rows.map((r) => r['QUERY PLAN']).join('\n');
      locs = (await tx.$queryRaw<{ loc: string }[]>(read)).map((r) => r.loc);
      throw new Rollback();
    }, { timeout: 60_000 }).catch((err) => { if (!(err instanceof Rollback)) throw err; });

    expect(plan, plan).toContain(INDEX);
    expect(plan, plan).not.toMatch(/Seq Scan/);
    // 200, 600, 1000, ... (every 200th that is not also every 400th): 20 live runnable rows in loc order.
    expect(locs).toEqual(Array.from({ length: 20 }, (_, i) => `l${String(200 * (2 * i + 1)).padStart(6, '0')}`));
  }, 70_000);
});
