/**
 * #7703 F1 — `inTaskWriteTx` hands its `lockMode` on to `withAuthorizedTx`. A door that UPDATEs the anchored App row
 * (here `setAppProperties`, through `writeInApp`) passes `lockMode: 'exclusive'` so concurrent calls serialize on the
 * advisory anchor first; each holds the App row FOR SHARE and would otherwise wait on the others to upgrade it (40P01,
 * hrn:node:hadronmemory.com:hadron-server:findings:task-door-app-row-upgrade-needs-exclusive). A single call never sees
 * it, so the pin is several concurrent calls over several rounds, every one of which must succeed.
 *
 * The calls only contend if every one holds its own connection at once, so the pool must hold at least CALLS connections.
 * The shared test client is bounded per worker (`WORKER_CONNECTION_LIMIT`, 5 by default), which is below CALLS: the calls
 * would queue on the pool and a dropped `lockMode` could pass. The test therefore runs on its own client with POOL
 * connections (CALLS, plus headroom for the reads each call makes outside its transaction) and asserts that size first, so a
 * pool too small fails naming the pool, not a lockMode fault. Do not shrink CALLS to fit a pool (#8175).
 *
 * Mutant: drop `lockMode: options.lockMode` from the options `inTaskWriteTx` passes to `withAuthorizedTx`.
 */
import { PrismaClient } from '../../../../../generated/prisma/index.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const CALLS = 6;
const ROUNDS = 5;
/** The pool the contention needs: one connection per concurrent call, plus headroom for reads made outside a transaction. */
const POOL = CALLS + 2;

let pool: PrismaClient;
let poolLimit: number;
let appId: string;
let ctx: Context;

beforeAll(() => {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set('connection_limit', String(POOL));
  poolLimit = Number(url.searchParams.get('connection_limit'));
  pool = new PrismaClient({ datasourceUrl: url.toString() });
});
afterAll(async () => { await pool.$disconnect(); });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'LockMode', urn: `lockmode-${generateId()}.example` } });
  const manager = await db.user.create({ data: { handle: `lockmode-${generateId()}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { name: 'Team', urn: `${org.urn}:team`, organizationId: org.id } })).id;
  ctx = { workerCredential: null, db: pool, userId: manager.id, roles: ['READER'] };
});

describe('#7703 F1: inTaskWriteTx keeps lockMode', () => {
  it(`the test's connection pool holds the ${CALLS} connections the contention needs`, () => {
    expect(poolLimit, `connection pool of ${poolLimit} is smaller than CALLS=${CALLS}: the calls would queue on the pool, not contend on the lock`)
      .toBeGreaterThanOrEqual(CALLS);
  });

  it('concurrent writers that UPDATE the App row all succeed, serialized by the exclusive anchor', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const results = await Promise.allSettled(
        Array.from({ length: CALLS }, (_, i) =>
          M.setAppProperties({}, { appRef: appId, properties: { round, call: i } }, ctx)),
      );
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(failed.map((r) => String(r.reason?.message ?? r.reason)), `round ${round}`).toEqual([]);
    }
    const row = await db.app.findUniqueOrThrow({ where: { id: appId }, select: { propertiesRevision: true } });
    expect(row.propertiesRevision).toBe(CALLS * ROUNDS);
  });
});
