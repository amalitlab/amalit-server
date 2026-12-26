/**
 * #6549 / QKD (Holger, 2026-12-15): a call admitted under a counted staffing/member grant spends a use only when it changes
 * something (hrn:node:hadronmemory.com:specs:cor:acl:140:03, "Only an act that changes something spends a use", S16).
 * `retireWorker` of an already retired worker and `removeAppMember` of a non-member record no use; when two such calls race,
 * only the one that makes the change spends. A call that changes nothing still succeeds for an admitted caller. Admission is
 * unchanged: a grant that does not allow the act (spent, revoked, expired) still refuses a call that would change nothing.
 *
 * The spend happens in the act's own transaction, after the guarded state change (the `retiredAt: null` claim, a delete
 * count of 1) in `retireWorker` and `removeAppMember` only. `deleteWorker` still spends at admission: it has no no-op, since
 * a worker that does not exist is a refusal, and a refusal after admission rolls the spend back.
 *
 * Racing: admission takes the grant row FOR UPDATE, so two racing calls on one grant are serialised there. The loser of a
 * last-use race is therefore refused at ADMISSION (the grant is spent when it gets the lock), never at the spend point; the
 * spend point's own refusal is pinned directly on `spendAdmittedGrant` below. The racing tests hold the winner inside its
 * transaction (a delaying trigger on the USE event) so the two calls provably overlap.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';
import { spendAdmittedGrant } from '../../../lib/auth/instructedAct.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
let f: any;
const ctx = (extra: Partial<Context> = {}): Context => ({ db, userId: f.holder.id, roles: ['READER'], workerCredential: null, ...extra });
const bound = (extra: Partial<Context> = {}) => ctx({ sessionId: f.session.id, ...extra });
const answer = async (p: Promise<unknown>) => {
  try { await p; return { code: 'RESOLVED' }; }
  catch (e: any) { return { code: e.extensions?.code, message: e.message }; }
};

const retire = (workerId: string, c: Context = bound()) => M.retireWorker({}, { workerRef: workerId }, c);
const remove = (userId: string, c: Context = bound()) => M.removeAppMember({}, { appRef: f.app.id, userRef: userId }, c);
const del = (workerId: string, c: Context = bound()) => M.deleteWorker({}, { workerRef: workerId, confirmNoExternalAttribution: true }, c);

/** A genuinely signed grant held by the caller's role Agent (#6159), counted when `maxUses` is given. */
async function grant(action: 'workers.staff' | 'app.members', maxUses: number | null): Promise<string> {
  const { ensureTestAction } = await import('../../../lib/grants/grantFixtures3668.js');
  const { triggerGrant } = await import('../../../lib/grants/triggerGrantFixtures3483.js');
  await ensureTestAction(action);
  return triggerGrant({ appId: f.app.id, userId: f.holder.id, user2Id: f.other.id, workerId: f.worker.id, agentId: f.agent.id } as never, {
    holder: { kind: 'agent', id: f.agent.id }, action, over: { action_values: {}, max_uses: maxUses },
  });
}
const uses = async (grantId: string) => ({
  useCount: (await db.grant.findUniqueOrThrow({ where: { id: grantId } })).useCount,
  events: await db.grantEvent.count({ where: { grantId, action: 'USE' } }),
});
const retiredAt = async (workerId: string) => (await db.worker.findUniqueOrThrow({ where: { id: workerId } })).retiredAt;
const isMember = async (userId: string) => (await db.appMember.count({ where: { appId: f.app.id, userId } })) === 1;
const newTarget = (name: string) => db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: f.app.id, agentId: f.agent.id, name, slug: name.toLowerCase() } });

beforeEach(async () => {
  await cleanDb(db);
  const holder = await db.user.create({ data: { handle: 'spend-holder', roles: ['READER'] } });
  const other = await db.user.create({ data: { handle: 'spend-other', roles: ['READER'] } });
  const stranger = await db.user.create({ data: { handle: 'spend-stranger', roles: ['READER'] } });
  const org = await db.organization.create({ data: { name: 'Spend', urn: 'spend6549.test' } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: holder.id, role: 'CONTRIBUTOR' }, { organizationId: org.id, userId: other.id, role: 'ADMIN' },
  ] });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: 'spend6549.test:team' } });
  await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'owner' } });
  await db.appMember.create({ data: { appId: app.id, userId: other.id, role: 'reader' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Current', personaRole: 'server-engineer' }, { db, userId: other.id, roles: ['READER'], workerCredential: null });
  await db.node.create({ data: { memoryId: agent.systemMemoryId, loc: 'roles', name: 'Roles', nodeType: 'info' } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await serveAgentBootPrompt(db, agent.id, '{{worker.name}} {{worker.role}}');
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Caller', slug: 'caller', heldByUserId: holder.id } });
  const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, workerId: worker.id, userId: holder.id, tool: 'vitest' } });
  f = { holder, other, stranger, org, app, agent, worker, session };
  f.target = await newTarget('Target');
});

/** A trigger that fails the act AFTER its state change and its spend, to show the spend rolls back with it. */
async function failEventWrite() {
  await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION fail_event_6549() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'injected failure after the act'; END $$ LANGUAGE plpgsql`);
  await db.$executeRawUnsafe(`CREATE TRIGGER fail_event_6549 BEFORE INSERT ON agent_team_events FOR EACH ROW EXECUTE FUNCTION fail_event_6549()`);
}
/** Holds the winner's transaction open at its spend (the USE event insert), so a racing call must wait on the grant lock. */
async function slowSpend() {
  await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION slow_use_6549() RETURNS trigger AS $$ BEGIN PERFORM pg_sleep(0.6); RETURN NEW; END $$ LANGUAGE plpgsql`);
  await db.$executeRawUnsafe(`CREATE TRIGGER slow_use_6549 BEFORE INSERT ON grant_events FOR EACH ROW EXECUTE FUNCTION slow_use_6549()`);
}
afterEach(async () => {
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS slow_use_6549 ON grant_events');
  await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS slow_use_6549()');
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS fail_event_6549 ON agent_team_events');
  await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS fail_event_6549()');
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS vanish_6549 ON worker_reference_fences');
  await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS vanish_6549()');
});

describe('#6549 retireWorker under a counted workers.staff grant', () => {
  it('1: a real retire spends one use and writes one USE event', async () => {
    const g = await grant('workers.staff', 5);
    expect((await answer(retire(f.target.id))).code).toBe('RESOLVED');
    expect(await retiredAt(f.target.id)).not.toBeNull();
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
  });

  it('2: retiring the retired worker again, any number of times, succeeds and spends nothing; the grant does not become spent', async () => {
    const g = await grant('workers.staff', 2);
    expect((await answer(retire(f.target.id))).code).toBe('RESOLVED');
    for (let i = 0; i < 4; i++) expect((await answer(retire(f.target.id))).code).toBe('RESOLVED');
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
    // The second use is still there: a real act on another worker is admitted.
    const second = await newTarget('Second');
    expect((await answer(retire(second.id))).code).toBe('RESOLVED');
    expect(await uses(g)).toEqual({ useCount: 2, events: 2 });
  });

  it('3: two concurrent retires of one live worker spend one use in total', async () => {
    const g = await grant('workers.staff', 5);
    await slowSpend();
    const answers = await Promise.all([answer(retire(f.target.id)), answer(retire(f.target.id))]);
    expect(answers.map((a) => a.code)).toEqual(['RESOLVED', 'RESOLVED']);
    expect(await retiredAt(f.target.id)).not.toBeNull();
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
  });

  it('7: a retire that fails after its state change rolls the spend back with it', async () => {
    const g = await grant('workers.staff', 5);
    await failEventWrite();
    const a = await answer(retire(f.target.id));
    expect(a.message).toContain('injected failure after the act');
    expect(await retiredAt(f.target.id)).toBeNull();
    expect(await uses(g)).toEqual({ useCount: 0, events: 0 });
  });

  it('8: a spent grant still refuses the no-op retire with the door\'s own refusal, and changes nothing', async () => {
    const g = await grant('workers.staff', 1);
    expect((await answer(retire(f.target.id))).code).toBe('RESOLVED');
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
    expect((await answer(retire(f.target.id))).code).toBe('FORBIDDEN');
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
  });

  it('9: a person acting as themselves behaves as before: the no-op succeeds and touches no grant', async () => {
    const g = await grant('workers.staff', 5);
    expect((await answer(retire(f.target.id, ctx()))).code).toBe('RESOLVED');
    expect((await answer(retire(f.target.id, ctx()))).code).toBe('RESOLVED');
    expect(await uses(g)).toEqual({ useCount: 0, events: 0 });
  });
});

describe('#6549 removeAppMember under a counted app.members grant', () => {
  it('4: removing a member spends one use and writes one USE event', async () => {
    const g = await grant('app.members', 5);
    expect((await answer(remove(f.other.id))).code).toBe('RESOLVED');
    expect(await isMember(f.other.id)).toBe(false);
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
  });

  it('5: removing someone who is not a member, any number of times, succeeds and spends nothing', async () => {
    const g = await grant('app.members', 1);
    for (let i = 0; i < 4; i++) expect((await answer(remove(f.stranger.id))).code).toBe('RESOLVED');
    expect(await uses(g)).toEqual({ useCount: 0, events: 0 });
    // The only use is still there.
    expect((await answer(remove(f.other.id))).code).toBe('RESOLVED');
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
  });

  it('6: two concurrent removals of one member spend one use in total', async () => {
    const g = await grant('app.members', 5);
    await slowSpend();
    const answers = await Promise.all([answer(remove(f.other.id)), answer(remove(f.other.id))]);
    expect(answers.map((a) => a.code)).toEqual(['RESOLVED', 'RESOLVED']);
    expect(await isMember(f.other.id)).toBe(false);
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
  });

  it('7: a removal that fails after its state change rolls the spend back with it', async () => {
    const g = await grant('app.members', 5);
    await failEventWrite();
    const a = await answer(remove(f.other.id));
    expect(a.message).toContain('injected failure after the act');
    expect(await isMember(f.other.id)).toBe(true);
    expect(await uses(g)).toEqual({ useCount: 0, events: 0 });
  });

  it('8: a spent grant still refuses the no-op removal with the door\'s own refusal', async () => {
    const g = await grant('app.members', 1);
    expect((await answer(remove(f.other.id))).code).toBe('RESOLVED');
    expect((await answer(remove(f.stranger.id))).code).toBe('FORBIDDEN');
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
  });

  it('9: a person acting as themselves behaves as before: the no-op succeeds and touches no grant', async () => {
    const g = await grant('app.members', 5);
    expect((await answer(remove(f.stranger.id, ctx()))).code).toBe('RESOLVED');
    expect(await uses(g)).toEqual({ useCount: 0, events: 0 });
  });

  it('a worker leaving the App (leaveApp) spends its one use, once', async () => {
    const g = await grant('app.members', 5);
    expect(await isMember(f.holder.id)).toBe(true);
    expect((await answer(M.leaveApp({}, { appRef: f.app.id }, bound()))).code).toBe('RESOLVED');
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
  });
});

/** Admission is unchanged by #6549: a grant that no longer allows the act refuses a call that would change nothing too. */
describe('#6549 line 8: spent, revoked and expired grants refuse the no-op', () => {
  /** A counted Agent grant that is already ended: revoked through the door, or inserted past its expiry (the guards forbid editing it). */
  const ended = async (action: 'workers.staff' | 'app.members', state: 'revoked' | 'expired'): Promise<string> => {
    if (state === 'revoked') { const g = await grant(action, 5); await M.revokeGrant({}, { ref: g }, ctx()); return g; }
    const { ensureTestAction, insertGrantUnguarded, raw, DB_NOW } = await import('../../../lib/grants/grantFixtures3668.js');
    await ensureTestAction(action);
    return insertGrantUnguarded({ appId: f.app.id, userId: f.holder.id } as never, {
      user_id: null, agent_id: f.agent.id, action, action_values: {}, max_uses: 5, expires_at: raw(`${DB_NOW} - interval '1 second'`),
      activated_at: raw(`${DB_NOW} - interval '1 hour'`), verification_kind: 'passkey', verified_by: f.other.id, issuer_user_id: f.other.id,
    } as never);
  };
  for (const state of ['revoked', 'expired'] as const) {
    it(`${state}: retireWorker of a retired worker refuses and changes nothing`, async () => {
      const g = await ended('workers.staff', state);
      await db.worker.update({ where: { id: f.target.id }, data: { retiredAt: new Date() } });
      expect((await answer(retire(f.target.id))).code).toBe('FORBIDDEN');
      expect(await uses(g)).toEqual({ useCount: 0, events: 0 });
    });
    it(`${state}: removeAppMember of a non-member refuses and changes nothing`, async () => {
      const g = await ended('app.members', state);
      expect((await answer(remove(f.stranger.id))).code).toBe('FORBIDDEN');
      expect(await uses(g)).toEqual({ useCount: 0, events: 0 });
    });
  }
});

describe('#6549 the last use goes to exactly one of two real acts', () => {
  it('two retires of different workers race for the last use: one retires, the other is refused untouched', async () => {
    const g = await grant('workers.staff', 1);
    await slowSpend();
    const second = await newTarget('Second');
    const answers = await Promise.all([answer(retire(f.target.id)), answer(retire(second.id))]);
    expect(answers.map((a) => a.code).sort()).toEqual(['FORBIDDEN', 'RESOLVED']);
    const retired = [await retiredAt(f.target.id), await retiredAt(second.id)].filter((r) => r !== null);
    expect(retired).toHaveLength(1);
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
  });

  it('two removals of different members race for the last use: one removes, the other is refused untouched', async () => {
    const g = await grant('app.members', 1);
    await slowSpend();
    await db.appMember.create({ data: { appId: f.app.id, userId: f.stranger.id, role: 'reader' } });
    const answers = await Promise.all([answer(remove(f.other.id)), answer(remove(f.stranger.id))]);
    expect(answers.map((a) => a.code).sort()).toEqual(['FORBIDDEN', 'RESOLVED']);
    const left = [await isMember(f.other.id), await isMember(f.stranger.id)].filter(Boolean);
    expect(left).toHaveLength(1);
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
  });
});

describe('#6549 the last use, same target: the loser is refused at admission, as for any spent grant', () => {
  it('two retires of one worker under a one-use grant: one retires and spends, the other is refused and changes nothing', async () => {
    const g = await grant('workers.staff', 1);
    await slowSpend();
    const answers = await Promise.all([answer(retire(f.target.id)), answer(retire(f.target.id))]);
    expect(answers.map((a) => a.code).sort()).toEqual(['FORBIDDEN', 'RESOLVED']);
    expect(await retiredAt(f.target.id)).not.toBeNull();
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
  });
  it('two removals of one member under a one-use grant: one removes and spends, the other is refused and changes nothing', async () => {
    const g = await grant('app.members', 1);
    await slowSpend();
    const answers = await Promise.all([answer(remove(f.other.id)), answer(remove(f.other.id))]);
    expect(answers.map((a) => a.code).sort()).toEqual(['FORBIDDEN', 'RESOLVED']);
    expect(await isMember(f.other.id)).toBe(false);
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
  });
});

describe('#6549 a worker retiring itself under its own grant', () => {
  it('spends its use even though the act ends the worker; the agent-held grant outlives it', async () => {
    const g = await grant('workers.staff', 2);
    expect((await answer(retire(f.worker.id))).code).toBe('RESOLVED');
    expect(await retiredAt(f.worker.id)).not.toBeNull();
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
  });

  it('a worker-held grant is spent before the retirement ends it, and the retire commits', async () => {
    const { ensureTestAction, insertGrantUnguarded, raw, DB_NOW } = await import('../../../lib/grants/grantFixtures3668.js');
    await ensureTestAction('workers.staff');
    const id = await insertGrantUnguarded({ appId: f.app.id, userId: f.holder.id } as never, {
      user_id: null, worker_id: f.worker.id, action: 'workers.staff', action_values: {}, max_uses: 3,
      activated_at: raw(DB_NOW), verification_kind: 'passkey', verified_by: f.holder.id, issuer_user_id: f.holder.id,
    });
    expect((await answer(retire(f.worker.id))).code).toBe('RESOLVED');
    expect(await retiredAt(f.worker.id)).not.toBeNull();
    expect(await uses(id)).toEqual({ useCount: 1, events: 1 });
  });
});

describe('#6549 deleteWorker, the third staff act: a missing worker is a refusal, never a no-op', () => {
  it('10a: a real delete spends one use', async () => {
    const g = await grant('workers.staff', 5);
    expect((await answer(del(f.target.id))).code).toBe('RESOLVED');
    expect(await db.worker.count({ where: { id: f.target.id } })).toBe(0);
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
  });

  it('10b: deleting a worker that does not exist is refused before admission and spends nothing', async () => {
    const g = await grant('workers.staff', 5);
    const a = await answer(del(generateId()));
    expect(a.code).toBe('WORKER_NOT_FOUND');
    expect(await uses(g)).toEqual({ useCount: 0, events: 0 });
  });

  it('10c: a worker that vanishes after admission inside the transaction is refused and the spend rolls back', async () => {
    const g = await grant('workers.staff', 5);
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION vanish_6549() RETURNS trigger AS $$ BEGIN DELETE FROM workers WHERE id = NEW.subject_id; RETURN NULL; END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe('CREATE TRIGGER vanish_6549 AFTER INSERT OR UPDATE ON worker_reference_fences FOR EACH ROW EXECUTE FUNCTION vanish_6549()');
    const a = await answer(del(f.target.id));
    // The reference fence refuses a worker that is gone before the door's own WORKER_NOT_FOUND check can be reached.
    expect(a.code).toBe('WORKER_REFERENCE_NOT_FOUND');
    expect(await uses(g)).toEqual({ useCount: 0, events: 0 });
  });
});

describe('#6549 spendAdmittedGrant, the spend point itself', () => {
  const admitted = (grantId: string) => ({ kind: 'granted-worker' as const, userId: f.holder.id, workerId: f.worker.id, agentId: f.agent.id, grantId });
  it('refuses with the door\'s own refusal, spends nothing and writes no USE event when the grant no longer qualifies', async () => {
    const g = await grant('workers.staff', 1);
    await db.$transaction((tx) => spendAdmittedGrant(tx, admitted(g), f.app.id, f.session.id, () => new Error('door refusal')));
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
    await expect(db.$transaction((tx) => spendAdmittedGrant(tx, admitted(g), f.app.id, f.session.id, () => new Error('door refusal'))))
      .rejects.toThrow('door refusal');
    expect(await uses(g)).toEqual({ useCount: 1, events: 1 });
  });
  it('spends nothing for a person or an instructed worker', async () => {
    const g = await grant('workers.staff', 1);
    const refuse = () => new Error('unexpected');
    await db.$transaction(async (tx) => {
      await spendAdmittedGrant(tx, { kind: 'person', userId: f.holder.id }, f.app.id, null, refuse);
      await spendAdmittedGrant(tx, { kind: 'instructed-worker', userId: f.holder.id, workerId: f.worker.id, agentId: f.agent.id, instruction: { kind: 'LIVE_CHAT', ref: 'x' } } as never, f.app.id, null, refuse);
    });
    expect(await uses(g)).toEqual({ useCount: 0, events: 0 });
  });
});
