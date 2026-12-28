import { beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { orgMutations } from './resolvers.mutation.org.js';
import { orgQueries } from './resolvers.query.org.js';
import { transportRateIdentity } from '../../../lib/rateLimit/identity.js';
import { beginUserMergeConsent } from '../../../lib/userMergeConsent.js';
import { mergeUsers } from '../../../controller/operations/mergeUsers.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import type { IdentityProvider } from '../../../../../generated/prisma/index.js';

// amalit-server#9068 (hrn:node:hadronmemory.com:specs:cor:api:010:02, S8 and S9; cor:aut:030:01 "Strong sign-ins"):
// each account of a merge, source and target, that has a strong sign-in approves with a strong one; an account with
// none approves with an emailed link or any provider sign-in on it. Judged when the account approves, and again when
// the merge runs, under its locks, against the account as it is then. One typed code; fixed text naming no provider
// and no account. Until S1's how-added record exists, the strong sign-in is the one `identity_provider` names, if it is
// still connected.

beforeEach(() => cleanDb(db));

const STRONG = 'MERGE_STRONG_SIGN_IN_REQUIRED';
const refused = { extensions: { code: STRONG } };
const hash = (proof: string) => createHash('sha256').update(proof).digest('hex');
type Method = 'email' | 'google' | 'apple' | 'github';
type Sign = { identityProvider?: IdentityProvider | null; googleId?: string | null; appleId?: string | null; githubId?: number | null; githubUsername?: string | null };

/** An email-made account (no strong sign-in). */
const EMAIL_MADE: Sign = { identityProvider: 'EMAIL' };
/** A Google-made account: Google is its strong sign-in. */
const GOOGLE_MADE = (tag: string): Sign => ({ identityProvider: 'GOOGLE', googleId: `g-${tag}` });

let n = 0;
async function pair(source: Sign, target: Sign) {
  n += 1;
  const admin = await db.user.create({ data: { handle: `m9068-admin-${n}`, roles: ['ADMIN'] } });
  const s = await db.user.create({ data: { handle: `m9068-src-${n}`, ...source } });
  const t = await db.user.create({ data: { handle: `m9068-tgt-${n}`, ...target } });
  const { proof } = await beginUserMergeConsent(db, s.id, t.id, admin.id, transportRateIdentity({ workerCredential: null, userId: admin.id }));
  const row = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(proof) } });
  const ctxOf = (userId: string, method: Method): AuthRequest =>
    ({ workerCredential: null, db, userId, roles: ['READER'], login: { at: row.createdAt.getTime() + 1, method } });
  const approve = (side: 'source' | 'target', method: Method) =>
    orgMutations.approveMergeUsersConsent({}, { proof, source: s.id, target: t.id }, ctxOf(side === 'source' ? s.id : t.id, method));
  const consent = () => db.userMergeConsent.findUniqueOrThrow({ where: { id: row.id } });
  const execute = () => mergeUsers(db, { sourceUserId: s.id, targetUserId: t.id, actorUserId: admin.id, consentProof: proof });
  const preview = () => (orgQueries as any).mergeUsersPreview({}, { input: { source: s.id, target: t.id, consentProof: proof } },
    { workerCredential: null, db, userId: admin.id, roles: ['ADMIN'] } as AuthRequest);
  /** Nothing moved: the proof is unspent, the source is live and keeps its handle, no merge record. */
  const nothingMoved = async () => {
    expect((await consent()).consumedAt).toBeNull();
    expect(await db.user.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ deletedAt: null, handle: s.handle });
    expect(await db.userMerge.count({ where: { sourceUserId: s.id } })).toBe(0);
  };
  const merged = async () => expect(await db.userMerge.count({ where: { sourceUserId: s.id, targetUserId: t.id } })).toBe(1);
  return { s, t, approve, consent, execute, preview, nothingMoved, merged };
}

describe('#9068 approving a merge: an account with a strong sign-in approves with a strong one', () => {
  it('neither has a strong sign-in: both approve by emailed link and the merge runs (control)', async () => {
    const p = await pair(EMAIL_MADE, EMAIL_MADE);
    await p.approve('source', 'email');
    await p.approve('target', 'email');
    await p.execute();
    await p.merged();
  });

  for (const side of ['target', 'source'] as const) {
    const other = side === 'target' ? 'source' : 'target';
    const signs = (strong: Sign, weak: Sign): [Sign, Sign] => side === 'target' ? [weak, strong] : [strong, weak];

    it(`only the ${side} has one: its emailed-link approval is refused, nothing is recorded (S${side === 'target' ? 8 : 9})`, async () => {
      const p = await pair(...signs(GOOGLE_MADE(`only-${side}`), EMAIL_MADE));
      await expect(p.approve(side, 'email')).rejects.toMatchObject(refused);
      const c = await p.consent();
      expect(side === 'target' ? [c.targetLoginAt, c.targetLoginMethod] : [c.sourceLoginAt, c.sourceLoginMethod]).toEqual([null, null]);
    });

    it(`only the ${side} has one: it approves with it, the ${other} by emailed link, and the merge runs (control)`, async () => {
      const p = await pair(...signs(GOOGLE_MADE(`ctl-${side}`), EMAIL_MADE));
      await p.approve(side, 'google');
      await p.approve(other, 'email');
      await p.execute();
      await p.merged();
    });

    it(`the ${side} has one and a provider sign-in that is not strong: approving with the weak one is refused`, async () => {
      // Google made the account; Apple was added later (pre-record: not the creating one, so not strong).
      const p = await pair(...signs({ ...GOOGLE_MADE(`weak-${side}`), appleId: `a-weak-${side}` }, EMAIL_MADE));
      await expect(p.approve(side, 'apple')).rejects.toMatchObject(refused);
    });

    it(`the ${side} gains a strong sign-in between approving and the merge: refused when it runs, nothing moves`, async () => {
      // Google made the account but was disconnected: no strong sign-in, so the emailed link approves.
      const p = await pair(...signs({ identityProvider: 'GOOGLE', googleId: null }, EMAIL_MADE));
      await p.approve(side, 'email');
      await p.approve(other, 'email');
      await db.user.update({ where: { id: side === 'target' ? p.t.id : p.s.id }, data: { googleId: `g-regained-${side}` } });
      await expect(p.execute()).rejects.toMatchObject(refused);
      await p.nothingMoved();
    });

    it(`refused when the merge runs, the ${side} approves again with its strong sign-in and the same proof merges (BLIND F1)`, async () => {
      const p = await pair(...signs({ identityProvider: 'GOOGLE', googleId: null }, EMAIL_MADE));
      await p.approve(side, 'email');
      await p.approve(other, 'email');
      await db.user.update({ where: { id: side === 'target' ? p.t.id : p.s.id }, data: { googleId: `g-reapprove-${side}` } });
      await expect(p.execute()).rejects.toMatchObject(refused);
      // A sealed approval that is still enough is not replaced, and a weak one never replaces a sealed approval.
      await p.approve(other, 'google').catch(() => undefined);
      expect((await p.consent())[side === 'target' ? 'sourceLoginMethod' : 'targetLoginMethod']).toBe('email');
      await expect(p.approve(side, 'email')).rejects.toMatchObject(refused);
      await p.approve(side, 'google');
      expect((await p.consent())[side === 'target' ? 'targetLoginMethod' : 'sourceLoginMethod']).toBe('google');
      await p.execute();
      await p.merged();
    });

    it(`the ${side}'s approving strong sign-in is gone by the time the merge runs: refused, nothing moves`, async () => {
      const p = await pair(...signs({ ...GOOGLE_MADE(`gone-${side}`), appleId: `a-gone-${side}` }, EMAIL_MADE));
      await p.approve(side, 'google');
      await p.approve(other, 'email');
      await db.user.update({ where: { id: side === 'target' ? p.t.id : p.s.id }, data: { googleId: null } });
      await expect(p.execute()).rejects.toMatchObject(refused);
      await p.nothingMoved();
    });
  }

  it('both have one: each emailed-link approval is refused; both approving with their strong sign-in merges', async () => {
    const p = await pair(GOOGLE_MADE('both-s'), { identityProvider: 'APPLE', appleId: 'a-both-t' });
    await expect(p.approve('source', 'email')).rejects.toMatchObject(refused);
    await expect(p.approve('target', 'email')).rejects.toMatchObject(refused);
    await expect(p.approve('target', 'google')).rejects.toMatchObject(refused); // not a sign-in the target has
    await p.approve('source', 'google');
    await p.approve('target', 'apple');
    await p.execute();
    await p.merged();
  });

  it('a GitHub-made account whose GitHub sign-in is held by username only has it as its strong sign-in (SECURITY P3-1)', async () => {
    const p = await pair({ identityProvider: 'GITHUB', githubId: null, githubUsername: 'octo-9068-username' }, EMAIL_MADE);
    await expect(p.approve('source', 'email')).rejects.toMatchObject(refused);
    await p.approve('source', 'github');
    await p.approve('target', 'email');
    await p.execute();
    await p.merged();
  });

  it('an account with provider sign-ins but none strong approves by emailed link or by any provider on it', async () => {
    // Email-made, with Google and Apple added later: neither is strong (pre-record, only the creating one is).
    const p = await pair({ identityProvider: 'EMAIL', googleId: 'g-nostrong-s' }, { identityProvider: null, appleId: 'a-nostrong-t' });
    await p.approve('source', 'google');
    await p.approve('target', 'email');
    await p.execute();
    await p.merged();
  });

  for (const ip of ['EMAIL', 'APP', null] as const) {
    it(`identity_provider ${ip ?? 'empty'}: no sign-in is strong, so an emailed link approves`, async () => {
      const p = await pair({ identityProvider: ip, googleId: `g-ip-${ip}`, appleId: `a-ip-${ip}` }, EMAIL_MADE);
      await p.approve('source', 'email');
      await p.approve('target', 'email');
      await p.execute();
      await p.merged();
    });
  }

  it('the refusal is one fixed text that names no provider and no account, the same for either side', async () => {
    const p = await pair(GOOGLE_MADE('text-s'), { identityProvider: 'GITHUB', githubId: 906_801 });
    const messages: string[] = [];
    for (const side of ['source', 'target'] as const) {
      try { await p.approve(side, 'email'); } catch (e) { messages.push((e as Error).message); }
    }
    expect(messages).toHaveLength(2);
    expect(messages[0]).toBe(messages[1]);
    for (const word of ['Google', 'Apple', 'GitHub', 'google', 'apple', 'github', p.s.handle, p.t.handle, 'source', 'target'])
      expect(messages[0]).not.toContain(word);
    expect(messages[0]).toMatch(/support/i);
  });

  it('the preview shows the refusal before the merge runs, and nothing is spent', async () => {
    const p = await pair({ identityProvider: 'GOOGLE', googleId: null }, EMAIL_MADE);
    await p.approve('source', 'email');
    await p.approve('target', 'email');
    expect((await p.preview()).blockers).not.toContainEqual(expect.objectContaining({ code: STRONG }));
    await db.user.update({ where: { id: p.s.id }, data: { googleId: 'g-preview' } });
    expect((await p.preview()).blockers).toContainEqual({ code: STRONG, count: 1 });
    await p.nothingMoved();
  });
});
