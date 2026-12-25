/**
 * #6725 (follow-up to #6722, #1880 S1; cor:dmo:050:11): the miscast-repair census treats a DISPOSABLE session's
 * `worker_session_credentials` row as that session's own bind record: not use of the worker, and it goes with the session
 * (the FK cascades). Nothing else of that kind is exempt. `workerMiscastRepair.ts` skips the credential twice (the worker_id
 * inventory row and the session-id scan); no census test named a credential row, so each skip could be deleted or widened
 * unseen. Pins: (1) a disposable session holding a credential does not block the repair and the credential goes with it;
 * (2) a credential of the worker that sits on a session which is NOT one of its disposable sessions still refuses
 * WORKER_IN_USE, so the exemption is not "every credential"; (3) a session that is not disposable (recorded work) blocks
 * even though its credential would be exempt on its own.
 */
import { randomBytes } from 'crypto';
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
/** A hand-bind credential row for `workerId` on `sessionId` (what `issueWorkerSessionCredential` writes). */
const credential = (sessionId: string, workerId: string) => db.workerSessionCredential.create({
  data: {
    sessionId, workerId, appId: f.app.id, holderUserId: f.holder.id, keyHash: randomBytes(32).toString('hex'), keyPreview: 'abcd',
    issuedVia: 'bind', lineageKind: 'token',
  },
});
const session = (workerId: string, extra: Record<string, unknown> = {}) =>
  db.session.create({ data: { id: generateId(), appId: f.app.id, agentId: f.agent.id, workerId, endedAt: new Date(), ...extra } });
const credentialCount = (sessionId: string) => db.workerSessionCredential.count({ where: { sessionId } });

beforeEach(async () => {
  await cleanDb(db);
  const holder = await db.user.create({ data: { handle: 'pins6725-holder', roles: ['READER'] } });
  const org = await db.organization.create({ data: { name: 'Pins', urn: 'pins6725.test' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: holder.id, role: 'ADMIN' } });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: 'pins6725.test:team' } });
  f = { holder, org, app };
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Role', personaRole: 'server-engineer' }, ctx());
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const caller = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Caller', slug: 'caller', heldByUserId: holder.id } });
  const target = await M.castWorker({}, { appRef: app.id, agentRef: agent.id, name: 'Miscast' }, ctx());
  f = { ...f, agent, caller, target };
});

describe('#6725 the census and a session credential', () => {
  it('a disposable session that holds a credential is not use of the worker: the repair is eligible and the credential goes with the session', async () => {
    const s = await session(f.target.id);
    await credential(s.id, f.target.id);
    expect(await credentialCount(s.id)).toBe(1); // the row is there for the census to see
    expect(await preview()).toEqual({ workerId: f.target.id, attestationRequired: true });
    expect(await remove()).toBe(true);
    expect(await db.worker.findUnique({ where: { id: f.target.id } })).toBeNull();
    expect(await db.session.findUnique({ where: { id: s.id } })).toBeNull();
    expect(await credentialCount(s.id)).toBe(0);
  });

  it('a credential of the worker on a session that is not one of its disposable sessions still refuses WORKER_IN_USE', async () => {
    const own = await session(f.target.id); // the worker has a disposable session too, so the exemption is in play
    const elsewhere = await session(f.caller.id);
    await credential(elsewhere.id, f.target.id);
    expect(await credentialCount(own.id)).toBe(0);
    expect((await refusal(preview())).extensions?.code).toBe('WORKER_IN_USE');
    expect((await refusal(remove())).extensions?.code).toBe('WORKER_IN_USE');
    expect(await db.worker.findUnique({ where: { id: f.target.id } })).not.toBeNull();
    expect(await credentialCount(elsewhere.id)).toBe(1);
  });

  it('a session that is not disposable (it recorded work) blocks the repair even though it holds a credential', async () => {
    const s = await session(f.target.id, { summary: 'did work' });
    await credential(s.id, f.target.id);
    expect((await refusal(preview())).extensions?.code).toBe('WORKER_IN_USE');
    expect((await refusal(remove())).extensions?.code).toBe('WORKER_IN_USE');
    expect(await credentialCount(s.id)).toBe(1);
    expect(await db.worker.findUnique({ where: { id: f.target.id } })).not.toBeNull();
  });
});
