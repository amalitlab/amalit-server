import { beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { orgMutations } from './resolvers.mutation.org.js';
import { transportRateIdentity } from '../../../lib/rateLimit/identity.js';
import { assertRateReadiness } from '../../../lib/rateLimit/index.js';
import {
  approveUserMergeConsent, beginUserMergeConsent, MERGE_CONSENT_LIVE_CAP,
} from '../../../lib/userMergeConsent.js';
import { mergeUsers } from '../../../controller/operations/mergeUsers.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import { UserNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { RATE_WINDOW_TEST_TIMEOUT_MS, withinOneRateWindow } from '../../../../../shared/test/rateWindow.js';

// amalit-server#8145, the account-holder half (cor:api:010:02 'Who May Call It', Holger's ruling relayed at #8945,
// option A): either account's holder starts an ordered-pair merge consent with no platform role. Every refusal stays:
// an unrelated caller is concealed with the one FORBIDDEN; the forbidden credential classes still refuse; both accounts
// approve with a fresh login; the 15-minute single-use proof stays bound to its requester. Org support (QYH A) and
// execution by whoever started it (QYI A) are pinned in resolvers.mergeSupport8145.test.ts.

beforeEach(() => cleanDb(db));

const hash = (proof: string) => createHash('sha256').update(proof).digest('hex');
const forbidden = { extensions: { code: 'FORBIDDEN' } };
const consentRequired = { extensions: { code: 'MERGE_CONSENT_REQUIRED' } };

async function people() {
  const source = await db.user.create({ data: { handle: 'm8145-source' } });
  const target = await db.user.create({ data: { handle: 'm8145-target' } });
  const outsider = await db.user.create({ data: { handle: 'm8145-outsider' } });
  const admin = await db.user.create({ data: { handle: 'm8145-admin', roles: ['ADMIN'] } });
  return { source, target, outsider, admin };
}

/** An ordinary person's unbound sign-in JWT context: no platform role. */
const person = (userId: string, extra: Partial<AuthRequest> = {}): AuthRequest =>
  ({ workerCredential: null, db, userId, roles: ['READER'], signInCredential: true, ...extra });
const begin = (ctx: AuthRequest, source: string, target: string) =>
  orgMutations.beginMergeUsersConsent({}, { source, target }, ctx);
const freshLogin = async (proof: string, userId: string, at?: number): Promise<AuthRequest> => {
  const c = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(proof) } });
  return person(userId, { login: { at: at ?? c.createdAt.getTime(), method: 'email' } });
};

describe('#8145 either account holder starts a merge without a platform role', () => {
  it('the source account holder starts the ordered-pair consent, bound to them and approved by no one yet', async () => {
    const p = await people();
    const r = await begin(person(p.source.id), p.source.id, p.target.id);
    expect(r).toMatchObject({ proof: expect.any(String), expiresAt: expect.any(Date) });
    const c = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(r.proof) } });
    expect(c).toMatchObject({ sourceUserId: p.source.id, targetUserId: p.target.id, requestedBy: p.source.id,
      scope: 'FULL_CONSOLIDATION', consumedAt: null, sourceLoginAt: null, targetLoginAt: null });
    expect(c.expiresAt.getTime() - c.createdAt.getTime()).toBe(15 * 60 * 1000);
  });

  it('the target account holder starts it too, naming the accounts by hrn:user handle', async () => {
    const p = await people();
    const r = await begin(person(p.target.id), 'hrn:user:m8145-source', 'hrn:user:m8145-target');
    const c = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(r.proof) } });
    expect(c).toMatchObject({ sourceUserId: p.source.id, targetUserId: p.target.id, requestedBy: p.target.id });
  });

  it('a holder-started proof is approved by both accounts with a fresh login, each in turn', async () => {
    const p = await people();
    const { proof } = await begin(person(p.source.id), p.source.id, p.target.id);
    await expect(approveUserMergeConsent(await freshLogin(proof, p.source.id), proof, p.source.id, p.target.id)).resolves.toBe(true);
    await expect(approveUserMergeConsent(await freshLogin(proof, p.target.id), proof, p.source.id, p.target.id)).resolves.toBe(true);
    const c = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(proof) } });
    expect(c.sourceLoginAt).not.toBeNull();
    expect(c.targetLoginAt).not.toBeNull();
  });

  it('the library admits a holder as requester under its locks', async () => {
    const p = await people();
    await expect(beginUserMergeConsent(db, p.source.id, p.target.id, p.target.id, transportRateIdentity({ workerCredential: null, userId: p.target.id })))
      .resolves.toMatchObject({ proof: expect.any(String) });
  });
});

describe('#8145 every refusal stays', () => {
  it('an unrelated caller is refused with the one FORBIDDEN, whether the accounts exist, are deleted or are not named at all', async () => {
    const p = await people();
    const gone = await db.user.create({ data: { handle: 'm8145-gone', deletedAt: new Date() } });
    const ctx = person(p.outsider.id);
    for (const [s, t] of [
      [p.source.id, p.target.id],
      [p.target.id, p.source.id],
      ['hrn:user:m8145-source', 'hrn:user:m8145-target'],
      [p.source.id, 'hrn:user:no-such-person'],
      ['hrn:user:no-such-person', 'hrn:user:no-such-other'],
      [gone.id, p.target.id],
      ['not a ref', p.target.id],
    ]) await expect(begin(ctx, s, t)).rejects.toMatchObject(forbidden);
    expect(await db.userMergeConsent.count()).toBe(0);
  });

  it('a holder naming an account that does not exist or is deleted is refused with the same FORBIDDEN', async () => {
    const p = await people();
    const gone = await db.user.create({ data: { handle: 'm8145-gone', deletedAt: new Date() } });
    for (const other of ['hrn:user:no-such-person', gone.id, 'not a ref'])
      await expect(begin(person(p.source.id), p.source.id, other)).rejects.toMatchObject(forbidden);
    expect(await db.userMergeConsent.count()).toBe(0);
  });

  it('a holder cannot merge an account into itself', async () => {
    const p = await people();
    await expect(begin(person(p.source.id), p.source.id, p.source.id)).rejects.toMatchObject(consentRequired);
    expect(await db.userMergeConsent.count()).toBe(0);
  });

  it.each([
    ['a user API key', { apiKeyId: 'holder-key' }],
    ['an OAuth client key', { apiKeyId: 'holder-oauth-key', oauthClientId: 'client', oauthScopes: ['read'] }],
    ['an App key', { appId: 'app', appKeyId: 'app-key' }],
    ['a session-bound credential', { sessionId: 'worker-session' }],
    ['an impersonation', { impersonation: { adminUserId: 'admin', sessionId: 'imp' } }],
    ['no user', { userId: undefined }],
  ] as const)('a holder through %s is refused FORBIDDEN and nothing is written', async (_label, extra) => {
    const p = await people();
    await expect(begin(person(p.source.id, extra as Partial<AuthRequest>), p.source.id, p.target.id)).rejects.toMatchObject(forbidden);
    expect(await db.userMergeConsent.count()).toBe(0);
  });

  it('the library refuses a requester who is neither a party nor a platform admin, a deleted platform admin and a deleted holder, under its locks', async () => {
    const p = await people();
    await expect(beginUserMergeConsent(db, p.source.id, p.target.id, p.outsider.id, transportRateIdentity({ workerCredential: null, userId: p.outsider.id })))
      .rejects.toMatchObject(consentRequired);
    await db.user.update({ where: { id: p.admin.id }, data: { deletedAt: new Date() } });
    await expect(beginUserMergeConsent(db, p.source.id, p.target.id, p.admin.id, transportRateIdentity({ workerCredential: null, userId: p.admin.id })))
      .rejects.toMatchObject(consentRequired);
    await db.user.update({ where: { id: p.source.id }, data: { deletedAt: new Date() } });
    await expect(beginUserMergeConsent(db, p.source.id, p.target.id, p.source.id, transportRateIdentity({ workerCredential: null, userId: p.source.id })))
      .rejects.toMatchObject(consentRequired);
    expect(await db.userMergeConsent.count()).toBe(0);
  });

  it('a holder is held to the live-proof cap like any requester', async () => {
    const p = await people();
    for (let i = 0; i < MERGE_CONSENT_LIVE_CAP; i++) await begin(person(p.source.id), p.source.id, p.target.id);
    await expect(begin(person(p.source.id), p.source.id, p.target.id))
      .rejects.toMatchObject({ extensions: { code: 'MERGE_CONSENT_LIMIT_REACHED' } });
    expect(await db.userMergeConsent.count()).toBe(MERGE_CONSENT_LIVE_CAP);
  });

  it('a holder-started proof refuses a stale login, an outsider, a swapped pair and an expired proof as approvals', async () => {
    const p = await people();
    const { proof } = await begin(person(p.source.id), p.source.id, p.target.id);
    const c = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(proof) } });
    await expect(approveUserMergeConsent(await freshLogin(proof, p.target.id, c.createdAt.getTime() - 1), proof, p.source.id, p.target.id))
      .rejects.toMatchObject(consentRequired);
    await expect(approveUserMergeConsent(await freshLogin(proof, p.outsider.id), proof, p.source.id, p.target.id))
      .rejects.toMatchObject(consentRequired);
    await expect(approveUserMergeConsent(await freshLogin(proof, p.target.id), proof, p.target.id, p.source.id))
      .rejects.toMatchObject(consentRequired);
    await db.userMergeConsent.update({ where: { id: c.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(approveUserMergeConsent(await freshLogin(proof, p.target.id), proof, p.source.id, p.target.id))
      .rejects.toMatchObject(consentRequired);
    const after = await db.userMergeConsent.findUniqueOrThrow({ where: { id: c.id } });
    expect([after.sourceLoginAt, after.targetLoginAt]).toEqual([null, null]);
  });
});

describe('#8145 execution (QYI A): whoever started it executes it, and no one else', () => {
  async function approvedByBoth() {
    const p = await people();
    const { proof } = await begin(person(p.source.id), p.source.id, p.target.id);
    await approveUserMergeConsent(await freshLogin(proof, p.source.id), proof, p.source.id, p.target.id);
    await approveUserMergeConsent(await freshLogin(proof, p.target.id), proof, p.source.id, p.target.id);
    return { ...p, proof };
  }

  it('the holder who started it executes without a platform role', async () => {
    const p = await approvedByBoth();
    await expect(orgMutations.mergeUsers({}, { input: { source: p.source.id, target: p.target.id, consentProof: p.proof } }, person(p.source.id)))
      .resolves.toMatchObject({ id: p.target.id });
    expect((await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(p.proof) } })).consumedAt).not.toBeNull();
    expect(await db.userMerge.count()).toBe(1);
  });

  it('a platform admin cannot spend a proof a holder started: the proof stays bound to its requester', async () => {
    const p = await approvedByBoth();
    await expect(mergeUsers(db, { sourceUserId: p.source.id, targetUserId: p.target.id, actorUserId: p.admin.id, consentProof: p.proof }))
      .rejects.toMatchObject(consentRequired);
    expect((await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(p.proof) } })).consumedAt).toBeNull();
    expect((await db.user.findUniqueOrThrow({ where: { id: p.source.id } })).deletedAt).toBeNull();
    expect(await db.userMerge.count()).toBe(0);
  });
});

// #8292 BLIND P2 (Axel): a caller who is no platform admin may name itself and any ref, so FORBIDDEN against a proof
// would tell whether that ref names an account. Every such attempt is charged to CREDENTIALS before a ref is resolved,
// so a probe for a missing account costs what a hit costs, and an exhausted budget answers RATE_LIMITED for both.
describe('#8292 a begin by a caller who is no platform admin is charged before any ref resolves', () => {
  beforeEach(() => assertRateReadiness(db));
  const credentialCharges = async () => {
    const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: 'CREDENTIALS', dimension: 'principal' }, select: { used: true } });
    return rows.reduce((m, r) => (r.used > m ? r.used : m), 0n);
  };
  const IP = '203.0.113.81';
  const holder = (userId: string) => person(userId, { limiterIdentity: transportRateIdentity({ workerCredential: null, userId }, IP) });

  it('a holder probing a ref that names no account is charged as a hit is', async () => {
    const p = await people();
    await withinOneRateWindow(db, 'CREDENTIALS');
    await expect(begin(holder(p.source.id), p.source.id, 'hrn:user:no-such-person')).rejects.toMatchObject(forbidden);
    expect(await credentialCharges()).toBe(1n);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('an unrelated caller is charged too, before the refusal', async () => {
    const p = await people();
    await withinOneRateWindow(db, 'CREDENTIALS');
    await expect(begin(holder(p.outsider.id), p.source.id, p.target.id)).rejects.toMatchObject(forbidden);
    await expect(begin(holder(p.outsider.id), 'hrn:user:no-such-person', p.target.id)).rejects.toMatchObject(forbidden);
    expect(await credentialCharges()).toBe(2n);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a holder whose begin succeeds is charged once, not twice', async () => {
    const p = await people();
    await withinOneRateWindow(db, 'CREDENTIALS');
    await begin(holder(p.source.id), p.source.id, p.target.id);
    expect(await credentialCharges()).toBe(1n);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('enforcing: once the budget is spent on misses, a ref that names an account answers RATE_LIMITED, not a proof', async () => {
    const p = await people();
    await db.rateLimitPolicy.update({ where: { fieldClass: 'CREDENTIALS' }, data: { principalLimit: 2, keyLimit: 100, ipLimit: 100, enforcementMode: 'ENFORCING' } });
    await withinOneRateWindow(db, 'CREDENTIALS');
    for (const miss of ['hrn:user:no-such-person', 'hrn:user:no-such-other'])
      await expect(begin(holder(p.source.id), p.source.id, miss)).rejects.toMatchObject(forbidden);
    await expect(begin(holder(p.source.id), p.source.id, p.target.id)).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED' } });
    await expect(begin(holder(p.source.id), p.source.id, 'hrn:user:no-such-third')).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED' } });
    expect(await db.userMergeConsent.count()).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

// #8292 BLIND P3 (Axel): the platform admin's path, whose begin keeps its own ref errors and its single charge.
describe('#8292 a platform admin begin path', () => {
  it('a platform admin naming a missing account gets the ref error, and nothing is written', async () => {
    const p = await people();
    await expect(begin(person(p.admin.id, { roles: ['ADMIN'] }), p.source.id, 'hrn:user:no-such-person')).rejects.toBeInstanceOf(UserNotFoundError);
    expect(await db.userMergeConsent.count()).toBe(0);
  });

  it('a platform admin who is no party starts a consent bound to itself', async () => {
    const p = await people();
    const r = await begin(person(p.admin.id, { roles: ['ADMIN'] }), p.source.id, p.target.id);
    const c = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(r.proof) } });
    expect(c).toMatchObject({ sourceUserId: p.source.id, targetUserId: p.target.id, requestedBy: p.admin.id });
  });

  it('a platform admin is charged once per begin', async () => {
    const p = await people();
    await assertRateReadiness(db);
    await withinOneRateWindow(db, 'CREDENTIALS');
    await begin(person(p.admin.id, { roles: ['ADMIN'], limiterIdentity: transportRateIdentity({ workerCredential: null, userId: p.admin.id }, '203.0.113.82') }), p.source.id, p.target.id);
    const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: 'CREDENTIALS', dimension: 'principal' }, select: { used: true } });
    expect(rows.reduce((m, r) => (r.used > m ? r.used : m), 0n)).toBe(1n);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

// #8292 BLIND F5 (Axel): account merge is a person-only act (cor:api:010:02; personAsThemselves.ts), so its begin door is
// the merge gate `requireMergePerson` (since #8394): the shared person gate, plus the three credential shapes it admits. Open to every person now, it must refuse each non-person shape the
// gate names: a refused session binding (a worker whose session ended must not become its human driver, cor:agt:050:08),
// a run principal and a worker credential.
describe('#8292 only a person acting as themselves begins a merge consent', () => {
  it.each([
    ['a refused session binding', { sessionBindingRefused: true }],
    ['a run principal', { clientId: 'run:m8145-run' }],
    ['a worker credential', { workerCredential: { id: 'cred', sessionId: 'sess', workerId: 'worker' } }],
  ] as const)('a holder through %s is refused FORBIDDEN and nothing is written', async (_label, extra) => {
    const p = await people();
    await expect(begin(person(p.source.id, extra as Partial<AuthRequest>), p.source.id, p.target.id)).rejects.toMatchObject(forbidden);
    expect(await db.userMergeConsent.count()).toBe(0);
  });
});
