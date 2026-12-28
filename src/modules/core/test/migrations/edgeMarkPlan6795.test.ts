/**
 * hadron-server#6795: the three statement triggers on `edges` that keep the edge-set marker (#6049) must look up each
 * changed edge's source and target by primary key. They joined the transition table to `nodes` twice, and PL/pgSQL keeps
 * the plan for the session: one made while `nodes` was last analyzed at about one row scanned `nodes` in full once per
 * edge (40,000 edges: 33 to 49 s on a private cluster, and a `cleanDb` over 100 s in CI). The fault of #6720, on `edges`.
 *
 * 1. The plan: the kept-plan state, and a bound on the ROWS the function reads (rows, not seconds, so a busy host cannot
 *    fail it; the statement timeout only stops a regressed run from going on for minutes).
 * 2. The setting: each function carries `enable_seqscan = off` for its own statements only.
 * 3. The result: each function records exactly the nodes the first version (migration 20261214170000) recorded
 *    (cor:dmo:060:03 and the #6795 gate's acceptance 2).
 *
 * 4. The pairing (#6853): the update function pairs each row's old and new version without joining old_rows to new_rows.
 *    Transition tables have no statistics and the rows-read bound in 1 counts persistent tables only, so a return to the
 *    first version's join would pass it; this reads the plans Postgres runs, of the trigger installed on `edges` itself.
 *
 * 1, 3 and 4 run in a private clone of this run's template: the state needs its own statistics, and autovacuum off.
 * The text tie between the raw-SQL file and the migrations is edgeMarkPlan6720.test.ts's.
 */
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PARALLEL_DBS, baseDbName, createDatabaseFromTemplate, maintenanceUrl, quoteDbIdent, runTemplateDbName, testRunId, withDbName, scratchDbName } from '../../../../shared/test/dbWorkers.js';
import { suiteRoleCapabilities } from '../../../../shared/test/roleCapabilities.js';

const caps = await suiteRoleCapabilities();

const read = (p: string) => readFileSync(new URL(`../../../../../prisma/${p}`, import.meta.url), 'utf8');
const FIRST = '20261214170000_node_edge_marks';
const INSERT_FN = 'hadron_node_edge_mark_after_insert';
const DELETE_FN = 'hadron_node_edge_mark_after_delete';
const UPDATE_FN = 'hadron_node_edge_mark_after_update';

/** The last `CREATE OR REPLACE FUNCTION <name>() … END $$;` statement of an SQL text, verbatim, or null. */
const functionIn = (sql: string, name: string): string | null =>
  [...sql.matchAll(new RegExp(`CREATE OR REPLACE FUNCTION (?:public\\.)?${name}\\(\\)[\\s\\S]*?\\nEND \\$\\$;`, 'g'))].at(-1)?.[0] ?? null;

async function withClone(body: (pg: Client) => Promise<void>): Promise<void> {
  const name = scratchDbName('em6795'); // under the base: the merge train's role reaches only those (#8028)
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
        await pg.query(`INSERT INTO organizations (id, name, urn, created_at, updated_at) VALUES ('org', 'Marks', 'em6795.example', now(), now())`);
        await pg.query(`INSERT INTO memories (id, organization_id, class, name, urn, updated_at)
          SELECT 'm' || i, 'org', 'knowledge', 'M' || i, 'em6795.example:m' || i, now() FROM generate_series(0, 3) i`);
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

/**
 * Rows and index entries of these tables read and not yet flushed to the shared statistics: rows read by sequential and
 * bitmap scans count on the table, entries an index scan reads count on the index, so both are summed (a lookup by
 * primary key reads one entry). Reads of statements run just before the transaction can still be in it (the backend
 * flushes only when idle outside a transaction, at most once a second), so the caller takes the difference.
 */
const rowsRead = async (pg: Client, tables: readonly string[]): Promise<number> => Number((await pg.query(`
  SELECT sum(pg_stat_get_xact_tuples_fetched(r) + pg_stat_get_xact_tuples_returned(r))::bigint AS n
  FROM (SELECT c::regclass::oid AS r FROM unnest($1::text[]) c
        UNION ALL SELECT i.indexrelid FROM pg_index i WHERE i.indrelid = ANY ($1::text[]::regclass[])) x`, [tables])).rows[0].n);

describe('#6795 a bulk edge write reads nodes in proportion to the edges written, with a kept plan', () => {
  // The bad plans read every node again for each edge, or for each node: 250 rows per edge and more here. The good one
  // reads two per edge.
  const ROWS_PER_EDGE = 20;
  const NODES = 1_000;
  const EDGES = 4_000;

  // Each function on a table that nothing references and that has no foreign keys of its own, so the rows read are the
  // function's: Postgres's foreign-key checks and cascades keep plans of their own, which this issue leaves out.
  //
  // KEPT (the issue's reproduction): `nodes` analyzed at one row, then the session runs each trigger on zero rows, which
  // makes PL/pgSQL keep the function's plan, made for a one-row transition table. Nothing analyzes `nodes` again before
  // the bulk write. The issue left the update function to be measured: in this state it keeps the same kind of plan, a
  // sequential scan of `nodes` inside a nested loop, and also joins old_rows to new_rows in a nested loop (which no row
  // count here can see: transition tables have no statistics).
  it.each([
    { what: 'insert', fn: INSERT_FN, event: 'INSERT', transition: 'NEW TABLE AS new_rows', statement: 'INSERT INTO bulk SELECT * FROM staged' },
    { what: 'delete', fn: DELETE_FN, event: 'DELETE', transition: 'OLD TABLE AS old_rows', statement: 'DELETE FROM bulk' },
    {
      what: 'update (source moved to its neighbour)', fn: UPDATE_FN, event: 'UPDATE', transition: 'OLD TABLE AS old_rows NEW TABLE AS new_rows',
      statement: `UPDATE bulk SET source_id = 'b' || (substr(source_id, 2)::int % ${NODES} + 1)`,
    },
  ])('KEPT: $what of 4,000 edges between 1,000 nodes', async ({ fn, event, transition, statement }) => {
    await withClone(async (pg) => {
      await pg.query(`CREATE TABLE bulk (LIKE edges INCLUDING DEFAULTS); CREATE TABLE staged (LIKE edges INCLUDING DEFAULTS);
        CREATE TRIGGER t AFTER ${event} ON bulk REFERENCING ${transition} FOR EACH STATEMENT EXECUTE FUNCTION ${fn}()`);
      const node = (id: string) => `INSERT INTO nodes (id, memory_id, loc, name, node_type, created_at, updated_at)
        VALUES ('${id}', 'm1', '${id}', '${id}', 'info', now(), now())`;
      // 1. nodes analyzed at one row.
      await pg.query(node('seed'));
      await pg.query('ANALYZE nodes');
      await pg.query(`DELETE FROM nodes WHERE id = 'seed'`);
      // 2. the trigger runs on zero rows, so its plan is made now and kept.
      await pg.query(node('seed'));
      await pg.query({ INSERT: 'INSERT INTO bulk SELECT * FROM staged', DELETE: 'DELETE FROM bulk', UPDATE: `UPDATE bulk SET loc = loc` }[event]!);
      await pg.query(`DELETE FROM nodes WHERE id = 'seed'`);
      // 3. the bulk state.
      await pg.query(`INSERT INTO nodes (id, memory_id, loc, name, node_type, created_at, updated_at)
        SELECT 'b' || i, 'm1', 'b' || i, 'bulk', 'info', now(), now() FROM generate_series(1, ${NODES}) i`);
      await pg.query(`INSERT INTO staged (id, memory_id, source_id, target_id, loc, created_at, updated_at)
        SELECT 'f' || i, 'm1', 'b' || (i % ${NODES} + 1), 'b' || ((i * 7) % ${NODES} + 1), 'f' || i, now(), now()
        FROM generate_series(1, ${EDGES}) i`);
      if (event !== 'INSERT') await pg.query('INSERT INTO bulk SELECT * FROM staged');

      await pg.query('BEGIN');
      await pg.query(`SET LOCAL statement_timeout = '60s'`);
      const before = await rowsRead(pg, ['nodes', 'edges']);
      expect((await pg.query(statement)).rowCount).toBe(EDGES);
      const total = (await rowsRead(pg, ['nodes', 'edges'])) - before;
      expect((await pg.query('SELECT count(*)::int AS n FROM node_edge_mark_pending')).rows[0].n, 'every source is recorded').toBe(NODES);
      await pg.query('ROLLBACK');
      expect(total / EDGES, 'rows and index entries of nodes and edges read for each edge').toBeLessThan(ROWS_PER_EDGE);
    });
  }, 180_000);
});

describe('#6795 the three functions carry the planner setting', () => {
  // The KEPT cases above show why it is needed, but a busy server can make Postgres plan again and hide its absence.
  it('enable_seqscan is off for the function only', async () => {
    const pg = new Client({ connectionString: process.env.DATABASE_URL });
    await pg.connect();
    try {
      const { rows } = await pg.query(`SELECT proname, proconfig FROM pg_proc WHERE proname = ANY ($1) ORDER BY proname`, [[INSERT_FN, DELETE_FN, UPDATE_FN]]);
      expect(rows.map((r) => r.proname)).toEqual([DELETE_FN, INSERT_FN, UPDATE_FN]);
      for (const r of rows) expect(r.proconfig, r.proname).toEqual(expect.arrayContaining(['search_path=public, pg_temp', 'enable_seqscan=off']));
      // Run all three in a session that has it on: the session's own setting is back afterwards.
      await pg.query('BEGIN');
      await pg.query(`SET LOCAL enable_seqscan = on;
        CREATE TEMP TABLE edge_copy (LIKE public.edges INCLUDING DEFAULTS) ON COMMIT DROP;
        CREATE TRIGGER copy_insert AFTER INSERT ON edge_copy REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION ${INSERT_FN}();
        CREATE TRIGGER copy_update AFTER UPDATE ON edge_copy REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION ${UPDATE_FN}();
        CREATE TRIGGER copy_delete AFTER DELETE ON edge_copy REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION ${DELETE_FN}()`);
      expect((await pg.query(`INSERT INTO edge_copy (id, memory_id, source_id, target_id, loc, created_at, updated_at)
        VALUES ('x', 'm', 's', 't', 'x', now(), now())`)).rowCount).toBe(1);
      expect((await pg.query(`UPDATE edge_copy SET loc = 'y'`)).rowCount).toBe(1);
      expect((await pg.query(`DELETE FROM edge_copy`)).rowCount).toBe(1);
      expect((await pg.query('SHOW enable_seqscan')).rows[0].enable_seqscan).toBe('on');
      await pg.query('ROLLBACK');
    } finally {
      await pg.end();
    }
  });
});

type PlanNode = {
  'Node Type': string; Plans?: PlanNode[]; 'Parent Relationship'?: string; 'Subplan Name'?: string; 'CTE Name'?: string;
};
const JOIN_NODES = new Set(['Nested Loop', 'Hash Join', 'Merge Join']);
/** A CTE's own plan, which EXPLAIN shows once, as an InitPlan named `CTE <name>`; its CTE Scans read it. */
const isCteDefinition = (n: PlanNode) => n['Parent Relationship'] === 'InitPlan' && /^CTE /.test(n['Subplan Name'] ?? '');
const ctePlans = (n: PlanNode, into = new Map<string, PlanNode>()): Map<string, PlanNode> => {
  if (isCteDefinition(n)) into.set(n['Subplan Name']!.slice(4), n);
  for (const c of n.Plans ?? []) ctePlans(c, into);
  return into;
};
/**
 * The transition-table scans (the plan nodes) under `n`; EXPLAIN's JSON does not name the table a scan reads. A CTE Scan
 * counts as the scans of the CTE it reads (a join of two MATERIALIZED CTEs over old_rows and new_rows has CTE Scans for
 * inputs), so a CTE's definition is counted where it is read, not where EXPLAIN prints it. Scan nodes, not reads: a CTE
 * read twice is the same scan node twice, so it counts once, and `reading` holds the CTEs being expanded, so a recursive
 * CTE that reads itself ends there instead of recursing.
 */
const tuplestoreScans = (n: PlanNode, ctes: Map<string, PlanNode>, reading: ReadonlySet<string> = new Set()): Set<PlanNode> => {
  const found = new Set<PlanNode>();
  if (n['Node Type'] === 'Named Tuplestore Scan') found.add(n);
  const cte = n['CTE Name'] ?? '';
  if (n['Node Type'] === 'CTE Scan' && ctes.has(cte) && !reading.has(cte)) {
    for (const t of tuplestoreScans(ctes.get(cte)!, ctes, new Set([...reading, cte]))) found.add(t);
  }
  for (const c of n.Plans ?? []) {
    if (!isCteDefinition(c)) for (const t of tuplestoreScans(c, ctes, reading)) found.add(t);
  }
  return found;
};
/** The join nodes of a plan with a transition-table scan under more than one of their inputs: a join of old_rows to new_rows. */
const tuplestoreJoins = (n: PlanNode, ctes: Map<string, PlanNode>): string[] => [
  ...(JOIN_NODES.has(n['Node Type']) && (n.Plans ?? []).filter((c) => !isCteDefinition(c) && tuplestoreScans(c, ctes).size > 0).length > 1 ? [n['Node Type']] : []),
  ...(n.Plans ?? []).flatMap((c) => tuplestoreJoins(c, ctes)),
];
/**
 * The nodes that evaluate a SubPlan over a transition table while they read a transition table themselves (or through
 * their other inputs): the subplan runs once per row of the node's own table, which is a join of the two by another name.
 * EXPLAIN does not say whether a SubPlan is correlated, so an uncorrelated one is flagged as well; the installed function
 * has none over a transition table.
 */
const tuplestoreSubplans = (n: PlanNode, ctes: Map<string, PlanNode>): string[] => {
  const kids = (n.Plans ?? []).filter((c) => !isCteDefinition(c));
  const own = new Set<PlanNode>();
  if (n['Node Type'] === 'Named Tuplestore Scan') own.add(n);
  for (const c of kids.filter((k) => k['Parent Relationship'] !== 'SubPlan')) for (const t of tuplestoreScans(c, ctes)) own.add(t);
  const perRow = kids.some((c) => c['Parent Relationship'] === 'SubPlan' && tuplestoreScans(c, ctes).size > 0) && own.size > 0;
  // Every input is searched, a CTE's definition too: a SubPlan inside it runs per row of what the CTE reads.
  return [...(perRow ? ['SubPlan'] : []), ...(n.Plans ?? []).flatMap((c) => tuplestoreSubplans(c, ctes))];
};
/** What a plan shows of a pairing of the transition tables: how many transition-table scans it has, and the nodes that tie one to another. */
const pairings = (plan: PlanNode) => {
  const ctes = ctePlans(plan);
  return { scans: tuplestoreScans(plan, ctes).size, ties: [...tuplestoreJoins(plan, ctes), ...tuplestoreSubplans(plan, ctes)] };
};

describe('#6853 the plan readers (hand-made plans)', () => {
  // `_name` is only for the reader of the test: the plan JSON has no table name on a scan.
  const scan = (_name: string): PlanNode => ({ 'Node Type': 'Named Tuplestore Scan', 'Parent Relationship': 'Outer' });
  const cte = (name: string, ...inside: PlanNode[]): PlanNode => ({ 'Node Type': 'Aggregate', 'Parent Relationship': 'InitPlan', 'Subplan Name': `CTE ${name}`, Plans: inside });
  const cteScan = (name: string): PlanNode => ({ 'Node Type': 'CTE Scan', 'CTE Name': name, 'Parent Relationship': 'Outer' });
  const node = (type: string, ...plans: PlanNode[]): PlanNode => ({ 'Node Type': type, Plans: plans });

  it('a join with a transition table under both inputs is a tie, one with it under a single input is not', () => {
    expect(pairings(node('Hash Join', scan('old_rows'), scan('new_rows'))).ties).toEqual(['Hash Join']);
    expect(pairings(node('Hash Join', scan('old_rows'), { 'Node Type': 'Index Scan', 'Parent Relationship': 'Inner' })).ties).toEqual([]);
  });
  it('a join of two MATERIALIZED CTEs over old_rows and new_rows is a tie, read through their CTE Scans', () => {
    const plan = node('Merge Join', cte('o', scan('old_rows')), cte('n', scan('new_rows')), cteScan('o'), cteScan('n'));
    expect(pairings(plan)).toEqual({ scans: 2, ties: ['Merge Join'] });
  });
  it('a SubPlan over a transition table under a node that reads one is a tie, whichever table it reads', () => {
    const sub = { ...node('Aggregate', scan('new_rows')), 'Parent Relationship': 'SubPlan' };
    expect(pairings(node('Result', scan('old_rows'), sub)).ties).toEqual(['SubPlan']);
    // A SubPlan over a table the node does not itself read is not a pairing of the two.
    expect(pairings(node('Result', { 'Node Type': 'Seq Scan', 'Parent Relationship': 'Outer' }, sub)).ties).toEqual([]);
  });
  it('a SubPlan inside a CTE definition is a tie too', () => {
    const sub = { ...node('Aggregate', scan('new_rows')), 'Parent Relationship': 'SubPlan' };
    expect(pairings(node('Append', cte('o', node('Result', scan('old_rows'), sub)), cteScan('o'))).ties).toEqual(['SubPlan']);
  });
  it('a CTE read twice is one scan, not two', () => {
    const plan = node('Append', cte('o', scan('old_rows')), cteScan('o'), cteScan('o'));
    expect(pairings(plan).scans).toBe(1);
  });
  it('a recursive CTE that reads itself ends, and still reports the scan it holds', () => {
    const plan = node('Append', cte('r', scan('old_rows'), cteScan('r')), cteScan('r'));
    expect(pairings(plan).scans).toBe(1);
  });
});

// #8028: LOAD 'auto_explain' needs a superuser (it is not in $libdir/plugins); skips, visibly, under the merge train's
// role (ROLE_SKIPS) and runs locally and in hosted CI.
describe.skipIf(!caps.superuser)('#6853 the update function pairs old and new rows without joining the transition tables', () => {
  type Seen = { query: string; scans: number; ties: string[] };
  /**
   * The plans of the statements `fn` (null: the installed function, otherwise that SQL text installed first) runs for an
   * update of several rows of `edges` itself, as auto_explain reports them, in a private clone and a transaction that is
   * rolled back (#7343: the installed trigger, not a copy of the table with a trigger of the test's own; the copy stays
   * in the setting test above, which only needs the functions to run). Each statement:
   * its text, how many transition-table scans its plan has, and the nodes that tie one to another (see {@link pairings}).
   * `LOAD 'auto_explain'` needs the contrib module and a superuser (or the module in $libdir/plugins): CI's
   * pgvector/pgvector:pg17 runs as `postgres`, a superuser; the merge train's role is not one, so the plan tests skip under it (ROLE_SKIPS). A plan that cannot be read fails the
   * test rather than being skipped.
   */
  async function updatePlans(fn: string | null): Promise<Seen[]> {
    const plans: Seen[] = [];
    const unread: string[] = [];
    await withClone(async (pg) => {
      // Three edges, each from its own source to one target, all in m1; the update moves them to a fourth source and
      // another memory, so both statements of the function have rows to pair.
      await pg.query(`INSERT INTO nodes (id, memory_id, loc, name, node_type, created_at, updated_at)
        SELECT id, 'm1', id, id, 'info', now(), now() FROM unnest(ARRAY['s1', 's2', 's3', 's4', 'target']) id`);
      await pg.query(`INSERT INTO edges (id, memory_id, source_id, target_id, loc, created_at, updated_at)
        SELECT 'e' || i, 'm1', 's' || i, 'target', 'e' || i, now(), now() FROM generate_series(1, 3) i`);
      await pg.query('BEGIN');
      try {
        if (fn) await pg.query(fn);
        await pg.query(`LOAD 'auto_explain'; SET LOCAL auto_explain.log_min_duration = 0; SET LOCAL auto_explain.log_nested_statements = on;
          SET LOCAL auto_explain.log_format = json; SET LOCAL auto_explain.log_level = notice; SET LOCAL client_min_messages = notice`);
        pg.removeAllListeners('notice');
        pg.on('notice', (msg) => {
          const json = msg.message?.match(/plan:\s*(\{[\s\S]*\})\s*$/)?.[1];
          if (!json) return;
          try {
            const { 'Query Text': query, Plan: plan } = JSON.parse(json) as { 'Query Text': string; Plan: PlanNode };
            plans.push({ query, ...pairings(plan) });
          } catch (e) {
            unread.push(String(e));
          }
        });
        expect((await pg.query(`UPDATE edges SET memory_id = 'm2', source_id = 's4'`)).rowCount).toBe(3);
        expect(unread, 'every plan auto_explain reported was read').toEqual([]);
      } finally {
        await pg.query('ROLLBACK').catch(() => {});
      }
    });
    return plans;
  }
  const tied = (plans: Seen[]) => plans.flatMap((p) => p.ties);

  it('the installed function joins no transition table to another', async () => {
    const installed = await updatePlans(null);
    // Some plan was read at all: an empty list would otherwise read as a join-count failure below.
    expect(installed.length, 'plans auto_explain reported for the update').toBeGreaterThan(0);
    // Not vacuous: the function has two statements that read the transition tables (the nodes of the changed edges' two
    // sides, and the pairing of each row's versions), and each reads both. A third such statement is for a reader to look at.
    expect(installed.filter((p) => p.scans >= 2).length, JSON.stringify(installed)).toBe(2);
    expect(tied(installed), 'joins of old_rows to new_rows in the installed function').toEqual([]);
  });

  it('the first version is caught doing it', async () => {
    const first = functionIn(read(`migrations/${FIRST}/migration.sql`), UPDATE_FN);
    expect(first, 'the first version is readable').not.toBeNull();
    const plans = await updatePlans(first);
    expect(plans.length, 'plans auto_explain reported for the update').toBeGreaterThan(0);
    expect(tied(plans), 'the first version joins old_rows to new_rows').not.toEqual([]);
  });
});

describe('#6795 the three functions record the nodes the first version recorded', () => {
  // Every source has an id of its own, so a case that went wrong cannot hide behind another one. The clone has memories
  // m0 to m3. m1 is the memory the edges are held in and most nodes live in, unless the id says otherwise; m2 is another
  // memory (`other_target`, `other_source`, `rehomed_other` live there, and edges are held there to be "another memory");
  // m0 and m3 are two more, with no node of its own but `rehome_to` (m3), so a rehome "between two memories, neither its source's"
  // has two to move between.
  const NODES: Record<string, [memory: string, softDeleted: boolean]> = {
    T: ['m1', false], T2: ['m1', false], gone_target: ['m1', false], soft_target: ['m1', true], other_target: ['m2', false],
    same: ['m1', false], self: ['m1', false], soft_source: ['m1', true], to_soft: ['m1', false], other_source: ['m2', false],
    to_other: ['m1', false], held_other: ['m1', false], to_gone: ['m1', false], gone_source: ['m1', false],
    moved_from: ['m1', false], moved_to: ['m1', false], rehomed: ['m1', false], rehomed_other: ['m2', false],
    // #6853's bulk mixed update: one source per edge.
    into_source: ['m1', false], out_of_source: ['m1', false], between_others: ['m1', false],
    swap_from: ['m1', false], swap_to: ['m1', false], held_unmoved: ['m1', false],
    rehome_from: ['m1', false], rehome_to: ['m3', false], renamed_a: ['m1', false], renamed_b: ['m1', false], renamed_b_to: ['m1', false],
  };
  // [id, source, target, memory held in]
  const EDGES: [string, string, string, string][] = [
    ['same>T', 'same', 'T', 'm1'], ['same>T2', 'same', 'T2', 'm1'], // two edges of one source: recorded once
    ['self>self', 'self', 'self', 'm1'], // an edge from a node to itself: counts
    ['soft_source>T', 'soft_source', 'T', 'm1'], ['to_soft>soft_target', 'to_soft', 'soft_target', 'm1'], // soft-deleted: counts
    ['other_source>T', 'other_source', 'T', 'm1'], // source in another memory: does not count
    ['to_other>other_target', 'to_other', 'other_target', 'm1'], // target in another memory: does not count
    ['held_other>T', 'held_other', 'T', 'm2'], // held in another memory than its source's: does not count
  ];
  const COUNTED = ['same', 'self', 'soft_source', 'to_soft'];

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
    for (const [id, [memory, soft]] of Object.entries(NODES)) {
      await pg.query(`INSERT INTO nodes (id, memory_id, loc, name, node_type, deleted_at, created_at, updated_at)
        VALUES ($1, $2, $1, $1, 'info', CASE WHEN $3 THEN now() END, now(), now())`, [id, memory, soft]);
    }
  }, 120_000);
  afterAll(async () => {
    finish?.();
    await closed;
  }, 60_000);

  const values = (edges: [string, string, string, string][]) => edges.map(([id, s, t, m]) => `('${id}', '${m}', '${s}', '${t}', '${id}', now(), now())`).join(', ');
  const insert = (edges: [string, string, string, string][]) =>
    `INSERT INTO edges (id, memory_id, source_id, target_id, loc, created_at, updated_at) VALUES ${values(edges)}`;

  /**
   * The nodes recorded for `statement`, in a transaction that is rolled back. `version` null runs the installed functions,
   * otherwise those SQL texts replace them first. Only the triggers on `edges` record: the two on `nodes` are switched off,
   * because a hard delete of a node would also record its same-memory sources through them (the gate's acceptance 2).
   */
  async function recorded(version: readonly string[] | null, setup: string, statement: string): Promise<string[]> {
    await pg.query('BEGIN');
    try {
      await pg.query(`ALTER TABLE nodes DISABLE TRIGGER node_edge_mark_target_delete; ALTER TABLE nodes DISABLE TRIGGER node_edge_mark_target_update`);
      for (const fn of version ?? []) await pg.query(fn);
      if (setup) await pg.query(setup);
      await pg.query('DELETE FROM node_edge_mark_pending');
      await pg.query(statement);
      const { rows } = await pg.query(`SELECT node_id FROM node_edge_mark_pending ORDER BY node_id COLLATE "C"`);
      return rows.map((r) => r.node_id);
    } finally {
      await pg.query('ROLLBACK');
    }
  }
  const sorted = (ids: string[]) => [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  it.each([
    { what: 'insert, all cases in one statement', setup: '', statement: insert(EDGES), want: COUNTED },
    // Each case on its own: a rewrite that recorded every source of the statement once one counted would pass the above.
    ...EDGES.map((e) => ({ what: `insert ${e[0]} alone`, setup: '', statement: insert([e]), want: COUNTED.includes(e[1]) ? [e[1]] : [] })),
    { what: 'delete, all cases in one statement', setup: insert(EDGES), statement: 'DELETE FROM edges', want: COUNTED },
    ...EDGES.map((e) => ({ what: `delete ${e[0]} alone`, setup: insert(EDGES), statement: `DELETE FROM edges WHERE id = '${e[0]}'`, want: COUNTED.includes(e[1]) ? [e[1]] : [] })),
    // A node hard-deleted by the statement: its edges go in the cascade, and the functions on edges record nothing for them.
    {
      what: 'delete: target deleted by the same statement', setup: insert([['to_gone>gone_target', 'to_gone', 'gone_target', 'm1']]),
      statement: `DELETE FROM nodes WHERE id = 'gone_target'`, want: [],
    },
    {
      what: 'delete: source deleted by the same statement', setup: insert([['gone_source>T', 'gone_source', 'T', 'm1']]),
      statement: `DELETE FROM nodes WHERE id = 'gone_source'`, want: [],
    },
    // Updates: both sides of a moved edge; a rehome into the source's memory counts whatever memory the target is in.
    {
      what: 'update: an edge moved to another source', setup: insert([['moved', 'moved_from', 'T', 'm1']]),
      statement: `UPDATE edges SET source_id = 'moved_to' WHERE id = 'moved'`, want: ['moved_from', 'moved_to'],
    },
    {
      what: 'update: every case, a column that does not move it', setup: insert(EDGES),
      statement: `UPDATE edges SET description = 'x'`, want: COUNTED,
    },
    {
      what: 'update: rehomed into its source memory, target in another', setup: insert([['rehome', 'rehomed', 'other_target', 'm2']]),
      statement: `UPDATE edges SET memory_id = 'm1' WHERE id = 'rehome'`, want: ['rehomed'],
    },
    // The database's behaviour, not a product rule (#6593): the source stays where it is (m1), its target is in m2, and the
    // edge is held in a third memory (m3) until a direct write sets it to the source's. The marker still moves, because the
    // trigger tests the effect (the row's memory changed and now equals its source's), not the cause. No product write
    // reaches this: an edge's memory follows only a source that moved (rebaseMovedEdges) or a merge (mergeMemories.ts,
    // comments/merge.ts). Restricting the second insert to a source that changed memory would turn this red.
    {
      what: 'update: rehomed into the memory of a source that did not move, target in a second memory, edge held in a third',
      setup: insert([['rehome', 'rehomed', 'other_target', 'm3']]),
      statement: `UPDATE edges SET memory_id = 'm1' WHERE id = 'rehome'`, want: ['rehomed'],
    },
    {
      what: 'update: rehomed out of its source memory', setup: insert([['rehome', 'rehomed', 'T', 'm1']]),
      statement: `UPDATE edges SET memory_id = 'm2' WHERE id = 'rehome'`, want: ['rehomed'],
    },
    {
      // `rehomed` lives in m1: m3 to m0 touches neither its memory nor, on either side, the target's.
      what: 'update: rehomed between two memories, neither its source memory', setup: insert([['rehome', 'rehomed', 'T', 'm3']]),
      statement: `UPDATE edges SET memory_id = 'm0' WHERE id = 'rehome'`, want: [],
    },
    {
      what: 'update: rehomed into its source memory, source in another', setup: insert([['rehome', 'rehomed_other', 'T', 'm1']]),
      statement: `UPDATE edges SET memory_id = 'm2' WHERE id = 'rehome'`, want: ['rehomed_other'],
    },
    // A row whose id changes has no old version to pair with, so it is not a rehome (the first version joined on id).
    {
      what: 'update: id changed with the memory', setup: insert([['rehome', 'rehomed_other', 'T', 'm1']]),
      statement: `UPDATE edges SET id = 'rehome2', memory_id = 'm2' WHERE id = 'rehome'`, want: [],
    },
    // #6853: one statement moving several edges, one kind of edge each (the case list of https://github.com/amalitlab/hadron-server/issues/6853), every edge with its own source.
    {
      what: 'update: several edges in one statement, rehomed, moved to another source and left in place',
      setup: insert([
        ['into', 'into_source', 'other_target', 'm2'], // rehomed into its source memory, target in another: the source
        ['out', 'out_of_source', 'T', 'm1'], // rehomed out of its source memory, target in it: the source
        ['between', 'between_others', 'T', 'm3'], // rehomed between two memories, neither its source memory: nothing
        ['swap', 'swap_from', 'T', 'm1'], // moved to another source, both and the target in its memory: both sources
        ['unmoved', 'held_unmoved', 'T', 'm2'], // held outside its source memory, changed without a move: nothing
        // rehomed with a new source, into the new source's memory, target in another: the new source only (the pair's
        // new version decides; the old source is in neither memory)
        ['rehome_swap', 'rehome_from', 'other_target', 'm2'],
        // Two rows whose id changes, both rehomed into their source memory with the target in another (as `into` is), and
        // moved differently: `ren_a` keeps its source, `ren_b` takes another (`renamed_b_to`). A row whose id changed has
        // no pair (as in the first version's join on id), so neither counts. A pairing by anything but id (the row's place
        // in the statement, say, or a swap of the two rows' versions) pairs them and counts a source, and which one depends
        // on how they were paired; the rows are listed with the later id first, so a pairing by order is not the id's.
        ['ren_b', 'renamed_b', 'other_target', 'm2'], ['ren_a', 'renamed_a', 'other_target', 'm2'],
      ]),
      statement: `UPDATE edges SET
        id = CASE id WHEN 'ren_a' THEN 'ren_a2' WHEN 'ren_b' THEN 'ren_b2' ELSE id END,
        memory_id = CASE id WHEN 'into' THEN 'm1' WHEN 'out' THEN 'm2' WHEN 'between' THEN 'm0' WHEN 'rehome_swap' THEN 'm3'
          WHEN 'ren_a' THEN 'm1' WHEN 'ren_b' THEN 'm1' ELSE memory_id END,
        source_id = CASE id WHEN 'swap' THEN 'swap_to' WHEN 'rehome_swap' THEN 'rehome_to' WHEN 'ren_b' THEN 'renamed_b_to' ELSE source_id END,
        description = 'x'
        WHERE id IN ('into', 'out', 'between', 'swap', 'unmoved', 'rehome_swap', 'ren_a', 'ren_b')`,
      want: ['into_source', 'out_of_source', 'swap_from', 'swap_to', 'rehome_to'],
    },
  ])('$what', async ({ setup, statement, want }) => {
    const firstSql = read(`migrations/${FIRST}/migration.sql`);
    const first = [INSERT_FN, DELETE_FN, UPDATE_FN].map((fn) => functionIn(firstSql, fn));
    expect(first, 'the first versions are readable').not.toContain(null);
    expect(await recorded(first as string[], setup, statement), 'the first version').toEqual(sorted(want));
    expect(await recorded(null, setup, statement), 'the installed version').toEqual(sorted(want));
  });
});
