/**
 * #7388 (hrn:node:hadronmemory.com:specs:cor:spc:030:02, half (a), Decided by Holger 2026-11-25): the spec lint reports a
 * body whose end the assembled document would have to escape or close. The lint asks the assembly's own function
 * (`judgeBodyEnd`), so the two agree about what "unterminated" means.
 */
import { describe, expect, it, vi } from 'vitest';
import type { judgeBodyEnd as JudgeBodyEnd } from './specDocument/render.js';
import { BODY_END_MAX_CHARS, BODY_END_REQUEST_BUDGET_MS, SPEC_LINT_MAX_FINDINGS, lintSpec, newBodyEndBudget, useBodyEndClock, type SpecLintFinding } from './specLint.js';
import { retirementBanner } from './retireSpecText.js';
import { anchorOf, renderSpecDocument, storedLineOf, type DocPart, type LinkResolution } from './specDocument/render.js';

// #7780: the judgement the lint asks for is replaced for one test (a judgement that throws), by the real one everywhere else.
const judging = vi.hoisted(() => ({ fail: null as Error | null }));
vi.mock('./specDocument/render.js', async (importActual) => {
  const actual = await importActual<typeof import('./specDocument/render.js')>();
  const judgeBodyEnd: typeof JudgeBodyEnd = (stored) => { if (judging.fail) throw judging.fail; return actual.judgeBodyEnd(stored); };
  return { ...actual, judgeBodyEnd };
});

const spec = (content: string, extra: Record<string, unknown> = {}) =>
  ({ loc: 'cor:api:120:03', name: 'Format: X [cor:api:120:03]', role: 'spec.format', content, ...extra });
const open = (content: string, extra: Record<string, unknown> = {}): SpecLintFinding[] =>
  lintSpec(spec(content, extra)).filter((f) => f.rule === 'BODY_END_UNTERMINATED');

/** What the assembled document shows as this body (the part's own block, without its heading and state line). */
const shown = (body: string, links: ReadonlyMap<string, LinkResolution> = new Map()): string => {
  const part = (loc: string, name: string, b: string): DocPart =>
    ({ loc, name, body: b, isPlaceholder: false, superseded: false, supersededBy: [], approval: { state: 'NOT_APPROVED' } });
  const doc = renderSpecDocument({
    memory: 'a:b', renderedAt: new Date(0), feature: part('cor:api:120', 'Feature: F', 'F.'),
    parts: [part('cor:api:120:03', 'Format: X', body)], links,
  });
  return doc.slice(doc.indexOf('Approval: NOT_APPROVED', doc.indexOf(anchorOf('cor:api:120:03'))) + 'Approval: NOT_APPROVED\n\n'.length, -1);
};

/** The three bodies of #7376. */
const BODIES_7376: [string, string][] = [
  ['a closed fence with an info string before the block', '```js\ncode\n```\n</x>\n- a\n\n  ~~~'],
  ['the same with a textarea end tag as the block opener', '```js\ncode\n```\n</textarea>\n- a\n\n  ~~~'],
  ['a tab-indented opening fence', '\t```\ncode\n```\n</x>\n- a\n\n  ~~~'],
];
const OPEN: [string, string][] = [
  ['an open tag', 'Text.\n\n<pre x='],
  ['an open quoted value', 'Text.\n\n<div title="a'],
  ['an open comment', 'Text.\n\n<!-- later'],
  ['a raw-text element with no end tag', 'Text.\n\n<script>\nlet a = 1;'],
  ['an open code fence', 'Text.\n\n```js\ncode'],
  ['an open fence under a rule of spaced dashes (#7716)', 'T.\n\n- - -\n\n  ```'],
  ['an open fence under a rule of spaced stars (#7716)', 'T.\n\n* * *\n\n  ```'],
];
/**
 * A body the pass has no closing lines for, so the document shows it as authored: marked closes the first fence on the tilde closer and holds the
 * last one in the item, CommonMark holds the first fence open (unterminatedHtml7708.test.ts pins it). It was the body of #7593 until that was fixed,
 * then the tab-closer KNOWN LIMIT of #7583 until #7708 closed it ({@link CLOSED_BY_7708}), then the fence of #9682's "only G" case until that closed it.
 * Then a body from a generated run (five fence-line shapes, the pass finds no closer and the three readers do not all keep the anchor): both open fences, #9683's "both open" case.
 * #9975 closed that one (its models read it); this body is one the models give no answer for, a tab after a closing run (marked reads it as text, CommonMark as a closer), so
 * the pass still finds no closer: from the same generated run, the tab-closer shape of #7708 with two fences it cannot pair.
 */
const NO_CLOSER = '  ~~~\t\n- b\n~~~~\t\n  ```';
/** #7708: a tab after the closer closes for CommonMark, not for marked; the document now closes both readers' fences, and the authored body is still open. */
const CLOSED_BY_7708 = '```\ncode\n  ```\t\n</x>\n- a\n\n  ~~~';
const CLOSED: [string, string][] = [
  ['a closed pre', 'Text.\n\n<pre x="1">a</pre>'],
  ['a closed comment', 'Text.\n\n<!-- later -->'],
  ['a closed script', 'Text.\n\n<script>\nlet a = 1;\n</script>'],
  ['a closed fence', 'Text.\n\n```js\ncode\n```'],
  ['an open tag shown as code', 'Text with `<pre x=` in it.\n\n```html\n<pre x=\n```'],
  ['a comparison in prose', 'It holds while a < b.'],
  ['a fence held by a nested list item (#7716)', 'T.\n\n- -\n\n  ```'],
];

describe('#7388 a body that ends inside an unterminated construct is reported', () => {
  it.each([...BODIES_7376, ...OPEN])('%s is one ERROR', (_name, body) => {
    expect(open(body)).toEqual([expect.objectContaining({ citation: 'cor:api:120:03', severity: 'ERROR', sentence: null })]);
  });

  it.each(CLOSED)('%s has no finding', (_name, body) => {
    expect(lintSpec(spec(body))).toEqual([]);
  });

  it.each([...BODIES_7376, ...OPEN, ...CLOSED])('%s: the lint reports it exactly when the assembled document rewrites it', (_name, body) => {
    expect(open(body).length > 0).toBe(shown(body) !== body);
  });

  // #7780 item 2: the lint and the document share one text (`bodyBeforeEndPass`); a corpus of bodies built from pieces, none of which the document
  // cleans, shows that whenever the document rewrites a body the lint has reported it.
  it('a corpus of 600 bodies: whenever the document rewrites one, the lint reports it', () => {
    const pieces = ['Text.', '<pre x=', '<!-- c', '-->', '```js', '```', '~~~', '<div title="a', '"', '</pre>', '<pre x="1">a</pre>', '- a', '  ```', '</x>', '<b>', '<![CDATA[', '`a <i x=`'];
    let seed = 7780;
    // mulberry32: every bit is mixed, so every piece and every size is drawn about as often as any other
    const next = (n: number): number => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n); };
    let rewritten = 0;
    for (let k = 0; k < 600; k += 1) {
      const lines: string[] = [];
      for (let n = 1 + next(6); n > 0; n -= 1) { if (lines.length > 0 && next(3) === 0) lines.push(''); lines.push(pieces[next(pieces.length)]!); }
      const body = lines.join('\n');
      if (shown(body) !== body) { rewritten += 1; expect(open(body).length > 0, JSON.stringify(body)).toBe(true); }
    }
    // the corpus is no vacuous one: it holds bodies the document rewrites, and bodies it does not
    expect(rewritten).toBeGreaterThan(50);
    expect(rewritten).toBeLessThan(550);
  });

  // The document changes these bodies anyway (heading level, link text, NUL), so the escape itself is what is compared.
  it.each([
    ['a construct in a heading', '## A <pre x=', true],
    ['a link before the construct', 'See [[cor:api:120:04|the rule]].\n\n<pre x=', true],
    ['a link inside the construct', '<pre title="[[cor:api:120:04]]', true],
    ['a NUL inside the construct', 'Text.\n\n<pre\u0000 x=', true],
    ['a link, a heading and a NUL, all closed', '## A\u0000\n\n<pre x="1">[[cor:api:120:04]]</pre>', false],
  ])('%s: the lint and the document agree', (_name, body, isOpen) => {
    expect(shown(body).includes('&lt;')).toBe(isOpen);
    expect(open(body)).toHaveLength(isOpen ? 1 : 0);
  });

  // The document shows a resolved link as Markdown, the lint reads it as text.
  it.each([
    ['before the construct', 'See [[cor:api:120:04|the rule]].\n\n<pre x=', true],
    ['inside the construct', '<pre title="[[cor:api:120:04]]', true],
    ['inside a closed construct', '<pre title="1">[[cor:api:120:04]]</pre>', false],
  ])('a link the reader can follow, %s: the lint and the document agree', (_name, body, isOpen) => {
    const doc = shown(body, new Map([['cor:api:120:04', { kind: 'external', url: 'https://example.com/n', label: 'N' }]]));
    expect(doc).toContain('](https://example.com/n)');
    expect(doc.includes('&lt;')).toBe(isOpen);
    expect(open(body)).toHaveLength(isOpen ? 1 : 0);
  });

  it('an open code fence is reported without a line or a quoted construct', () => {
    const [f] = open('Text.\n\n```js\ncode');
    expect(f).toMatchObject({ line: null });
    expect(f!.message).not.toContain('It opens at');
  });

  it('an open fence the document finds but cannot close (#7583) is reported too, though the document leaves the body as it is', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try { expect(shown(NO_CLOSER)).toBe(NO_CLOSER); } finally { warn.mockRestore(); }
    expect(open(NO_CLOSER)).toEqual([expect.objectContaining({ severity: 'ERROR', line: null })]);
  });

  it('a body the document closes (#7708) is still reported: the authored body leaves its fence open', () => {
    expect(shown(CLOSED_BY_7708)).toBe(CLOSED_BY_7708 + '\n```\n~~~x\n~~~');
    expect(open(CLOSED_BY_7708)).toEqual([expect.objectContaining({ severity: 'ERROR', line: null })]);
  });

  it('names the construct and its line when the server would escape it', () => {
    const [f] = open('# X\n\n\n\nText.\n\n<pre x=\n');
    expect(f).toMatchObject({ line: 7 });
    expect(f!.message).toContain('"<pre x="');
    // the same line twice (the first inside a fence) is told apart by where the pass found it
    expect(open('```\n<pre x=\n```\n\n<pre x=')).toEqual([expect.objectContaining({ line: 5 })]);
  });

  it('judges the part above the closing rule, as the document shows it', () => {
    expect(open('Text.\n\n<pre x=\n\n---\n\n</pre>\n')).toHaveLength(1);
    expect(open('Text.\n\n---\n\n<pre x=\n')).toEqual([]);
    // a copy of the line below the rule is not judged, so the line above it is still the only one
    expect(open('Text.\n\n<pre x=\n\n---\n\n<pre x=\n')).toEqual([expect.objectContaining({ line: 3 })]);
  });

  it('reads the stored line endings, not normalised ones', () => {
    expect(open('Text.\r\n\r\n<pre x=\r\n')).toHaveLength(1);
    expect(open('Text.\r\n\r\n```js\r\ncode\r\n```\r\n')).toEqual([]);
    // a bare CR ends a line for all three readers (cor:spc:030:02 (b), Victor's ruling on #10085), so the tildes open a fence, as in the LF twin below
    expect(shown('p\r~~~\n')).toBe('p\r~~~\n~~~');
    expect(open('p\r~~~\n')).toHaveLength(1);
    expect(open('p\n~~~\n')).toHaveLength(1);
  });

  it('a Rule can carry this finding beside a missing Why; a node that is no spec has none', () => {
    expect(lintSpec(spec('# R\n\n<pre x=', { role: 'spec.rule' })).map((f) => f.rule)).toEqual(['RULE_WHY_MISSING', 'BODY_END_UNTERMINATED']);
    expect(lintSpec({ loc: 'notes:todo', name: 'Todo', content: '<pre x=' })).toEqual([]);
  });

  // #7719 item 6 (cor:spc:030:02): the document shows a retired Feature's body first, so its open end swallows the next part like any other.
  describe('a retired spec', () => {
    const banner = retirementBanner({ form: 'RESCIND', withdrawn: false, date: '2026-12-21', reason: 'old', successor: null });
    it.each([
      ['tagged superseded, a Feature', 'Text.\n\n<pre x=', { tags: ['superseded'], role: 'spec.feature' }],
      ['tagged superseded, a part with an open fence', 'Text.\n\n```js\ncode', { tags: ['superseded'] }],
    ])('%s: its open end is reported, as for a spec that is not retired', (_name, body, extra) => {
      const [found] = open(body, extra);
      expect(found).toMatchObject({ rule: 'BODY_END_UNTERMINATED', severity: 'ERROR' });
      const [alike] = open(body, { ...extra, tags: [] });
      expect(found).toEqual(alike);
    });

    it('carrying the retirement banner is the same; a closed body has no finding', () => {
      expect(lintSpec(spec(`# F\n\n${banner}\n\n<pre x=`)).map((f) => f.rule)).toEqual(['BODY_END_UNTERMINATED']);
      expect(lintSpec(spec('Text.\n\n<pre x="1">a</pre>', { tags: ['superseded'] }))).toEqual([]);
    });

    it('its Why section and its restricting sentences are still not judged', () => {
      const body = '# Rule Spec: A\n\nX is excluded from the list.\n\n<pre x=';
      expect(lintSpec(spec(body, { role: 'spec.rule' })).map((f) => f.rule)).toEqual(['RULE_WHY_MISSING', 'BODY_END_UNTERMINATED', 'LIMIT_WITHOUT_REASON']);
      expect(lintSpec(spec(body, { role: 'spec.rule', tags: ['superseded'] })).map((f) => f.rule)).toEqual(['BODY_END_UNTERMINATED']);
    });

    it('is charged to the request budget and can be reported as not checked', () => {
      const spent = { spentMs: BODY_END_REQUEST_BUDGET_MS, now: () => 0 };
      expect(lintSpec(spec('Text.\n\n<pre x=', { tags: ['superseded'] }), spent).map((f) => f.rule)).toEqual(['BODY_END_NOT_CHECKED']);
    });

    // #7780 item 11: a retired spec spends request budget like any other, so many of them can push the live specs after them into the WARNING.
    it('many retired specs can leave the live specs after them not checked', () => {
      let t = 0;
      const budget = { spentMs: 0, now: () => { t += BODY_END_REQUEST_BUDGET_MS / 2; return t; } };
      const retired = (): string[] => lintSpec(spec('Text.\n\n<pre x="1">a</pre>', { tags: ['superseded'] }), budget).map((f) => f.rule);
      expect([retired(), retired()]).toEqual([[], []]);
      expect(lintSpec(spec('Text.\n\n<pre x='), budget).map((f) => f.rule)).toEqual(['BODY_END_NOT_CHECKED']);
    });
  });

  // #7719 item 5: only the construct is quoted, never the text before it on its line.
  it('quotes the construct from where it opens, not the whole line', () => {
    const [f] = open('Text.\n\nSome text <pre x=');
    expect(f!.message).toContain('It opens at "<pre x=".');
    expect(f!.message).not.toContain('Some text');
  });

  // #7719 item 3: the line is the stored line, mapped back from the one the document shows.
  it.each([
    ['a heading the document moves down a level, with the same text in a fence above', '# T\n\n```\n### Z <pre x=\n```\n\n## Z <pre x=', 7],
    ['the title and blank runs the document drops', '# Title\n\n\n\nText.\n\n\n\n<pre x=', 9],
    ['a spec-core divider line the document drops', '<div class="spec-core"></div>\nText.\n<pre x=', 3],
    ['CRLF line ends', 'Text.\r\n\r\n<pre x=', 3],
    ['a bare CR above counts as a line end, as in the other findings', 'a\rb\n\n<pre x=', 4],
    ['a NUL on the line', 'Text.\n\n<pre\u0000 x=', 3],
    ['the construct on the first line', '<pre x=', 1],
    ['text below the closing rule', 'Text.\n\n<pre x=\n\n---\n\n<pre x=', 3],
    // #7780 item 4: a link on an earlier line is read as text and keeps the line count
    ['a link on an earlier line', 'See [[cor:api:120:04|the rule]] and [[cor:api:120:05]].\n\n\n<pre x=', 4],
    ['a link in the title line the document drops', '# See [[cor:api:120:04]]\n\n<pre x=', 3],
  ])('names the stored line: %s', (_name, body, line) => {
    expect(open(body)).toEqual([expect.objectContaining({ line })]);
  });

  // #7780 item 5: the pass judges the stored text with each NUL as U+FFFD (as the document does), so a NUL inside a rule makes it no closing rule, and the
  // text below it is judged and counted in the same body.
  it('judges the stored text the pass judged: a NUL inside the closing rule leaves it no rule', () => {
    expect(open('Text.\n\n---\u0000\n\n<pre x=\n')).toEqual([expect.objectContaining({ line: 5 })]);
    expect(open('Text.\n\n---\n\n<pre x=\n')).toEqual([]);
  });

  // #7780 item 4: a line the origins cannot name is no line, never a silent line 1.
  it.each([
    ['an index past the last line', 'a\nb', 2, null],
    ['an index below the first', 'a\nb', -1, null],
    ['no index', 'a\nb', undefined, null],
    ['not a whole number', 'a\nb', NaN, null],
    ['the first line', 'a\nb', 0, 1],
    ['a line below a CRLF and a bare CR', 'a\r\nb\rc\nd', 2, 4],
  ])('a stored line from an origin: %s', (_name, text, index, line) => {
    expect(storedLineOf(text, index)).toBe(line);
  });

  it('a body at the length limit, of each hard shape, is judged within the request budget', () => {
    for (const unit of ['<a ', '<pre x=', '<!-- ', '```\n<x', '<div title="', 'text [[a:b:1]] more\n', '- i\n  ```\ncode\n```\n</x>\n', '<p>x</p>\n<!--', '&#x2d;<a id=', '<']) {
      const body = `T.\n\n${unit.repeat(Math.ceil(BODY_END_MAX_CHARS / unit.length))}`.slice(0, BODY_END_MAX_CHARS - 7) + '<pre x=';
      expect(body.length, JSON.stringify(unit)).toBe(BODY_END_MAX_CHARS);
      const budget = newBodyEndBudget();
      expect(lintSpec(spec(body), budget).map((f) => f.rule), JSON.stringify(unit)).toContain('BODY_END_UNTERMINATED');
      // measured at about 14 ms at most; the bound is the whole request budget, about a hundred times that, so only a change in kind breaks it
      expect(budget.spentMs, JSON.stringify(unit)).toBeLessThan(BODY_END_REQUEST_BUDGET_MS);
    }
  });

  it('the clock of a new budget can be replaced without touching performance.now, and is put back', () => {
    const real = performance.now;
    const restore = useBodyEndClock(() => 5);
    try { expect(newBodyEndBudget().now()).toBe(5); expect(performance.now).toBe(real); } finally { restore(); }
    expect(newBodyEndBudget().now()).not.toBe(5);
  });

  // #7780 item 7: a budget keeps the clock it was made with, and replacements restore in any order.
  it('a budget made before a clock replacement keeps its clock, and overlapping replacements restore in any order', () => {
    const before = newBodyEndBudget();
    const first = useBodyEndClock(() => 1);
    const second = useBodyEndClock(() => 2);
    try {
      expect(before.now()).not.toBe(1);
      expect(before.now()).not.toBe(2);
      expect(newBodyEndBudget().now()).toBe(2);
      first();
      expect(newBodyEndBudget().now()).toBe(2);
    } finally { first(); second(); }
    expect(newBodyEndBudget().now()).not.toBe(2);
    expect(newBodyEndBudget().now()).not.toBe(1);
  });

  it('a body too long to judge says so in a WARNING of its own; text below the closing rule does not count', () => {
    const at = (chars: number) => `${`Text.\n\n${'x'.repeat(chars)}`.slice(0, chars - 8)}\n<pre x=`;
    expect(open(at(BODY_END_MAX_CHARS))).toEqual([expect.objectContaining({ severity: 'ERROR' })]);
    expect(lintSpec(spec(at(BODY_END_MAX_CHARS + 1)))).toEqual([
      expect.objectContaining({ rule: 'BODY_END_NOT_CHECKED', severity: 'WARNING', line: null, message: expect.stringContaining('not checked') }),
    ]);
    expect(lintSpec(spec(`Text.\n\n---\n\n${'x'.repeat(BODY_END_MAX_CHARS)}`))).toEqual([]);
  });

  it('once a request has spent its time, its remaining specs are not checked and say so; the first always is', () => {
    let t = 0;
    // every look at the clock is half the budget later, so each judged spec costs half of it
    const budget = { spentMs: 0, now: () => { t += BODY_END_REQUEST_BUDGET_MS / 2; return t; } };
    const rules = Array.from({ length: 4 }, () => lintSpec(spec('Text.\n\n<pre x='), budget).map((f) => [f.rule, f.severity]));
    expect(rules).toEqual([
      [['BODY_END_UNTERMINATED', 'ERROR']], [['BODY_END_UNTERMINATED', 'ERROR']],
      [['BODY_END_NOT_CHECKED', 'WARNING']], [['BODY_END_NOT_CHECKED', 'WARNING']],
    ]);
    // a judgement that throws is charged too
    const thrown = { spentMs: 0, now: budget.now };
    judging.fail = new Error('judging failed');
    try { expect(() => lintSpec(spec('Text.\n\n<pre x='), thrown)).toThrow('judging failed'); } finally { judging.fail = null; }
    expect(thrown.spentMs).toBe(BODY_END_REQUEST_BUDGET_MS / 2);
    // a spec read without a shared budget has its own
    expect(open('Text.\n\n<pre x=')).toHaveLength(1);
  });

  it('is not pushed out by the findings cap', () => {
    const many = Array.from({ length: 300 }, (_, i) => `- Item ${i} is never shown.`).join('\n');
    expect(open(`${many}\n\n<pre x=`)).toHaveLength(1);
    expect(lintSpec(spec(`${many}\n\n<pre x=`))).toHaveLength(SPEC_LINT_MAX_FINDINGS);
  });

  it('a lint read writes no log line about a document nobody assembled', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const body of [...[...BODIES_7376, ...OPEN].map(([, b]) => b), NO_CLOSER]) open(body);
      expect(warn).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });
});
