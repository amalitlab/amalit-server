/**
 * #8231 (cor:dmo:130:01, cor:acl:140:07, :09; Holger QYE B): every verifier accepts the `amalit-*` form of the four signing
 * tags next to the `hadron-*` form (#8431 then flipped what new requests pin to `amalit-*`). Pinned both ways per tag, plus the third tag refused.
 *
 * Expected bytes come from `amalitTags8231.fixture.json` (`scripts/generate-amalit-tag-fixture.py`, Python hashlib), never
 * from the builders under test. The stored `hadron-*` fixtures stay as they are and their own tests keep proving them.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { softPasskey } from '../../../auth/test/softPasskey.js';
import { clearSignatureVerifyCache } from '../../../auth/lib/signing/verify.js';
import { signatureChallenge } from '../../../auth/lib/signing/challenge.js';
import {
  CURRENT_SIGNATURE_PAYLOAD_VERSION, SIGNATURE_PAYLOAD_V3, SIGNATURE_PAYLOAD_V3_AMALIT, signaturePayloadBytes, UnsupportedSignaturePayloadError,
} from '../../../core/lib/signing/payload.js';
import { signatureRecordVerifies } from '../../../core/lib/signing/recordVerify.js';
import {
  ACCEPTED_GRANT_SIGNATURE_PAYLOAD_VERSIONS, CURRENT_GRANT_SIGNATURE_PAYLOAD_VERSION, GRANT_SIGNATURE_PAYLOAD_V1, GRANT_SIGNATURE_PAYLOAD_V1_AMALIT, grantSignaturePayloadBytes,
} from './grantPayload.js';
import {
  ACCEPTED_GRANT_SELECTION_PAYLOAD_VERSIONS, CURRENT_GRANT_SELECTION_PAYLOAD_VERSION, GRANT_SELECTION_PAYLOAD_V1, GRANT_SELECTION_PAYLOAD_V1_AMALIT, grantSelectionPayloadBytes,
} from './grantSelectionPayload.js';
import { grantSignatureRecordVerifies } from './grantRecordVerify.js';
import { grantEnded, type GrantRow } from './grantCeremony.js';
import {
  grantTermsBytes, grantTermsHash, grantTermsHashForPayload, termsTagForPayload, GRANT_TERMS_V1, GRANT_TERMS_V1_AMALIT, GrantTermsError, UnsupportedGrantTermsTagError,
  isAcceptedGrantTermsTag, type GrantTerms,
} from '../grants/terms.js';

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
  it('names the four amalit tags literally; new requests pin them since #8431 (QYE B)', () => {
    expect(fixture.tags).toEqual({
      'hadron-signature-v3': 'amalit-signature-v3', 'hadron-grant-signature-v1': 'amalit-grant-signature-v1',
      'hadron-grant-selection-signature-v1': 'amalit-grant-selection-signature-v1', 'hadron-grant-terms-v1': 'amalit-grant-terms-v1',
    });
    expect([SIGNATURE_PAYLOAD_V3_AMALIT, GRANT_SIGNATURE_PAYLOAD_V1_AMALIT, GRANT_SELECTION_PAYLOAD_V1_AMALIT, GRANT_TERMS_V1_AMALIT])
      .toEqual(['amalit-signature-v3', 'amalit-grant-signature-v1', 'amalit-grant-selection-signature-v1', 'amalit-grant-terms-v1']);
    expect(CURRENT_SIGNATURE_PAYLOAD_VERSION).toBe('amalit-signature-v3');
    // #8365: v2 (the attempt-nonce version) is accepted; new one-grant requests flip to it in a later release (grantPayloadV2_8365.test.ts).
    expect(CURRENT_GRANT_SIGNATURE_PAYLOAD_VERSION).toBe('amalit-grant-signature-v1');
    expect(CURRENT_GRANT_SELECTION_PAYLOAD_VERSION).toBe('amalit-grant-selection-signature-v1');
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
      // BLIND P2-2: the payload tag implies its terms tag; a mixed pair is not accepted.
      expect(grantTermsHashForPayload(termsOf(c.terms), 'amalit-grant-signature-v1')).toBe(c.termsHash);
      expect(grantTermsHashForPayload(termsOf(c.terms), 'amalit-grant-selection-signature-v1')).toBe(c.termsHash);
      expect(grantTermsHashForPayload(termsOf(c.terms), 'hadron-grant-signature-v1')).toBe(grantTermsHash(termsOf(c.terms), GRANT_TERMS_V1));
      expect(grantTermsHashForPayload(termsOf(c.terms), 'hadron-grant-signature-v1')).not.toBe(c.termsHash);
      expect(grantTermsHashForPayload(termsOf(c.terms), 'amalit-grant-signature-v1')).not.toBe(grantTermsHash(termsOf(c.terms), GRANT_TERMS_V1));
      // #8365: v2 adds the attempt line; its terms document is v1's under the amalit prefix.
      expect(termsTagForPayload('amalit-grant-signature-v2')).toBe(GRANT_TERMS_V1_AMALIT);
      expect(termsTagForPayload('amalit-grant-signature-v3')).toBeNull();
      expect(termsTagForPayload('amalit-anything')).toBeNull();
      // The written-out strings in terms.ts equal the accepted lists of the two payload builders (LOCAL/BLIND P3-12).
      for (const v of [...ACCEPTED_GRANT_SIGNATURE_PAYLOAD_VERSIONS, ...ACCEPTED_GRANT_SELECTION_PAYLOAD_VERSIONS]) {
        expect(termsTagForPayload(v), v).toBe(v.startsWith('amalit-') ? GRANT_TERMS_V1_AMALIT : GRANT_TERMS_V1);
      }
      // #8498 P3-16, the other direction: a literal that is NOT on the lists maps to no terms tag, so removing a version from a list
      // without removing it from `termsTagForPayload` fails here. The set that maps equals the union of the two lists.
      const accepted = new Set<string>([...ACCEPTED_GRANT_SIGNATURE_PAYLOAD_VERSIONS, ...ACCEPTED_GRANT_SELECTION_PAYLOAD_VERSIONS]);
      for (const v of ['hadron-grant-signature-v1', 'amalit-grant-signature-v1', 'hadron-grant-selection-signature-v1', 'amalit-grant-selection-signature-v1']) {
        expect(termsTagForPayload(v) !== null, v).toBe(accepted.has(v));
      }
      expect(termsTagForPayload('other-v1')).toBeNull();
      expect(grantTermsHashForPayload(termsOf(c.terms), 'other-v1')).toBeNull();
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
    ' amalit-signature-v3', 'amalit-signature-v3\n', 'amalit-automation-signature-v1', 'hadron-automation-signature-v1', 'amalit-grant-signature-v0', 'amalit-grant-signature-v3',
    'amalit-grant-terms-v1', 'hadron-approval-v1', 'amalit-approval-v1', '',
  ];
  it('node', () => {
    // #8365: the one-grant v2 tag is accepted by the grant builder only.
    for (const v of [...others, 'amalit-grant-signature-v2', GRANT_SIGNATURE_PAYLOAD_V1, GRANT_SIGNATURE_PAYLOAD_V1_AMALIT, GRANT_SELECTION_PAYLOAD_V1_AMALIT]) {
      expect(() => signaturePayloadBytes(v, node), v).toThrow(UnsupportedSignaturePayloadError);
    }
  });
  it('grant', () => {
    for (const v of [...others, SIGNATURE_PAYLOAD_V3, SIGNATURE_PAYLOAD_V3_AMALIT, GRANT_SELECTION_PAYLOAD_V1, GRANT_SELECTION_PAYLOAD_V1_AMALIT]) {
      expect(() => grantSignaturePayloadBytes(v, grant), v).toThrow(UnsupportedSignaturePayloadError);
    }
  });
  it('selection', () => {
    for (const v of [...others, 'amalit-grant-signature-v2', SIGNATURE_PAYLOAD_V3, SIGNATURE_PAYLOAD_V3_AMALIT, GRANT_SIGNATURE_PAYLOAD_V1, GRANT_SIGNATURE_PAYLOAD_V1_AMALIT]) {
      expect(() => grantSelectionPayloadBytes(v, sel), v).toThrow(UnsupportedSignaturePayloadError);
    }
  });
  it('terms', () => {
    const terms = termsOf(fixture.grant[0].terms);
    for (const v of ['amalit-grant-terms-v2', 'hadron-grant-terms-v2', 'AMALIT-grant-terms-v1', '', GRANT_SIGNATURE_PAYLOAD_V1]) {
      expect(() => grantTermsBytes(terms, v), v).toThrow(/not supported/);
    }
  });
  // #8498 P3-1: the refusal is a typed error a caller can catch, with the message it always had; it is not a GrantTermsError
  // (the "terms cannot be written" family), so a caller that handles that family is unchanged. The guard agrees with the list.
  it('terms: an unsupported tag throws UnsupportedGrantTermsTagError, carrying the tag, and is no GrantTermsError', () => {
    const terms = termsOf(fixture.grant[0].terms);
    let err: unknown;
    try { grantTermsBytes(terms, 'amalit-grant-terms-v2'); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(UnsupportedGrantTermsTagError);
    expect(err).not.toBeInstanceOf(GrantTermsError);
    expect(err).toMatchObject({ tag: 'amalit-grant-terms-v2', message: 'grant terms tag amalit-grant-terms-v2 is not supported by this server' });
    expect(() => grantTermsHash(terms, 'nope')).toThrow(UnsupportedGrantTermsTagError);
    for (const tag of [GRANT_TERMS_V1, GRANT_TERMS_V1_AMALIT]) expect(isAcceptedGrantTermsTag(tag), tag).toBe(true);
    for (const tag of ['', 'AMALIT-grant-terms-v1', 'amalit-grant-terms-v1\n']) expect(isAcceptedGrantTermsTag(tag), tag).toBe(false);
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
      const otherGrant = v === GRANT_SIGNATURE_PAYLOAD_V1 ? GRANT_SIGNATURE_PAYLOAD_V1_AMALIT : GRANT_SIGNATURE_PAYLOAD_V1;
      expect(await grantSignatureRecordVerifies({ id: `g-${v}-as-other`, payloadVersion: otherGrant, ...pins, ...a }, credentialOf(key), RP), `${v} as ${otherGrant}`).toBe(false);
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
      const otherSel = v === GRANT_SELECTION_PAYLOAD_V1 ? GRANT_SELECTION_PAYLOAD_V1_AMALIT : GRANT_SELECTION_PAYLOAD_V1;
      // An item that says the other tag over a selection signed under this one does not verify (BLIND P2-1, verifier side).
      expect(await grantSignatureRecordVerifies({ ...record, id: `${record.id}-as-other`, payloadVersion: otherSel }, credentialOf(key), RP), `${v} as ${otherSel}`).toBe(false);
      expect(await grantSignatureRecordVerifies({ ...record, id: `${record.id}-third`, payloadVersion: 'amalit-grant-selection-signature-v2' }, credentialOf(key), RP)).toBe(false);
    }
  });
});

describe('the ceremony\'s stale check judges a request\'s terms hash by its own payload tag (LOCAL P2, SECURITY P3)', () => {
  const c = fixture.grant[0];
  const t = termsOf(c.terms);
  const row = {
    id: c.grantId, app_id: t.appId, user_id: t.holder.kind === 'user' ? t.holder.id : null, agent_id: t.holder.kind === 'agent' ? t.holder.id : null,
    worker_id: t.holder.kind === 'worker' ? t.holder.id : null, grantee_app_id: t.holder.kind === 'app' ? t.holder.id : null,
    action: t.action, action_values: t.values, starts_at: t.startsAt, expires_at: t.expiresAt, max_uses: t.maxUses, reason: t.reason,
    version: c.recordVersion, activated_at: null, revoked_at: null, holder_departed_at: null,
    requested_by_user_id: null, requested_by_worker_id: null, requested_by_run_id: null, requested_by_agent_id: null,
  } as unknown as GrantRow;
  const hadronHash = grantTermsHash(t, GRANT_TERMS_V1);
  const amalitHash = grantTermsHash(t, GRANT_TERMS_V1_AMALIT);
  const pins = (payloadVersion: string, termsHash: string) => ({ id: 'r', grantId: c.grantId, version: c.recordVersion, termsHash, payloadVersion });
  const now = new Date('2000-01-01T00:00:00Z');

  it('the pair of one prefix is current, under either prefix', () => {
    expect(grantEnded(row, pins('hadron-grant-signature-v1', hadronHash), now)).toBeNull();
    expect(grantEnded(row, pins('amalit-grant-signature-v1', amalitHash), now)).toBeNull();
    expect(grantEnded(row, pins('amalit-grant-selection-signature-v1', amalitHash), now)).toBeNull();
  });
  it('a mixed pair, a hash of other terms and an unknown tag are STALE', () => {
    expect(grantEnded(row, pins('hadron-grant-signature-v1', amalitHash), now)).toBe('STALE');
    expect(grantEnded(row, pins('amalit-grant-signature-v1', hadronHash), now)).toBe('STALE');
    expect(grantEnded(row, pins('amalit-grant-signature-v1', 'd'.repeat(64)), now)).toBe('STALE');
    expect(grantEnded(row, pins('other-v1', hadronHash), now)).toBe('STALE');
  });
});

// #8498 P3-7: the fixture is the Python script's output over the stored fixtures; a hand edit or a stale file fails here, on every CI run.
describe('amalitTags8231.fixture.json is exactly what scripts/generate-amalit-tag-fixture.py prints', () => {
  it('regenerated output equals the committed file, byte for byte', () => {
    const script = fileURLToPath(new URL('../../../../../scripts/generate-amalit-tag-fixture.py', import.meta.url));
    const committed = readFileSync(new URL('../amalitTags8231.fixture.json', import.meta.url), 'utf8');
    const run = spawnSync('python3', ['-I', script], { encoding: 'utf8' });
    expect(run.error, 'python3 must be installed to regenerate the fixture').toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe(committed);
  });
});
