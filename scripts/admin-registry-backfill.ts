/**
 * amalit-server#8930 (S6) — claims every existing name at the registry. It can stop and resume, and a second run claims nothing twice. Run the preflight
 * first (this refuses while it still lists a refusal; there is no --force), and run it at a quiet hour: every claim holds a transaction open across one HTTP call.
 *
 *   pnpm admin:registry-backfill [--limit <n>] [--dry-run]
 *
 * Exit 0: done (nothing left, open claims included), or stopped at --limit. 1: a name was taken since the preflight and was skipped (listed at the end). 2: refused
 * (an island, or the preflight lists a refusal), stopped because the registry's claim limit was reached or the registry cannot be reached, or finished with
 * something left (an open claim that did not report); re-run to continue. It claims in random order and
 * prints no reservation token and no log line with a name.
 */
import '../src/composition/hooks.js';
import { pathToFileURL } from 'node:url';
import type { PrismaClient } from '../src/generated/prisma/index.js';
import { BackfillRefused, planRegistryBackfill, runRegistryBackfill, type BackfillOptions } from '../src/modules/fed/lib/registryBackfill.js';

export async function backfillCli(db: PrismaClient, argv: string[], out: (line: string) => void = console.log, deps: BackfillOptions = {}): Promise<number> {
  const at = argv.indexOf('--limit');
  const limit = at >= 0 ? Number(argv[at + 1]) : undefined;
  if (at >= 0 && (!Number.isInteger(limit) || (limit as number) < 1)) {
    out('--limit needs a whole number of at least 1.');
    return 2;
  }
  try {
    if (argv.includes('--dry-run')) {
      const plan = await planRegistryBackfill(db);
      out(`would claim ${plan.names.length} name(s) (${plan.usersWithoutPrincipal} users and ${plan.orgsWithoutPrincipal} organizations get a principal row first); ${plan.openClaims} open claim(s) would be reported. Nothing was called or written.`);
      for (const name of plan.names) out(name);
      return 0;
    }
    const s = await runRegistryBackfill(db, { ...deps, ...(limit !== undefined ? { limit } : {}), onProgress: (n) => out(`claimed ${n}`) });
    out(`claimed ${s.claimed}; open claims reported ${s.reportedOpen}; skipped ${s.skipped.length}; left ${s.left}`);
    if (s.stopped === 'claim-limit') out(`stopped: the registry's day claim limit was reached. Ask Amalit's operator to raise it, or run this again tomorrow. ${s.left} left.`);
    if (s.stopped === 'unavailable') out(`stopped: the registry cannot be reached. Nothing is half-written. Run this again. ${s.left} left.`);
    if (s.stopped === 'limit') out(`stopped at --limit. ${s.left} left; run this again to continue.`);
    for (const k of s.skipped) out(`skipped\t${k.reason}\t${k.name}`);
    if (s.stopped === 'done' && s.skipped.length === 0) out(s.left === 0 ? 'done: nothing is left to claim.' : `not done: ${s.left} are left (names still to claim, or open claims that did not report: see pnpm admin:registry-claims). Run the preflight and this again.`);
    const unfinished = s.stopped === 'done' && s.left > 0;
    return s.skipped.length > 0 ? 1 : s.stopped === 'claim-limit' || s.stopped === 'unavailable' || unfinished ? 2 : 0;
  } catch (err) {
    if (err instanceof BackfillRefused) {
      out(err.message);
      return 2;
    }
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { db } = await import('../src/shared/integrations/db/client.js');
  const code = await backfillCli(db, process.argv.slice(2));
  await db.$disconnect();
  process.exit(code);
}
