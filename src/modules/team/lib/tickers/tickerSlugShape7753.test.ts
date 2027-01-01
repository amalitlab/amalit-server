// #7753: a ticker slug always satisfies `chk_tickers_shape` (`^[a-z0-9][a-z0-9-]{0,99}$`), whatever the name holds.
import { describe, expect, it } from 'vitest';
import { nextFreeTickerSlug } from './tickerSlug.js';

const SHAPE = /^[a-z0-9][a-z0-9-]{0,99}$/;
const db = (taken: string[] = []) => ({ ticker: { findMany: async () => taken.map((slug) => ({ slug })) } }) as Parameters<typeof nextFreeTickerSlug>[0];

describe('nextFreeTickerSlug maps a character the shape check refuses (#7753)', () => {
  it.each([
    ['Weekly_run', 'weekly-run'],
    ['x_y', 'x-y'],
    ['Run.once', 'run-once'],
    ['a.b', 'a-b'],
    ['a_.b', 'a-b'],
    ['_lead_and_trail_', 'lead-and-trail'],
    ['v1.2.3', 'v1-2-3'],
    ['Éclair', 'eclair'],
    ['Crème brûlée', 'creme-brulee'],
    ['Ünï_cödé.run', 'uni-code-run'],
  ])('%j -> %j', async (name, slug) => {
    expect(await nextFreeTickerSlug(db(), 'app', name)).toBe(slug);
  });

  it('a name with nothing usable keeps the fallback, and every result matches the shape', async () => {
    for (const name of ['_', '.', '_._', '!!!', 'ミ', 'a_b', 'x'.repeat(100), `${'a_'.repeat(50)}`, 'İ'.repeat(40), 'é'.repeat(100)]) {
      expect(await nextFreeTickerSlug(db(), 'app', name), JSON.stringify(name)).toMatch(SHAPE);
    }
    expect(await nextFreeTickerSlug(db(), 'app', '_._')).toBe('ticker');
  });

  it('a taken mapped slug takes the collision suffix, and the suffix keeps the shape', async () => {
    expect(await nextFreeTickerSlug(db(['a-b']), 'app', 'a_b')).toBe('a-b-2');
    expect(await nextFreeTickerSlug(db(['a-b', 'a-b-2']), 'app', 'a.b')).toBe('a-b-3');
  });

  it('a long name with taken slugs stays inside the shape: the suffix is trimmed to the atom cap (blind seat, #7775)', async () => {
    const name = 'long_'.repeat(30);
    const first = await nextFreeTickerSlug(db(), 'app', name);
    expect(first).toMatch(SHAPE);
    const second = await nextFreeTickerSlug(db([first]), 'app', name);
    const third = await nextFreeTickerSlug(db([first, second]), 'app', name);
    for (const slug of [second, third]) {
      expect(slug).toMatch(SHAPE);
      expect(slug.length).toBeLessThanOrEqual(64); // #7794: the suffix is trimmed to the atom cap
    }
    expect(new Set([first, second, third]).size).toBe(3);
  });
});
