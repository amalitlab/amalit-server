/**
 * The run-by-hand entry of `src/modules/platform/jobs/piiAccessSweep.ts` (#6321): one pass of the 13-month retention.
 *
 *   pnpm tsx scripts/jobs/piiAccessSweep.ts
 *
 * The first import loads the composition the database client needs; `pnpm modules:slots` fails if it is removed.
 */
import '../../src/composition/hooks.js';
import { db } from '../../src/shared/integrations/db/client.js';
import { purgeExpiredPiiAccessRecords } from '../../src/modules/platform/lib/piiAccess/purge.js';

console.log(JSON.stringify({ purged: await purgeExpiredPiiAccessRecords(db) }));
await db.$disconnect();
