/**
 * hadron-server#9494 (A4 of #9490): `../test/startServerFixture.ts` for a test of `auth` or `core`, which starts the
 * memory-only server (`./server.ts`) and not the whole one. The whole server's fixture imports `../server.js`, so a test that
 * imports it reaches every module; this file imports nothing above `core` (`../test/memoryOnlyImports6899.test.ts`).
 * The reason to clean first is the same as there (#3066): a worker's database clone keeps the previous file's rows, including
 * a planted rate-limit key manifest, and the server refuses to start over one its keyring cannot account for.
 */
import type { Express } from 'express';
import type { Server } from 'node:http';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { createMemoryOnlyServer } from './server.js';

/** Empty the worker database, then build the memory-only server's app. */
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
