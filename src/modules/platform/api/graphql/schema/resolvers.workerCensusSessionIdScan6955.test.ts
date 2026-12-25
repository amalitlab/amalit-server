/**
 * #6955 (follow-up to #6945; cor:dmo:050:11): the miscast-repair census refuses the repair when any row names one of the
 * worker's DISPOSABLE sessions by id. `workerMiscastRepair.ts` does that in the session-id scan over every `sessionId`
 * column of the Prisma datamodel, and no test went red without it: a row that also names the worker is caught earlier by
 * the worker-id scan. The row pinned here is an `AppLogEntry` (`app_log.session_id`): no worker column, no id in JSON, no
 * foreign key, so ONLY the session-id scan can see it. Without the scan the delete would leave a log line naming a session
 * that no longer exists. Pins: (1) the row refuses WORKER_IN_USE on preview and delete and nothing is deleted; (2) once the
 * row is gone the same worker is eligible and goes with its session, so the row was the only reason for the refusal.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

let f: any;
const ctx = (): Context => ({ workerCredential: null, db, userId: f.holder.id, roles: ['READER'] });
const remove = () => M.deleteWorker({}, { workerRef: f.target.id, confirmNoExternalAttribution: true }, ctx());
const preview = () => Q.deleteWorkerPreview({}, { workerRef: f.target.id }, ctx());
async function refusal(p: Promise<unknown>) {
  try { await p; } catch (e: any) { return e; }
  throw new Error('expected a refusal');
}
const session = (workerId: string) =>
  db.session.create({ data: { id: generateId(), appId: f.app.id, agentId: f.agent.id, workerId, endedAt: new Date() } });

beforeEach(async () => {
  await cleanDb(db);
  const holder = await db.user.create({ data: { handle: 'pins6955-holder', roles: ['READER'] } });
  const org = await db.organization.create({ data: { name: 'Pins', urn: 'pins6955.test' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: holder.id, role: 'ADMIN' } });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: 'pins6955.test:team' } });
  f = { holder, org, app };
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Role', personaRole: 'server-engineer' }, ctx());
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const caller = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Caller', slug: 'caller', heldByUserId: holder.id } });
  const target = await M.castWorker({}, { appRef: app.id, agentRef: agent.id, name: 'Miscast' }, ctx());
  f = { ...f, agent, caller, target };
});

describe('#6955 the census and a row that names a disposable session by id', () => {
  it('a log line naming the worker\'s disposable session refuses WORKER_IN_USE on preview and delete; once it is gone the worker is eligible', async () => {
    const s = await session(f.target.id);
    const row = await db.appLogEntry.create({ data: { appId: f.app.id, level: 'INFO', sessionId: s.id, message: 'names the session, not the worker' } });

    expect((await refusal(preview())).extensions?.code).toBe('WORKER_IN_USE');
    expect((await refusal(remove())).extensions?.code).toBe('WORKER_IN_USE');
    expect(await db.worker.findUnique({ where: { id: f.target.id } })).not.toBeNull();
    expect(await db.session.findUnique({ where: { id: s.id } })).not.toBeNull();
    expect(await db.appLogEntry.findUnique({ where: { id: row.id } })).not.toBeNull();

    await db.appLogEntry.delete({ where: { id: row.id } });
    expect(await preview()).toEqual({ workerId: f.target.id, attestationRequired: true });
    expect(await remove()).toBe(true);
    expect(await db.worker.findUnique({ where: { id: f.target.id } })).toBeNull();
    expect(await db.session.findUnique({ where: { id: s.id } })).toBeNull();
  });
});
