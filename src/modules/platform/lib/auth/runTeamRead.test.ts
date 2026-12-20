/**
 * The run arm of a team read (`runMayReadTeam`, hrn:node:hadronmemory.com:specs:cor:agt:050:23), pinned beside the gate
 * (#7114): the gate's own-App check on the context, and the seeding helper's grant being safe to give twice.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { seedScheduledRun, setTeamSnapshotGrant, type ScheduledRun } from '../../test/teamReadRun.js';
import { runMayReadTeam } from './runTeamRead.js';

let org: { id: string };
let by: string;

async function app(name: string) {
  return db.app.create({
    data: { id: generateId(), name, urn: `${name}-${generateId().toLowerCase()}`, organizationId: org.id },
    select: { id: true, organizationId: true, deletedAt: true },
  });
}
const runCtx = (run: ScheduledRun): Context => ({ db, appId: run.appId, organizationId: org.id, clientId: `run:${run.runId}`, roles: [] });

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'Gate', urn: `gate-${generateId().toLowerCase()}.example` } });
  by = (await db.user.create({ data: { id: generateId(), handle: `gate-${generateId().slice(-8).toLowerCase()}` } })).id;
});

describe('runMayReadTeam', () => {
  it("the gate's own-App check on the context holds alone, when the run, its automation and its grant are all of the App read", async () => {
    // Every other condition is met: a RUNNING run of the App read, triggered by a live schedule of it, whose automation
    // holds its grant. Only the context's appId names a different App, so only `ctx.appId !== app.id` can refuse.
    const read = await app('read');
    const elsewhere = await app('elsewhere');
    const run = await seedScheduledRun(db, { id: read.id, organizationId: org.id });
    await setTeamSnapshotGrant(db, run, true, by);
    const principal = runCtx(run);
    expect(await runMayReadTeam(principal, read), 'control: the granted run reads its own App').toBe(true);
    expect(await runMayReadTeam({ ...principal, appId: elsewhere.id }, read)).toBe(false);
  });

  it('giving the grant twice leaves one live grant, and the gate still admits the run', async () => {
    const read = await app('read');
    const run = await seedScheduledRun(db, { id: read.id, organizationId: org.id });
    await setTeamSnapshotGrant(db, run, true, by);
    await setTeamSnapshotGrant(db, run, true, by);
    expect(await db.appAutomationTeamSnapshotGrant.count({ where: { appId: read.id, revokedAt: null } })).toBe(1);
    expect(await runMayReadTeam(runCtx(run), read)).toBe(true);
  });
});
