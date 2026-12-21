/**
 * hadron-server#7101 (control 5 of #7091, under #7095) — the database-operation budget of the most common requests.
 *
 * Every row of scripts/dbops/dbops-baseline.tsv is one GraphQL request of a common command, for one caller, in the world
 * of dbOpsBudget7101.fixture.ts. The count is the request's `dbOps` (#7097). The rule is the one of
 * scripts/modules/boundary-baseline.tsv: a count may only fall.
 * - A count that ROSE fails. A rise that is right is a hand edit of the row, with its reason in the pull request.
 * - A count that FELL fails too, until the row is lowered so the gain is kept: `pnpm dbops:lower`.
 * - A measured request with no row fails (add the row by hand); a row the run does not measure fails until
 *   `pnpm dbops:lower` removes it.
 * - Each request is asked once to warm the caches and then three times; the three counts must agree (NONDETERMINISTIC
 *   otherwise), so the counts are exact and no tolerance hides a rise.
 * - The per-worker rows (roster, wake poll, delivery-batch read, acknowledgement) are measured again after MORE_WORKERS
 *   workers join. Their count may not change with the number of workers unless the row states a slope (operations per
 *   added worker) in its `per_worker` column, and a slope may only fall like a count (Logan, team chat #189586). That is
 *   the class of #7050 and #7106. Slopes are compared as whole operations over MORE_WORKERS workers, so the two-decimal
 *   rounding of the file never decides a rise or a fall. A count that falls as workers join fails without a slope row.
 * - `pnpm dbops:lower` writes the file only from a clean run: no rise and no other problem (a NONDETERMINISTIC count
 *   must never become the baseline).
 *
 * This file is left out of the default suite (vitest.config.ts) and runs in its own workflow (db-ops-budget.yml):
 * `pnpm test:dbops`. Whether that check is required is the project lead's decision, not this file's.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { MORE_WORKERS, REQUESTS, WORKERS, addWorkers, ask, seedWorld, server, type Caller, type World } from './dbOpsBudget7101.fixture.js';

const BASELINE = fileURLToPath(new URL('../../../scripts/dbops/dbops-baseline.tsv', import.meta.url));
const LOWER = process.env.DBOPS_BASELINE === 'lower';
const REPEATS = 3;
const SLOW_MS = 600_000;

type Key = string;
interface Row { request: string; caller: string; step: string; ops: number; perWorker: number | null }
const keyOf = (r: Pick<Row, 'request' | 'caller' | 'step'>): Key => `${r.request}\t${r.caller}\t${r.step}`;

const HEADER_LINES = () => readFileSync(BASELINE, 'utf8').split('\n').filter((l) => l.startsWith('#'));

function readBaseline(): Map<Key, Row> {
  const rows = new Map<Key, Row>();
  const lines = readFileSync(BASELINE, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#'));
  const [header, ...body] = lines;
  if (header !== 'request\tcaller\tstep\tops\tper_worker') throw new Error(`${BASELINE}: unexpected header ${JSON.stringify(header)}`);
  for (const line of body) {
    const [request, caller, step, ops, perWorker] = line.split('\t');
    if (!request || !caller || !step || ops === undefined || perWorker === undefined) throw new Error(`${BASELINE}: malformed row ${JSON.stringify(line)}`);
    const row = { request, caller, step, ops: Number(ops), perWorker: perWorker === '-' ? null : Number(perWorker) };
    if (!Number.isInteger(row.ops) || row.ops < 0 || (row.perWorker !== null && !(row.perWorker > 0))) throw new Error(`${BASELINE}: bad number in ${JSON.stringify(line)}`);
    if (rows.has(keyOf(row))) throw new Error(`${BASELINE}: duplicate row ${JSON.stringify(keyOf(row))}`);
    rows.set(keyOf(row), row);
  }
  return rows;
}

/** A slope as the whole number of operations it adds over MORE_WORKERS workers: what the comparisons use. */
const addedOps = (s: number | null) => Math.round((s ?? 0) * MORE_WORKERS);
const formatSlope = (s: number | null) => (s === null ? '-' : String(Math.round(s * 100) / 100));
const tsv = (r: Row) => `${keyOf(r)}\t${r.ops}\t${formatSlope(r.perWorker)}`;

function writeBaseline(rows: Row[]): void {
  writeFileSync(BASELINE, [...HEADER_LINES(), 'request\tcaller\tstep\tops\tper_worker', ...rows.map(tsv)].join('\n') + '\n');
}

/** Asks one request (all its steps) once; returns each step's count. */
async function once(world: World, request: (typeof REQUESTS)[number], caller: Caller, index: number): Promise<number[]> {
  const steps = await request.steps(world, caller, index);
  const counts: number[] = [];
  for (const step of steps) counts.push((await ask(world.keys[caller], step.query, step.variables, world.sessions[caller])).ops);
  return counts;
}

/** The step names and their exact counts: one warm-up ask, then REPEATS asks that must agree. */
async function measure(world: World, request: (typeof REQUESTS)[number], caller: Caller, base: number, problems: string[]): Promise<Map<string, number>> {
  const names = (await request.steps(world, caller, base)).map((s) => s.name);
  await once(world, request, caller, base);
  const runs: number[][] = [];
  for (let r = 1; r <= REPEATS; r++) runs.push(await once(world, request, caller, base + r));
  const out = new Map<string, number>();
  names.forEach((name, i) => {
    const seen = runs.map((run) => run[i]!);
    if (new Set(seen).size !== 1) problems.push(`NONDETERMINISTIC\t${request.name}\t${caller}\t${name}\tcounts ${seen.join(', ')}`);
    out.set(name, Math.max(...seen));
  });
  return out;
}

beforeAll(async () => { await cleanDb(db); }, SLOW_MS);
afterAll(async () => { await server.stop(); });

describe('#7101 database operations of the common requests', () => {
  it('stay at or under the checked-in baseline, and fall only with the baseline', async () => {
    const world = await seedWorld();
    const problems: string[] = [];
    const measured = new Map<Key, Row>();
    for (const request of REQUESTS) {
      for (const caller of request.callers) {
        for (const [step, ops] of await measure(world, request, caller, 0, problems)) {
          measured.set(keyOf({ request: request.name, caller, step }), { request: request.name, caller, step, ops, perWorker: null });
        }
      }
    }
    await addWorkers(world, MORE_WORKERS);
    for (const request of REQUESTS.filter((r) => r.perWorker)) {
      for (const caller of request.callers) {
        for (const [step, ops] of await measure(world, request, caller, 100, problems)) {
          const row = measured.get(keyOf({ request: request.name, caller, step }))!;
          if (ops !== row.ops) row.perWorker = (ops - row.ops) / MORE_WORKERS;
        }
      }
    }

    const baseline = readBaseline();
    const rises: string[] = [];
    const falls: Row[] = [];
    for (const [key, now] of measured) {
      const stored = baseline.get(key);
      if (!stored) { problems.push(`NO BASELINE ROW\t${tsv(now)}`); continue; }
      if (now.ops > stored.ops) rises.push(`${key}\t${stored.ops} -> ${now.ops}`);
      const addedNow = addedOps(now.perWorker);
      const addedStored = addedOps(stored.perWorker);
      const workers = `from ${WORKERS} to ${WORKERS + MORE_WORKERS} workers`;
      if (addedNow < 0) problems.push(`FALLS WITH THE WORKERS\t${key}\t${formatSlope(now.perWorker)} per added worker (${workers}); a slope row must be positive`);
      else if (addedNow > 0 && stored.perWorker === null) rises.push(`${key}\tgrows with the workers: ${formatSlope(now.perWorker)} per added worker (${workers}), the row says it does not`);
      else if (addedNow > addedStored) rises.push(`${key}\tper worker ${formatSlope(stored.perWorker)} -> ${formatSlope(now.perWorker)}`);
      if (now.ops < stored.ops || (addedNow >= 0 && addedNow < addedStored)) falls.push(now);
    }
    // `pnpm dbops:lower` removes such a row, as check-boundaries --lower removes the row of a file that is gone.
    if (!LOWER) for (const key of baseline.keys()) if (!measured.has(key)) problems.push(`ROW NOT MEASURED\t${key}\t(pnpm dbops:lower removes it)`);

    if (LOWER && (rises.length || problems.length)) {
      problems.push('BASELINE NOT WRITTEN\tpnpm dbops:lower writes only from a run with no rise and no other problem');
    } else if (LOWER) {
      const fell = new Map(falls.map((r) => [keyOf(r), r]));
      writeBaseline([...baseline.values()].filter((r) => measured.has(keyOf(r))).map((r) => {
        const now = fell.get(keyOf(r));
        return now ? { ...r, ops: Math.min(r.ops, now.ops), perWorker: addedOps(now.perWorker) === 0 ? null : Math.min(r.perWorker ?? Infinity, now.perWorker!) } : r;
      }));
    }

    const report: string[] = [];
    if (rises.length) {
      report.push(`Database operations ROSE in ${rises.length} row(s). A count may only fall (#7101):`, ...rises.map((r) => `  ${r}`), '',
        '  A rise that is right is a hand edit of scripts/dbops/dbops-baseline.tsv, with its reason in the pull request.', '');
    }
    if (falls.length && !LOWER) {
      report.push(`Database operations FELL in ${falls.length} row(s). Lower the baseline so the gain is kept: pnpm dbops:lower`,
        ...falls.map((r) => `  ${tsv(r)}`), '');
    }
    if (problems.length) report.push(...problems, '');
    if (report.length) report.push('All measured rows:', 'request\tcaller\tstep\tops\tper_worker', ...[...measured.values()].map(tsv));
    expect(report.join('\n')).toBe('');
  }, SLOW_MS);
});
