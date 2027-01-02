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
  // is still the item's. `fenceStandsOutsideItem` honours that indent, and since #9800 so does `fenceHeldByItemBelowMarker` (an item-ending line is
  // one left of the item's content column), so such a body gets its closer like its plain twin. Reading the quote line as item-ending whatever its indent
  // (the former `ITEM_ENDING_LINE` test with no column) turns these rows red again (#9800's pins hold the readers and the second pass).
  it.each([
    ['three backticks', `- a\n  > q\n  ~~~\n# h\n  ${F}`, F],
    ['four backticks', `- a\n  > q\n  ~~~\n# h\n  ${F}\``, `${F}\``],
  ])('the indented quote line above the held fence, %s (was KNOWN UNFIXED, #9800): the pass appends the closer and no reader loses the anchor', (_name, body, closer) => {
    expect(losers(body)).toEqual(['commonmark', 'markdownIt', 'marked']);
    expect(pass(body)).toBe(`${body}\n${closer}`);
    expect(referencePass(body, () => {})).toBe(pass(body));
    expect(losers(pass(body))).toEqual([]);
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

  // #9804 (Victor's ruling: all three readers keep the anchor): the run a tab follows closes the fence in commonmark.js and markdown-it and not in marked, so the one closer
  // the pass tries leaves marked with a fence open, and the body gets two lines: the run with a letter after it (text in the fence CommonMark holds open, the opener of a fence
  // in marked), then the run. The four bodies were KNOWN UNFIXED rows (from #9686 item 1) that lost the anchor in commonmark.js and markdown-it.
  for (const [body, run] of [
    [tabCloserThenFence, '~~~'],
    ['- a\n> q\n  ~~~\n~~~\t\nx\n  ~~~', '~~~'],
    [`- a\n> q\n  ${F}\n${F}\t\n  ${F}`, F],
    ['- a\n> q\n  ~~~\n   ~~~\t\n  ~~~', '~~~'],
    ['- a\n> q\n  ~~~\n~~~ \t\n  ~~~', '~~~'], // a space and a tab after the run
  ] as const) {
    const closed = `${body}\n${run}x\n${run}`;
    it(`the tab-ended closer body gets two closing lines and no reader loses the anchor: ${JSON.stringify(body)}`, () => {
      expect(losers(body)).not.toEqual([]);
      expect(closeFenceAfterEndedItemForTests(body, false)).toBe(closed);
      expect(pass(body)).toBe(closed);
      expect(referencePass(body, () => {})).toBe(closed);
      expect(losers(pass(body))).toEqual([]);
    });
    it(`a second run leaves the two closing lines as they are: ${JSON.stringify(body)}`, () => {
      expect(pass(closed)).toBe(closed);
      expect(referencePass(closed, () => {})).toBe(closed);
    });
  }
});

describe('#10031 the two-line closer is for any body where the one closer fails, not only after a tab (Victor, cor:spc:030:02 (b))', () => {
  // marked also closes a fence on a run the OTHER fence character follows (`~~~` then a backtick): CommonMark and markdown-it read that line as text and keep the fence open, so the
  // one closer fails as it does after a tab, and the same two lines keep all three readers. Adding back the `tabEnded` requirement turns every row here red (the body stays as written).
  const rows: Array<[string, string, string]> = [
    ['a heading above a tilde fence and a tilde run with a backtick after it', '- a\n# q\n  ~~~\n  ~~~`', '~~~'],
    ['a quote above a backtick fence and a backtick run with a tilde after it', `- a\n> q\n  ${F}\n  ${F}~`, F],
    ['the same with a plain line above and below the run', `- a\n> q\n  ${F}\nx\n  ${F}~\nx`, F],
  ];
  it.each(rows)('%s: the pass appends the two lines and no reader loses the anchor', (_name, body, run) => {
    const closed = `${body}\n${run}x\n${run}`;
    expect(losers(body)).toEqual(['commonmark', 'markdownIt']); // marked closes on the run, the other two do not
    expect(closeFenceAfterEndedItemForTests(body, false)).toBe(closed);
    expect(referenceCloseFenceAfterEndedItem(body, false)).toBe(closed);
    expect(pass(body)).toBe(closed);
    expect(referencePass(body, () => {})).toBe(closed);
    for (const reader of Object.keys(readers)) expect(losers(pass(body)).includes(reader), `${reader} keeps the anchor`).toBe(false);
    expect(pass(closed)).toBe(closed); // a second run changes nothing
  });
});

describe('#10031 the guard before the two-line closer: a body the walk reads as keeping the anchor is left as it is', () => {
  // The two lines are written only where commonmark's and marked's walks read the body as losing the anchor as written (`hidden(text, ...)`). Here the walks read it as live, so the
  // function answers the body as it is. Dropping the guard (so the two lines are written whenever the one closer fails) turns both rows red, in the pass and in the copy. The readers
  // themselves lose the anchor in commonmark.js and markdown-it here (the walk and the readers part on the second tab-ended run), and the whole pass writes the same two lines by another
  // route, so no body exists where all three readers keep the anchor and only this guard holds the pass back: this pins the function's own answer, not the pass's.
  const walkLive = `- a\n  ${F}\n~~~\t\n  ${F}\n   ~~~\t\n  ~~~`;
  it.each([
    ['the pass', closeFenceAfterEndedItemForTests],
    ['the copy in bodyEndReference.ts', referenceCloseFenceAfterEndedItem],
  ])('%s answers the body as it is', (_which, closeFn) => {
    expect(closeFn(walkLive, false)).toBe(walkLive);
  });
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
  // A body the closing branch refuses at the final confirmation (neither the one closer nor the two lines of #9804 keep the anchor): its tail holds a fence line of the other character.
  const refused = '- a\n> q\n  ~~~\n~~~\t\n  ~~~\n```\n  ~~~\n  ~~~';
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
      expect(closeFenceAfterEndedItemFn(refused, false)).toBe(refused);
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
