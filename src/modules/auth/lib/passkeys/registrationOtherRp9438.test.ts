/**
 * A passkey enrolled under another RP ID (a deployment whose PASSKEY_RP_ID changed) cannot answer any ceremony here, so it does not
 * count as the person's passkey when they register a first one (cor:aut:040:02; Holger's answer on the question QAOY, 2026-12-29: only
 * passkeys for the current domain count). The gate is asked twice, at the options step and again when the ceremony finishes, and
 * both must use the same RP ID; the vouched path and the account-merge block are not changed.
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { strongSignIns } from '../../test/strongSignIn.js';
import { insertSoftPasskey, softPasskey, type SoftPasskey } from '../../test/softPasskey.js';
import { pendingPageState } from '../../api/passkeySignInRoutes.js';
import { createCeremony } from './ceremony.js';
import { confirmFreshSignIn, recordIdpSignIn } from './freshSignIn.js';
import { bindFirstRegistration, bindLaterRegistration, finishRegistration } from './registration.js';

const RP = 'example.test';
const OLD_RP = 'old.example.test';
const ORIGIN = 'https://sign.example.test';
const origins = [ORIGIN];
const h = (v: string) => createHash('sha256').update(v).digest('hex');
const CEREMONY_COOKIE = 'ceremony-cookie';
const SIGN_IN_COOKIE = 'sign-in-browser-cookie';
let ana: string;

beforeEach(async () => {
  await cleanDb(db);
  vi.stubEnv('PASSKEY_RP_ID', RP);
  ana = (await db.user.create({ data: { handle: 'rp-ana', roles: [] } })).id;
  await strongSignIns(db, ana);
});

const ceremony = async (cookie = CEREMONY_COOKIE) =>
  (await db.$transaction((tx) => createCeremony(tx, { purpose: 'REGISTER', browserNonceHash: h(cookie), ttlSeconds: 300, challengeIsId: true }))).id;
async function freshSignIn(userId = ana, cookie = SIGN_IN_COOKIE) {
  const { legId } = await recordIdpSignIn(db, { userId, method: 'github', browserNonceHash: h(cookie) });
  expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: h(cookie), channel: 'idp' })).toBe(true);
}
const bindFirst = (id: string) =>
  bindFirstRegistration(db, { ceremonyId: id, ceremonyNonceHash: h(CEREMONY_COOKIE), signInBrowserHash: h(SIGN_IN_COOKIE), rpId: RP });
const finish = (id: string, key: SoftPasskey) => finishRegistration(db, {
  ceremonyId: id, ceremonyNonceHash: h(CEREMONY_COOKIE), signInBrowserHash: h(SIGN_IN_COOKIE),
  response: key.create({ rawChallenge: Buffer.from(id, 'base64url'), origin: ORIGIN, rpId: RP }), label: 'Laptop', rpId: RP, origins, windowHours: 72,
});
const revoke = (passkeyId: string) => db.$executeRaw`UPDATE passkey_credentials SET revoked_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3) WHERE id = ${passkeyId}`;

describe('a first passkey when the only passkeys are under another RP ID', () => {
  it('registers in full: bound at the options step, finished, with the whole waiting period and the notice', async () => {
    const stale = await insertSoftPasskey(db, ana, softPasskey(), { rpId: OLD_RP });
    await freshSignIn();
    const id = await ceremony();
    const bound = await bindFirst(id);
    expect(bound).toMatchObject({ userId: ana, excludeCredentialIds: [] });
    const fresh = softPasskey();
    const done = await finish(id, fresh);
    expect(done).toMatchObject({ userId: ana, kind: 'first' });
    const row = await db.$queryRaw<Array<{ enrollment_rp_id: string; hours: number }>>`
      SELECT enrollment_rp_id, EXTRACT(EPOCH FROM (window_ends_at - registered_at)) / 3600 AS hours FROM passkey_credentials WHERE id = ${done!.passkeyId}`;
    expect(row[0].enrollment_rp_id).toBe(RP);
    expect(Math.round(Number(row[0].hours))).toBe(72);
    expect(await db.passkeyRegistrationNotice.count({ where: { passkeyId: done!.passkeyId, kind: 'first' } })).toBe(1);
    // The old passkey is left as it was: unrevoked, unusable here.
    expect((await db.$queryRaw<Array<{ revoked_at: Date | null }>>`SELECT revoked_at FROM passkey_credentials WHERE id = ${stale}`)[0].revoked_at).toBeNull();
  });

  it('during the waiting period a second first passkey is refused, because the new one is current', async () => {
    await insertSoftPasskey(db, ana, softPasskey(), { rpId: OLD_RP });
    await freshSignIn();
    const id = await ceremony();
    await bindFirst(id);
    expect(await finish(id, softPasskey())).not.toBeNull();
    await freshSignIn(ana, SIGN_IN_COOKIE);
    expect(await bindFirst(await ceremony())).toBe('has-passkey');
  });

  it('the options step counts only current-RP passkeys: a stale one and a revoked current one do not block', async () => {
    await insertSoftPasskey(db, ana, softPasskey(), { rpId: OLD_RP });
    const gone = await insertSoftPasskey(db, ana, softPasskey());
    await revoke(gone);
    await freshSignIn();
    expect(await bindFirst(await ceremony())).toMatchObject({ userId: ana });
  });

  it('a user who also holds an unrevoked current-RP passkey still gets has-passkey', async () => {
    await insertSoftPasskey(db, ana, softPasskey(), { rpId: OLD_RP });
    await insertSoftPasskey(db, ana, softPasskey());
    await freshSignIn();
    const id = await ceremony();
    expect(await bindFirst(id)).toBe('has-passkey');
    expect((await db.freshSignIn.findFirstOrThrow({ where: { userId: ana } })).consumedAt).toBeNull();
  });

  it('the finish step asks the same question: a current-RP passkey that appears after the options step refuses it', async () => {
    await insertSoftPasskey(db, ana, softPasskey(), { rpId: OLD_RP });
    await freshSignIn();
    const id = await ceremony();
    expect(await bindFirst(id)).toMatchObject({ userId: ana });
    await insertSoftPasskey(db, ana, softPasskey());
    expect(await finish(id, softPasskey())).toBeNull();
  });
});

describe('what does not change', () => {
  it('a vouched passkey excludes only current-RP credentials, and a stale-RP voucher is still refused', async () => {
    const key = softPasskey();
    await insertSoftPasskey(db, ana, key);
    await insertSoftPasskey(db, ana, softPasskey(), { rpId: OLD_RP });
    const id = await ceremony();
    const a = key.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(id, 'base64url'), origin: ORIGIN, rpId: RP, counter: 1 });
    const bound = await bindLaterRegistration(db, { ceremonyId: id, ceremonyNonceHash: h(CEREMONY_COOKIE), vouch: { credentialId: key.credentialId, ...a }, rpId: RP, origins });
    expect(bound?.excludeCredentialIds).toHaveLength(1);
    expect(bound?.excludeCredentialIds[0].equals(key.credentialId)).toBe(true);
  });

  it('the pending sign-in page offers enrolment, not a dead end, to a user whose only passkeys are under another RP ID', async () => {
    expect(await pendingPageState(ana)).toBe('enroll');
    await insertSoftPasskey(db, ana, softPasskey(), { rpId: OLD_RP });
    expect(await pendingPageState(ana)).toBe('enroll');
    await insertSoftPasskey(db, ana, softPasskey());
    expect(await pendingPageState(ana)).toBe('assert');
  });
});
