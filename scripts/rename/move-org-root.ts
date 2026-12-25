/**
 * hadron-server#8229: move the organization URN root `hadronmemory.com` to `us.amalit.ai` (cor:urn:030:01). The logic
 * and what it writes are in `./moveOrgRoot.ts`; this file parses the arguments and prints.
 *
 *   pnpm tsx scripts/rename/move-org-root.ts                         # --dry-run (the default): read-only report, JSON
 *   pnpm tsx scripts/rename/move-org-root.ts --apply --expect <file>  # <file>: the dry run's `counts`, as JSON
 *
 * The dry run exits 2 on any collision, and writes nothing. The apply refuses (exit 3) when the live counts differ from
 * `--expect`, or on any collision; it is rerunnable, and a rerun writes nothing. Rollback is the snapshot taken just
 * before the apply: there is no `--reverse`.
 *
 * Each step on a production database (the dry run, the snapshot, the apply, the probes) needs its own register row.
 * Nothing here is a grant.
 */
import '../../src/composition/hooks.js';
import { readFileSync } from 'node:fs';
import { db } from '../../src/shared/integrations/db/client.js';
import { CollisionError, ExpectMismatchError, applyMove, countsOf, digestOf, planMove, type Plan } from './moveOrgRoot.js';

const SAMPLE = 3;

function report(plan: Plan) {
  const counts = countsOf(plan);
  return {
    counts,
    digest: digestOf(counts),
    moves: plan.moves,
    collisions: plan.collisions,
    columns: plan.columns.map((c) => ({ table: c.table, column: c.column, rows: c.changes.reduce((a, ch) => a + ch.rows, 0), sample: c.changes.slice(0, SAMPLE) })),
    // Approved boot prompt nodes first: Holger re-approves them first.
    bootPromptNodes: plan.nodes.filter((n) => n.bootPrompt).map((n) => ({ id: n.id, loc: n.loc, approved: n.approved, tokens: n.count })),
    nodesByMemory: Object.entries(plan.nodes.reduce<Record<string, { nodes: number; approved: number; tokens: number }>>((acc, n) => {
      const m = (acc[n.memoryId] ??= { nodes: 0, approved: 0, tokens: 0 });
      m.nodes += 1;
      m.approved += Number(n.approved && n.hashedFieldsChange);
      m.tokens += n.count;
      return acc;
    }, {})).map(([memoryId, v]) => ({ memoryId, ...v })),
    signedNodes: plan.signed,
    signedNote: 'A signature on a rewritten node reads EARLIER and its open signing requests end stale. Only the signer can make it current again, by signing anew.',
    pins: plan.pins,
    gitSynced: plan.gitSynced,
    skippedEncrypted: plan.skippedEncrypted,
    residue: plan.nodes.filter((n) => n.residue).map((n) => ({ id: n.id, loc: n.loc })),
    nodeSample: plan.nodes.slice(0, SAMPLE).map((n) => ({ id: n.id, loc: n.loc, name: n.set.name, abstract: n.set.abstract })),
  };
}

async function main(argv: string[]): Promise<number> {
  const apply = argv.includes('--apply');
  if (!apply) {
    const plan = await planMove(db);
    console.log(JSON.stringify(report(plan), null, 2));
    return plan.collisions.length > 0 ? 2 : 0;
  }
  const at = argv.indexOf('--expect');
  if (at === -1 || !argv[at + 1]) {
    console.error('--apply needs --expect <file>: the counts of the dry run, as JSON');
    return 1;
  }
  const expect = JSON.parse(readFileSync(argv[at + 1]!, 'utf8')) as Record<string, number>;
  try {
    const { plan, nodesWritten, nodesSkipped } = await applyMove(db, expect);
    console.log(JSON.stringify({ applied: countsOf(plan), nodesWritten, nodesSkipped, note: report(plan).signedNote }, null, 2));
    return nodesSkipped > 0 ? 4 : 0;
  } catch (err) {
    if (err instanceof CollisionError || err instanceof ExpectMismatchError) {
      console.error(err.message);
      return 3;
    }
    throw err;
  }
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
