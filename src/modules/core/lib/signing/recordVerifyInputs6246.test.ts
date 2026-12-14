/**
 * #6246 — which inputs of a stored signature's re-verify verdict can change after the record is stored?
 *
 * The verdict cache (`storedAssertionVerifies`) is keyed by `cacheKey` (recordVerify.ts): record id, RP ID and the
 * three assertion byte strings. The verdict also depends on inputs the key does not name. This file is the
 * assessment, as tests: each such input is fixed by a database rule that holds for every write path, so a cached
 * verdict can never outlive a change to it, because none can happen. If a rule below is dropped, this file fails
 * with that guard's own message. It pins the inputs named here (the key's own parts are varied one at a time); an
 * input a future change adds to the verifier is NOT detected automatically: that change must add its row to the
 * table and its pin here, or bind the input in the key.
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

/** The statement is refused by THIS guard: SQLSTATE 23514 and the guard's own message, so another check cannot stand in. */
const refusedBy = (guard: RegExp, op: Promise<unknown>) => expect(op).rejects.toThrow(guard);

async function passkeyRow(): Promise<string> {
  const id = generateId();
  await db.$executeRaw`INSERT INTO passkey_credentials
    (id, owner_id, credential_id, public_key, algorithm, user_handle, enrollment_rp_id, label, registered_at, counter, transports, backup_eligible, backed_up)
    VALUES (${id}, ${signerId}, ${Buffer.from(`cred-${id}`)}, ${Buffer.from('pk')}, -7, ${Buffer.alloc(32, 1)}, ${RP}, 'YubiKey',
      (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3), 0, ARRAY['usb'], false, false)`;
  return id;
}

async function requestRow(): Promise<string> {
  const id = generateId();
  await db.$executeRaw`INSERT INTO signing_requests (id, node_id, revision, approval_hash, payload_version, requester_user_id, expires_at)
    VALUES (${id}, ${nodeId}, 1, ${HASH}, ${SIGNATURE_PAYLOAD_V3}, ${requesterId}, (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3) + interval '1 hour')`;
  return id;
}

async function storedRecord() {
  const passkeyId = await passkeyRow();
  const requestId = await requestRow();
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
    // Every replacement is a VALID value of its column (a real second node, request and passkey; a real second user), so
    // only the append-only guard can refuse it, and the assertion names that guard's message.
    const { graph } = await createDbOrgAndGraph(db, { orgName: 'v6246-org2', graphName: 'v6246b' });
    const otherNode = (await createDbNode(db, { loc: 'other', memoryId: graph.id, content: 'other' })).id;
    const otherRequest = await requestRow();
    const otherPasskey = await passkeyRow();
    const changes: Array<[string, unknown]> = [
      ['node_id', otherNode], ['signing_request_id', otherRequest], ['passkey_credential_id', otherPasskey],
      ['signer_id', requesterId], ['revision', 2], ['approval_hash', 'b'.repeat(64)],
      ['payload_version', 'hadron-signature-v1'], ['rp_id', 'other.test'],
      ['authenticator_data', authData('other.test')], ['client_data_json', Buffer.from('{"a":1}')], ['signature', Buffer.from('other')],
    ];
    for (const [col, val] of changes) {
      await refusedBy(/Signature records are append-only/, db.$executeRawUnsafe(`UPDATE node_signatures SET ${col} = $1 WHERE id = $2`, val, sigId));
    }
    await refusedBy(/Signature records are never deleted/, db.$executeRaw`DELETE FROM node_signatures WHERE id = ${sigId}`);
  });

  it('the passkey behind the record: credential id and public key cannot change, and no passkey is ever deleted', async () => {
    const { passkeyId } = await storedRecord();
    const identity = /Passkey identity is immutable/;
    await refusedBy(identity, db.$executeRaw`UPDATE passkey_credentials SET public_key = ${Buffer.from('other')} WHERE id = ${passkeyId}`);
    await refusedBy(identity, db.$executeRaw`UPDATE passkey_credentials SET credential_id = ${Buffer.from('other')} WHERE id = ${passkeyId}`);
    await refusedBy(identity, db.$executeRaw`UPDATE passkey_credentials SET enrollment_rp_id = 'other.test' WHERE id = ${passkeyId}`);
    await refusedBy(/Passkey credentials are never deleted/, db.$executeRaw`DELETE FROM passkey_credentials WHERE id = ${passkeyId}`);
    // Not only one a signature references: a passkey nothing references is kept too.
    const lone = await passkeyRow();
    await refusedBy(/Passkey credentials are never deleted/, db.$executeRaw`DELETE FROM passkey_credentials WHERE id = ${lone}`);
  });
});

describe('the cache key: every part it names is varied on its own against a warmed cache (#6246)', () => {
  function signed() {
    const key = softPasskey();
    const pins = { nodeId: 'node-6246', approvalHash: HASH, requestId: randomBytes(16).toString('base64url') };
    const assertion = key.assert({ payload: signaturePayloadBytes(SIGNATURE_PAYLOAD_V3, pins), origin: ORIGIN, rpId: RP });
    const record: StoredSignature = { id: 'sig-6246', payloadVersion: SIGNATURE_PAYLOAD_V3, ...pins, ...assertion };
    const credential = { credentialId: key.credentialId, publicKey: key.cosePublicKey, counter: 0n };
    return { record, credential };
  }

  it('the RP ID is bound: the same record judged under another RP ID is judged again, not answered from the cache', async () => {
    const { record, credential } = signed();
    expect(await signatureRecordVerifies(record, credential, RP)).toBe(true);
    expect(await signatureRecordVerifies(record, credential, 'other.test')).toBe(false);
    expect(await signatureRecordVerifies(record, credential, RP)).toBe(true);
  });

  for (const part of ['authenticatorData', 'clientDataJson', 'signature'] as const) {
    it(`the ${part} bytes are bound: the same record id with other ${part} is judged again`, async () => {
      const { record, credential } = signed();
      expect(await signatureRecordVerifies(record, credential, RP)).toBe(true);
      const changed = Buffer.from(record[part]);
      changed[changed.length - 1] ^= 0xff;
      expect(await signatureRecordVerifies({ ...record, [part]: changed }, credential, RP)).toBe(false);
      expect(await signatureRecordVerifies(record, credential, RP)).toBe(true);
    });
  }
});
