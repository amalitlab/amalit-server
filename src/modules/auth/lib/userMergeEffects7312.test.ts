/**
 * #7312 item 3 (BLIND F6 of #7298): the merge's predicates (`userMergeEffects.ts`) read directly, without the preview or the
 * merge around them. Each seeds rows on both sides of its predicate, for the source and for another account, and checks
 * that the predicate selects exactly the source's rows on its own side.
 */
import { createHash, randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { Prisma } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { droppedCodesWhere, liveApiKeysWhere, livePasskeysFilter, openAlarmChainCount, openSignInsWhere } from './userMergeEffects.js';
import { insertSoftPasskey, softPasskey } from '../test/softPasskey.js';

const CLIENT_ID = `dcr_${'7'.repeat(32)}`;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
let source: string;
let other: string;

beforeEach(async () => {
  await cleanDb(db);
  source = (await db.user.create({ data: { handle: 'e7312-source' } })).id;
  other = (await db.user.create({ data: { handle: 'e7312-other' } })).id;
  await db.oAuthClient.create({ data: { clientId: CLIENT_ID, clientName: 'E7312', redirectUris: ['https://c.example/cb'] } });
});

const sorted = (ids: string[]) => [...ids].sort();
/**
 * The ids `fragment` selects from `table`, sorted. `table` is a literal of this file. #7423 F5: sorted in JS, like the
 * expected side, never by `ORDER BY` (the database's collation need not order ids as JS does).
 */
async function idsWhere(table: 'sign_ins' | 'user_api_keys' | 'auth_codes' | 'auth_handoff_codes', fragment: Prisma.Sql) {
  const rows = await db.$queryRaw<Array<{ id: string }>>`SELECT id FROM ${Prisma.raw(table)} WHERE ${fragment}`;
  return sorted(rows.map(r => r.id));
}

const signIn = async (userId: string, ended = false) => (await db.signIn.create({ data: {
  userId, method: 'email', expiresAt: new Date(Date.now() + 600_000), ...(ended ? { endedAt: new Date(), endReason: 'logout' } : {}),
} })).id;
const apiKey = async (userId: string, revoked = false) => (await db.userApiKey.create({ data: {
  userId, keyHash: randomBytes(16).toString('hex'), keyPreview: 'e7312', oauthScopes: [], ...(revoked ? { revokedAt: new Date() } : {}),
} })).id;
const authCode = async (userId: string, opts: { signInId?: string; redeemed?: boolean } = {}) => (await db.authCode.create({ data: {
  codeHash: sha(randomBytes(16).toString('hex')), clientId: CLIENT_ID, userId, redirectUri: 'https://c.example/cb', codeChallenge: 'x',
  resource: [], oauthScopes: ['mcp'], expiresAt: new Date(Date.now() + 600_000), createdBy: userId,
  signInId: opts.signInId ?? null, redeemedAt: opts.redeemed ? new Date() : null,
} })).id;
const handoffCode = async (userId: string, opts: { signInId?: string; redeemed?: boolean } = {}) => (await db.authHandoffCode.create({ data: {
  codeHash: sha(randomBytes(16).toString('hex')), kind: 'login', userId, signInId: opts.signInId ?? null,
  redeemedAt: opts.redeemed ? new Date() : null, expiresAt: new Date(Date.now() + 600_000),
} })).id;

describe('#7312 the merge predicates, read directly', () => {
  it('openSignInsWhere selects the account’s open sign-ins only', async () => {
    const open = await signIn(source);
    await signIn(source, true);
    await signIn(other);
    expect(await idsWhere('sign_ins', openSignInsWhere(source))).toEqual([open]);
  });

  it('liveApiKeysWhere selects the account’s unrevoked keys only', async () => {
    const live = [await apiKey(source), await apiKey(source)];
    await apiKey(source, true);
    await apiKey(other);
    expect(await idsWhere('user_api_keys', liveApiKeysWhere(source))).toEqual(sorted(live));
  });

  it('droppedCodesWhere selects every unspent code and every code of a sign-in, in both code tables, and keeps a spent code with no sign-in', async () => {
    const signInId = await signIn(source);
    const dropped = [await authCode(source), await authCode(source, { signInId }), await authCode(source, { signInId, redeemed: true })];
    await authCode(source, { redeemed: true });
    await authCode(other);
    expect(await idsWhere('auth_codes', droppedCodesWhere(source))).toEqual(sorted(dropped));
    const droppedHandoffs = [await handoffCode(source), await handoffCode(source, { signInId }), await handoffCode(source, { signInId, redeemed: true })];
    await handoffCode(source, { redeemed: true });
    await handoffCode(other);
    expect(await idsWhere('auth_handoff_codes', droppedCodesWhere(source))).toEqual(sorted(droppedHandoffs));
  });

  it('livePasskeysFilter is a Prisma where that counts the account’s unrevoked passkeys only', async () => {
    await insertSoftPasskey(db, source, softPasskey(), { label: 'live' });
    await insertSoftPasskey(db, source, softPasskey(), { label: 'revoked' });
    await insertSoftPasskey(db, other, softPasskey(), { label: 'other' });
    await db.$executeRaw`UPDATE passkey_credentials SET revoked_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3) WHERE owner_id = ${source} AND label = 'revoked'`;
    expect(await db.passkeyCredential.count({ where: livePasskeysFilter(source) })).toBe(1);
  });

  it('openAlarmChainCount counts each unacknowledged alarm naming either account once, and nothing else', async () => {
    const target = (await db.user.create({ data: { handle: 'e7312-target' } })).id;
    const app = await db.app.create({ data: { ownerUserId: other, name: 'Alarms', urn: 'e7312-other:alarms' } });
    const alarm = (chain: Array<{ userId: string }>) =>
      db.agentTeamEvent.create({ data: { appId: app.id, type: 'test.alarm', severity: 'alarm', chain, payload: {} } });
    await alarm([{ userId: source }]);
    await alarm([{ userId: target }]);
    await alarm([{ userId: source }, { userId: target }]); // counted once
    await alarm([{ userId: other }]); // names neither
    const acked = await alarm([{ userId: target }]);
    await db.agentTeamEvent.update({ where: { id: acked.id }, data: { acknowledgedAt: new Date(), acknowledgedByUserId: other } });
    expect(await openAlarmChainCount(db, source, target)).toBe(3);
  });
});
