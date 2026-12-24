/**
 * #8231 (cor:dmo:130:01, cor:acl:140:07, :09; Holger QYE B): every verifier accepts the `amalit-*` form of the four signing
 * tags next to the `hadron-*` form; nothing signs `amalit-*` yet. Pinned both ways per tag, plus the third tag refused.
 *
 * Expected bytes come from `amalitTags8231.fixture.json` (`scripts/generate-amalit-tag-fixture.py`, Python hashlib), never
 * from the builders under test. The stored `hadron-*` fixtures stay as they are and their own tests keep proving them.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { softPasskey } from '../../../auth/test/softPasskey.js';
import { clearSignatureVerifyCache } from '../../../auth/lib/signing/verify.js';
import { signatureChallenge } from '../../../auth/lib/signing/challenge.js';
import {
  CURRENT_SIGNATURE_PAYLOAD_VERSION, SIGNATURE_PAYLOAD_V3, SIGNATURE_PAYLOAD_V3_AMALIT, signaturePayloadBytes, UnsupportedSignaturePayloadError,
} from '../../../core/lib/signing/payload.js';
import { signatureRecordVerifies } from '../../../core/lib/signing/recordVerify.js';
import {
  CURRENT_GRANT_SIGNATURE_PAYLOAD_VERSION, GRANT_SIGNATURE_PAYLOAD_V1, GRANT_SIGNATURE_PAYLOAD_V1_AMALIT, grantSignaturePayloadBytes,
} from './grantPayload.js';
import {
  CURRENT_GRANT_SELECTION_PAYLOAD_VERSION, GRANT_SELECTION_PAYLOAD_V1, GRANT_SELECTION_PAYLOAD_V1_AMALIT, grantSelectionPayloadBytes,
} from './grantSelectionPayload.js';
import { grantSignatureRecordVerifies } from './grantRecordVerify.js';
import { grantTermsBytes, grantTermsHash, grantTermsHashes, GRANT_TERMS_V1, GRANT_TERMS_V1_AMALIT, type GrantTerms } from '../grants/terms.js';

interface Base { name: string; payloadUtf8: string; canonical: string; challengeHex: string; challengeBase64url: string }
interface FixtureTerms {
  appId: string; holder: { kind: GrantTerms['holder']['kind']; id: string }; action: string;
  values: Record<string, string | string[]>; startsAt: string | null; expiresAt: string | null; maxUses: number | null; reason: string;
}
const fixture = JSON.parse(readFileSync(new URL('../amalitTags8231.fixture.json', import.meta.url), 'utf8')) as {
  tags: Record<string, string>;
  node: Array<Base & { nodeId: string; approvalHash: string; requestId: string }>;
  grant: Array<Base & { grantId: string; recordVersion: number; requestId: string; terms: FixtureTerms; termsUtf8: string; termsHash: string }>;
  selection: Array<Base & { selectionId: string; items: Array<{ grantId: string; recordVersion: number; termsHash: string }> }>;
};
const termsOf = (t: FixtureTerms): GrantTerms => ({
  ...t, startsAt: t.startsAt === null ? null : new Date(t.startsAt), expiresAt: t.expiresAt === null ? null : new Date(t.expiresAt),
});
const RP = 'example.test';
const ORIGIN = 'https://sign.example.test';
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const REQ = () => randomBytes(16).toString('base64url');
const credentialOf = (k: ReturnType<typeof softPasskey>) => ({ credentialId: k.credentialId, publicKey: k.cosePublicKey, counter: 0n });

beforeEach(() => clearSignatureVerifyCache());

describe('the exact strings, and what new rows still pin', () => {
  it('names the four amalit tags literally and keeps signing on hadron-* (QYE B)', () => {
    expect(fixture.tags).toEqual({
      'hadron-signature-v3': 'amalit-signature-v3', 'hadron-grant-signature-v1': 'amalit-grant-signature-v1',
      'hadron-grant-selection-signature-v1': 'amalit-grant-selection-signature-v1', 'hadron-grant-terms-v1': 'amalit-grant-terms-v1',
    });
    expect([SIGNATURE_PAYLOAD_V3_AMALIT, GRANT_SIGNATURE_PAYLOAD_V1_AMALIT, GRANT_SELECTION_PAYLOAD_V1_AMALIT, GRANT_TERMS_V1_AMALIT])
      .toEqual(['amalit-signature-v3', 'amalit-grant-signature-v1', 'amalit-grant-selection-signature-v1', 'amalit-grant-terms-v1']);
    expect(CURRENT_SIGNATURE_PAYLOAD_VERSION).toBe('hadron-signature-v3');
    expect(CURRENT_GRANT_SIGNATURE_PAYLOAD_VERSION).toBe('hadron-grant-signature-v1');
    expect(CURRENT_GRANT_SELECTION_PAYLOAD_VERSION).toBe('hadron-grant-selection-signature-v1');
  });
});

describe('the builders write the amalit bytes the fixture pins, and the hadron bytes still differ only in the first line', () => {
  for (const c of fixture.node) {
    it(`node ${c.name}`, () => {
      const pins = { nodeId: c.nodeId, approvalHash: c.approvalHash, requestId: c.requestId };
      const bytes = signaturePayloadBytes('amalit-signature-v3', pins);
      expect(bytes.toString('utf8')).toBe(c.payloadUtf8);
      expect(bytes.toString('utf8')).toBe(`amalit-signature-v3\nnode ${c.nodeId}\napproval-hash ${c.approvalHash}\nrequest ${c.requestId}\n`);
      expect(bytes.toString('base64').replace(/=+$/, '')).toBe(c.canonical);
      expect(signatureChallenge(bytes).toString('hex')).toBe(c.challengeHex);
      expect(signaturePayloadBytes('hadron-signature-v3', pins).toString('utf8')).toBe(c.payloadUtf8.replace('amalit-', 'hadron-'));
    });
  }
  for (const c of fixture.grant) {
    it(`grant ${c.name}`, () => {
      expect(grantTermsBytes(termsOf(c.terms), 'amalit-grant-terms-v1').toString('utf8')).toBe(c.termsUtf8);
      expect(grantTermsHash(termsOf(c.terms), 'amalit-grant-terms-v1')).toBe(c.termsHash);
      expect(sha(c.termsUtf8)).toBe(c.termsHash);
      const bytes = grantSignaturePayloadBytes('amalit-grant-signature-v1', { grantId: c.grantId, recordVersion: c.recordVersion, termsHash: c.termsHash, requestId: c.requestId });
      expect(bytes.toString('utf8')).toBe(c.payloadUtf8);
      expect(bytes.toString('base64').replace(/=+$/, '')).toBe(c.canonical);
      expect(signatureChallenge(bytes).toString('hex')).toBe(c.challengeHex);
      // The hadron terms hash is a different value (the terms tag is inside it), so a stored pin matches under exactly one.
      expect(grantTermsHashes(termsOf(c.terms))).toEqual([grantTermsHash(termsOf(c.terms), GRANT_TERMS_V1), c.termsHash]);
      expect(grantTermsHash(termsOf(c.terms), GRANT_TERMS_V1)).not.toBe(c.termsHash);
    });
  }
  for (const c of fixture.selection) {
    it(`selection ${c.name}`, () => {
      const bytes = grantSelectionPayloadBytes('amalit-grant-selection-signature-v1', { selectionId: c.selectionId, items: c.items });
      expect(bytes.toString('utf8')).toBe(c.payloadUtf8);
      expect(bytes.toString('base64').replace(/=+$/, '')).toBe(c.canonical);
      expect(signatureChallenge(bytes).toString('hex')).toBe(c.challengeHex);
    });
  }
});

describe('a third tag is refused, by every builder', () => {
  const node = { nodeId: 'n', approvalHash: 'a'.repeat(64), requestId: 'AAAAAAAAAAAAAAAAAAAAAA' };
  const grant = { grantId: 'cm3k9x2b00002ab12cd34ef57', recordVersion: 1, termsHash: 'b'.repeat(64), requestId: 'AAAAAAAAAAAAAAAAAAAAAA' };
  const sel = { selectionId: 'AAAAAAAAAAAAAAAAAAAAAA', items: [{ grantId: grant.grantId, recordVersion: 1, termsHash: grant.termsHash }] };
  const others = [
    'amalit-signature-v1', 'amalit-signature-v2', 'amalit-signature-v4', 'hadron-signature-v1', 'hadron-signature-v2', 'AMALIT-signature-v3',
    ' amalit-signature-v3', 'amalit-signature-v3\n', 'amalit-automation-signature-v1', 'hadron-automation-signature-v1', 'amalit-grant-signature-v0', 'amalit-grant-signature-v2',
    'amalit-grant-terms-v1', 'hadron-approval-v1', 'amalit-approval-v1', '',
  ];
  it('node', () => {
    for (const v of [...others, GRANT_SIGNATURE_PAYLOAD_V1, GRANT_SIGNATURE_PAYLOAD_V1_AMALIT, GRANT_SELECTION_PAYLOAD_V1_AMALIT]) {
      expect(() => signaturePayloadBytes(v, node), v).toThrow(UnsupportedSignaturePayloadError);
    }
  });
  it('grant', () => {
    for (const v of [...others, SIGNATURE_PAYLOAD_V3, SIGNATURE_PAYLOAD_V3_AMALIT, GRANT_SELECTION_PAYLOAD_V1, GRANT_SELECTION_PAYLOAD_V1_AMALIT]) {
      expect(() => grantSignaturePayloadBytes(v, grant), v).toThrow(UnsupportedSignaturePayloadError);
    }
  });
  it('selection', () => {
    for (const v of [...others, SIGNATURE_PAYLOAD_V3, SIGNATURE_PAYLOAD_V3_AMALIT, GRANT_SIGNATURE_PAYLOAD_V1, GRANT_SIGNATURE_PAYLOAD_V1_AMALIT]) {
      expect(() => grantSelectionPayloadBytes(v, sel), v).toThrow(UnsupportedSignaturePayloadError);
    }
  });
  it('terms', () => {
    const terms = termsOf(fixture.grant[0].terms);
    for (const v of ['amalit-grant-terms-v2', 'hadron-grant-terms-v2', 'AMALIT-grant-terms-v1', '', GRANT_SIGNATURE_PAYLOAD_V1]) {
      expect(() => grantTermsBytes(terms, v), v).toThrow(/not supported/);
    }
  });
});

describe('a stored record verifies through the real verifier under either tag, and the tag is bound to the bytes', () => {
  it('node: hadron and amalit both verify; an assertion over one tag does not verify as the other', async () => {
    const key = softPasskey();
    const pins = { nodeId: 'node-8231', approvalHash: 'a'.repeat(64), requestId: REQ() };
    for (const [i, v] of [SIGNATURE_PAYLOAD_V3, SIGNATURE_PAYLOAD_V3_AMALIT].entries()) {
      const a = key.assert({ payload: signaturePayloadBytes(v, pins), origin: ORIGIN, rpId: RP });
      const other = i === 0 ? SIGNATURE_PAYLOAD_V3_AMALIT : SIGNATURE_PAYLOAD_V3;
      expect(await signatureRecordVerifies({ id: `n-${v}`, payloadVersion: v, ...pins, ...a }, credentialOf(key), RP), v).toBe(true);
      expect(await signatureRecordVerifies({ id: `n-${v}-as-other`, payloadVersion: other, ...pins, ...a }, credentialOf(key), RP), `${v} as ${other}`).toBe(false);
      expect(await signatureRecordVerifies({ id: `n-${v}-third`, payloadVersion: 'amalit-signature-v2', ...pins, ...a }, credentialOf(key), RP)).toBe(false);
    }
  });

  it('grant: hadron and amalit both verify; a third tag does not; a selection record never verifies as one-grant', async () => {
    const key = softPasskey();
    const c = fixture.grant[0];
    const pins = { grantId: c.grantId, recordVersion: c.recordVersion, termsHash: c.termsHash, requestId: REQ() };
    for (const v of [GRANT_SIGNATURE_PAYLOAD_V1, GRANT_SIGNATURE_PAYLOAD_V1_AMALIT]) {
      const a = key.assert({ payload: grantSignaturePayloadBytes(v, pins), origin: ORIGIN, rpId: RP });
      expect(await grantSignatureRecordVerifies({ id: `g-${v}`, payloadVersion: v, ...pins, ...a }, credentialOf(key), RP), v).toBe(true);
      expect(await grantSignatureRecordVerifies({ id: `g-${v}-third`, payloadVersion: 'amalit-grant-signature-v2', ...pins, ...a }, credentialOf(key), RP)).toBe(false);
      expect(await grantSignatureRecordVerifies({ id: `g-${v}-node`, payloadVersion: SIGNATURE_PAYLOAD_V3_AMALIT, ...pins, ...a }, credentialOf(key), RP)).toBe(false);
    }
  });

  it('selection: hadron and amalit both verify from the kept item list; a third tag does not', async () => {
    const key = softPasskey();
    const c = fixture.selection.find((s) => s.items.length >= 2) ?? fixture.selection[0];
    const selectionId = REQ();
    const first = c.items[0];
    for (const v of [GRANT_SELECTION_PAYLOAD_V1, GRANT_SELECTION_PAYLOAD_V1_AMALIT]) {
      const a = key.assert({ payload: grantSelectionPayloadBytes(v, { selectionId, items: c.items }), origin: ORIGIN, rpId: RP });
      const record = {
        id: `s-${v}`, payloadVersion: v, grantId: first.grantId, recordVersion: first.recordVersion, termsHash: first.termsHash, requestId: REQ(), ...a,
        selection: { selectionId, items: c.items.map((i) => ({ grantId: i.grantId, version: i.recordVersion, termsHash: i.termsHash })) },
      };
      expect(await grantSignatureRecordVerifies(record, credentialOf(key), RP), v).toBe(true);
      expect(await grantSignatureRecordVerifies({ ...record, id: `${record.id}-third`, payloadVersion: 'amalit-grant-selection-signature-v2' }, credentialOf(key), RP)).toBe(false);
    }
  });
});
