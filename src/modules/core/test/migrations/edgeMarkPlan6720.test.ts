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

  // Each state picked a bad plan on an earlier text. The counts matter: a fixture of 60 nodes did not do it.
  //
  // - STALE: the planner's statistics describe the small fixture. The first version joined from every node of the memory.
  // - KEPT: the session planned the trigger while both tables were nearly empty, and PL/pgSQL keeps that plan. The rewritten
  //   query alone still scanned both tables in full; `SET enable_seqscan = off` on the function prevents it.
  //
  // A delete is judged by the rows of `nodes` only: Postgres's own foreign-key cascade keeps a plan that scans `edges`.
  const DELETE = 'DELETE FROM nodes';
  const SOFT_DELETE = 'UPDATE nodes SET deleted_at = now()';
  const MOVE = `UPDATE nodes SET memory_id = 'm0'`;
  it.each([
    { what: 'STALE: delete, no edges left (the cleanDb case)', n: 4_000, fixture: { nodes: 25, edges: 300 }, kept: false, edgePerNode: false, statement: DELETE, tables: ['nodes', 'edges'] },
    { what: 'STALE: delete, one edge each', n: 1_000, fixture: { nodes: 25, edges: 300 }, kept: false, edgePerNode: true, statement: DELETE, tables: ['nodes'] },
    { what: 'STALE: soft delete, one edge each', n: 1_000, fixture: { nodes: 3, edges: 30 }, kept: false, edgePerNode: true, statement: SOFT_DELETE, tables: ['nodes', 'edges'] },
    { what: 'KEPT: delete, one edge each', n: 2_000, fixture: { nodes: 10, edges: 0 }, kept: true, edgePerNode: true, statement: DELETE, tables: ['nodes'] },
    { what: 'KEPT: soft delete, one edge each', n: 2_000, fixture: { nodes: 10, edges: 0 }, kept: true, edgePerNode: true, statement: SOFT_DELETE, tables: ['nodes', 'edges'] },
    { what: 'KEPT: move, one edge each', n: 2_000, fixture: { nodes: 10, edges: 0 }, kept: true, edgePerNode: true, statement: MOVE, tables: ['nodes', 'edges'] },
  ])('$what: $n nodes', async ({ n, fixture, kept, edgePerNode, statement, tables }) => {
    await withClone(async (pg) => {
      await pg.query(insertNodes('o', SMALL_MEMORY, fixture.nodes));
      await pg.query(insertEdges('e', fixture.edges, SMALL_MEMORY, `'o' || (i % ${fixture.nodes} + 1)`, `'o' || (i % 3 + 1)`));
      await pg.query('ANALYZE edges');
      await pg.query('ANALYZE nodes');
      if (kept) {
        await pg.query(SOFT_DELETE);
        await pg.query(MOVE);
      }
      await pg.query('DELETE FROM edges');
      await pg.query('DELETE FROM nodes');
      await pg.query(insertNodes('b', `'m1'`, n));
      if (edgePerNode) await pg.query(insertEdges('f', n, `'m1'`, `'b' || i`, `'b' || (i % ${n} + 1)`));

      await pg.query('BEGIN');
      await pg.query(`SET LOCAL statement_timeout = '30s'`);
      expect((await pg.query(statement)).rowCount).toBe(n);
      const { rows: [{ read: total }] } = await pg.query(`
        SELECT sum(pg_stat_get_xact_tuples_fetched(c::regclass) + pg_stat_get_xact_tuples_returned(c::regclass))::bigint AS read
        FROM unnest($1::text[]) c`, [tables]);
      await pg.query('ROLLBACK');
      expect(Number(total) / n, `rows of ${tables.join(' and ')} read for each changed node`).toBeLessThan(ROWS_PER_NODE);
    });
  }, 120_000);
});

describe('#6720 both functions carry the planner setting', () => {
  // The KEPT cases above show why it is needed, but a busy server can make Postgres plan again and hide its absence.
  it('enable_seqscan is off for the function only', async () => {
    const pg = new Client({ connectionString: process.env.DATABASE_URL });
    await pg.connect();
    try {
      const { rows } = await pg.query(`SELECT proname, proconfig FROM pg_proc WHERE proname = ANY ($1) ORDER BY proname`, [[DELETE_FN, UPDATE_FN]]);
      expect(rows.map((r) => r.proname)).toEqual([UPDATE_FN, DELETE_FN]);
      for (const r of rows) expect(r.proconfig, r.proname).toEqual(['search_path=public, pg_temp', 'enable_seqscan=off']);
      expect((await pg.query('SHOW enable_seqscan')).rows[0].enable_seqscan).toBe('on');
    } finally {
      await pg.end();
    }
  });
});

describe('#6720 both functions record the nodes the first version recorded', () => {
  // The changed node T is in m1. Every other id says where that source is and where its edge to T is held.
  const SOURCES = {
    in1_held1: ['m1', 'm1'], in1_held2: ['m1', 'm2'], in1_held3: ['m1', 'm3'],
    in2_held1: ['m2', 'm1'], in2_held2: ['m2', 'm2'], in2_held3: ['m2', 'm3'],
    in3_held1: ['m3', 'm1'], in3_held3: ['m3', 'm3'],
  } as const;

  let pg: Client, finish: () => void, closed: Promise<void>;
  beforeAll(async () => {
    await new Promise<void>((ready, fail) => {
      closed = withClone(async (client) => {
        pg = client;
        ready();
        await new Promise<void>((r) => { finish = r; });
      });
      closed.catch(fail);
    });
    const node = (id: string, memory: string) => pg.query(
      `INSERT INTO nodes (id, memory_id, loc, name, node_type, created_at, updated_at) VALUES ($1, $2, $1, $1, 'info', now(), now())`, [id, memory]);
    const edge = (source: string, target: string, held: string) => pg.query(
      `INSERT INTO edges (id, memory_id, source_id, target_id, loc, created_at, updated_at) VALUES ($1, $2, $3, $4, $1, now(), now())`,
      [`${source}>${target}@${held}`, held, source, target]);
    await node('T', 'm1');
    for (const [id, [memory, held]] of Object.entries(SOURCES)) {
      await node(id, memory);
      await edge(id, 'T', held);
    }
    await edge('T', 'T', 'm1');
    // A second edge of one source: it is recorded once.
    await pg.query(`INSERT INTO edges (id, memory_id, source_id, target_id, loc, created_at, updated_at) VALUES ('twice', 'm1', 'in1_held1', 'T', 'twice', now(), now())`);
  }, 120_000);
  afterAll(async () => {
    finish?.();
    await closed;
  }, 60_000);

  /** The nodes recorded for `statement`, in a transaction that is rolled back. `version` null runs the installed functions. */
  async function recorded(version: string | null, setup: string, statement: string): Promise<string[]> {
    await pg.query('BEGIN');
    try {
      // Only the triggers on `nodes` record: the delete cascade would also fire the edge-delete trigger.
      await pg.query(`ALTER TABLE edges DISABLE TRIGGER USER`);
      if (version !== null) await pg.query(version);
      await pg.query(setup);
      await pg.query('DELETE FROM node_edge_mark_pending');
      await pg.query(statement);
      const { rows } = await pg.query(`SELECT node_id FROM node_edge_mark_pending ORDER BY node_id COLLATE "C"`);
      return rows.map((r) => r.node_id);
    } finally {
      await pg.query('ROLLBACK');
    }
  }

  it.each([
    { what: 'delete', fn: DELETE_FN, setup: '', statement: `DELETE FROM nodes WHERE id = 'T'`, want: ['in1_held1'] },
    { what: 'soft delete', fn: UPDATE_FN, setup: '', statement: `UPDATE nodes SET deleted_at = now() WHERE id = 'T'`, want: ['in1_held1'] },
    {
      what: 'restore', fn: UPDATE_FN, setup: `UPDATE nodes SET deleted_at = now() WHERE id = 'T'`,
      statement: `UPDATE nodes SET deleted_at = NULL WHERE id = 'T'`, want: ['in1_held1'],
    },
    // Both memories of the move count, each for the sources IN it; in1_held2 and in2_held1 are held across the two and never do.
    { what: 'move from m1 to m2', fn: UPDATE_FN, setup: '', statement: `UPDATE nodes SET memory_id = 'm2' WHERE id = 'T'`, want: ['in1_held1', 'in2_held2'] },
    {
      what: 'move from m3 into m1', fn: UPDATE_FN, setup: `UPDATE nodes SET memory_id = 'm3' WHERE id = 'T'`,
      statement: `UPDATE nodes SET memory_id = 'm1' WHERE id = 'T'`, want: ['in1_held1', 'in3_held3'],
    },
  ])('$what', async ({ fn, setup, statement, want }) => {
    const first = functionIn(read(`migrations/${FIRST}/migration.sql`), fn);
    expect(first, 'the first version is readable').not.toBeNull();
    expect(await recorded(first, setup, statement)).toEqual(want);
    expect(await recorded(null, setup, statement)).toEqual(want);
  });

  it('a source deleted earlier by the same statement', async () => {
    const first = functionIn(read(`migrations/${FIRST}/migration.sql`), DELETE_FN);
    // Deleted in id order: in1_held1 goes first, so its row is already gone when T's trigger reads it. in1_late stays.
    const setup = `
      INSERT INTO nodes (id, memory_id, loc, name, node_type, created_at, updated_at) VALUES ('in1_late', 'm1', 'late', 'late', 'info', now(), now());
      INSERT INTO edges (id, memory_id, source_id, target_id, loc, created_at, updated_at) VALUES ('late', 'm1', 'in1_late', 'T', 'late', now(), now());
      CREATE TEMP TABLE seen ON COMMIT DROP AS SELECT ''::text AS id, false AS source_gone WHERE false;
      CREATE FUNCTION pg_temp.see() RETURNS trigger LANGUAGE plpgsql AS $see$ BEGIN
        INSERT INTO pg_temp.seen SELECT OLD.id, NOT EXISTS (SELECT 1 FROM public.nodes WHERE id = 'in1_held1'); RETURN OLD; END $see$;
      CREATE TRIGGER a_see BEFORE DELETE ON nodes FOR EACH ROW EXECUTE FUNCTION pg_temp.see()`;
    const statement = `
      SET LOCAL enable_seqscan = off; SET LOCAL enable_bitmapscan = off;
      DELETE FROM nodes WHERE id IN ('T', 'in1_held1');
      DO $$ BEGIN IF NOT (SELECT source_gone FROM pg_temp.seen WHERE id = 'T') THEN RAISE EXCEPTION 'the source was not deleted first'; END IF; END $$`;
    expect(await recorded(first, setup, statement)).toEqual(['in1_late']);
    expect(await recorded(null, setup, statement)).toEqual(['in1_late']);
  });
});

describe('#6720 the raw-SQL file and the migrations define the same objects', () => {
  const executable = (sql: string) => sql.split('\n').map((l) => l.replace(/--.*$/, '')).join('\n').replace(/\s+/g, ' ').trim();
  const migrations = readdirSync(new URL('../../../../../prisma/migrations/', import.meta.url))
    .filter((d) => /^\d{14}_/.test(d)).sort().map((d) => ({ d, sql: read(`migrations/${d}/migration.sql`) }));
  const functions = [...FILE.matchAll(/CREATE OR REPLACE FUNCTION (\w+)\(\)/g)].map((m) => m[1]!);

  it('each function equals the one in the newest migration that defines it', () => {
    expect(functions).toHaveLength(6);
    const newest = Object.fromEntries(functions.map((fn) => {
      const carrier = migrations.filter(({ sql }) => new RegExp(`FUNCTION\\s+(?:public\\.)?${fn}\\s*\\(\\)\\s+RETURNS`, 'i').test(sql)).at(-1);
      expect(carrier, `a migration defines ${fn}`).toBeDefined();
      expect(executable(functionIn(FILE, fn)!), `${fn} differs from ${carrier!.d}`).toBe(executable(functionIn(carrier!.sql, fn) ?? ''));
      return [fn, carrier!.d];
    }));
    expect(newest[DELETE_FN]).not.toBe(FIRST);
    expect(newest[UPDATE_FN]).not.toBe(FIRST);
  });

  it('the triggers equal the first migration\'s, and no later migration touches them', () => {
    const triggers = (sql: string) => executable(sql.slice(sql.indexOf('DROP TRIGGER IF EXISTS node_edge_mark_insert')));
    expect(triggers(FILE)).toContain('CREATE TRIGGER node_edge_mark_target_update');
    expect(triggers(FILE)).toBe(triggers(read(`migrations/${FIRST}/migration.sql`)));
    expect(migrations.filter(({ sql }) => /TRIGGER\s+(?:IF EXISTS\s+)?node_edge_mark_/i.test(executable(sql))).map(({ d }) => d)).toEqual([FIRST]);
  });
});
