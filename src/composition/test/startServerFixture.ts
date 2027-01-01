/**
 * #3066: the one way a test file starts the real app. A worker's database clone keeps the
 * previous file's rows, including the synthetic rate-limit key manifest a rate-limit file
 * plants; `createServer()` reads that manifest at startup (`assertRateReadiness`) and refuses
 * to boot if the current ring cannot account for it. Cleaning first restores the valid
 * seeded state, so production readiness and rate code stay untouched and a genuinely
 * invalid configuration (missing key, fingerprint mismatch) still refuses.
 *
 * `startServerFixture.guard3066.test.ts` fails any test file that calls `createServer()`
 * in a hook without going through this helper.
 */
import type { Express } from 'express';
import { createServer } from '../server.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { upsertPlatformActions } from '../../modules/platform/lib/grants/actions.js';

/** Empty the worker database, then build the app. */
export async function createServerOnCleanDb(): Promise<Express> {
  await cleanDb(db);
  // #9262 (cor:acl:140:02): a server never starts before the deploy has written the platform's actions (docker-start.sh runs the
  // upsert before it serves), and grant creation, the issuer gate and the ceremony read an action only while its stored row matches
  // the code. So the fixture does what the deploy does; without it a file that runs first in a fresh worker database sees no actions.
  await upsertPlatformActions(db);
  return createServer();
}

/** The memory-only server's two helpers live with its fixture, which imports no module above `core` (#9494); a test of the whole server keeps importing them here. */
export { closeServerIfStarted, createMemoryOnlyServerOnCleanDb } from '../memoryOnly/startServerFixture.js';
