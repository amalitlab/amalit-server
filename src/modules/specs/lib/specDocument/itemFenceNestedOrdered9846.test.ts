/**
 * #9846 (cor:spc:030:02 (b)), item 1: a nested ordered item under an ordered outer item, then a fence. Four bodies the #9805 seats found (BLIND F3) lost the anchor
 * in all three readers with the end-of-body pass leaving them as they were; on `main` (2b5f85cce9) the pass appends the outer item's closer and no reader loses the anchor.
 * Each body is pinned with its exact output and each reader asserted on its own. Item 2 of #9846 (the bodies below, a bare CR plus an unterminated raw-text opener, which the pass
 * REWRITES) is its own issue, #10077, and its ten bodies were KNOWN UNFIXED rows until Victor's ruling named the bar (a body every reader keeps comes out unchanged). #10077 flips five of
 * them (the construct and its rule are in bodyKeptAsWritten10077.test.ts); the other five stay as KNOWN UNFIXED rows, each with its cause.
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
  // #10077: the five bodies the fix saves. No reader loses the anchor as written, and the pass leaves each byte for byte, so no reader loses it after the pass either.
  const FIXED = ['1:2603', '1:7040', '2:5043', '2:13245', '2:16723'];
  it.each(fx.bodies.filter((b) => FIXED.includes(`${b.seed}:${b.index}`)).map((b) => [`${b.seed}:${b.index}`, b.body] as const))('#10077 %s: kept as written, and left as written', (_id, body) => {
    expect(losers(body)).toEqual([]);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(body);
    expect(losers(out)).toEqual([]);
    expect(reference.neutraliseBodyEnd(body, () => {})).toBe(out);
    expect(neutraliseBodyEnd(out)).toBe(out); // a second run changes nothing
  });
  // KNOWN UNFIXED (#10077), each a stated limit beside #5336 (the measurement is in the issue): no reader loses the anchor as written and one does after the pass (the pass rewrites `<` to `&lt;`).
  //  - 1:1824: a type 6 end tag opens the body, so the rest is one raw block, and the second `<?` (behind a bare CR, no `?>` after it) is escaped: the `<!<script>` it hid is live. Reading a
  //    PI inside any raw block as a browser does fixes it and loses the anchor of other bodies (measured: 5, 3, 1, 1 and 3 pairs on seeds 1 to 5).
  //  - 1:8199, 1:17141, 2:11763: a `<pre>` that opens the body has no end tag; the pass escapes it (a line-start `<pre>` needs one of the four closers: unterminatedHtml5033, 5324, 6427 and 6999
  //    pin that) and the raw-text start its raw block hid is live. Leaving the `<pre>` turns those pins red.
  //  - 1:11373: only marked loses it: a fence a bare CR opens, a comment and a later fence. A fix that closes one turns its row red: change it then.
  const STILL = fx.bodies.filter((b) => !FIXED.includes(`${b.seed}:${b.index}`));
  it.each(STILL.map((b) => [`${b.seed}:${b.index}`, b.body] as const))('KNOWN UNFIXED (#10077) %s: kept as written, lost after the pass', (_id, body) => {
    expect(losers(body)).toEqual([]);
    const out = neutraliseBodyEnd(body);
    expect(out).not.toBe(body);
    expect(out.startsWith(body)).toBe(false); // rewritten, not appended to
    expect(losers(out).length).toBeGreaterThan(0);
    expect(reference.neutraliseBodyEnd(body, () => {})).toBe(out);
  });
});
