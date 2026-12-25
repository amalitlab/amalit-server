/**
 * #7914 item 5: the ceremony summary's `secret` URN for an App-owned secret, pinned exactly. The App URN is cut by length
 * (not matched by a pattern) and only its tail is split into owner and slug; the secret URN is `<secret scheme>:<owner>:app:<slug>:<name>`.
 * The fallback (an App URN with no `<owner>:<slug>` tail, so the summary shows `<app urn>:<name>`) cannot be reached from stored
 * data: `emitEntityUrnV2` always yields an owner and a slug, so it has no pin here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { urnPrefix } from '../../../../shared/lib/urnScheme.js';
import { insertSoftPasskey, softPasskey } from '../../../auth/test/softPasskey.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { openSecretProof, proveSecretChange } from './changeCeremony.js';
import { upsertPlatformActions } from '../grants/actions.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const RP = 'localhost', ORIGIN = 'http://localhost:4000';
let userId: string, appId: string, secretId: string, owner: string;
const key = softPasskey();
const ctx = (): Context => ({ db, userId, roles: [] } as unknown as Context);

beforeEach(async () => {
  vi.stubEnv('SECRET_ROOT_KEY', '22'.repeat(32)); vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', RP); vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  await cleanDb(db); await upsertPlatformActions(db);
  userId = (await db.user.create({ data: { email: `${generateId()}@s7914.test` } })).id;
  owner = generateId().toLowerCase();
  appId = (await db.app.create({ data: { ownerUserId: userId, name: 'S7914', urn: `${owner}:s7914` } })).id;
  secretId = (await resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: appId, name: 'canary', kind: 'generic', value: 'original' }, ctx())).id;
  await insertSoftPasskey(db, userId, key, { rpId: RP });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('#7914 item 5: the summary names the App-owned secret by its exact URN', () => {
  it('is <secret scheme>:<owner>:app:<slug>:<name>, and the app field is the App URN', async () => {
    await db.secret.update({ where: { id: secretId }, data: { protected: true } });
    const e = await resolvers.Mutation.deleteSecret({}, { ref: secretId }, ctx()).then(() => { throw new Error('expected refusal'); }, (x: any) => x);
    expect(e.extensions?.code).toBe('SECRET_PROTECTED_NEEDS_PASSKEY');
    const requestId = e.extensions.requestId as string;
    const nonce = 'browser-nonce-7914';
    const open = await openSecretProof(db, { requestId, browserNonceHash: hash(nonce) });
    const proof = await proveSecretChange(db, { requestId, ceremonyId: open.ceremonyId, browserNonceHash: hash(nonce), credentialId: key.credentialId,
      assertion: key.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(open.challenge, 'base64url'), origin: ORIGIN, rpId: RP }) });
    if (proof.outcome !== 'change') throw new Error('change expected');
    expect(proof.summary.app).toBe(`${urnPrefix('app')}${owner}:s7914`);
    expect(proof.summary.secret).toBe(`${urnPrefix('secret')}${owner}:app:s7914:canary`);
  });
});
