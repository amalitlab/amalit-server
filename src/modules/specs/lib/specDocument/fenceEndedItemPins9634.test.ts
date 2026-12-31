/**
 * #9634 (the deferred P3s of #9558, closing #9524): pins for `closeFenceAfterEndedItem` and its helpers in `unterminatedHtml.ts`. No behaviour changes.
 * Each pin names the production line whose removal turns it red (run by hand as a mutant when the pin was written).
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import {
  neutraliseBodyEnd,
  closeFenceAfterEndedItemForTests,
  itemContinuationFencesForTests,
  itemLinesScannedForTests,
  SETTLED_FOR_TESTS,
} from './unterminatedHtml.js';
import {
  neutraliseBodyEnd as referencePass,
  closeFenceAfterEndedItemForTests as referenceCloseFenceAfterEndedItem,
  itemContinuationFencesForTests as referenceItemContinuationFences,
} from '../../test/bodyEndReference.js';

const parser = new commonmark.Parser();
const html = new commonmark.HtmlRenderer();
const md = new MarkdownIt({ html: true });
const readers: Record<string, (source: string) => string> = {
  commonmark: (source) => html.render(parser.parse(source)),
  markdownIt: (source) => md.render(source),
  marked: (source) => marked.parse(source, { async: false }),
};
function keepsAnchor(body: string, render: (source: string) => string): boolean {
  const page = render(`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`);
  const { document } = parseHTML(`<!doctype html><html><body>${page}</body></html>`);
  const a = document.getElementById('srv-a');
  return a !== null && a.tagName === 'A' && [...a.attributes].length === 1 &&
    a.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,template') === null && (document.body.textContent ?? '').includes('Heading Z');
}
const losers = (body: string): string[] => Object.entries(readers).filter(([, render]) => !keepsAnchor(body, render)).map(([name]) => name);
const pass = (body: string): string => neutraliseBodyEnd(body, () => {});
const F = '```';

describe('#9634 (1) fenceHeldByItemBelowMarker: an item-ending line WITH indent above the held fence', () => {
  // `  > q` is indented to the item's content column, so CommonMark keeps it inside the item (a quote in the item), and the fence line below it
  // is still the item's. `fenceStandsOutsideItem` honours that indent; `fenceHeldByItemBelowMarker` does not (ITEM_ENDING_LINE allows 0-3 columns
  // of indent and answers "an item-ending line: not held"). The conservative answer is intended: a body with such a line is left as it is.
  // Removing the ITEM_ENDING_LINE test from `fenceHeldByItemBelowMarker` turns the first row red (the closer is appended).
  it('the fence the item holds sits below an indented quote line: the body stays as it is, in the pass and in the mirror', () => {
    const body = `- a\n  > q\n  ~~~\n# h\n  ${F}`;
    expect(pass(body)).toBe(body);
    expect(referencePass(body, () => {})).toBe(body);
  });

  // KNOWN UNFIXED (#9800, from #9686 item 1): the conservative answer leaves the anchor lost. All three readers hide it, before and after the pass, so
  // the pass does not help here. When a fix closes this gap, the first assertion below turns red and reads as the gap closing: change it to `[]` then; the second (`pass(body)` is the body) and the third (the copy's output is the body) go red too once the fix writes a closer, so update all three together.
  it.each([
    ['three backticks', `- a\n  > q\n  ~~~\n# h\n  ${F}`],
    ['four backticks', `- a\n  > q\n  ~~~\n# h\n  ${F}\``],
  ])('KNOWN UNFIXED (#9800): the indented quote line above the held fence, %s: the pass writes nothing and commonmark.js, markdown-it and marked all lose the anchor', (_name, body) => {
    expect(losers(pass(body))).toEqual(['commonmark', 'markdownIt', 'marked']);
    expect(pass(body)).toBe(body);
    expect(referencePass(body, () => {})).toBe(body); // the copy answers as the pass does (#9834), so a drift of the copy on these bodies is pinned
  });

  it('the same body with a plain line in place of the indented quote line gets its closer (so the indented line is the difference)', () => {
    const body = `- a\n  x\n  ~~~\n# h\n  ${F}`;
    expect(pass(body)).toBe(`${body}\n${F}`);
    expect(referencePass(body, () => {})).toBe(`${body}\n${F}`);
    expect(losers(body)).toEqual(['commonmark', 'markdownIt', 'marked']);
    expect(losers(pass(body))).toEqual([]);
  });
});

describe('#9634 (2) the final confirmation and the settledOnly guards of closeFenceAfterEndedItem', () => {
  // This scan closes a fence with a run followed by blanks and tabs (`~~~\t`); marked does not read it as a closer (CommonMark does), so it still
  // holds the fence open and hides the next anchor. A closer judged from this scan alone would be wrong.
  const tabCloser = '- a\n> q\n  ~~~\n~~~\t';
  const tabCloserThenFence = '- a\n> q\n  ~~~\n~~~\t\n  ~~~';

  it('settledOnly: all fences closed by this scan, but a reader still hides the anchor: the text is not settled (the reader guard)', () => {
    // Replacing the reader check of the settledOnly branch by `SETTLED` turns this red.
    expect(losers(tabCloser)).not.toEqual([]);
    expect(closeFenceAfterEndedItemForTests(tabCloser, true)).toBe(tabCloser);
  });

  it('settledOnly: a text this pass closed, whose fences the readers all close, is settled', () => {
    const closed = '- a\n> q\n  ~~~\n~~~';
    expect(losers(closed)).toEqual([]);
    expect(closeFenceAfterEndedItemForTests(closed, true)).toBe(SETTLED_FOR_TESTS);
  });

  for (const body of [tabCloserThenFence, '- a\n> q\n  ~~~\n~~~\t\nx\n  ~~~', `- a\n> q\n  ${F}\n${F}\t\n  ${F}`, '- a\n> q\n  ~~~\n   ~~~\t\n  ~~~']) {
    it(`the final confirmation: the closer is appended only where both readers then keep the anchor: ${JSON.stringify(body)}`, () => {
      // `return t` in place of the double check turns every row red: the appended run does not rescue the body, and the text is returned as it is.
      expect(closeFenceAfterEndedItemForTests(body, false)).toBe(body);
      expect(pass(body)).toBe(body);
      expect(referencePass(body, () => {})).toBe(body);
    });

    // KNOWN UNFIXED (#9804, from #9686 item 1; it waits on a ruling on which readers bind): the body stays as written, and CommonMark's two readers (commonmark.js and markdown-it) still lose the next
    // anchor; marked keeps it. A fix that closes the gap turns this red: change the list to `[]` then.
    it(`KNOWN UNFIXED (#9804): commonmark.js and markdown-it still lose the anchor after the pass: ${JSON.stringify(body)}`, () => {
      expect(losers(pass(body))).toEqual(['commonmark', 'markdownIt']);
    });
  }
});

describe('#9634 (3) the ITEM_SCAN_LINES window', () => {
  // The marker line stands `d` lines above the fence line: `- a` (line 0), `> q`, d - 2 plain lines, the fence line. 200 is the window.
  const withDistance = (d: number): string => `- a\n> q\n${'x\n'.repeat(d - 2)}  ~~~`;

  for (const d of [199, 200]) {
    it(`the marker ${d} lines above the fence line is seen: the item ended, the closer is appended`, () => {
      const body = withDistance(d);
      expect(pass(body)).toBe(`${body}\n~~~`);
      expect(referencePass(body, () => {})).toBe(`${body}\n~~~`);
    });
  }

  it('the marker 201 lines above the fence line is out of the window: the body stays as it is, in the pass and in the mirror', () => {
    const body = withDistance(201);
    expect(pass(body)).toBe(body);
    expect(referencePass(body, () => {})).toBe(body);
  });

  it('linear: the lines read above fence lines grow with the number of fence lines, not with the square (counted, no clock)', () => {
    const body = (n: number): string => `- a\n${'  ~~~\n  x\n'.repeat(n)}  ~~~`;
    const lines = (n: number): number => {
      const before = itemLinesScannedForTests();
      pass(body(n));
      return itemLinesScannedForTests() - before;
    };
    const small = lines(1000);
    const large = lines(2000);
    expect(small).toBeGreaterThan(0);
    // Doubling the fence lines doubles the lines read (the window is bounded); a scan that grew with the body would quadruple it.
    expect(large / small).toBeLessThan(2.2);
    expect(large / small).toBeGreaterThan(1.8);
    // And each read is bounded by the window: two loops of at most ITEM_SCAN_LINES lines per fence line judged, per call of the judge.
    const fenceLines = 2001;
    expect(large).toBeLessThanOrEqual(fenceLines * 2 * 200 * 4);
  });
});

describe('#9634 (4) settledOnly gives back the item-fence flag as it found it', () => {
  const settledText = '- a\n> q\n  ~~~\n~~~';
  it('flag set by the caller: still set after the settled answer', () => {
    itemContinuationFencesForTests.set(true);
    try {
      expect(closeFenceAfterEndedItemForTests(settledText, true)).toBe(SETTLED_FOR_TESTS);
      expect(itemContinuationFencesForTests.get()).toBe(true);
    } finally {
      itemContinuationFencesForTests.set(false);
    }
  });
  it('flag clear: clear after', () => {
    itemContinuationFencesForTests.set(false);
    expect(closeFenceAfterEndedItemForTests(settledText, true)).toBe(SETTLED_FOR_TESTS);
    expect(itemContinuationFencesForTests.get()).toBe(false);
  });
});

describe.each([
  ['the pass', closeFenceAfterEndedItemForTests, itemContinuationFencesForTests],
  ['the copy in bodyEndReference.ts (#9834)', referenceCloseFenceAfterEndedItem, referenceItemContinuationFences],
])('#9686 (4) the closing branch of closeFenceAfterEndedItem gives back the item-fence flag as it found it: %s', (_which, closeFenceAfterEndedItemFn, flag) => {
  // A body whose closer the branch appends (the plain line, not the quote, is what lets the item's fence hold): `- a` / `  x` / `  ~~~` / `# h` / a fence run.
  const closable = `- a\n  x\n  ~~~\n# h\n  ${F}`;
  // Removing the `previous` restore from the closing branch (the branch ending in `itemContinuationFences = false`) turns the first two rows red, in the pass and in the copy.
  it('flag set by an outer reading: still set after the closer is appended', () => {
    flag.set(true);
    try {
      expect(closeFenceAfterEndedItemFn(closable, false)).toBe(`${closable}\n${F}`);
      expect(flag.get()).toBe(true);
    } finally {
      flag.set(false);
    }
  });
  it('flag set by an outer reading: still set when the closer is refused (the final confirmation fails)', () => {
    flag.set(true);
    try {
      expect(closeFenceAfterEndedItemFn('- a\n> q\n  ~~~\n~~~\t\n  ~~~', false)).toBe('- a\n> q\n  ~~~\n~~~\t\n  ~~~');
      expect(flag.get()).toBe(true);
    } finally {
      flag.set(false);
    }
  });
  it('flag clear: clear after, whether the closer is appended or not', () => {
    flag.set(false);
    expect(closeFenceAfterEndedItemFn(closable, false)).toBe(`${closable}\n${F}`);
    expect(flag.get()).toBe(false);
  });
});
