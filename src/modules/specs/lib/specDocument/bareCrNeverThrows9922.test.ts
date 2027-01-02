/**
 * #9922 (cor:spc:030:02 (b)): the body-end pass never throws on a body with a bare CR. A line the list-marker test takes for an item line
 * but the marker regex does not match (`.` does not match `\r`, so a bare CR splits the line another way) gives the walk no answer; the body then stays as
 * written, so no reader loses an anchor it keeps there. The CR stays in the text, and a second call on the output changes nothing (the answer on
 * amalit-server#9922, comment 8271672431). The pass and its reference copy are held to the same rows.
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd as pass, tryCloseFenceAtEnd } from './unterminatedHtml.js';
import { neutraliseBodyEnd as reference } from '../../test/bodyEndReference.js';
import { losers } from '../../test/specDocumentDifferential.js';

const NOBODY = (): void => undefined;

/** Bodies that threw on main: a line the list-marker test takes for an item line and the marker regex cannot split, under each walk that reads the marker. */
const ROWS: ReadonlyArray<[label: string, body: string]> = [
  ['itemFenceEndedBefore: a bare CR, then an indented fence', '- i\r ```\n  ~~~\n```'],
  ['itemFenceEndedBefore: a bare CR right before the fence', '- i\r```\n  ```\n```'],
  ['itemFenceEndedBefore: an empty marker, then a letter', '* \rx\n  ```\n~~~'],
  ['itemFenceEndedBefore: a heading after the marker', '- \r# \n  ~~~\n```'],
  ['itemFenceEndedBefore: an ordered marker', '1. \rx\n  ```\n```'],
  ['fenceHeldByItemBelowMarker: a bare CR after a nested marker', '- - -\n  * x\r1) \n  ```\n```'],
  ['fenceHeldByItemBelowMarker: a bare CR inside the marker run', '> \n   - \rx\n  ~~~\n~~~'],
  // `.` does not match U+2028 and U+2029 either: the same throw, on main, with no CR in the body.
  ['itemFenceEndedBefore: U+2028 in place of the CR', '- i\u2028 ```\n  ~~~\n```'],
  ['itemFenceEndedBefore: U+2029 in place of the CR', '* \u2029x\n  ```\n~~~'],
];

/** The rows whose bare CR is a line end to the readers and the models of #9975 answer for: all three readers lose the anchor as written, none on the output. */
const ANSWERED_BY_9975: ReadonlySet<string> = new Set(['- i\r```\n  ```\n```']);

describe.each([['the pass', pass], ['its reference copy', reference]] as const)('#9922 %s', (_name, run) => {
  it.each(ROWS)('%s: the first call and the second call on its output do not throw, and the second changes nothing', (_label, body) => {
    let noCloser = 0;
    let first = '';
    expect(() => { first = run(body, () => { noCloser += 1; }); }).not.toThrow();
    let second = '';
    expect(() => { second = run(first, NOBODY); }).not.toThrow();
    expect(second).toBe(first);
    // The walk cannot read the marker line, so no closer is one it can stand behind: the body stays as written (the CR in it too, never turned into
    // a line end), and the lint, which takes this as "no closer", reports it.
    // #9975 (Victor's ruling on #10085: all three readers end a line at a bare CR): where the line-by-line models read the body, they answer, and the closer keeps the anchor.
    expect(first).toBe(ANSWERED_BY_9975.has(body) ? `${body}\n\`\`\`` : body);
    expect(noCloser).toBeGreaterThan(0);
    // No reader that keeps the anchor on the body as written loses it on the output.
    const before = losers(body);
    expect(losers(first).filter((r) => !before.includes(r))).toEqual([]);
  });
});

describe('#9922 the internal answer never leaves as text', () => {
  it.each(ROWS)('%s: tryCloseFenceAtEnd gives no sentinel', (_label, body) => {
    for (const legacy of [false, true]) expect(tryCloseFenceAtEnd(body, legacy) ?? '').not.toContain('\u0000');
  });
});

describe('#9922 the pass and its reference copy answer alike (a drift check: the copy is a hand-kept twin with the same change, so this catches one copy moving, not a wrong fix)', () => {
  it.each(ROWS)('%s', (_label, body) => {
    expect(pass(body, NOBODY)).toBe(reference(body, NOBODY));
  });
});

/** A seeded corpus of list, fence and bare-CR bodies: the shapes the walk reads as item lines. */
const FRAGMENTS = [
  '- i', '- ', '* ', '1. ', '  ', '```', '~~~', '  ```', '  ~~~', '    ', 'x', '<x>', '> ', '- - -', '# ', '   - ', '  * x', '1) ', '  <x>', '<div>', '  text', 'text',
];
const SEPARATORS = ['\n', '\n', '\r', '\r\n', '\r'];
function* bodies(seed: number, count: number): Generator<string> {
  let s = seed >>> 0;
  const rnd = (): number => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  for (let n = 0; n < count; n += 1) {
    const len = 2 + Math.floor(rnd() * 6);
    let body = '';
    for (let k = 0; k < len; k += 1) {
      body += FRAGMENTS[Math.floor(rnd() * FRAGMENTS.length)];
      if (k < len - 1) body += SEPARATORS[Math.floor(rnd() * SEPARATORS.length)];
    }
    yield body;
  }
}

describe('#9922 a random run of bodies with bare CRs', () => {
  it.each([['the pass', pass], ['its reference copy', reference]] as const)('%s throws on none of 10,000 bodies, on the first call or on its output', (_name, run) => {
    let bare = 0;
    const thrown: string[] = [];
    for (const body of bodies(2, 10_000)) {
      if (/\r(?!\n)/.test(body)) bare += 1;
      try {
        // A second call may still move a body that never threw (one such body is in this seed's larger run, left as it was: nothing changes for a bare-CR body that does not throw on main). Only the throw is asked here; the rows above ask for idempotence.
        run(run(body, NOBODY), NOBODY);
      } catch {
        if (thrown.length < 3) thrown.push(JSON.stringify(body));
      }
    }
    expect(bare).toBeGreaterThan(6_000); // not vacuous: most bodies carry a bare CR
    expect(thrown).toEqual([]);
  }, 300_000);
});
