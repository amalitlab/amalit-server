/**
 * #6246 — which inputs of a stored signature's re-verify verdict can change after the record is stored?
 *
 * The verdict cache (`storedAssertionVerifies`) is keyed by `cacheKey` (recordVerify.ts): record id, RP ID and the
 * three assertion byte strings. The verdict also depends on inputs the key does not name. This file is the
 * assessment, as tests: each such input is fixed by a database rule that holds for every write path, so a cached
 * verdict can never outlive a change to it, because none can happen. If a rule below is dropped, or an input is
 * added to the verdict without being bound in the key, this file fails.
 *
 *   verdict input                               fixed by
 *   assertion bytes, RP ID                      in the key; the record is append-only (never UPDATEd)
 *   node id, approval hash, request id,         the record's own columns (the payload is rebuilt from them);
 *     payload version, revision                 append-only, and deleted only with its node
 *   credential id and public key                `passkey_credentials`: identity columns immutable, never deleted
 *
 * What CAN change is judged outside the cache, per read: revocation, the cooling-off window, a content change,
 * encryption, the signer-is-owner check (cor:dmo:130:04, cor:aut:040:05).
 */
import { createHash, randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { softPasskey } from '../../../auth/test/softPasskey.js';
import { clearSignatureVerifyCache } from '../../../auth/lib/signing/verify.js';
import { SIGNATURE_PAYLOAD_V3, signaturePayloadBytes } from './payload.js';
import { signatureRecordVerifies, type StoredSignature } from './recordVerify.js';

const RP = 'example.test';
const ORIGIN = 'https://sign.example.test';
const HASH = 'a'.repeat(64);
const authData = (rp = RP) => Buffer.concat([createHash('sha256').update(rp).digest(), Buffer.alloc(5)]);

let signerId: string;
let requesterId: string;
let nodeId: string;

beforeEach(async () => {
  clearSignatureVerifyCache();
  await cleanDb(db);
  signerId = (await db.user.create({ data: { githubId: 6246001, githubUsername: 'v6246-signer', roles: [] } })).id;
  requesterId = (await db.user.create({ data: { githubId: 6246002, githubUsername: 'v6246-req', roles: [] } })).id;
  const { graph } = await createDbOrgAndGraph(db, { orgName: 'v6246-org', graphName: 'v6246' });
  nodeId = (await createDbNode(db, { loc: 'policy', memoryId: graph.id, content: 'Retention is 30 days.' })).id;
});

const refused = (op: Promise<unknown>) => expect(op).rejects.toMatchObject({ code: 'P2010', meta: { code: '23514' } });

async function storedRecord() {
  const passkeyId = generateId();
  await db.$executeRaw`INSERT INTO passkey_credentials
    (id, owner_id, credential_id, public_key, algorithm, user_handle, enrollment_rp_id, label, registered_at, counter, transports, backup_eligible, backed_up)
    VALUES (${passkeyId}, ${signerId}, ${Buffer.from(`cred-${passkeyId}`)}, ${Buffer.from('pk')}, -7, ${Buffer.alloc(32, 1)}, ${RP}, 'YubiKey',
      (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3), 0, ARRAY['usb'], false, false)`;
  const requestId = generateId();
  await db.$executeRaw`INSERT INTO signing_requests (id, node_id, revision, approval_hash, payload_version, requester_user_id, expires_at)
    VALUES (${requestId}, ${nodeId}, 1, ${HASH}, ${SIGNATURE_PAYLOAD_V3}, ${requesterId}, (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3) + interval '1 hour')`;
  const sigId = generateId();
  await db.$executeRaw`INSERT INTO node_signatures
    (id, node_id, signing_request_id, signer_id, passkey_credential_id, revision, approval_hash, payload_version,
     rp_id, authenticator_data, client_data_json, signature)
    VALUES (${sigId}, ${nodeId}, ${requestId}, ${signerId}, ${passkeyId}, 1, ${HASH}, ${SIGNATURE_PAYLOAD_V3},
      ${RP}, ${authData()}, ${Buffer.from('{}')}, ${Buffer.from('sig')})`;
  return { sigId, passkeyId };
}

describe('the stored-signature verdict inputs are fixed once stored (#6246)', () => {
  it('no column of a signature record can be changed, and the record is not deleted while its node exists', async () => {
    const { sigId } = await storedRecord();
    const other = generateId();
    const changes: Array<[string, string, unknown]> = [
      ['node_id', '$1', other], ['signing_request_id', '$1', other], ['passkey_credential_id', '$1', other],
      ['signer_id', '$1', requesterId], ['revision', '$1', 2], ['approval_hash', '$1', 'b'.repeat(64)],
      ['payload_version', '$1', 'hadron-signature-v1'], ['rp_id', '$1', 'other.test'],
      ['authenticator_data', '$1', Buffer.from('x')], ['client_data_json', '$1', Buffer.from('x')], ['signature', '$1', Buffer.from('x')],
    ];
    for (const [col, ph, val] of changes) {
      await refused(db.$executeRawUnsafe(`UPDATE node_signatures SET ${col} = ${ph} WHERE id = '${sigId}'`, val));
    }
    await refused(db.$executeRaw`DELETE FROM node_signatures WHERE id = ${sigId}`);
  });

  it('the passkey behind the record: credential id and public key cannot change, and the passkey is never deleted', async () => {
    const { passkeyId } = await storedRecord();
    await refused(db.$executeRaw`UPDATE passkey_credentials SET public_key = ${Buffer.from('other')} WHERE id = ${passkeyId}`);
    await refused(db.$executeRaw`UPDATE passkey_credentials SET credential_id = ${Buffer.from('other')} WHERE id = ${passkeyId}`);
    await refused(db.$executeRaw`UPDATE passkey_credentials SET enrollment_rp_id = 'other.test' WHERE id = ${passkeyId}`);
    await refused(db.$executeRaw`DELETE FROM passkey_credentials WHERE id = ${passkeyId}`);
  });
});

describe('the cache key names the one input it does not get from the record (#6246)', () => {
  it('the RP ID is bound: the same record judged under another RP ID is judged again, not answered from the cache', async () => {
    const key = softPasskey();
    const pins = { nodeId: 'node-6246', approvalHash: HASH, requestId: randomBytes(16).toString('base64url') };
    const assertion = key.assert({ payload: signaturePayloadBytes(SIGNATURE_PAYLOAD_V3, pins), origin: ORIGIN, rpId: RP });
    const record: StoredSignature = { id: 'sig-6246', payloadVersion: SIGNATURE_PAYLOAD_V3, ...pins, ...assertion };
    const credential = { credentialId: key.credentialId, publicKey: key.cosePublicKey, counter: 0n };
    expect(await signatureRecordVerifies(record, credential, RP)).toBe(true);
    expect(await signatureRecordVerifies(record, credential, 'other.test')).toBe(false);
    expect(await signatureRecordVerifies(record, credential, RP)).toBe(true);
  });
});
