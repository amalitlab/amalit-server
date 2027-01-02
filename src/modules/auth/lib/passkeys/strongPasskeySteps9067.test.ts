/**
 * amalit-server#9067 (cor:aut:030:01 "strong sign-in"; QAJV = creating, QAJX = as-email): removing a passkey and ending a first
 * passkey's waiting period take a provider sign-in only when it is strong. Not strong: added only by an emailed link, a merge,
 * a matching email address, helped by one of those, or an older one that is not the provider the account was created with.
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { insertSoftPasskey, softPasskey } from '../../test/softPasskey.js';
import { createCeremony } from './ceremony.js';
import { confirmFreshSignIn, recordIdpSignIn, startEmailSignIn, type FreshSignInPurpose } from './freshSignIn.js';
import { bindRevokeByIdp } from './revoke.js';
import { endWindowEarly, previewWindowEnd } from './endWindow.js';
import { bindFirstRegistration } from './registration.js';
import { passkeyRpId } from '../signing/config.js';
import { isNotStrong, SIGN_IN_NOT_STRONG, SIGN_IN_NOT_STRONG_TEXT } from '../signIns/strong.js';

const h = (v: string) => createHash('sha256').update(v).digest('hex');
const C = 'ceremony-cookie-9067';
const S = 'sign-in-cookie-9067';
let ana: string;

type Via = 'signup' | 'provider_fresh_sign_in' | 'emailed_link' | 'merge' | 'email_match' | 'helped' | 'unknown';
type Prov = 'github' | 'google' | 'apple';

async function account(opts: { identityProvider: string | null; signIns: Array<[Prov, Via | null]> }) {
  const data: Record<string, unknown> = { handle: `s9067-${Math.random().toString(36).slice(2, 8)}`, roles: [], identityProvider: opts.identityProvider };
  let n = 0;
  for (const [p] of opts.signIns) {
    if (p === 'github') data.githubId = 9_100_000 + Math.floor(Math.random() * 1e6);
    if (p === 'google') data.googleId = `g9067-${Date.now()}-${n++}`;
    if (p === 'apple') data.appleId = `a9067-${Date.now()}-${n++}`;
  }
  const id = (await db.user.create({ data: data as never })).id;
  for (const [p, via] of opts.signIns) {
    if (via) await db.$executeRaw`INSERT INTO provider_sign_in_records (user_id, provider, added_via) VALUES (${id}, ${p}, ${via})`;
  }
  return id;
}

async function idp(userId: string, method: Prov, step: FreshSignInPurpose, cookie = S) {
  const { legId } = await recordIdpSignIn(db, { userId, method, browserNonceHash: h(cookie), requestedFor: step });
  expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: h(cookie), channel: 'idp' })).toBe(true);
}
async function email(userId: string, step: FreshSignInPurpose, cookie = S) {
  const { token } = await startEmailSignIn(db, { userId, browserNonceHash: h(cookie), requestedFor: step });
  expect(await confirmFreshSignIn(db, { legSecret: token, browserNonceHash: h(cookie), channel: 'email' })).toBe(true);
}
const ceremony = async () =>
  (await db.$transaction((tx) => createCeremony(tx, { purpose: 'REVOKE', browserNonceHash: h(C), ttlSeconds: 300, challengeIsId: true }))).id;
const revokeBind = async () => bindRevokeByIdp(db, { ceremonyId: await ceremony(), ceremonyNonceHash: h(C), signInBrowserHash: h(S) });
const unspent = async (userId: string) => (await db.freshSignIn.findFirstOrThrow({ where: { userId } })).consumedAt === null;

beforeEach(async () => { await cleanDb(db); });

const WEAK: Array<[string, string | null, Array<[Prov, Via | null]>, Prov]> = [
  ['Google made the account, was disconnected, and Google is added again by an emailed link only', 'GOOGLE', [['google', 'emailed_link']], 'google'],
  ['an email-made account adds Google by an emailed link', 'EMAIL', [['google', 'emailed_link']], 'google'],
  ['a provider added by a merge', 'GITHUB', [['google', 'merge']], 'google'],
  ['a provider added by a matching email address', null, [['google', 'email_match']], 'google'],
  ['a provider added with the help of a sign-in that is not strong', 'EMAIL', [['google', 'helped']], 'google'],
  ['an older account with an empty identityProvider and no record', null, [['google', null]], 'google'],
  ['an older account whose identityProvider is EMAIL, no record', 'EMAIL', [['google', null]], 'google'],
  ['an older account whose identityProvider is APP, no record', 'APP', [['google', null]], 'google'],
  ['an older sign-in that is not the provider the account was created with, no record', 'GITHUB', [['github', 'signup'], ['google', null]], 'google'],
];
const STRONG: Array<[string, string | null, Array<[Prov, Via | null]>, Prov]> = [
  ['the sign-in the account was created with', 'GOOGLE', [['google', 'signup']], 'google'],
  ['a sign-in added after a fresh strong sign-in', 'GITHUB', [['github', 'signup'], ['google', 'provider_fresh_sign_in']], 'google'],
  ['an older sign-in with no record that is the provider that made the account', 'GOOGLE', [['google', null]], 'google'],
];

describe('removing a passkey: a provider sign-in must be strong', () => {
  for (const [name, idpv, signIns, method] of WEAK) {
    it(`refuses ${name}, spends nothing`, async () => {
      ana = await account({ identityProvider: idpv, signIns });
      await insertSoftPasskey(db, ana, softPasskey(), { label: 'Laptop' });
      await idp(ana, method, 'revoke');
      const b = await revokeBind();
      expect(isNotStrong(b)).toBe(true);
      expect(await unspent(ana)).toBe(true);
      expect((await db.passkeyCeremony.findFirstOrThrow({})).userId).toBeNull();
    });
  }
  for (const [name, idpv, signIns, method] of STRONG) {
    it(`accepts ${name}`, async () => {
      ana = await account({ identityProvider: idpv, signIns });
      await insertSoftPasskey(db, ana, softPasskey(), { label: 'Laptop' });
      await idp(ana, method, 'revoke');
      const b = await revokeBind();
      expect(isNotStrong(b)).toBe(false);
      expect(b).toMatchObject({ userId: ana });
    });
  }

  it('an email-made account adds Google by an emailed link, then Apple with that Google: Apple is not strong', async () => {
    ana = await account({ identityProvider: 'EMAIL', signIns: [['google', 'emailed_link'], ['apple', 'helped']] });
    await insertSoftPasskey(db, ana, softPasskey(), { label: 'Laptop' });
    await idp(ana, 'apple', 'revoke');
    expect(isNotStrong(await revokeBind())).toBe(true);
  });

  it('a merge that filled an empty identityProvider does not make the account\'s own older sign-in strong', async () => {
    // The merge recorded the older sign-in as `merge` (S1); the filled value says nothing about this account.
    ana = await account({ identityProvider: 'GOOGLE', signIns: [['google', 'merge']] });
    await insertSoftPasskey(db, ana, softPasskey(), { label: 'Laptop' });
    await idp(ana, 'google', 'revoke');
    expect(isNotStrong(await revokeBind())).toBe(true);
  });

  describe('an older sign-in with no record, on an account that was a merge target (go-live line; BLIND F1)', () => {
    async function mergedInto(target: string, sourceIdp: 'GOOGLE' | 'GITHUB' | null) {
      const src = (await db.user.create({ data: { handle: `s9067-src-${Math.random().toString(36).slice(2, 8)}`, roles: [], identityProvider: sourceIdp } })).id;
      await db.userMerge.create({ data: { sourceUserId: src, targetUserId: target } });
    }
    for (const [name, sourceIdp, strong] of [
      ['a source with the same identityProvider', 'GOOGLE', false],
      ['a source that says nothing any more (erased)', null, false],
      ['a source with another identityProvider', 'GITHUB', true],
    ] as const) {
      it(`${name}: ${strong ? 'still strong' : 'not strong'}`, async () => {
        ana = await account({ identityProvider: 'GOOGLE', signIns: [['google', null]] });
        await insertSoftPasskey(db, ana, softPasskey(), { label: 'Laptop' });
        await mergedInto(ana, sourceIdp);
        await idp(ana, 'google', 'revoke');
        expect(isNotStrong(await revokeBind())).toBe(!strong);
      });
    }

    it('the same account cannot end a window with it either (end-window and its preview)', async () => {
      ana = await account({ identityProvider: 'GOOGLE', signIns: [['google', null]] });
      const id = await insertSoftPasskey(db, ana, softPasskey(), { firstWindow: true, registrationMethod: 'github' });
      await mergedInto(ana, 'GOOGLE');
      await idp(ana, 'google', 'end-window');
      expect(isNotStrong(await previewWindowEnd(db, { signInBrowserHash: h(S) }))).toBe(true);
      expect(isNotStrong(await endWindowEarly(db, { signInBrowserHash: h(S) }))).toBe(true);
      expect((await db.passkeyCredential.findUniqueOrThrow({ where: { id } })).windowOutcome).toBeNull();
    });

    it('a first passkey registered with it is recorded as an emailed link\'s', async () => {
      ana = await account({ identityProvider: 'GOOGLE', signIns: [['google', null]] });
      await mergedInto(ana, null);
      const cer = (await db.$transaction((tx) => createCeremony(tx, { purpose: 'REGISTER', browserNonceHash: h(C), ttlSeconds: 300, challengeIsId: true }))).id;
      await idp(ana, 'google', 'register');
      await bindFirstRegistration(db, { ceremonyId: cer, ceremonyNonceHash: h(C), signInBrowserHash: h(S), rpId: passkeyRpId() });
      expect((await db.passkeyCeremony.findUniqueOrThrow({ where: { id: cer } })).registrationMethod).toBe('email');
    });

    // #9165 (Riana, Eike): the record `unknown` reads as no record, and the filter drops only the unrecorded ones.
    for (const [name, sourceIdp, strong] of [
      ['a source with the same identityProvider', 'GOOGLE', false],
      ['a source with another identityProvider', 'GITHUB', true],
    ] as const) {
      it(`a sign-in whose record says unknown is read as unrecorded: ${name}: ${strong ? 'still strong' : 'not strong'}`, async () => {
        ana = await account({ identityProvider: 'GOOGLE', signIns: [['google', 'unknown']] });
        await insertSoftPasskey(db, ana, softPasskey(), { label: 'Laptop' });
        await mergedInto(ana, sourceIdp);
        await idp(ana, 'google', 'revoke');
        expect(isNotStrong(await revokeBind())).toBe(!strong);
      });
    }

    describe('one account with a sign-in strong only through identityProvider and one with a recorded strong sign-in, after a merge', () => {
      const mixed = async () => {
        // github: no record, the provider that made the account; google: added after a fresh strong sign-in (recorded).
        ana = await account({ identityProvider: 'GITHUB', signIns: [['github', null], ['google', 'provider_fresh_sign_in']] });
        await insertSoftPasskey(db, ana, softPasskey(), { label: 'Laptop' });
        await mergedInto(ana, 'GITHUB');
      };
      it('the one strong only through identityProvider goes', async () => {
        await mixed();
        await idp(ana, 'github', 'revoke');
        expect(isNotStrong(await revokeBind())).toBe(true);
      });
      it('the one with a recorded strong sign-in stays', async () => {
        await mixed();
        await idp(ana, 'google', 'revoke');
        expect(isNotStrong(await revokeBind())).toBe(false);
      });
    });

    it('a recorded signup sign-in stays strong after a merge', async () => {
      ana = await account({ identityProvider: 'GOOGLE', signIns: [['google', 'signup']] });
      await insertSoftPasskey(db, ana, softPasskey(), { label: 'Laptop' });
      await mergedInto(ana, 'GOOGLE');
      await idp(ana, 'google', 'revoke');
      expect(isNotStrong(await revokeBind())).toBe(false);
    });
  });

  it('an emailed link still never removes a passkey', async () => {
    ana = await account({ identityProvider: 'GOOGLE', signIns: [['google', 'signup']] });
    await insertSoftPasskey(db, ana, softPasskey(), { label: 'Laptop' });
    await email(ana, 'revoke');
    expect(await revokeBind()).toBeNull();
  });

  it('the refusal is one code with one fixed text that names no provider and no account', () => {
    expect(SIGN_IN_NOT_STRONG).toBe('SIGN_IN_NOT_STRONG');
    expect(SIGN_IN_NOT_STRONG_TEXT).not.toMatch(/google|github|apple|email|@/i);
  });
});

describe('ending a first passkey\'s waiting period: a provider sign-in must be strong', () => {
  async function withWindow(idpv: string | null, signIns: Array<[Prov, Via | null]>, registeredWith = 'github') {
    ana = await account({ identityProvider: idpv, signIns });
    return insertSoftPasskey(db, ana, softPasskey(), { firstWindow: true, registrationMethod: registeredWith });
  }
  const outcome = async (id: string) => (await db.passkeyCredential.findUniqueOrThrow({ where: { id } })).windowOutcome;

  it('a provider that is not strong does not end it: refused, the window stays, the sign-in is unspent', async () => {
    const id = await withWindow('EMAIL', [['google', 'emailed_link']]);
    await idp(ana, 'google', 'end-window');
    expect(isNotStrong(await previewWindowEnd(db, { signInBrowserHash: h(S) }))).toBe(true);
    expect(isNotStrong(await endWindowEarly(db, { signInBrowserHash: h(S) }))).toBe(true);
    expect(await outcome(id)).toBeNull();
    expect(await unspent(ana)).toBe(true);
  });

  it('a strong provider different from the registration ends it', async () => {
    const id = await withWindow('GITHUB', [['github', 'signup'], ['google', 'provider_fresh_sign_in']]);
    await idp(ana, 'google', 'end-window');
    expect(await endWindowEarly(db, { signInBrowserHash: h(S) })).toEqual({ passkeyId: id });
    expect(await outcome(id)).toBe('ended-early');
  });

  it('an emailed link still ends a window that a strong provider registered (unchanged)', async () => {
    const id = await withWindow('GITHUB', [['github', 'signup']]);
    await email(ana, 'end-window');
    expect(await endWindowEarly(db, { signInBrowserHash: h(S) })).toEqual({ passkeyId: id });
  });

  it('an email-only account (no provider) is unchanged: an emailed link does not end an email registration', async () => {
    const id = await withWindow('EMAIL', [], 'email');
    await email(ana, 'end-window');
    expect(await endWindowEarly(db, { signInBrowserHash: h(S) })).toBeNull();
    expect(await outcome(id)).toBeNull();
  });

  it('an emailed link cannot end the window of a first passkey registered with a provider that was not strong', async () => {
    ana = await account({ identityProvider: 'EMAIL', signIns: [['google', 'emailed_link']] });
    const cer = (await db.$transaction((tx) => createCeremony(tx, { purpose: 'REGISTER', browserNonceHash: h(C), ttlSeconds: 300, challengeIsId: true }))).id;
    await idp(ana, 'google', 'register');
    expect(await bindFirstRegistration(db, { ceremonyId: cer, ceremonyNonceHash: h(C), signInBrowserHash: h(S), rpId: passkeyRpId() })).toMatchObject({ userId: ana });
    // Registered by a sign-in that is not strong, so it is recorded as an emailed link's.
    expect((await db.passkeyCeremony.findUniqueOrThrow({ where: { id: cer } })).registrationMethod).toBe('email');
  });

  it('a strong provider keeps its own method as the registration\'s', async () => {
    ana = await account({ identityProvider: 'GOOGLE', signIns: [['google', 'signup']] });
    const cer = (await db.$transaction((tx) => createCeremony(tx, { purpose: 'REGISTER', browserNonceHash: h(C), ttlSeconds: 300, challengeIsId: true }))).id;
    await idp(ana, 'google', 'register');
    await bindFirstRegistration(db, { ceremonyId: cer, ceremonyNonceHash: h(C), signInBrowserHash: h(S), rpId: passkeyRpId() });
    expect((await db.passkeyCeremony.findUniqueOrThrow({ where: { id: cer } })).registrationMethod).toBe('google');
  });
});
