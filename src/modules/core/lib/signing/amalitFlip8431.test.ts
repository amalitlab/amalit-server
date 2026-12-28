/**
 * #8431 (cor:dmo:130:01; Holger, QYE B): a new node signing request pins `amalit-signature-v3`; a request opened before the flip
 * keeps `hadron-signature-v3` and completes over the bytes of that tag; the two tags are not interchangeable on one request.
 * Real database, real (software) passkey.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../../../shared/test/helpers.js';
import { insertSoftPasskey, softPasskey, type SoftPasskey } from '../../../auth/test/softPasskey.js';
import { clearSignatureVerifyCache } from '../../../auth/lib/signing/verify.js';
import { computeApprovalHash } from '../approvalHash.js';
import { SIGNATURE_PAYLOAD_V3, SIGNATURE_PAYLOAD_V3_AMALIT, signaturePayloadBytes } from './payload.js';
import { signatureRecordVerifies } from './recordVerify.js';
import { completeSigningRequestInTransaction, createSigningRequestInTransaction, newSigningRequestId, SigningRefusal } from './requests.js';

const ORIGIN = 'https://sign.example.test';
const RP = 'example.test';
let userId: string;
let memoryId: string;
let nodeId: string;
let key: SoftPasskey;

beforeEach(async () => {
  await cleanDb(db);
  clearSignatureVerifyCache();
  process.env.SIGNING_CEREMONY_ORIGINS = ORIGIN;
  process.env.PASSKEY_RP_ID = RP;
  userId = (await db.user.create({ data: { githubId: 8431101, githubUsername: 'flip-signer', roles: [] } })).id;
  const { graph } = await createDbOrgAndGraph(db, { orgName: 'flip-org', graphName: 'flip' });
  memoryId = graph.id;
  nodeId = (await createDbNode(db, { loc: 'policies:flip', memoryId, name: 'Flip', content: 'Flip text.' })).id;
  key = softPasskey();
  await insertSoftPasskey(db, userId, key, { label: 'Key' });
});
afterEach(() => { delete process.env.SIGNING_CEREMONY_ORIGINS; delete process.env.PASSKEY_RP_ID; });

const complete = (requestId: string, payload: Buffer) => db.$transaction((tx) => completeSigningRequestInTransaction(tx, requestId, {
  memoryId, signerId: userId, credentialId: key.credentialId, assertion: key.assert({ payload, origin: ORIGIN, rpId: RP }), mayWrite: async () => true,
}));

describe('a new node request pins amalit-signature-v3', () => {
  it('and completes over the amalit bytes, the record keeping that tag and verifying under it', async () => {
    const req = await db.$transaction((tx) => createSigningRequestInTransaction(tx, nodeId, {
      memoryId, requester: { userId, appId: null, workerId: null, sessionId: null }, mayWrite: async () => true,
    }));
    expect(req.payloadVersion).toBe(SIGNATURE_PAYLOAD_V3_AMALIT);
    const pins = { nodeId, approvalHash: req.approvalHash, requestId: req.id };
    // The mixed pair: an assertion over the hadron bytes does not complete a request that pinned the amalit tag.
    await expect(complete(req.id, signaturePayloadBytes(SIGNATURE_PAYLOAD_V3, pins))).rejects.toMatchObject({ code: 'SIGNATURE_NOT_VERIFIED' });
    const done = await complete(req.id, signaturePayloadBytes(SIGNATURE_PAYLOAD_V3_AMALIT, pins));
    expect(done).toBeDefined();
    const rec = await db.nodeSignature.findFirstOrThrow({ where: { signingRequestId: req.id }, include: { passkey: true } });
    expect(rec.payloadVersion).toBe(SIGNATURE_PAYLOAD_V3_AMALIT);
    const cred = { credentialId: Buffer.from(rec.passkey.credentialId), publicKey: Buffer.from(rec.passkey.publicKey), counter: 0n };
    const record = { id: rec.id, nodeId, approvalHash: rec.approvalHash, payloadVersion: rec.payloadVersion, requestId: req.id,
      authenticatorData: Buffer.from(rec.authenticatorData), clientDataJson: Buffer.from(rec.clientDataJson), signature: Buffer.from(rec.signature) };
    expect(await signatureRecordVerifies(record as never, cred, rec.rpId)).toBe(true);
  });
});

describe('a request opened before the flip keeps hadron-signature-v3 and stays valid', () => {
  it('it completes over the hadron bytes; the amalit bytes do not complete it', async () => {
    const n = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
    const approvalHash = computeApprovalHash({ title: n.name, abstract: n.abstract, content: n.content });
    const open = async () => {
      const id = newSigningRequestId();
      await db.signingRequest.create({ data: {
        id, nodeId, revision: n.revSeq, approvalHash, payloadVersion: SIGNATURE_PAYLOAD_V3, requesterUserId: userId,
        expiresAt: new Date(Date.now() + 3600_000), state: 'open',
      } });
      return id;
    };
    const wrong = await open();
    await expect(complete(wrong, signaturePayloadBytes(SIGNATURE_PAYLOAD_V3_AMALIT, { nodeId, approvalHash, requestId: wrong }))).rejects.toBeInstanceOf(SigningRefusal);
    const id = await open();
    await complete(id, signaturePayloadBytes(SIGNATURE_PAYLOAD_V3, { nodeId, approvalHash, requestId: id }));
    expect((await db.nodeSignature.findFirstOrThrow({ where: { signingRequestId: id } })).payloadVersion).toBe(SIGNATURE_PAYLOAD_V3);
    expect((await db.signingRequest.findUniqueOrThrow({ where: { id } })).payloadVersion).toBe(SIGNATURE_PAYLOAD_V3);
  });
});
