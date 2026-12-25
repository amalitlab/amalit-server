import { beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { orgMutations } from './resolvers.mutation.org.js';
import { transportRateIdentity } from '../../../lib/rateLimit/identity.js';
import { approveUserMergeConsent, beginUserMergeConsent } from '../../../lib/userMergeConsent.js';
import { mergeUsers } from '../../../controller/operations/mergeUsers.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import type { Role } from '../../../../../generated/prisma/index.js';
import { insertSoftPasskey, softPasskey } from '../../../test/softPasskey.js';

// amalit-server#8145, the rest after #8292 (cor:api:010:02 'Who May Call It'; Holger, 2026-12-23: QYH A, QYI A):
// (1) org support: an org ADMIN or OWNER of an org where BOTH accounts are live members may start a merge; org
//     administration alone authorizes nothing else, and a one-sided org admin or an org member is refused, concealed;
// (2) execution: only whoever started a merge executes it, with no platform role; anyone else is refused and nothing
//     moves.

beforeEach(() => cleanDb(db));

const hash = (proof: string) => createHash('sha256').update(proof).digest('hex');
const forbidden = { extensions: { code: 'FORBIDDEN' } };
const consentRequired = { extensions: { code: 'MERGE_CONSENT_REQUIRED' } };

async function people() {
  const source = await db.user.create({ data: { handle: 's8145-source' } });
  const target = await db.user.create({ data: { handle: 's8145-target' } });
  const support = await db.user.create({ data: { handle: 's8145-support' } });
  const outsider = await db.user.create({ data: { handle: 's8145-outsider' } });
  const admin = await db.user.create({ data: { handle: 's8145-admin', roles: ['ADMIN'] } });
  return { source, target, support, outsider, admin };
}

let orgSeq = 0;
/** An org whose members are the given users with the given org roles. */
async function org(members: Array<[string, Role]>, { deleted = false } = {}) {
  const id = `s8145-org-${++orgSeq}`;
  await db.organization.create({ data: { id, name: id, urn: `${id}.example`, deletedAt: deleted ? new Date() : null } });
  for (const [userId, role] of members) await db.orgMember.create({ data: { organizationId: id, userId, role } });
  return id;
}

/** An ordinary person's unbound sign-in JWT context: no platform role. */
const person = (userId: string, extra: Partial<AuthRequest> = {}): AuthRequest =>
  ({ workerCredential: null, db, userId, roles: ['READER'], signInCredential: true, ...extra });
const begin = (ctx: AuthRequest, source: string, target: string) =>
  orgMutations.beginMergeUsersConsent({}, { source, target }, ctx);
const execute = (ctx: AuthRequest, source: string, target: string, consentProof?: string) =>
  orgMutations.mergeUsers({}, { input: { source, target, consentProof } }, ctx);
const freshLogin = async (proof: string, userId: string): Promise<AuthRequest> => {
  const c = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(proof) } });
  return person(userId, { login: { at: c.createdAt.getTime(), method: 'email' } });
};
const approveBoth = async (proof: string, sourceId: string, targetId: string) => {
  await approveUserMergeConsent(await freshLogin(proof, sourceId), proof, sourceId, targetId);
  await approveUserMergeConsent(await freshLogin(proof, targetId), proof, sourceId, targetId);
};
const nothingMoved = async (sourceId: string, proof: string) => {
  expect((await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(proof) } })).consumedAt).toBeNull();
  expect((await db.user.findUniqueOrThrow({ where: { id: sourceId } })).deletedAt).toBeNull();
  expect(await db.userMerge.count()).toBe(0);
};

describe('#8145 org support: an org ADMIN or OWNER of an org where both accounts are live members starts a merge', () => {
  it.each(['ADMIN', 'OWNER'] as const)('an org %s of an org both accounts belong to starts a consent bound to itself', async (role) => {
    const p = await people();
    await org([[p.support.id, role], [p.source.id, 'READER'], [p.target.id, 'CONTRIBUTOR']]);
    const r = await begin(person(p.support.id), p.source.id, p.target.id);
    const c = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(r.proof) } });
    expect(c).toMatchObject({ sourceUserId: p.source.id, targetUserId: p.target.id, requestedBy: p.support.id,
      consumedAt: null, sourceLoginAt: null, targetLoginAt: null });
  });

  it('the library admits an org-support requester under its locks', async () => {
    const p = await people();
    await org([[p.support.id, 'ADMIN'], [p.source.id, 'READER'], [p.target.id, 'READER']]);
    await expect(beginUserMergeConsent(db, p.source.id, p.target.id, p.support.id, transportRateIdentity({ userId: p.support.id, workerCredential: null })))
      .resolves.toMatchObject({ proof: expect.any(String) });
  });

  it('an org admin of an org where only one account is a member is refused with the one FORBIDDEN, concealed', async () => {
    const p = await people();
    await org([[p.support.id, 'ADMIN'], [p.source.id, 'READER']]);
    await org([[p.support.id, 'OWNER'], [p.target.id, 'READER']]);
    for (const [s, t] of [[p.source.id, p.target.id], [p.target.id, p.source.id], [p.source.id, 'hrn:user:no-such-person']])
      await expect(begin(person(p.support.id), s, t)).rejects.toMatchObject(forbidden);
    await expect(beginUserMergeConsent(db, p.source.id, p.target.id, p.support.id, transportRateIdentity({ userId: p.support.id, workerCredential: null })))
      .rejects.toMatchObject(consentRequired);
    expect(await db.userMergeConsent.count()).toBe(0);
  });

  it.each(['CONTRIBUTOR', 'READER'] as const)('an org %s of an org both accounts belong to is refused FORBIDDEN', async (role) => {
    const p = await people();
    await org([[p.support.id, role], [p.source.id, 'READER'], [p.target.id, 'READER']]);
    await expect(begin(person(p.support.id), p.source.id, p.target.id)).rejects.toMatchObject(forbidden);
    await expect(beginUserMergeConsent(db, p.source.id, p.target.id, p.support.id, transportRateIdentity({ userId: p.support.id, workerCredential: null })))
      .rejects.toMatchObject(consentRequired);
    expect(await db.userMergeConsent.count()).toBe(0);
  });

  it('a revoked membership never authorizes: the admin\'s own, either account\'s, or a deleted org', async () => {
    const p = await people();
    const gone = new Date();
    const own = await org([[p.support.id, 'ADMIN'], [p.source.id, 'READER'], [p.target.id, 'READER']]);
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: own, userId: p.support.id } }, data: { deletedAt: gone } });
    const src = await org([[p.support.id, 'ADMIN'], [p.source.id, 'READER'], [p.target.id, 'READER']]);
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: src, userId: p.source.id } }, data: { deletedAt: gone } });
    const tgt = await org([[p.support.id, 'OWNER'], [p.source.id, 'READER'], [p.target.id, 'READER']]);
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: tgt, userId: p.target.id } }, data: { deletedAt: gone } });
    await org([[p.support.id, 'OWNER'], [p.source.id, 'READER'], [p.target.id, 'READER']], { deleted: true });
    await expect(begin(person(p.support.id), p.source.id, p.target.id)).rejects.toMatchObject(forbidden);
    await expect(beginUserMergeConsent(db, p.source.id, p.target.id, p.support.id, transportRateIdentity({ userId: p.support.id, workerCredential: null })))
      .rejects.toMatchObject(consentRequired);
    expect(await db.userMergeConsent.count()).toBe(0);
  });

  it('org administration alone approves nothing: the support starter cannot approve for either account', async () => {
    const p = await people();
    await org([[p.support.id, 'ADMIN'], [p.source.id, 'READER'], [p.target.id, 'READER']]);
    const { proof } = await begin(person(p.support.id), p.source.id, p.target.id);
    await expect(approveUserMergeConsent(await freshLogin(proof, p.support.id), proof, p.source.id, p.target.id))
      .rejects.toMatchObject(consentRequired);
    const c = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(proof) } });
    expect([c.sourceLoginAt, c.targetLoginAt]).toEqual([null, null]);
  });
});

describe('#8145 execution: only whoever started a merge executes it, with no platform role', () => {
  it('the holder who started it executes after both approvals: the source is retired and the receipt names them', async () => {
    const p = await people();
    const { proof } = await begin(person(p.source.id), p.source.id, p.target.id);
    await approveBoth(proof, p.source.id, p.target.id);
    const survivor = await execute(person(p.source.id), p.source.id, p.target.id, proof);
    expect(survivor.id).toBe(p.target.id);
    expect((await db.user.findUniqueOrThrow({ where: { id: p.source.id } })).deletedAt).not.toBeNull();
    const merge = await db.userMerge.findUniqueOrThrow({ where: { consentHash: hash(proof) } });
    expect(merge.consentReceipt).toMatchObject({ requestedBy: p.source.id });
  });

  it('an org-support starter executes the merge it started', async () => {
    const p = await people();
    await org([[p.support.id, 'ADMIN'], [p.source.id, 'READER'], [p.target.id, 'READER']]);
    const { proof } = await begin(person(p.support.id), p.source.id, p.target.id);
    await approveBoth(proof, p.source.id, p.target.id);
    await expect(execute(person(p.support.id), 'hrn:user:s8145-source', 'hrn:user:s8145-target', proof))
      .resolves.toMatchObject({ id: p.target.id });
    expect(await db.userMerge.count()).toBe(1);
  });

  it('the library executes for a starter who holds no platform role', async () => {
    const p = await people();
    const { proof } = await begin(person(p.target.id), p.source.id, p.target.id);
    await approveBoth(proof, p.source.id, p.target.id);
    await expect(mergeUsers(db, { sourceUserId: p.source.id, targetUserId: p.target.id, actorUserId: p.target.id, consentProof: proof }))
      .resolves.toMatchObject({ id: p.target.id });
  });

  it('execution by someone who did not start it is refused and nothing moves: the other holder, org support, a platform admin', async () => {
    const p = await people();
    await org([[p.support.id, 'OWNER'], [p.source.id, 'READER'], [p.target.id, 'READER']]);
    const { proof } = await begin(person(p.source.id), p.source.id, p.target.id);
    await approveBoth(proof, p.source.id, p.target.id);
    for (const ctx of [person(p.target.id), person(p.support.id), person(p.outsider.id), person(p.admin.id, { roles: ['ADMIN'] })])
      await expect(execute(ctx, p.source.id, p.target.id, proof)).rejects.toMatchObject(consentRequired);
    for (const actor of [p.target.id, p.support.id])
      await expect(mergeUsers(db, { sourceUserId: p.source.id, targetUserId: p.target.id, actorUserId: actor, consentProof: proof }))
        .rejects.toMatchObject(consentRequired);
    await nothingMoved(p.source.id, proof);
  });

  it('a caller whose proof is not theirs learns nothing about the refs: a missing account answers as an existing one does', async () => {
    const p = await people();
    const { proof } = await begin(person(p.source.id), p.source.id, p.target.id);
    await approveBoth(proof, p.source.id, p.target.id);
    for (const [s, t] of [[p.source.id, p.target.id], [p.source.id, 'hrn:user:no-such-person'], ['not a ref', p.target.id]])
      await expect(execute(person(p.outsider.id), s, t, proof)).rejects.toMatchObject(consentRequired);
    await expect(execute(person(p.outsider.id), p.source.id, 'hrn:user:no-such-person', 'f'.repeat(64))).rejects.toMatchObject(consentRequired);
    await nothingMoved(p.source.id, proof);
  });

  it('the starter naming a ref that is not the consent\'s pair is refused MERGE_CONSENT_REQUIRED, never a ref error', async () => {
    const p = await people();
    const { proof } = await begin(person(p.source.id), p.source.id, p.target.id);
    await approveBoth(proof, p.source.id, p.target.id);
    for (const [s, t] of [[p.source.id, 'hrn:user:no-such-person'], [p.target.id, p.source.id], [p.source.id, p.outsider.id]])
      await expect(execute(person(p.source.id), s, t, proof)).rejects.toMatchObject(consentRequired);
    await nothingMoved(p.source.id, proof);
  });

  it('the starter naming another source is refused before the merge reads that account (no passkey or alarm refusal)', async () => {
    const p = await people();
    const { proof } = await begin(person(p.source.id), p.source.id, p.target.id);
    await approveBoth(proof, p.source.id, p.target.id);
    await insertSoftPasskey(db, p.outsider.id, softPasskey());
    await expect(execute(person(p.source.id), p.outsider.id, p.target.id, proof)).rejects.toMatchObject(consentRequired);
    await nothingMoved(p.source.id, proof);
  });

  it('an org-support starter who lost the role before executing is refused FORBIDDEN and nothing moves', async () => {
    const p = await people();
    const o = await org([[p.support.id, 'ADMIN'], [p.source.id, 'READER'], [p.target.id, 'READER']]);
    const { proof } = await begin(person(p.support.id), p.source.id, p.target.id);
    await approveBoth(proof, p.source.id, p.target.id);
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: o, userId: p.support.id } }, data: { role: 'CONTRIBUTOR' } });
    await expect(execute(person(p.support.id), p.source.id, p.target.id, proof)).rejects.toMatchObject(forbidden);
    await nothingMoved(p.source.id, proof);
  });

  it('an org-support starter is refused once either account has left the org', async () => {
    const p = await people();
    const o = await org([[p.support.id, 'ADMIN'], [p.source.id, 'READER'], [p.target.id, 'READER']]);
    const { proof } = await begin(person(p.support.id), p.source.id, p.target.id);
    await approveBoth(proof, p.source.id, p.target.id);
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: o, userId: p.target.id } }, data: { deletedAt: new Date() } });
    await expect(mergeUsers(db, { sourceUserId: p.source.id, targetUserId: p.target.id, actorUserId: p.support.id, consentProof: proof }))
      .rejects.toMatchObject(forbidden);
    await nothingMoved(p.source.id, proof);
  });

  it.each([
    ['a user API key', { apiKeyId: 'holder-key' }],
    ['an App key', { appId: 'app', appKeyId: 'app-key' }],
    ['a session-bound credential', { sessionId: 'worker-session' }],
    ['an impersonation', { impersonation: { adminUserId: 'admin', sessionId: 'imp' } }],
    ['a refused session binding', { sessionBindingRefused: true }],
    ['a run principal', { clientId: 'run:s8145-run' }],
    ['a worker credential', { workerCredential: { id: 'cred', sessionId: 'sess', workerId: 'worker' } }],
    ['no user', { userId: undefined }],
  ] as const)('the starter through %s is refused FORBIDDEN and nothing moves', async (_label, extra) => {
    const p = await people();
    const { proof } = await begin(person(p.source.id), p.source.id, p.target.id);
    await approveBoth(proof, p.source.id, p.target.id);
    await expect(execute(person(p.source.id, extra as Partial<AuthRequest>), p.source.id, p.target.id, proof)).rejects.toMatchObject(forbidden);
    await nothingMoved(p.source.id, proof);
  });
});

describe('#8393 execution refusals: a starter who lost standing or an account, a spent or expired proof, a race', () => {
  // Unlike `nothingMoved`, this does not assert the proof is still unspent: it serves the cases where the proof is already spent
  // or expired (or the merge committed), and only checks that both accounts are live and no merge row exists.
  const refusedAndUntouched = async (sourceId: string, targetId: string) => {
    expect((await db.user.findUniqueOrThrow({ where: { id: sourceId } })).deletedAt).toBeNull();
    expect((await db.user.findUniqueOrThrow({ where: { id: targetId } })).deletedAt).toBeNull();
    expect(await db.userMerge.count()).toBe(0);
  };

  it('a platform-admin starter who loses the role between begin and execute is refused FORBIDDEN and nothing moves', async () => {
    const p = await people();
    const admin = person(p.admin.id, { roles: ['ADMIN'] });
    const { proof } = await begin(admin, p.source.id, p.target.id);
    await approveBoth(proof, p.source.id, p.target.id);
    await db.user.update({ where: { id: p.admin.id }, data: { roles: ['READER'] } });
    // The credential in hand still says ADMIN: the standing is judged on the account row, under the locks.
    await expect(execute(admin, p.source.id, p.target.id, proof)).rejects.toMatchObject(forbidden);
    await nothingMoved(p.source.id, proof);
  });

  it('a starter whose own account is deleted between begin and execute is refused and nothing moves', async () => {
    const p = await people();
    const { proof } = await begin(person(p.admin.id, { roles: ['ADMIN'] }), p.source.id, p.target.id);
    await approveBoth(proof, p.source.id, p.target.id);
    await db.user.update({ where: { id: p.admin.id }, data: { deletedAt: new Date() } });
    await expect(mergeUsers(db, { sourceUserId: p.source.id, targetUserId: p.target.id, actorUserId: p.admin.id, consentProof: proof }))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    await expect(execute(person(p.admin.id, { roles: ['ADMIN'] }), p.source.id, p.target.id, proof)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    await nothingMoved(p.source.id, proof);
  });

  it('replaying the proof of a merge that committed answers MERGE_CONSENT_REQUIRED', async () => {
    const p = await people();
    const { proof } = await begin(person(p.source.id), p.source.id, p.target.id);
    await approveBoth(proof, p.source.id, p.target.id);
    await execute(person(p.source.id), p.source.id, p.target.id, proof);
    await expect(execute(person(p.source.id), p.source.id, p.target.id, proof)).rejects.toMatchObject(consentRequired);
    expect(await db.userMerge.count()).toBe(1);
  });

  it('a proof already spent answers MERGE_CONSENT_REQUIRED while both accounts are still live', async () => {
    const p = await people();
    const { proof } = await begin(person(p.source.id), p.source.id, p.target.id);
    await approveBoth(proof, p.source.id, p.target.id);
    await db.userMergeConsent.update({ where: { proofHash: hash(proof) }, data: { consumedAt: new Date() } });
    await expect(execute(person(p.source.id), p.source.id, p.target.id, proof)).rejects.toMatchObject(consentRequired);
    await expect(mergeUsers(db, { sourceUserId: p.source.id, targetUserId: p.target.id, actorUserId: p.source.id, consentProof: proof }))
      .rejects.toMatchObject(consentRequired);
    await refusedAndUntouched(p.source.id, p.target.id);
  });

  it('an expired proof answers MERGE_CONSENT_REQUIRED and nothing moves', async () => {
    const p = await people();
    const { proof } = await begin(person(p.source.id), p.source.id, p.target.id);
    await approveBoth(proof, p.source.id, p.target.id);
    await db.userMergeConsent.update({ where: { proofHash: hash(proof) }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(execute(person(p.source.id), p.source.id, p.target.id, proof)).rejects.toMatchObject(consentRequired);
    await expect(mergeUsers(db, { sourceUserId: p.source.id, targetUserId: p.target.id, actorUserId: p.source.id, consentProof: proof }))
      .rejects.toMatchObject(consentRequired);
    await nothingMoved(p.source.id, proof);
  });

  it('two executions of one proof at once: exactly one merge commits, the other answers MERGE_ALREADY_APPLIED or MERGE_CONSENT_REQUIRED', async () => {
    for (let round = 0; round < 3; round++) {
      await cleanDb(db);
      const p = await people();
      const { proof } = await begin(person(p.source.id), p.source.id, p.target.id);
      await approveBoth(proof, p.source.id, p.target.id);
      const results = await Promise.allSettled([1, 2].map(() => execute(person(p.source.id), p.source.id, p.target.id, proof)));
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      const loser = (results.find(r => r.status === 'rejected') as PromiseRejectedResult).reason;
      expect(loser).toMatchObject({ extensions: { code: expect.stringMatching(/^MERGE_(ALREADY_APPLIED|CONSENT_REQUIRED)$/) } });
      expect(await db.userMerge.count()).toBe(1);
      expect((await db.user.findUniqueOrThrow({ where: { id: p.source.id } })).deletedAt).not.toBeNull();
    }
  });

  it('a begin on the pair racing its execution leaves one merge and no half-merged account; one after it is refused', async () => {
    // cleanDb also clears the rate-limit buckets, so no round starts charged: the only refusals a racing begin can meet are
    // the merge's own (a deleted source answers MERGE_CONSENT_REQUIRED or FORBIDDEN), never the #8292 rate limit.
    for (let round = 0; round < 3; round++) {
      await cleanDb(db);
      const p = await people();
      const { proof } = await begin(person(p.source.id), p.source.id, p.target.id);
      await approveBoth(proof, p.source.id, p.target.id);
      const [executed, began] = await Promise.allSettled([
        execute(person(p.source.id), p.source.id, p.target.id, proof),
        begin(person(p.source.id), p.source.id, p.target.id),
      ]);
      expect(executed.status).toBe('fulfilled');
      expect(await db.userMerge.count()).toBe(1);
      expect((await db.user.findUniqueOrThrow({ where: { id: p.source.id } })).deletedAt).not.toBeNull();
      // The racing begin either won the race and wrote one more request that no approval ever reached, or was refused by the
      // merge's own refusal and wrote none.
      if (began.status === 'rejected') expect(['FORBIDDEN', 'MERGE_CONSENT_REQUIRED']).toContain(began.reason?.extensions?.code);
      const extra = await db.userMergeConsent.findMany({ where: { proofHash: { not: hash(proof) } } });
      expect(extra).toHaveLength(began.status === 'fulfilled' ? 1 : 0);
      for (const c of extra) expect([c.sourceLoginAt, c.targetLoginAt, c.consumedAt]).toEqual([null, null, null]);
      // Once the merge has committed, a begin naming the merged-away source is refused and writes nothing.
      const before = await db.userMergeConsent.count();
      await expect(begin(person(p.target.id), p.source.id, p.target.id)).rejects.toMatchObject({ extensions: { code: expect.stringMatching(/^(FORBIDDEN|MERGE_CONSENT_REQUIRED)$/) } });
      expect(await db.userMergeConsent.count()).toBe(before);
    }
  });
});
