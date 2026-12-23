/**
 * #7703 F1 — `inTaskWriteTx` hands its `lockMode` on to `withAuthorizedTx`. A door that UPDATEs the anchored App row
 * (here `setAppProperties`, through `writeInApp`) passes `lockMode: 'exclusive'` so concurrent calls serialize on the
 * advisory anchor first; each holds the App row FOR SHARE and would otherwise wait on the others to upgrade it (40P01,
 * hrn:node:hadronmemory.com:hadron-server:findings:task-door-app-row-upgrade-needs-exclusive). A single call never sees
 * it, so the pin is several concurrent calls over several rounds, every one of which must succeed.
 *
 * Mutant: drop `lockMode: options.lockMode` from the options `inTaskWriteTx` passes to `withAuthorizedTx`.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const CALLS = 6;
const ROUNDS = 5;

let appId: string;
let ctx: Context;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'LockMode', urn: `lockmode-${generateId()}.example` } });
  const manager = await db.user.create({ data: { handle: `lockmode-${generateId()}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { name: 'Team', urn: `${org.urn}:team`, organizationId: org.id } })).id;
  ctx = { workerCredential: null, db, userId: manager.id, roles: ['READER'] };
});

describe('#7703 F1: inTaskWriteTx keeps lockMode', () => {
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
