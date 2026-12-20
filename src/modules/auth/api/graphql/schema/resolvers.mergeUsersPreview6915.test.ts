/**
 * #6915 (follow-ups of the #6863 review; cor:api:010:02 "Previewing it"): the merge preview against the merge itself.
 *
 * Item 1 asked for the pins the #838 tests lack; item 2 for the preview's alarm, credential and collision predicates to be
 * shared with the merge's, or pinned against it. Each case below seeds rows on both sides of a predicate, previews, then
 * runs the merge on the same proof and checks that what the preview said is what the merge did.
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { approvedMergeProof } from '../../../test/mergeConsent.js';
import { insertSoftPasskey, softPasskey } from '../../../test/softPasskey.js';
import { authNeeds } from '../../../needs.js';
import { orgQueries } from './resolvers.query.org.js';
import { orgMutations } from './resolvers.mutation.org.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';

const CLIENT_ID = `dcr_${'6'.repeat(32)}`;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const preview = (input: { source: string; target: string; consentProof?: string }, ctx: AuthRequest) =>
  (orgQueries as any).mergeUsersPreview({}, { input }, ctx);
/** #7423 F7: `credentialsLost` is compared as a set; its order is no part of the contract (cor:api:010:02). */
const sorted = (list: string[]) => [...list].sort();

beforeEach(() => cleanDb(db));
afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const admin = await db.user.create({ data: { handle: 'p6915-admin', roles: ['ADMIN'] } });
  const source = await db.user.create({ data: { handle: 'p6915-source' } });
  const target = await db.user.create({ data: { handle: 'p6915-target' } });
  const proof = await approvedMergeProof(db, source.id, target.id, admin.id);
  const ctx = { db, userId: admin.id, roles: ['ADMIN'] } as AuthRequest;
  return { admin, source, target, proof, ctx, input: { source: source.id, target: target.id, consentProof: proof } };
}

async function authCode(userId: string, opts: { signInId?: string; redeemed?: boolean } = {}) {
  return db.authCode.create({ data: {
    codeHash: sha(randomBytes(16).toString('hex')), clientId: CLIENT_ID, userId, redirectUri: 'https://c.example/cb',
    codeChallenge: 'x', resource: [], oauthScopes: ['mcp'], expiresAt: new Date(Date.now() + 600_000), createdBy: userId,
    signInId: opts.signInId ?? null, redeemedAt: opts.redeemed ? new Date() : null,
  } });
}
async function handoffCode(userId: string, opts: { signInId?: string; redeemed?: boolean } = {}) {
  return db.authHandoffCode.create({ data: {
    codeHash: sha(randomBytes(16).toString('hex')), kind: 'login', userId, signInId: opts.signInId ?? null,
    redeemedAt: opts.redeemed ? new Date() : null, expiresAt: new Date(Date.now() + 600_000),
  } });
}
const signIn = (userId: string, ended = false) => db.signIn.create({ data: {
  userId, method: 'email', expiresAt: new Date(Date.now() + 600_000), ...(ended ? { endedAt: new Date(), endReason: 'logout' } : {}),
} });
/** #7423 F4: the row's id and revocation time, the two fields the cases read, selected by name. */
const apiKey = (userId: string, revoked = false): Promise<{ id: string; revokedAt: Date | null }> => db.userApiKey.create({ data: {
  userId, keyHash: randomBytes(16).toString('hex'), keyPreview: 'p6915', oauthScopes: [], ...(revoked ? { revokedAt: new Date() } : {}),
}, select: { id: true, revokedAt: true } });

describe('#6915 credential effects: preview against execution', () => {
  it('counts exactly the sign-ins, keys and codes the merge ends, revokes and deletes, and none of the target’s', async () => {
    const f = await fixture();
    await db.oAuthClient.create({ data: { clientId: CLIENT_ID, clientName: 'P6915', redirectUris: ['https://c.example/cb'] } });
    // The source: one row on each side of every predicate.
    const live = await signIn(f.source.id);
    await signIn(f.source.id, true); // ended: not counted
    await apiKey(f.source.id);
    const revokedKey = await apiKey(f.source.id, true); // revoked: not counted
    expect(revokedKey.revokedAt).toBeInstanceOf(Date);
    await authCode(f.source.id); // unspent, no sign-in: deleted
    await authCode(f.source.id, { signInId: live.id, redeemed: true }); // spent, of a sign-in: deleted
    const keptCode = await authCode(f.source.id, { redeemed: true }); // spent, no sign-in: a record, kept
    await handoffCode(f.source.id);
    await handoffCode(f.source.id, { signInId: live.id });
    await handoffCode(f.source.id, { signInId: live.id, redeemed: true });
    const keptHandoff = await handoffCode(f.source.id, { redeemed: true });
    // The target's own credentials are not the merge's to touch.
    const targetSignIn = await signIn(f.target.id);
    await apiKey(f.target.id);
    const targetCode = await authCode(f.target.id);
    const targetHandoff = await handoffCode(f.target.id);

    const plan = await preview(f.input, f.ctx);
    expect(plan.credentialEffects).toEqual({ signIns: 1, apiKeys: 1, authCodes: 2, handoffCodes: 3 });
    // The fixture's accounts carry no scalar credential the target overwrites, so only the four effects are lost.
    expect(sorted(plan.credentialsLost)).toEqual(sorted(['signIns', 'apiKeys', 'authCodes', 'handoffCodes']));

    const before = {
      authCodes: await db.authCode.count({ where: { userId: f.source.id } }),
      handoffCodes: await db.authHandoffCode.count({ where: { userId: f.source.id } }),
    };
    await orgMutations.mergeUsers({}, { input: f.input }, f.ctx);
    expect(await db.signIn.count({ where: { userId: f.source.id, endReason: 'user-merged' } })).toBe(plan.credentialEffects.signIns);
    // The keys the merge revoked are the source's revoked keys but the one revoked in the fixture, which keeps its time.
    expect(await db.userApiKey.count({ where: { userId: f.source.id, revokedAt: { not: null }, id: { not: revokedKey.id } } }))
      .toBe(plan.credentialEffects.apiKeys);
    expect((await db.userApiKey.findUniqueOrThrow({ where: { id: revokedKey.id } })).revokedAt).toEqual(revokedKey.revokedAt);
    expect(before.authCodes - await db.authCode.count({ where: { OR: [{ userId: f.source.id }, { id: keptCode.id }] } }))
      .toBe(plan.credentialEffects.authCodes);
    expect(before.handoffCodes - await db.authHandoffCode.count({ where: { OR: [{ userId: f.source.id }, { id: keptHandoff.id }] } }))
      .toBe(plan.credentialEffects.handoffCodes);
    expect(await db.signIn.findUniqueOrThrow({ where: { id: targetSignIn.id } })).toMatchObject({ endedAt: null });
    expect(await db.userApiKey.count({ where: { userId: f.target.id, revokedAt: null } })).toBe(1);
    // A spent code with no sign-in is a record, not a credential: it moves to the target with the other user references.
    const idsOf = (rows: Array<{ id: string }>) => rows.map(r => r.id).sort();
    expect(idsOf(await db.authCode.findMany({ where: { userId: f.target.id }, select: { id: true } }))).toEqual([keptCode.id, targetCode.id].sort());
    expect(idsOf(await db.authHandoffCode.findMany({ where: { userId: f.target.id }, select: { id: true } }))).toEqual([keptHandoff.id, targetHandoff.id].sort());
  });

  it('reports no credential effects, and lists none lost, for a source with only spent, ended or revoked credentials', async () => {
    const f = await fixture();
    await signIn(f.source.id, true);
    await apiKey(f.source.id, true);
    await handoffCode(f.source.id, { redeemed: true });
    const plan = await preview(f.input, f.ctx);
    expect(plan.credentialEffects).toEqual({ signIns: 0, apiKeys: 0, authCodes: 0, handoffCodes: 0 });
    for (const c of ['signIns', 'apiKeys', 'authCodes', 'handoffCodes']) expect(plan.credentialsLost).not.toContain(c);
  });
});

describe('#6915 blockers: preview against execution', () => {
  it('does not block on a revoked passkey, and the merge does not refuse it either', async () => {
    const f = await fixture();
    await insertSoftPasskey(db, f.source.id, softPasskey(), { label: 'revoked' });
    await db.$executeRaw`UPDATE passkey_credentials SET revoked_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3) WHERE owner_id = ${f.source.id}`;
    expect((await preview(f.input, f.ctx)).blockers).toEqual([]);
    await expect(orgMutations.mergeUsers({}, { input: f.input }, f.ctx)).resolves.toMatchObject({ id: f.target.id });
  });

  async function alarmApp(ownerUserId: string) {
    return db.app.create({ data: { ownerUserId, name: 'Alarms', urn: `p6915-admin:alarms-${randomBytes(3).toString('hex')}` } });
  }

  it('counts an open alarm naming only the target, once for an alarm naming both, and as the merge counts it', async () => {
    const f = await fixture();
    const app = await alarmApp(f.admin.id);
    await db.agentTeamEvent.create({ data: { appId: app.id, type: 'test.alarm', severity: 'alarm', chain: [{ userId: f.target.id }], payload: {} } });
    await db.agentTeamEvent.create({ data: { appId: app.id, type: 'test.alarm', severity: 'alarm', chain: [{ userId: f.source.id }, { userId: f.target.id }], payload: {} } });
    const plan = await preview(f.input, f.ctx);
    expect(plan.blockers).toEqual([{ code: 'MERGE_USER_IN_OPEN_ALARMS', count: 2 }]);
    await expect(orgMutations.mergeUsers({}, { input: f.input }, f.ctx))
      .rejects.toMatchObject({ extensions: { code: 'MERGE_USER_IN_OPEN_ALARMS', alarmCount: 2 } });
  });

  it('does not block on an acknowledged alarm or an alarm naming neither account, and the merge goes through', async () => {
    const f = await fixture();
    const app = await alarmApp(f.admin.id);
    const acked = await db.agentTeamEvent.create({ data: { appId: app.id, type: 'test.alarm', severity: 'alarm', chain: [{ userId: f.source.id }], payload: {} } });
    await db.agentTeamEvent.update({ where: { id: acked.id }, data: { acknowledgedAt: new Date(), acknowledgedByUserId: f.admin.id } });
    await db.agentTeamEvent.create({ data: { appId: app.id, type: 'test.alarm', severity: 'alarm', chain: [{ userId: f.admin.id }], payload: {} } });
    expect((await preview(f.input, f.ctx)).blockers).toEqual([]);
    await expect(orgMutations.mergeUsers({}, { input: f.input }, f.ctx)).resolves.toMatchObject({ id: f.target.id });
  });
});

describe('#6915 the proof is judged again after the reads', () => {
  it.each(['spent', 'expired'] as const)('refuses when the proof is %s while the preview reads', async scenario => {
    const f = await fixture();
    const key = { proofHash: sha(f.proof) };
    // #7312 item 3: the proof changes inside every slot the preview reads through, whichever they are, so the test names none.
    // #7423 F3: the change happens once, after the first slot call has seen the proof still good: the first consent read
    // passed, so the refusal can only come from a read after the change, and the case cannot pass vacuously.
    const use = authNeeds.use.bind(authNeeds);
    let change: Promise<{ consumedAt: Date | null; expiresAt: Date }> | undefined;
    vi.spyOn(authNeeds, 'use').mockImplementation(name => {
      const slot: unknown = use(name);
      expect(slot, `slot ${name}`).toBeTypeOf('function');
      const spendingFirst = async (...args: unknown[]) => {
        change ??= (async () => {
          const good = await db.userMergeConsent.findUniqueOrThrow({ where: key });
          await db.userMergeConsent.update({ where: key, data: scenario === 'spent' ? { consumedAt: new Date() } : { expiresAt: new Date(0) } });
          return good;
        })();
        await change;
        return Reflect.apply(slot as (...a: unknown[]) => unknown, undefined, args);
      };
      return spendingFirst as ReturnType<typeof use>;
    });
    await expect(preview(f.input, f.ctx)).rejects.toMatchObject({ extensions: { code: 'MERGE_CONSENT_REQUIRED' } });
    expect(change).toBeDefined();
    const good = await change!;
    expect(good.consumedAt).toBeNull();
    expect(good.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });
});

describe('#6915 organization and Agent subscription collisions', () => {
  it('lists an organization both accounts belong to, not a deleted one, by the merge’s combining rule', async () => {
    const f = await fixture();
    const live = await db.organization.create({ data: { name: 'Live', urn: 'p6915-live.example' } });
    const gone = await db.organization.create({ data: { name: 'Gone', urn: 'p6915-gone.example', deletedAt: new Date() } });
    const solo = await db.organization.create({ data: { name: 'Solo', urn: 'p6915-solo.example' } });
    for (const organizationId of [live.id, gone.id]) await db.orgMember.createMany({ data: [
      { organizationId, userId: f.source.id, role: 'ADMIN', canInvite: true }, { organizationId, userId: f.target.id, role: 'READER' },
    ] });
    await db.orgMember.create({ data: { organizationId: solo.id, userId: f.source.id, role: 'READER' } });
    const plan = await preview(f.input, f.ctx);
    const orgRows = plan.entitlements.filter((e: { kind: string }) => e.kind === 'organization');
    expect(orgRows).toEqual([{ kind: 'organization', resourceId: live.id, rule: 'strongest-live-role-and-invite' }]);
    await orgMutations.mergeUsers({}, { input: f.input }, f.ctx);
    // The rule names what the merge did: the strongest live role and the invite right survive on the target's row.
    expect(await db.orgMember.findFirstOrThrow({ where: { organizationId: live.id, userId: f.target.id } }))
      .toMatchObject({ role: 'ADMIN', canInvite: true, deletedAt: null });
    expect(await db.orgMember.count({ where: { organizationId: live.id } })).toBe(1);
  });

  it('lists an Agent subscription both accounts hold, and the merge keeps one subscription', async () => {
    const f = await fixture();
    const org = await db.organization.create({ data: { name: 'Agents', urn: 'p6915-agents.example' } });
    const sys = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: 'sys', urn: 'p6915-agents.example:sys' } });
    const agent = await db.agent.create({ data: { organizationId: org.id, name: 'A', urn: 'p6915-agents.example:a', systemMemoryId: sys.id } });
    await db.agentSubscription.createMany({ data: [
      { userId: f.source.id, agentId: agent.id, activatedAt: new Date() }, { userId: f.target.id, agentId: agent.id, activatedAt: new Date() },
    ] });
    const plan = await preview(f.input, f.ctx);
    expect(plan.entitlements).toContainEqual({ kind: 'agent-subscription', resourceId: agent.id, rule: 'strongest-live-subscription' });
    await orgMutations.mergeUsers({}, { input: f.input }, f.ctx);
    expect(await db.agentSubscription.findMany({ where: { agentId: agent.id }, select: { userId: true } })).toEqual([{ userId: f.target.id }]);
  });
});
