/**
 * For a test that fails, delays or observes "the next `db.$transaction`" around a call of a busy-class tool or field (#9614).
 *
 * A running server counts those classes in memory while they are log-only (#9622), with no database statement. A test server
 * starts no memory counting, so the charge counts exactly, in a transaction of its own that runs before the write and takes the
 * probe meant for the write. This counts in memory for each test of the calling file, over a fixed log-only policy.
 */
import { afterEach, beforeEach } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { startRateMemoryCounting, type RateMemoryHandle } from '../lib/rateLimit/index.js';
import { RATE_MEMORY_CLASSES } from '../lib/rateLimit/memoryCounts.js';

/** Call once at the top level of a test file. */
export function countRateInMemory(): void {
  let handle: RateMemoryHandle | undefined;
  beforeEach(async () => {
    const policy = { mode: 'LOG_ONLY', principalLimit: 1_000_000, keyLimit: 1_000_000, ipLimit: 1_000_000 } as const;
    handle = await startRateMemoryCounting(db, {
      store: {
        readPolicies: async () => ({ policies: new Map(RATE_MEMORY_CLASSES.map((c) => [c, policy])), clockOffsetMs: 0 }),
        write: async () => undefined,
      },
    });
  });
  afterEach(async () => { await handle?.stop(); handle = undefined; });
}
