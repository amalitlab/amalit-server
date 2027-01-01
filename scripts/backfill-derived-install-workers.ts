/**
 * One-time backfill (#8878, W5 of #6382): a Worker for every derived install that has none (see
 * src/modules/platform/lib/derivedInstallWorkersBackfill.ts).
 *
 *   pnpm admin:backfill-derived-install-workers --dry-run   # report only, write nothing
 *   pnpm admin:backfill-derived-install-workers             # apply
 *
 * Idempotent. Runs against DATABASE_URL.
 */
import '../src/composition/hooks.js';
import { PrismaClient } from '../src/generated/prisma/index.js';
import { backfillDerivedInstallWorkers } from '../src/modules/platform/lib/derivedInstallWorkersBackfill.js';

const dryRun = process.argv.includes('--dry-run');
const db = new PrismaClient();

async function main(): Promise<void> {
  console.log(dryRun ? 'Derived-install Workers — DRY RUN (no writes)\n' : 'Derived-install Workers — applying…\n');
  const report = await backfillDerivedInstallWorkers(db, { dryRun });
  for (const p of report.made) console.log(`${dryRun ? 'would make' : 'made'} a Worker: app ${p.appId}, agent ${p.agentId}`);
  console.log(`\n${report.made.length} ${dryRun ? 'to make' : 'made'}.`);
}

main()
  .catch((err) => {
    console.error('Derived-install Workers backfill failed:', err);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
