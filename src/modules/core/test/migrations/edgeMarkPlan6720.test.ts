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
import { PARALLEL_DBS, baseDbName, createDatabaseFromTemplate, maintenanceUrl, quoteDbIdent, runTemplateDbName, testRunId, withDbName, scratchDbName } from '../../../../shared/test/dbWorkers.js';

const read = (p: string) => readFileSync(new URL(`../../../../../prisma/${p}`, import.meta.url), 'utf8');
const FILE = read('node-edge-mark-invariants.sql');
const FIRST = '20261214170000_node_edge_marks';
const DELETE_FN = 'hadron_node_edge_mark_before_target_delete';
const UPDATE_FN = 'hadron_node_edge_mark_after_target_update';

/** The last `CREATE OR REPLACE FUNCTION <name>() … END $$;` statement of an SQL text, verbatim, or null. */
const functionIn = (sql: string, name: string): string | null =>
  [...sql.matchAll(new RegExp(`CREATE OR REPLACE FUNCTION (?:public\\.)?${name}\\(\\)[\\s\\S]*?\\nEND \\$\\$;`, 'g'))].at(-1)?.[0] ?? null;

async function withClone(body: (pg: Client) => Promise<void>): Promise<void> {
  const name = scratchDbName('em6720'); // under the base: the merge train's role reaches only those (#8028)
  const admin = new Client({ connectionString: maintenanceUrl() });
  await admin.connect();
  let failure: unknown;
  try {
    await createDatabaseFromTemplate(admin, name, PARALLEL_DBS ? runTemplateDbName(testRunId()) : baseDbName());
    try {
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
    } catch (e) {
      failure = e;
    }
    // A failed drop is reported only when nothing failed before it.
    await admin.query(`DROP DATABASE IF EXISTS ${quoteDbIdent(name)} WITH (FORCE)`).catch((e) => { failure ??= e; });
  } finally {
    await admin.end();
  }
  if (failure !== undefined) throw failure;
}

/** `<prefix>1..n` in `table`; `memorySql` is an SQL expression over `i`. */
const insertNodes = (prefix: string, memorySql: string, n: number, table = 'nodes') => `
  INSERT INTO ${table} (id, memory_id, loc, name, node_type, data, created_at, updated_at)
  SELECT '${prefix}' || i, ${memorySql}, '${prefix}:n' || i, 'bulk', 'info', jsonb_build_object('a', repeat('x', 40)), now(), now()
  FROM generate_series(1, ${n}) i`;
/** `edges` rows `<prefix>1..n`; the `…Sql` arguments are SQL expressions over `i`. */
const insertEdges = (prefix: string, n: number, memorySql: string, sourceSql: string, targetSql: string) => `
  INSERT INTO edges (id, memory_id, source_id, target_id, loc, created_at, updated_at)
  SELECT '${prefix}' || i, ${memorySql}, ${sourceSql}, ${targetSql}, '${prefix}' || i, now(), now() FROM generate_series(1, ${n}) i`;
/** Rows of these tables this transaction has read so far. */
const rowsRead = async (pg: Client, tables: readonly string[]): Promise<number> => Number((await pg.query(`
  SELECT sum(pg_stat_get_xact_tuples_fetched(c::regclass) + pg_stat_get_xact_tuples_returned(c::regclass))::bigint AS n
  FROM unnest($1::text[]) c`, [tables])).rows[0].n);

describe('#6720 a bulk change of nodes reads rows in proportion to the nodes changed', () => {
  // The bad plan reads the memory's nodes again for each changed node: 2,000 rows and more. The good one reads a handful.
  const ROWS_PER_NODE = 50;
  const smallMemorySql = `'m' || (2 + i % 30)`;

  // Each state picked a bad plan on an earlier text. The counts matter: a fixture of 60 nodes did not do it.
  //
  // - STALE: the planner's statistics describe the small fixture. The first version joined from every node of the memory.
  // - KEPT: the session planned the trigger while both tables were nearly empty, and PL/pgSQL keeps that plan. The rewritten
  //   query alone still scanned both tables in full; `SET enable_seqscan = off` on the function prevents it.
  //
  // A delete with edges is judged here by the rows of `nodes` only: Postgres's own foreign-key cascade keeps a plan that
  // scans `edges`. The next block judges the function's own reads of both tables, without the cascade.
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
      await pg.query(insertNodes('o', smallMemorySql, fixture.nodes));
      await pg.query(insertEdges('e', fixture.edges, smallMemorySql, `'o' || (i % ${fixture.nodes} + 1)`, `'o' || (i % 3 + 1)`));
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
      const total = await rowsRead(pg, tables);
      await pg.query('ROLLBACK');
      expect(total / n, `rows of ${tables.join(' and ')} read for each changed node`).toBeLessThan(ROWS_PER_NODE);
    });
  }, 120_000);

  // The delete function alone: its trigger on a table nothing references, so no cascade reads `edges`.
  it.each([
    { what: 'STALE', n: 1_000, fixture: { nodes: 25, edges: 300 }, kept: false },
    { what: 'KEPT', n: 2_000, fixture: { nodes: 10, edges: 0 }, kept: true },
  ])('$what: the delete function alone, $n nodes with one edge each', async ({ n, fixture, kept }) => {
    await withClone(async (pg) => {
      await pg.query(`CREATE TABLE deleted (LIKE nodes INCLUDING DEFAULTS);
        CREATE TRIGGER t BEFORE DELETE ON deleted FOR EACH ROW EXECUTE FUNCTION ${DELETE_FN}()`);
      await pg.query(insertNodes('o', smallMemorySql, fixture.nodes));
      await pg.query(insertEdges('e', fixture.edges, smallMemorySql, `'o' || (i % ${fixture.nodes} + 1)`, `'o' || (i % 3 + 1)`));
      await pg.query('ANALYZE edges');
      await pg.query('ANALYZE nodes');
      if (kept) {
        await pg.query(insertNodes('o', smallMemorySql, fixture.nodes, 'deleted'));
        await pg.query('DELETE FROM deleted');
      }
      await pg.query('DELETE FROM edges');
      await pg.query('DELETE FROM nodes');
      await pg.query(insertNodes('b', `'m1'`, n));
      await pg.query(insertEdges('f', n, `'m1'`, `'b' || i`, `'b' || (i % ${n} + 1)`));
      await pg.query(insertNodes('b', `'m1'`, n, 'deleted'));

      await pg.query('BEGIN');
      await pg.query(`SET LOCAL statement_timeout = '30s'`);
      expect((await pg.query('DELETE FROM deleted')).rowCount).toBe(n);
      const total = await rowsRead(pg, ['nodes', 'edges']);
      expect((await pg.query('SELECT count(*)::int AS n FROM node_edge_mark_pending')).rows[0].n, 'every source is recorded').toBe(n);
      await pg.query('ROLLBACK');
      expect(total / n, 'rows of nodes and edges read for each deleted node').toBeLessThan(ROWS_PER_NODE);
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
      for (const r of rows) expect(r.proconfig, r.proname).toEqual(expect.arrayContaining(['search_path=public, pg_temp', 'enable_seqscan=off']));
      // Run both functions in a session that has it on: the session's own setting is back afterwards.
      await pg.query('BEGIN');
      await pg.query(`SET LOCAL enable_seqscan = on;
        CREATE TEMP TABLE t (LIKE public.nodes INCLUDING DEFAULTS) ON COMMIT DROP;
        CREATE TRIGGER d BEFORE DELETE ON t FOR EACH ROW EXECUTE FUNCTION ${DELETE_FN}();
        CREATE TRIGGER u AFTER UPDATE ON t FOR EACH ROW EXECUTE FUNCTION ${UPDATE_FN}();
        INSERT INTO t (id, memory_id, loc, name, node_type, created_at, updated_at) VALUES ('x', 'm', 'x', 'x', 'info', now(), now())`);
      expect((await pg.query(`UPDATE t SET deleted_at = now()`)).rowCount).toBe(1);
      expect((await pg.query(`DELETE FROM t`)).rowCount).toBe(1);
      expect((await pg.query('SHOW enable_seqscan')).rows[0].enable_seqscan).toBe('on');
      await pg.query('ROLLBACK');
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
  async function recorded(version: string | null, setup: string, statement: string, inspect?: () => Promise<void>): Promise<string[]> {
    await pg.query('BEGIN');
    try {
      // Only the triggers on `nodes` record: the delete cascade would also fire the edge-delete trigger.
      await pg.query(`ALTER TABLE edges DISABLE TRIGGER USER`);
      // #6483: the changed node's own marker step is not what these two functions record.
      await pg.query(`ALTER TABLE nodes DISABLE TRIGGER node_edge_mark_source_delete`);
      if (version !== null) await pg.query(version);
      await pg.query(setup);
      await pg.query('DELETE FROM node_edge_mark_pending');
      await pg.query(statement);
      await inspect?.();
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
    // P and Q point at each other and go in one statement. Whichever goes first still has its source, so the OTHER one is
    // recorded; the second one's source is gone. The order is Postgres's choice, so it is captured and not assumed.
    const setup = `
      INSERT INTO nodes (id, memory_id, loc, name, node_type, created_at, updated_at)
        SELECT id, 'm1', id, id, 'info', now(), now() FROM unnest(ARRAY['P', 'Q', 'stays']) id;
      INSERT INTO edges (id, memory_id, source_id, target_id, loc, created_at, updated_at)
        SELECT s || t, 'm1', s, t, s || t, now(), now() FROM (VALUES ('P', 'Q'), ('Q', 'P'), ('stays', 'P'), ('stays', 'Q')) v(s, t);
      CREATE TEMP TABLE deletion (n serial, id text) ON COMMIT DROP;
      CREATE FUNCTION pg_temp.see() RETURNS trigger LANGUAGE plpgsql AS $see$ BEGIN
        INSERT INTO pg_temp.deletion (id) VALUES (OLD.id); RETURN OLD; END $see$;
      CREATE TRIGGER a_see BEFORE DELETE ON nodes FOR EACH ROW EXECUTE FUNCTION pg_temp.see()`;
    const statement = `DELETE FROM nodes WHERE id IN ('P', 'Q')`;
    const second = async () => (await pg.query(`SELECT id FROM pg_temp.deletion ORDER BY n DESC LIMIT 1`)).rows[0].id as string;
    for (const version of [first, null]) {
      let last = '';
      const got = await recorded(version, setup, statement, async () => { last = await second(); });
      expect(['P', 'Q']).toContain(last);
      expect(got).toEqual([last, 'stays']);
    }
  });
});

describe('#6720 the raw-SQL file and the migrations define the same objects', () => {
  const withoutComments = (sql: string) => sql.replace(/--.*$/gm, '');
  const migrations = readdirSync(new URL('../../../../../prisma/migrations/', import.meta.url))
    .filter((d) => /^\d{14}_/.test(d)).sort().map((d) => ({ d, sql: read(`migrations/${d}/migration.sql`) }));
  const functions = [...FILE.matchAll(/CREATE OR REPLACE FUNCTION (\w+)\(\)/g)].map((m) => m[1]!);

  it('each function equals the one in the newest migration that defines it', () => {
    expect(functions).toHaveLength(7);
    const newest = Object.fromEntries(functions.map((fn) => {
      const carrier = migrations.filter(({ sql }) => new RegExp(`FUNCTION\\s+(?:public\\.)?${fn}\\s*\\(\\)\\s+RETURNS`, 'i').test(sql)).at(-1);
      expect(carrier, `a migration defines ${fn}`).toBeDefined();
      expect(functionIn(FILE, fn), `${fn} differs from ${carrier!.d}`).toBe(functionIn(carrier!.sql, fn));
      return [fn, carrier!.d];
    }));
    expect(newest[DELETE_FN]).not.toBe(FIRST);
    expect(newest[UPDATE_FN]).not.toBe(FIRST);
  });

  it('the triggers equal the first migration\'s, but for the source-delete one #6483 added', () => {
    const triggers = (sql: string) => sql.slice(sql.indexOf('DROP TRIGGER IF EXISTS node_edge_mark_insert')).trim();
    const SOURCE_DELETE = /DROP TRIGGER IF EXISTS node_edge_mark_source_delete ON nodes;\n[\s\S]*?before_source_delete\(\);\n\n?/;
    const FOLLOWUPS = '20261216120000_node_edge_mark_followups';
    expect(triggers(FILE)).toContain('CREATE TRIGGER node_edge_mark_target_update');
    expect(triggers(FILE).replace(SOURCE_DELETE, '')).toBe(triggers(read(`migrations/${FIRST}/migration.sql`)));
    expect(read(`migrations/${FOLLOWUPS}/migration.sql`)).toContain(FILE.match(SOURCE_DELETE)![0].trim());
    expect(migrations.filter(({ sql }) => /TRIGGER\s+(?:IF EXISTS\s+)?node_edge_mark_/i.test(withoutComments(sql))).map(({ d }) => d))
      .toEqual([FIRST, FOLLOWUPS]);
  });
});
