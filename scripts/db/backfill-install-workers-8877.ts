/**
 * #8877 (#6382 W4): give every row install that predates W3 its default Worker, and strand the Workers of Agents uninstalled
 * before W3, through W3's reconcile (`src/modules/platform/lib/installWorkersBackfill.ts` holds the scope and the rules).
 *
 *   DATABASE_URL=<url> pnpm tsx scripts/db/backfill-install-workers-8877.ts            # dry run (the default): counts, writes nothing
 *   DATABASE_URL=<url> pnpm tsx scripts/db/backfill-install-workers-8877.ts --apply    # make and strand, one transaction per pair
 *
 * QAGM = b, QAHM = A: no Worker is retired, no reason is written, no grant ends. Stranding sets `stranded_at` only; the dry
 * run's receipt lists the Workers it would strand as counts (named, held, run by a host) and the live grants they hold, which
 * stay live.
 *
 * VEHICLE: this script, not a migration, so the backfill judges each pair with the reconcile's own predicate (the licence-free
 * witness read is TypeScript, not SQL) and so its production run is a step of its own. The dry run reads in a READ ONLY
 * transaction. Safe beside live installs (each pair is judged under the reconcile's locks) and safe to repeat: a second
 * apply changes nothing.
 *
 * NO production run, not even the dry run, is granted by this file: each needs its own register grant (AGENTS.md, "Production
 * database"). Output is counts, never an id, a name or a role.
 *
 * Scope: Apps not deleted, uninstalled ones included (their reinstall makes their pairs read installed again).
 *
 * Exit codes: 0 done (dry run: reported); 1 failed; 2 usage.
 */
import '../../src/composition/hooks.js';
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '../../src/generated/prisma/index.js';
import {
  applyInstallWorkersBackfill, planInstallWorkersBackfill, PLAN_TX, type InstallWorkersBackfillOutcome, type InstallWorkersBackfillPlan,
} from '../../src/modules/platform/lib/installWorkersBackfill.js';

const TAG = 'db.backfill_install_workers_8877';

export interface BackfillIo {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
}

const planLine = (p: InstallWorkersBackfillPlan) =>
  `pairs=${p.pairs} make=${p.make} revive=${p.revive} remark=${p.remark} strand=${p.strand} strand_named=${p.strandNamed}`
  + ` strand_held=${p.strandHeld} strand_host=${p.strandHost} strand_live_grants=${p.strandLiveGrants}`
  + ` derived_skipped=${p.derivedSkipped} deleted_app_skipped=${p.deletedAppSkipped}`;

export async function main(argv: readonly string[], io: BackfillIo): Promise<number> {
  const apply = argv.length === 1 && argv[0] === '--apply';
  const dryRun = argv.length === 0 || (argv.length === 1 && argv[0] === '--dry-run');
  if (!apply && !dryRun) {
    io.log(`${TAG}.usage: [--dry-run | --apply]`);
    return 2;
  }
  if (!io.env.DATABASE_URL) {
    io.log(`${TAG}.database_url_missing`);
    return 2;
  }
  let db: PrismaClient | undefined;
  const out: InstallWorkersBackfillOutcome = { pairs: 0, made: 0, revived: 0, stranded: 0, derivedSkipped: 0, deletedMeanwhile: 0 };
  try {
    db = new PrismaClient({ datasourceUrl: io.env.DATABASE_URL });
    const plan = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return planInstallWorkersBackfill(tx);
    }, PLAN_TX); // one REPEATABLE READ snapshot, so the receipt's counts are of one moment
    io.log(`${TAG} ${apply ? 'before' : 'dry_run'} ${planLine(plan)}`);
    if (!apply) return 0;
    await applyInstallWorkersBackfill(db, out);
    io.log(`${TAG} applied pairs=${out.pairs} made=${out.made} revived=${out.revived} stranded=${out.stranded} derived_skipped=${out.derivedSkipped} deleted_meanwhile=${out.deletedMeanwhile}`);
    return 0;
  } catch (error) {
    // The class and code only, never the message: it can carry the URL.
    const name = error instanceof Error ? error.constructor.name : typeof error;
    const code = (error as { code?: unknown } | null)?.code;
    // Each pair commits on its own: say how many had, so a rerun (which changes nothing for them) is read right.
    io.log(`${TAG}.failed pairs_committed=${out.pairs} error=${/^\w+$/.test(name) ? name : 'unknown'}${typeof code === 'string' && /^\w+$/.test(code) ? ` code=${code}` : ''}`);
    return 1;
  } finally {
    await db?.$disconnect().catch(() => {});
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2), { env: process.env, log: (line) => console.log(line) })
    .then((code) => { process.exitCode = code; })
    .catch(() => { console.log(`${TAG}.failed error=unknown`); process.exitCode = 1; });
}
