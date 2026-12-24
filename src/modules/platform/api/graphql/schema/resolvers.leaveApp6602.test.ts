/** #6602: the leaveApp worker-admission refusal is one fixed sentence for every cause (cor:dmo:050:12). */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
const M = resolvers.Mutation as any;
let f: any;
const live = { kind: 'LIVE_CHAT', ref: 'client-chat:turn-18' };
// Deliberately a literal, not LEAVE_APP_REFUSAL: this pins the bytes clients see, so a change to the constant must fail here.
const SENTENCE = "Forbidden: a worker session needs its holder's instruction, or a live signed app.members grant held by the worker or its role Agent, to leave an App. A host-launched session needs the grant.";
const ctx = (extra: Partial<Context> = {}): Context => ({ workerCredential: null, db, userId: f.holder.id, roles: ['READER'], ...extra });
const bound = (extra: Partial<Context> = {}) => ctx({ sessionId: f.session.id, ...extra });
const answer = async (p: Promise<unknown>) => {
 try { await p; return { code: 'RESOLVED', message: '' }; }
 catch (e: any) { return { code: e.extensions?.code as string, message: e.message as string }; }
};
const snapshot = async () => ({
 members: await db.appMember.findMany({ where: { appId: f.app.id }, orderBy: { userId: 'asc' } }),
 events: await db.agentTeamEvent.findMany({ where: { appId: f.app.id }, orderBy: { id: 'asc' } }),
 grants: await db.$queryRaw`SELECT * FROM grants WHERE app_id = ${f.app.id} ORDER BY id`,
});
beforeEach(async () => {
 await cleanDb(db);
 const holder = await db.user.create({ data: { handle: 'leave-holder', roles: ['READER'] } });
 const other = await db.user.create({ data: { handle: 'leave-other', roles: ['READER'] } });
 const org = await db.organization.create({ data: { name: 'Leave', urn: 'leave6602.test' } });
 await db.orgMember.createMany({ data: [{ organizationId: org.id, userId: holder.id, role: 'CONTRIBUTOR' }, { organizationId: org.id, userId: other.id, role: 'ADMIN' }] });
 const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: 'leave6602.test:team' } });
 await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'owner' } });
 f = { holder, other, org, app };
 const agent = await M.createAgent({}, { orgRef: org.id, name: 'Current', personaRole: 'server-engineer' }, ctx({ userId: other.id }));
 await db.node.create({ data: { memoryId: agent.systemMemoryId, loc: 'roles', name: 'Roles', nodeType: 'info' } });
 await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
 await serveAgentBootPrompt(db, agent.id, '{{worker.name}} {{worker.role}}');
 const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Caller', slug: 'caller', heldByUserId: holder.id } });
 const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, workerId: worker.id, userId: holder.id, tool: 'vitest' } });
 f = { ...f, agent, worker, session };
});

const refusedSentence = { code: 'FORBIDDEN', message: SENTENCE };
const giveGrant = async (overrides: Record<string, unknown> = {}) => {
 const { ensureTestAction, insertGrantUnguarded, raw, DB_NOW } = await import('../../../lib/grants/grantFixtures3668.js');
 await ensureTestAction('app.members');
 await insertGrantUnguarded({ appId: f.app.id, userId: f.holder.id } as never, {
  user_id: null, agent_id: f.agent.id, action: 'app.members', action_values: {}, max_uses: null,
  activated_at: raw(DB_NOW), verification_kind: 'passkey', verified_by: f.other.id, issuer_user_id: f.other.id, ...overrides,
 } as never);
 return { raw, DB_NOW };
};

/** #6602 / cor:dmo:050:12: one fixed refusal sentence for every cause; code stays FORBIDDEN. */
describe('#6602 leaveApp worker-admission refusal text', () => {
 it('no grant: the fixed sentence, FORBIDDEN, nothing written', async () => {
  const before = await snapshot();
  expect(await answer(M.leaveApp({}, { appRef: f.app.id }, bound()))).toEqual(refusedSentence);
  expect(await snapshot()).toEqual(before);
 });
 it('host-launched session that sends an instruction: byte-identical sentence', async () => {
  await db.session.update({ where: { id: f.session.id }, data: { launchOperationId: generateId(), launchHostId: generateId(), launchIssuedBy: 'manager' } });
  const before = await snapshot();
  expect(await answer(M.leaveApp({}, { appRef: f.app.id, instruction: live }, bound()))).toEqual(refusedSentence);
  expect(await snapshot()).toEqual(before);
 });
 for (const cause of ['expired', 'revoked', 'not-yet-active', 'erased-signer', 'signer-lost-management', 'other-agent'] as const) {
  it(`${cause} grant: byte-identical sentence, nothing written`, async () => {
   const { raw, DB_NOW } = await import('../../../lib/grants/grantFixtures3668.js');
   const overrides: Record<string, unknown> = {};
   if (cause === 'expired') overrides.expires_at = raw(`${DB_NOW} - interval '1 second'`);
   if (cause === 'revoked') { overrides.revoked_at = raw(DB_NOW); overrides.revoked_by = f.other.id; }
   if (cause === 'not-yet-active') overrides.activated_at = null;
   if (cause === 'erased-signer') overrides.issuer_user_id = null;
   if (cause === 'other-agent') {
    const next = await M.createAgent({}, { orgRef: f.org.id, name: 'Next', personaRole: 'qa-engineer' }, ctx({ userId: f.other.id }));
    overrides.agent_id = next.id;
   }
   if (cause === 'signer-lost-management') await db.orgMember.update({ where: { organizationId_userId: { organizationId: f.org.id, userId: f.other.id } }, data: { role: 'READER' } });
   await giveGrant(overrides);
   const before = await snapshot();
   expect(await answer(M.leaveApp({}, { appRef: f.app.id }, bound()))).toEqual(refusedSentence);
   expect(await snapshot()).toEqual(before);
  });
 }
 // Security F1: the locked re-check inside the transaction must answer with the same sentence as the first check.
 for (const lost of ['revoked', 'signer-demoted'] as const) it(`grant ${lost} after the first check: the re-check gives the same sentence`, async () => {
  await giveGrant();
  let done = false;
  const client = new Proxy(db, { get(target, key) {
   if (key === '$transaction') return async (callback: any, options: any) => {
    if (!done) {
     done = true;
     if (lost === 'revoked') await db.$executeRaw`UPDATE grants SET revoked_at = clock_timestamp(), revoked_by = ${f.other.id} WHERE app_id = ${f.app.id}`;
     else await db.orgMember.update({ where: { organizationId_userId: { organizationId: f.org.id, userId: f.other.id } }, data: { role: 'READER' } });
    }
    return (target as any).$transaction(callback, options);
   };
   const value = (target as any)[key]; return typeof value === 'function' ? value.bind(target) : value;
  } });
  const { members, events } = await snapshot(); // grants are left out: the test itself revokes one mid-call
  expect(await answer(M.leaveApp({}, { appRef: f.app.id }, bound({ db: client })))).toEqual(refusedSentence);
  expect(done).toBe(true);
  expect(await snapshot()).toMatchObject({ members, events });
 });
 // Positive controls: the same fixture admits, so the refusals above do not come from a broken fixture.
 it('control: a live role-Agent grant admits the leave', async () => {
  await giveGrant();
  expect(await answer(M.leaveApp({}, { appRef: f.app.id }, bound()))).toEqual({ code: 'RESOLVED', message: '' });
  expect(await db.appMember.findUnique({ where: { appId_userId: { appId: f.app.id, userId: f.holder.id } } })).toBeNull();
 });
 it('control: a holder instruction admits the leave', async () => {
  expect(await answer(M.leaveApp({}, { appRef: f.app.id, instruction: live }, bound()))).toEqual({ code: 'RESOLVED', message: '' });
  expect(await db.appMember.findUnique({ where: { appId_userId: { appId: f.app.id, userId: f.holder.id } } })).toBeNull();
 });
});
