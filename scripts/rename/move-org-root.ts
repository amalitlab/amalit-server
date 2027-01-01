/**
 * hadron-server#8229: move the organization URN root (cor:urn:030:01). The logic and what it writes are in
 * `./moveOrgRoot.ts`; this file parses the arguments and prints.
 *
 * **It has no move to make since amalit-server#9653 and refuses every invocation with exit 5**, before it reads an
 * argument or the database: the root stays `hadronmemory.com` until the rename with aliases of amalit-server#9654, which
 * reuses or removes this script. What follows describes the script as it was.
 *
 *   pnpm -s tsx scripts/rename/move-org-root.ts > plan.json                  # the dry run (the default): read-only report
 *   pnpm -s tsx scripts/rename/move-org-root.ts --apply --expect plan.json   # the move, while the organization holds the former root
 *   pnpm -s tsx scripts/rename/move-org-root.ts --resume --expect plan2.json # finish a stopped or partial move
 *
 * Always `pnpm -s` (silent), or `node_modules/.bin/tsx`: a bare `pnpm tsx` can print its own banner (`Already up to date`,
 * `Done in ...`) to stdout ahead of the JSON, and `--expect` then stops on a parse error (#9610). The runbook is
 * `docs/runbooks/move-org-root.md`.
 *
 * The `--expect` file is the dry run's report, or any JSON object with its two fields: `counts` (an object of named
 * counts) and `digest` (a string). Both are compared with the live plan; a file without either is refused (exit 1).
 *
 * Exit codes: 5 no move to make (#9653, every invocation now); 0 done; 1 bad arguments or an unexpected error; 2 the dry run found a collision (it writes nothing);
 * 3 the apply refused and wrote nothing: a collision, counts or digest that differ from `--expect`, or a mode that does
 * not fit the database (`--apply` once the organization holds the current root, `--resume` before); 4 the run finished
 * but skipped nodes or edges written meanwhile. After a stopped run or exit 4, take a FRESH dry run and pass it to
 * `--resume`: the old one's counts and digest no longer match. The `lossyJson` rows never change the exit code: they are
 * left out of the move by design and listed for the hand step, so a run that left only those out is still 0. A rerun with
 * nothing left writes nothing. Rollback is the
 * snapshot taken just before the apply: there is no `--reverse`. A node or edge whose JSON would not survive the write
 * (a number beyond double precision) is left out of the move, whole row, and listed in full (table, id, memory, loc) with a
 * note on the hand step by the dry run, `--apply` and `--resume` alike (#9535 N3). On production that list names real
 * memories and locs: it is for the operator, never for a public issue or PR.
 *
 * Each step on a production database (the dry run, the snapshot, the apply, the probes) needs its own register row.
 * Nothing here is a grant.
 */
import '../../src/composition/hooks.js';
import { readFileSync } from 'node:fs';
import { db } from '../../src/shared/integrations/db/client.js';
import {
  CollisionError, ExpectMismatchError, LOSSY_JSON_NOTE, ModeMismatchError, NoMoveError, SIGNED_NOTE, applyExitCode, applyMove, applyReport, countsOf,
  digestOf, planMove, readExpected, refuseWithoutMove, type ApplyMode, type ExpectedPlan, type Plan,
} from './moveOrgRoot.js';

const SAMPLE = 3;

function report(plan: Plan) {
  return {
    phase: plan.phase,
    counts: countsOf(plan),
    digest: digestOf(plan),
    moves: plan.moves,
    collisions: plan.collisions,
    columns: plan.columns.map((c) => ({ table: c.table, column: c.column, rows: c.changes.reduce((a, ch) => a + ch.rows, 0), sample: c.changes.slice(0, SAMPLE) })),
    // Approved boot prompt nodes first: Holger re-approves them first.
    bootPromptNodes: plan.nodes.filter((n) => n.bootPrompt).map((n) => ({ id: n.id, loc: n.loc, approved: n.approved, rewrites: n.rewrites })),
    nodesByMemory: Object.entries(plan.nodes.reduce<Record<string, { nodes: number; approvalsGoingStale: number; rewrites: number }>>((acc, n) => {
      const m = (acc[n.memoryId] ??= { nodes: 0, approvalsGoingStale: 0, rewrites: 0 });
      m.nodes += 1;
      m.approvalsGoingStale += Number(n.approved && n.hashedFieldsChange);
      m.rewrites += n.rewrites;
      return acc;
    }, {})).map(([memoryId, v]) => ({ memoryId, ...v })),
    signedNodes: plan.signed,
    signedNote: SIGNED_NOTE,
    pins: plan.pins,
    gitSynced: plan.gitSynced,
    skippedEncrypted: plan.skippedEncrypted,
    preRenameScheme: plan.preRenameScheme,
    residue: plan.nodes.filter((n) => n.residue).map((n) => ({ id: n.id, loc: n.loc })),
    residueColumns: plan.residueColumns,
    lossyJson: plan.lossyJson,
    lossyJsonNote: LOSSY_JSON_NOTE,
    nodeSample: plan.nodes.slice(0, SAMPLE).map((n) => ({ id: n.id, loc: n.loc, name: n.set.name, abstract: n.set.abstract })),
  };
}

/** Write `text` to stdout and wait until it is flushed: an exit right after a write can cut a piped report short. */
const print = (text: string) => new Promise<void>((resolve, reject) => process.stdout.write(`${text}\n`, (err) => (err ? reject(err) : resolve())));

async function main(argv: string[]): Promise<number> {
  // amalit-server#9653: no move to make. Refused before any argument is read, so no mode and no --expect file run anything.
  try {
    refuseWithoutMove();
  } catch (err) {
    if (err instanceof NoMoveError) {
      console.error(err.message);
      return 5;
    }
    throw err;
  }
  const mode: ApplyMode | null = argv.includes('--resume') ? 'resume' : argv.includes('--apply') ? 'apply' : null;
  if (argv.includes('--resume') && argv.includes('--apply')) {
    console.error('--apply and --resume exclude each other');
    return 1;
  }
  if (mode === null) {
    const plan = await planMove(db, { residue: true });
    await print(JSON.stringify(report(plan), null, 2));
    return plan.collisions.length > 0 ? 2 : 0;
  }
  const at = argv.indexOf('--expect');
  if (at === -1 || !argv[at + 1]) {
    console.error(`--${mode} needs --expect <file>: the report of a dry run taken just before`);
    return 1;
  }
  let expected: ExpectedPlan;
  try {
    expected = readExpected(readFileSync(argv[at + 1]!, 'utf8'));
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    return 1;
  }
  try {
    const done = await applyMove(db, expected, { mode });
    // #9535 N3: the full lossyJson list and its note, as the dry run prints them; exit 0 stays when rows were left out.
    await print(JSON.stringify(applyReport(mode, done), null, 2));
    return applyExitCode(done);
  } catch (err) {
    if (err instanceof CollisionError || err instanceof ExpectMismatchError || err instanceof ModeMismatchError) {
      console.error(err.message);
      return 3;
    }
    throw err;
  }
}

// No `process.exit`: the exit code is set and the process ends once stdout has drained and the client has disconnected.
main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  }, (err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
