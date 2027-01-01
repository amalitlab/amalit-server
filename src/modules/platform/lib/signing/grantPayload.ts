/**
 * #3649 slice A (cor:acl:140:09): the grant signature payload, the exact bytes a person's passkey signs (as the SHA-256
 * WebAuthn challenge) to activate ONE grant.
 *
 *   hadron-grant-signature-v1
 *   grant <grant id>
 *   version <record version>
 *   terms-hash <64 lowercase hex>
 *   request <signing request id>
 *
 * UTF-8, LF after every line including the last. A prefix of its own, never node signing's `hadron-signature-v3`
 * (`payload.ts`), so a grant signature never completes a node request and a node signature never activates a grant.
 * The issuer is not in the payload: the signer becomes the issuer (cor:acl:140:04), and the signature names its
 * signer. One grant per payload; a selection is a later version with its own prefix (ruling 0255, item 19).
 * The bytes are pinned by the conformance fixture (`grantSignature.fixture.json`).
 *
 * #8365 item 2 (cor:acl:140:09 "Version 2: a nonce for each attempt"; QAAP = B): `amalit-grant-signature-v2` is v1's lines
 * plus one, `attempt <nonce>`, after the `request` line. The nonce is the GRANT_SIGN ceremony's id (32 random bytes, 43 unpadded
 * base64url characters), so each attempt signs bytes no other attempt signs. Pinned by `grantSignature.v2.fixture.json`. v1's
 * bytes are unchanged and take no attempt.
 */
import { isGrantToken } from '../grants/terms.js';
import { UnsupportedSignaturePayloadError } from '../../../core/lib/signing/payload.js';

export const GRANT_SIGNATURE_PAYLOAD_V1 = 'hadron-grant-signature-v1';
/** #8231: the same v1 under a second prefix; verified and rebuilt, not yet signed (Holger, QYE B). */
export const GRANT_SIGNATURE_PAYLOAD_V1_AMALIT = 'amalit-grant-signature-v1';
/** #8365 item 2: v1's lines plus `attempt <nonce>` (the signing ceremony's id). New requests pin it. */
export const GRANT_SIGNATURE_PAYLOAD_V2 = 'amalit-grant-signature-v2';
/** The closed list of tags a verifier accepts for a one-grant payload. Any other tag is refused. Recorded v1 signatures verify forever. */
export const ACCEPTED_GRANT_SIGNATURE_PAYLOAD_VERSIONS = [GRANT_SIGNATURE_PAYLOAD_V1, GRANT_SIGNATURE_PAYLOAD_V1_AMALIT, GRANT_SIGNATURE_PAYLOAD_V2] as const;
export type GrantSignaturePayloadVersion = (typeof ACCEPTED_GRANT_SIGNATURE_PAYLOAD_VERSIONS)[number];
/** True for a tag on the closed list above, and only for those (#8498 P3-2). */
export function isAcceptedGrantSignaturePayloadVersion(version: string): version is GrantSignaturePayloadVersion {
  return (ACCEPTED_GRANT_SIGNATURE_PAYLOAD_VERSIONS as readonly string[]).includes(version);
}

/**
 * The grant payload version new grant signing requests pin: v2 since the follow-up of #8365. A request and its record keep the
 * tag they pinned. #9224 taught the server v2 first (it builds, verifies and records it) and kept new requests on amalit v1; this
 * flip ships only once every running image accepts v2, as #8231 then #8431 did for the amalit-* tags. An open v1 request the
 * previous image made still completes on v1 bytes until the one-time step ends it stale (QALP = A,
 * `scripts/db/end-pre-v2-grant-signing-requests-8365.ts`).
 */
export const CURRENT_GRANT_SIGNATURE_PAYLOAD_VERSION: GrantSignaturePayloadVersion = GRANT_SIGNATURE_PAYLOAD_V2;

/** True for a tag whose bytes carry an `attempt` line (#8365): today only v2. */
export function grantPayloadHasAttempt(version: string): boolean {
  return version === GRANT_SIGNATURE_PAYLOAD_V2;
}

export interface GrantSignaturePayloadInput {
  grantId: string;
  /** The grant record's version as the person was shown it. */
  recordVersion: number;
  /** `grantTermsHash` of the terms as the person was shown them. */
  termsHash: string;
  /** The signing request's id: 22 unpadded base64url characters (`newSigningRequestId`). */
  requestId: string;
  /**
   * #8365 v2 only: the attempt's nonce, the GRANT_SIGN ceremony's id (43 unpadded base64url characters). Required for v2 and
   * refused for v1, never dropped or invented.
   */
  attempt?: string | null;
}

/** The exact payload bytes for `version` (cor:acl:140:09). A bad line is refused, never repaired. */
export function grantSignaturePayloadBytes(version: string, input: GrantSignaturePayloadInput): Buffer {
  if (!isAcceptedGrantSignaturePayloadVersion(version)) throw new UnsupportedSignaturePayloadError(version);
  if (!isGrantToken(input.grantId)) {
    throw new Error('grant id must be one token');
  }
  if (!Number.isSafeInteger(input.recordVersion) || input.recordVersion < 1) {
    throw new Error('record version must be a positive integer');
  }
  if (!/^[0-9a-f]{64}$/.test(input.termsHash)) throw new Error('terms hash must be 64 lowercase hex');
  if (!/^[A-Za-z0-9_-]{22}$/.test(input.requestId)) throw new Error('request id must be 22 unpadded base64url characters');
  let attempt = '';
  if (grantPayloadHasAttempt(version)) {
    if (typeof input.attempt !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.attempt)) throw new Error('attempt must be 43 unpadded base64url characters');
    attempt = `attempt ${input.attempt}\n`;
  } else if (input.attempt !== undefined && input.attempt !== null) {
    throw new Error(`${version} carries no attempt`);
  }
  return Buffer.from(
    `${version}\ngrant ${input.grantId}\nversion ${input.recordVersion}\n`
    + `terms-hash ${input.termsHash}\nrequest ${input.requestId}\n${attempt}`, 'utf8');
}
