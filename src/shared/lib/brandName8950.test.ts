/**
 * amalit-server#8950 (slice d of #7110, QAIG = a): the brand name is the deployment's boot-time setting. This file pins
 * the one helper that reads it: the two variable names and their order, the default, the empty and blank cases, the
 * bound, the characters it removes, and the three output forms.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRAND_NAME_MAX_LENGTH, brandName, brandNameHtml, brandNameJs, isDefaultBrandName, resetBrandNameForTests, sanitizeBrandName,
} from './brandName.js';
import { resetRenamedEnvNotices } from './renamedEnv.js';

beforeEach(() => {
  vi.stubEnv('AMALIT_BRAND_NAME', '');
  vi.stubEnv('HADRON_BRAND_NAME', '');
  resetBrandNameForTests();
  resetRenamedEnvNotices();
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetBrandNameForTests();
});

describe('which value is read', () => {
  it('is Amalit when nothing is set', () => {
    expect(brandName()).toBe('Amalit');
    expect(isDefaultBrandName()).toBe(true);
  });

  it.each([[''], ['   '], ['\t\n'], ['\u0000\u200b']])('falls back to the default for the blank value %j, never a blank brand', (v) => {
    vi.stubEnv('AMALIT_BRAND_NAME', v);
    expect(brandName()).toBe('Amalit');
  });

  it('reads AMALIT_BRAND_NAME', () => {
    vi.stubEnv('AMALIT_BRAND_NAME', 'Acme Memory');
    expect(brandName()).toBe('Acme Memory');
    expect(isDefaultBrandName()).toBe(false);
  });

  it('reads HADRON_BRAND_NAME second (#4534), and AMALIT_ first when both are set', () => {
    vi.stubEnv('HADRON_BRAND_NAME', 'Former Name');
    expect(brandName()).toBe('Former Name');
    resetBrandNameForTests();
    vi.stubEnv('AMALIT_BRAND_NAME', 'Current Name');
    expect(brandName()).toBe('Current Name');
  });

  it('is read once per process: a later change of the environment does not move it', () => {
    vi.stubEnv('AMALIT_BRAND_NAME', 'First');
    expect(brandName()).toBe('First');
    vi.stubEnv('AMALIT_BRAND_NAME', 'Second');
    expect(brandName()).toBe('First');
  });
});

describe('what is made of the value', () => {
  it('trims, collapses white space and removes control, format and line-separator characters', () => {
    expect(sanitizeBrandName('  Acme \t\n  Co\u0007\u202e\u2028x ')).toBe('Acme Co x');
  });

  it(`bounds the length to ${BRAND_NAME_MAX_LENGTH} code points without cutting a pair in half`, () => {
    const out = sanitizeBrandName('😀'.repeat(200));
    expect(Array.from(out)).toHaveLength(BRAND_NAME_MAX_LENGTH);
    expect(out).toBe('😀'.repeat(BRAND_NAME_MAX_LENGTH));
    expect(sanitizeBrandName(`${'a'.repeat(BRAND_NAME_MAX_LENGTH - 1)} b`)).toBe('a'.repeat(BRAND_NAME_MAX_LENGTH - 1));
  });

  it('keeps ordinary punctuation and non-Latin names as they are', () => {
    expect(sanitizeBrandName('Mentor & Co. — 記憶')).toBe('Mentor & Co. — 記憶');
  });
});

describe('the output forms of a hostile name', () => {
  const HOSTILE = `A<img src=x onerror="alert(1)">&'"\\</script>`;

  it('HTML: no angle bracket, quote or ampersand survives unescaped', () => {
    vi.stubEnv('AMALIT_BRAND_NAME', HOSTILE);
    const html = brandNameHtml();
    expect(html).not.toMatch(/[<>"']/);
    expect(html).toBe('A&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;&#39;&quot;\\&lt;/script&gt;');
  });

  it('JavaScript string: inert between either quote style, and it evaluates back to the plain name', () => {
    vi.stubEnv('AMALIT_BRAND_NAME', HOSTILE);
    const js = brandNameJs();
    expect(js).not.toMatch(/[<>"'&]/);
    expect(js).not.toContain('\\</');
    expect(new Function(`return '${js}'`)()).toBe(HOSTILE);
    expect(new Function(`return "${js}"`)()).toBe(HOSTILE);
  });
});
