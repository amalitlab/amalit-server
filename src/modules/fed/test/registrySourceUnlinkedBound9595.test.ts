/**
 * amalit-server#9595 (1), from #9399: `registrySourceUnlinked` asks twice on purpose, once on the merge's transaction and once on a
 * fresh connection (a SERIALIZABLE merge keeps the snapshot it took before it waited for its locks). The second connection is taken
 * from the same pool the transaction holds one of, so a starved pool must refuse the merge and never stall it: the acquire is bounded
 * and a wait that ends, or any error of the fresh read, answers `false` ('linked', fail closed).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { joinRegistry } from './joinRegistry.js';
import { account, HERE } from './registryAccountFixture.js';
import { FRESH_READ_BOUND_MS, registrySourceUnlinked } from '../lib/registrySourceUnlinked.js';

// The pool's own wait (`pool_timeout`) is longer than the bound, so an unbounded wait shows as an overrun, not as a Prisma error.
const POOL_TIMEOUT_SECONDS = 20;

function poolOfOne(): PrismaClient {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set('connection_limit', '1');
  url.searchParams.set('pool_timeout', String(POOL_TIMEOUT_SECONDS));
  return new PrismaClient({ datasourceUrl: url.toString() });
}

const small = poolOfOne();
afterAll(() => small.$disconnect());

beforeEach(async () => { await cleanDb(db); await joinRegistry(); });
afterEach(() => { vi.unstubAllEnvs(); });

describe('#9595 (1) the fresh read is bounded and fails closed', () => {
  it('an unlinked account, asked on the only connection of a pool of one, answers false within the bound', async () => {
    const a = await account('b9595-a', { identity: 1, holder: HERE });
    const started = Date.now();
    const answer = await small.$transaction((tx) => registrySourceUnlinked(tx, a.id, a.identityId!, small), { timeout: 30_000 });
    const elapsed = Date.now() - started;
    expect(answer).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(FRESH_READ_BOUND_MS - 100);
    expect(elapsed).toBeLessThan(FRESH_READ_BOUND_MS + 3_000);
  }, 40_000);

  it('the same account on a pool with a spare connection answers true, so the bound is the only reason for the false above', async () => {
    const a = await account('b9595-b', { identity: 2, holder: HERE });
    expect(await db.$transaction((tx) => registrySourceUnlinked(tx, a.id, a.identityId!, db))).toBe(true);
  });

  it('an error of the fresh read answers false', async () => {
    const a = await account('b9595-c', { identity: 3, holder: HERE });
    const broken = { user: { findUnique: async () => { throw new Error('connection reset'); } } } as unknown as PrismaClient;
    expect(await db.$transaction((tx) => registrySourceUnlinked(tx, a.id, a.identityId!, broken))).toBe(false);
  });
});
