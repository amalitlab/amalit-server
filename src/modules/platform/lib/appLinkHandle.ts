/**
 * #5276 (cor:dmo:060:22, QKA = B; the handle is Proposed): the opaque LINK HANDLE of the memory-side App link list. Every row of
 * `Memory.appLinksPage` carries one, named or withheld, and `detachMemoryFromApp(memoryRef, linkHandle)` accepts it in place of
 * `appRef`, so the memory's owner or organization administrator can detach an App they may not see without learning its id.
 *
 * What it must be, and how this construction gives it:
 *   - It carries nothing readable (no App id, URN, name or organization): the App id is encrypted (AES-256-GCM).
 *   - It is authenticated: the GCM tag, and the IV check below; a forged or edited handle does not open.
 *   - It is bound to ONE memory: the memory id is the GCM associated data and enters the IV, so the same App on two memories
 *     gives two unrelated handles, and a handle opened against another memory fails.
 *   - It is the SAME for every row of one App within a memory, and stable across reads (the list's order is
 *     `createdAt`, `appId`, `attachedBy` in the database, #6959; the handle is minted for the page only): the IV is synthetic, HMAC-SHA256(ivKey, memoryId, appId) cut to 12 bytes, so one
 *     (memory, App) pair always encrypts to one handle. A GCM nonce repeats only for the identical pair, whose plaintext and
 *     associated data are then identical too, so a repeat reveals nothing the equal handles do not already say.
 *   - It opens after its links are gone (detach answers success then): it decrypts to the App id; no link row is needed.
 * On opening, the IV is recomputed from the memory and the decrypted App id and compared in constant time, so only a handle this
 * server minted for this memory and App opens.
 *
 * Keys: two purpose-bound subkeys of AMALIT_ENCRYPTION_KEY (`derivedKey`), one for the IV and one for the cipher. Rotating the
 * root invalidates every handle; the list hands out fresh ones (the encoding, the keys and their rotation are Tunable).
 * Wire format: base64url( iv[12] | tag[16] | ciphertext ).
 */
import { createCipheriv, createDecipheriv, createHmac, timingSafeEqual } from 'node:crypto';
import { derivedKey } from '../../../shared/lib/tokenCrypto.js';

const VERSION = 'hadron:app-link-handle:v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** An App id is a short opaque id; anything far longer is not a handle this server minted, and is refused before any crypto. */
const MAX_HANDLE_LENGTH = 256;

const aad = (memoryId: string) => Buffer.from(`${VERSION}:${memoryId}`, 'utf8');
function syntheticIv(memoryId: string, appId: string): Buffer {
  // Length-prefixed fields, so no (memoryId, appId) pair can be re-split into another.
  return createHmac('sha256', derivedKey(`${VERSION}:iv`))
    .update(`${memoryId.length}:${memoryId}:${appId.length}:${appId}`, 'utf8')
    .digest()
    .subarray(0, IV_BYTES);
}

/** The handle of `appId`'s links on `memoryId`. Deterministic for the pair under the current root key. */
export function mintAppLinkHandle(memoryId: string, appId: string): string {
  const iv = syntheticIv(memoryId, appId);
  const cipher = createCipheriv('aes-256-gcm', derivedKey(`${VERSION}:enc`), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(memoryId));
  const body = Buffer.concat([cipher.update(appId, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/**
 * The App id a handle names on `memoryId`, or null when it is not a handle this server minted for this memory: malformed,
 * edited, forged, minted for another memory or under another root key. Never throws for a bad handle; the caller answers a null
 * exactly as it answers an unknown App.
 */
export function openAppLinkHandle(memoryId: string, handle: string): string | null {
  if (typeof handle !== 'string' || handle.length === 0 || handle.length > MAX_HANDLE_LENGTH || !/^[A-Za-z0-9_-]+$/.test(handle)) return null;
  const bytes = Buffer.from(handle, 'base64url');
  // Only the canonical encoding opens, so one handle has one spelling.
  if (bytes.toString('base64url') !== handle || bytes.length <= IV_BYTES + TAG_BYTES) return null;
  const iv = bytes.subarray(0, IV_BYTES);
  // Outside the try: a missing or malformed root key is a configuration fault and stays loud, never "a bad handle".
  const key = derivedKey(`${VERSION}:enc`);
  let appId: string;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(memoryId));
    decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    appId = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    return null; // the tag did not verify: edited, forged, another memory or another root key
  }
  return timingSafeEqual(iv, syntheticIv(memoryId, appId)) ? appId : null;
}
