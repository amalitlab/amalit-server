/**
 * The run arm of a team read (`runMayReadTeam`, hrn:node:hadronmemory.com:specs:cor:agt:050:23), pinned beside the gate
 * (#7114): the gate's own-App checks on the context and on the run row (#7432), and the seeding helper's grant being safe
 * to give twice.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { grantTeamSnapshot, seedScheduledRun, type ScheduledRun } from '../../test/teamReadRun.js';
import { rootTriggerOfRun } from '../automation/rootTrigger.js';
import { runMayReadTeam } from './runTeamRead.js';

// The real lookup, wrapped so that one case can answer for it.
vi.mock('../automation/rootTrigger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../automation/rootTrigger.js')>();
  return { ...actual, rootTriggerOfRun: vi.fn(actual.rootTriggerOfRun) };
});

let org: { id: string };
let by: string;

async function app(name: string) {
  return db.app.create({
    data: { id: generateId(), name, urn: `${name}-${generateId().toLowerCase()}`, organizationId: org.id },
    select: { id: true, organizationId: true, deletedAt: true },
  });
}
const runCtx = (run: ScheduledRun): Context => ({ workerCredential: null, db, appId: run.appId, organizationId: org.id, clientId: `run:${run.runId}`, roles: [] });

beforeEach(async () => {
  // Drops an unused stubbed answer; the wrapped real lookup stays.
  vi.mocked(rootTriggerOfRun).mockReset();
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
    await grantTeamSnapshot(db, run, by);
    const principal = runCtx(run);
    expect(await runMayReadTeam(principal, read), 'control: the granted run reads its own App').toBe(true);
    expect(await runMayReadTeam({ ...principal, appId: elsewhere.id }, read)).toBe(false);
  });

  it("the gate's own-App check on the run row holds alone, when the root trigger and its grant are of the App read (#7432)", async () => {
    // rootTriggerOfRun returns only a trigger of the run's own App, and the gate then asks that trigger to be of the App
    // read, so no stored rows reach this comparison alone. The lookup is stubbed to the read App's granted automation:
    // the run's own app_id is then all that can refuse.
    const read = await app('read');
    const elsewhere = await app('elsewhere');
    const granted = await seedScheduledRun(db, { id: read.id, organizationId: org.id });
    await grantTeamSnapshot(db, granted, by);
    const foreign = await seedScheduledRun(db, { id: elsewhere.id, organizationId: org.id });
    const root = { kind: 'SCHEDULE' as const, id: granted.scheduleId };
    vi.mocked(rootTriggerOfRun).mockResolvedValueOnce(root).mockResolvedValueOnce(root);
    expect(await runMayReadTeam(runCtx(granted), read), 'control: the granted run is admitted on the stubbed trigger').toBe(true);
    expect(await runMayReadTeam({ ...runCtx(foreign), appId: read.id }, read)).toBe(false);
  });

  it('giving the grant twice leaves one live grant, and the gate still admits the run', async () => {
    const read = await app('read');
    const run = await seedScheduledRun(db, { id: read.id, organizationId: org.id });
    await grantTeamSnapshot(db, run, by);
    await grantTeamSnapshot(db, run, by);
    expect(await db.appAutomationTeamSnapshotGrant.count({ where: { appId: read.id, revokedAt: null } })).toBe(1);
    expect(await runMayReadTeam(runCtx(run), read)).toBe(true);
  });
});
