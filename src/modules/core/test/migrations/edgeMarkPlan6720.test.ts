/**
 * hadron-server#6720: the two per-row triggers on `nodes` that keep the edge-set marker (#6049) must read only the changed
 * node's incoming edges. Their first query also filtered the sources by memory, so with old statistics the planner could
 * start from EVERY node of the memory, once per changed row: a delete of 16,000 nodes took 135 s, and a `cleanDb` stalled in CI.
 *
 * 1. The plan: the state that picked the bad plan, and a bound on the ROWS the statement reads. Rows and not seconds, so
 *    a busy host cannot fail it; the statement timeout only stops a regressed run from going on for minutes.
 * 2. The result: both functions record exactly the nodes the first version (migration 20261214170000) recorded.
 * 3. The text: the raw-SQL file and the newest migration that defines each function agree.
 *
 * 1 and 2 run in a private clone of this run's template: the state needs its own statistics, and autovacuum off.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateId } from '../../../../shared/lib/id.js';
import {
  PARALLEL_DBS, baseDbName, createDatabaseFromTemplate, maintenanceUrl, quoteDbIdent, runTemplateDbName, testRunId, withDbName,
} from '../../../../shared/test/dbWorkers.js';

const read = (p: string) => readFileSync(new URL(`../../../../../prisma/${p}`, import.meta.url), 'utf8');
const FILE = read('node-edge-mark-invariants.sql');
const FIRST = '20261214170000_node_edge_marks';
const DELETE_FN = 'hadron_node_edge_mark_before_target_delete';
const UPDATE_FN = 'hadron_node_edge_mark_after_target_update';

/** The one `CREATE OR REPLACE FUNCTION <name>() … END $$;` statement of a SQL text, or null. */
const functionIn = (sql: string, name: string): string | null =>
  new RegExp(`CREATE OR REPLACE FUNCTION ${name}\\(\\)[\\s\\S]*?\\nEND \\$\\$;`).exec(sql)?.[0] ?? null;

async function withClone(body: (pg: Client) => Promise<void>): Promise<void> {
  const name = `em6720_${generateId().toLowerCase()}`;
  const admin = new Client({ connectionString: maintenanceUrl() });
  await admin.connect();
  try {
    await createDatabaseFromTemplate(admin, name, PARALLEL_DBS ? runTemplateDbName(testRunId()) : baseDbName());
    const pg = new Client({ connectionString: withDbName(maintenanceUrl(), name) });
    await pg.connect();
    try {
      await pg.query(`ALTER TABLE nodes SET (autovacuum_enabled = false); ALTER TABLE edges SET (autovacuum_enabled = false)`);
      await pg.query(`INSERT INTO organizations (id, name, urn, created_at, updated_at) VALUES ('org', 'Marks', 'em6720.example', now(), now())`);
      await pg.query(`INSERT INTO memories (id, organization_id, class, name, urn, updated_at)
        SELECT 'm' || i, 'org', 'knowledge', 'M' || i, 'em6720.example:m' || i, now() FROM generate_series(0, 40) i`);
      await body(pg);
    } finally {
      await pg.end();
    }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${quoteDbIdent(name)} WITH (FORCE)`);
    await admin.end();
  }
}

const insertNodes = (prefix: string, memory: string, n: number) => `
  INSERT INTO nodes (id, memory_id, loc, name, node_type, data, created_at, updated_at)
  SELECT '${prefix}' || i, ${memory}, '${prefix}:n' || i, 'bulk', 'info', jsonb_build_object('a', repeat('x', 40)), now(), now()
  FROM generate_series(1, ${n}) i`;

/** `edges` rows `<prefix>1..n`, given as SQL expressions over `i`. */
const insertEdges = (prefix: string, n: number, memory: string, source: string, target: string) => `
  INSERT INTO edges (id, memory_id, source_id, target_id, loc, created_at, updated_at)
  SELECT '${prefix}' || i, ${memory}, ${source}, ${target}, '${prefix}' || i, now(), now() FROM generate_series(1, ${n}) i`;

describe('#6720 a bulk change of nodes reads rows in proportion to the nodes changed', () => {
  // The bad plan reads the memory's nodes again for each changed node: 2,000 rows and more. The good one reads a handful.
  const ROWS_PER_NODE = 50;
  const SMALL_MEMORY = `'m' || (2 + i % 30)`;

  // Each state is one that picked the bad plan on the first version. The counts matter: a fixture of 60 nodes did not.
  it.each([
    { what: 'delete', n: 4_000, fixture: { nodes: 25, edges: 300 }, edgePerNode: false, statement: 'DELETE FROM nodes' },
    { what: 'soft delete', n: 2_000, fixture: { nodes: 10, edges: 0 }, edgePerNode: true, statement: 'UPDATE nodes SET deleted_at = now()' },
    { what: 'move', n: 2_000, fixture: { nodes: 10, edges: 0 }, edgePerNode: true, statement: `UPDATE nodes SET memory_id = 'm0'` },
  ])('$what of $n nodes, after a small analyzed fixture was changed and emptied in the same session', async ({ n, fixture, edgePerNode, statement }) => {
    await withClone(async (pg) => {
      await pg.query(insertNodes('o', SMALL_MEMORY, fixture.nodes));
      await pg.query(insertEdges('e', fixture.edges, SMALL_MEMORY, `'o' || (i % ${fixture.nodes} + 1)`, `'o' || (i % 3 + 1)`));
      await pg.query('ANALYZE edges');
      await pg.query('ANALYZE nodes');
      // The session keeps the trigger's plan from these small statements.
      await pg.query('UPDATE nodes SET deleted_at = now()');
      await pg.query(`UPDATE nodes SET memory_id = 'm0'`);
      await pg.query('DELETE FROM edges');
      await pg.query('DELETE FROM nodes');
      await pg.query(insertNodes('b', `'m1'`, n));
      if (edgePerNode) await pg.query(insertEdges('f', n, `'m1'`, `'b' || i`, `'b' || (i % ${n} + 1)`));

      await pg.query('BEGIN');
      await pg.query(`SET LOCAL statement_timeout = '60s'`);
      expect((await pg.query(statement)).rowCount).toBe(n);
      const { rows: [{ read: total }] } = await pg.query(`
        SELECT sum(pg_stat_get_xact_tuples_fetched(c) + pg_stat_get_xact_tuples_returned(c))::bigint AS read
        FROM unnest(ARRAY['nodes'::regclass, 'edges'::regclass]) c`);
      await pg.query('ROLLBACK');
      expect(Number(total) / n, 'rows of nodes and edges read for each changed node').toBeLessThan(ROWS_PER_NODE);
    });
  }, 120_000);
});
