/**
 * #9846 (cor:spc:030:02 (b)), item 1: a nested ordered item under an ordered outer item, then a fence. Four bodies the #9805 seats found (BLIND F3) lost the anchor
 * in all three readers with the end-of-body pass leaving them as they were; on `main` (2b5f85cce9) the pass appends the outer item's closer and no reader loses the anchor.
 * Each body is pinned with its exact output and each reader asserted on its own. Item 2 of #9846 (the bodies below, a bare CR plus an unterminated raw-text opener, which the pass
 * REWRITES) is its own issue, #10077, and its ten bodies stay as KNOWN UNFIXED rows until a ruling names the bar.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ALPHABET, READERS, alphabetHash, corpus, lives, losers } from '../../test/specDocumentDifferential.js';
import * as reference from '../../test/bodyEndReference.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

const F = '```';

describe('#9846 item 1: a nested ordered item above the outer item\'s fence', () => {
  const rows: Array<[string, string]> = [
    ['10. a\n    1. s\n ```\n     ```', '10. a\n    1. s\n ```\n     ```\n```'],
    ['1. a\n    1. s\n```\n    ```', '1. a\n    1. s\n```\n    ```\n```'],
    ['1. a\n   1. s\n    ```\n  ```', '1. a\n   1. s\n    ```\n  ```\n```'],
    ['1. a\n   1. s\n  ```\n    ```', '1. a\n   1. s\n  ```\n    ```\n```'],
  ];
  it.each(rows)('%j: the pass appends the closer and each reader keeps the anchor', (body, output) => {
    expect(body).toContain(F);
    for (const reader of READERS) expect(lives(body, reader), `${reader} loses the anchor as written`).toBe(false);
    expect(neutraliseBodyEnd(body)).toBe(output);
    expect(reference.neutraliseBodyEnd(body, () => {})).toBe(output);
    for (const reader of READERS) expect(lives(output, reader), `${reader} keeps the anchor after the pass`).toBe(true);
    expect(neutraliseBodyEnd(output)).toBe(output); // a second run changes nothing
  });
});

describe('#9846 the seeded set that replaces the 66 (fixture bareCrRawText10077.json)', () => {
  const fx = JSON.parse(readFileSync(new URL('./__fixtures__/bareCrRawText10077.json', import.meta.url), 'utf8')) as {
    alphabetHash: string; alphabetLength: number; maxLen: number; bodies: Array<{ seed: number; index: number; body: string }>;
  };
  it('the generator is the repo\'s own, as recorded beside the fixture', () => {
    expect(alphabetHash()).toBe(fx.alphabetHash);
    expect(ALPHABET.length).toBe(fx.alphabetLength);
  });
  it.each(fx.bodies.map((b) => [`${b.seed}:${b.index}`, b] as const))('%s is the body the seed generates at that index', (_id, b) => {
    let at = 0;
    for (const generated of corpus(b.seed, b.index + 1, fx.maxLen)) {
      if (at === b.index) expect(generated).toBe(b.body);
      at += 1;
    }
  });
  // KNOWN UNFIXED (#10077): no reader loses the anchor as written and one does after the pass (the pass rewrites `<` to `&lt;`). A fix that closes one turns its row red: change it then.
  it.each(fx.bodies.map((b) => [`${b.seed}:${b.index}`, b.body] as const))('KNOWN UNFIXED (#10077) %s: kept as written, lost after the pass', (_id, body) => {
    expect(losers(body)).toEqual([]);
    const out = neutraliseBodyEnd(body);
    expect(out).not.toBe(body);
    expect(out.startsWith(body)).toBe(false); // rewritten, not appended to
    expect(losers(out).length).toBeGreaterThan(0);
    expect(reference.neutraliseBodyEnd(body, () => {})).toBe(out);
  });
});
