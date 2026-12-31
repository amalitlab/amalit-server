/**
 * The run-by-hand entry of `src/modules/fed/jobs/reportOpenClaims.ts` (#6153, amalit-server#8927). What the job does is stated in that
 * file. With no registry configured it calls nothing.
 *
 *   pnpm tsx scripts/jobs/reportOpenClaims.ts
 *
 * The first import loads the composition (`pnpm modules:slots` fails if it is removed).
 */
import '../../src/composition/hooks.js';
import { db } from '../../src/shared/integrations/db/client.js';
import { activeRegistryConfig } from '../../src/shared/lib/registryConfig.js';
import { reportOpenClaims } from '../../src/modules/fed/jobs/reportOpenClaims.js';

if (!activeRegistryConfig()) {
  console.log('no registry is configured: nothing to report');
} else {
  const result = await reportOpenClaims(db);
  console.log(result.ran ? JSON.stringify(result.value) : 'another host holds the lock');
}
await db.$disconnect();
