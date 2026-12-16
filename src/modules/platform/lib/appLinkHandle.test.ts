/**
 * #5276 (#6937 BLIND F5): the link handle on its own. Deterministic per (memory, App), bound to its memory and to the root key,
 * canonical base64url only, and a missing root key is a loud configuration fault, never a bad handle.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mintAppLinkHandle, openAppLinkHandle } from './appLinkHandle.js';

afterEach(() => { vi.unstubAllEnvs(); });

describe('#5276 appLinkHandle', () => {
  it('round-trips, and one (memory, App) pair always mints one handle', () => {
    const h = mintAppLinkHandle('mem-1', 'app-1');
    expect(h).toBe(mintAppLinkHandle('mem-1', 'app-1'));
    expect(openAppLinkHandle('mem-1', h)).toBe('app-1');
    expect(h).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(h.includes('app-1')).toBe(false);
  });

  it('is bound to its memory: another memory mints another handle and cannot open this one', () => {
    const h = mintAppLinkHandle('mem-1', 'app-1');
    expect(mintAppLinkHandle('mem-2', 'app-1')).not.toBe(h);
    expect(openAppLinkHandle('mem-2', h)).toBeNull();
  });

  it('length-prefixes its fields, so a pair cannot be re-split into another', () => {
    expect(mintAppLinkHandle('ab', 'c')).not.toBe(mintAppLinkHandle('a', 'bc'));
    expect(openAppLinkHandle('a', mintAppLinkHandle('ab', 'c'))).toBeNull();
  });

  it('refuses edited, truncated, padded, non-canonical, oversized and non-base64url handles', () => {
    const h = mintAppLinkHandle('mem-1', 'app-1');
    const flip = (at: number) => h.slice(0, at) + (h[at] === 'A' ? 'B' : 'A') + h.slice(at + 1);
    for (const bad of [flip(0), flip(14), flip(20), flip(h.length - 1), h.slice(0, -1), h.slice(0, 28), `${h}=`, `${h} `, 'é'.repeat(10), 'A'.repeat(257), '', '+/+/'])
      expect(openAppLinkHandle('mem-1', bad), bad).toBeNull();
  });

  it('a handle minted under another root key does not open', () => {
    const h = mintAppLinkHandle('mem-1', 'app-1');
    vi.stubEnv('HADRON_ENCRYPTION_KEY', 'ab'.repeat(32));
    expect(openAppLinkHandle('mem-1', h)).toBeNull();
    expect(mintAppLinkHandle('mem-1', 'app-1')).not.toBe(h);
  });

  it('a missing or malformed root key throws, never reads as a bad handle', () => {
    const h = mintAppLinkHandle('mem-1', 'app-1');
    vi.stubEnv('HADRON_ENCRYPTION_KEY', '');
    expect(() => openAppLinkHandle('mem-1', h)).toThrow(/HADRON_ENCRYPTION_KEY/);
    vi.stubEnv('HADRON_ENCRYPTION_KEY', 'not-hex');
    expect(() => mintAppLinkHandle('mem-1', 'app-1')).toThrow(/HADRON_ENCRYPTION_KEY/);
  });

  it('carries a multibyte App id through', () => {
    expect(openAppLinkHandle('mem-1', mintAppLinkHandle('mem-1', 'äpp-✓'))).toBe('äpp-✓');
  });
});
