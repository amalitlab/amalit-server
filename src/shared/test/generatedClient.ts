/**
 * #6401: a fresh worktree has no generated Prisma client, and without one every test file fails at import (a setup
 * file reaches the client), with an error that names a path and not the missing step. globalSetup asks here first and
 * refuses the whole run once.
 *
 * It refuses rather than generating: a test run writes nothing into the source tree. A client that is present but
 * STALE (schema changed since) is not detected.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CLIENT_ENTRY = fileURLToPath(new URL('../../generated/prisma/index.js', import.meta.url));

/**
 * `prisma generate` does not connect, so the URL only has to be there: `prisma.config.ts` refuses to load without
 * one, and a fresh worktree has no `.env`. It names the test database (vitest.config.ts's default), never the dev one.
 */
const GENERATE_COMMAND = 'DATABASE_URL=postgresql://holger@localhost:5432/hadron_test pnpm exec prisma generate';

export function assertGeneratedPrismaClient(): void {
  if (existsSync(CLIENT_ENTRY)) return;
  throw new Error(
    `The Prisma client is not generated (${CLIENT_ENTRY} is missing), so no test file can load. ` +
      `Run this from the repository root, then run the tests again:\n\n  ${GENERATE_COMMAND}\n`,
  );
}
