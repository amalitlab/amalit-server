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
import type { Server } from 'node:http';
import { createServer } from '../server.js';
import { createMemoryOnlyServer } from '../memoryOnly/server.js';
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

/** Empty the worker database, then build the memory-only server's app (#6899 PR 4), for the same reason. */
export async function createMemoryOnlyServerOnCleanDb(): Promise<Express> {
  await cleanDb(db);
  return createMemoryOnlyServer();
}

/**
 * Close a listener from `afterAll`. When `beforeAll` failed before the server was assigned,
 * this is a no-op, so the startup error stays the one that is reported.
 */
export async function closeServerIfStarted(server: Server | undefined): Promise<void> {
  if (!server?.listening) return; // never assigned, or startup failed before listen: nothing to close
  server.closeAllConnections?.();
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}
