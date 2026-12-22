/**
 * hadron-server#7385 (blind N1 and P2 2 on #7525): `hasSealedFields` is the predicate for "this node still holds the stored
 * envelope", written beside the encryptor. Every field the encryptor seals counts; a plaintext lookalike does not.
 */
import { describe, expect, it } from 'vitest';
import { generateDataKey } from '../../../shared/lib/crypto.js';
import { encryptNodeFieldsWithKey, hasSealedFields } from './nodeCrypto.js';

describe('hasSealedFields (#7385)', () => {
  const key = generateDataKey();
  const plain = { abstract: 'an abstract', content: 'some content', data: { k: 'v' } };
  const sealed = encryptNodeFieldsWithKey(plain, key);

  it('is true when any one of abstract, content or data is still the envelope', () => {
    expect(hasSealedFields(sealed, key)).toBe(true);
    expect(hasSealedFields({ ...plain, abstract: sealed.abstract }, key)).toBe(true);
    expect(hasSealedFields({ ...plain, content: sealed.content }, key)).toBe(true);
    expect(hasSealedFields({ ...plain, data: sealed.data }, key)).toBe(true);
  });

  it('is false for plaintext, empty fields, a lookalike marker, and an envelope of another key', () => {
    expect(hasSealedFields(plain, key)).toBe(false);
    expect(hasSealedFields({ abstract: null, content: null, data: null }, key)).toBe(false);
    expect(hasSealedFields({}, key)).toBe(false);
    expect(hasSealedFields({ content: 'enc:v1:not-really-an-envelope' }, key)).toBe(false);
    expect(hasSealedFields({ data: { __enc: 'not-an-envelope' } }, key)).toBe(false);
    expect(hasSealedFields(sealed, generateDataKey())).toBe(false);
  });
});
