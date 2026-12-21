/**
 * #7388 (hrn:node:hadronmemory.com:specs:cor:spc:030:02, half (a), Decided by Holger 2026-11-25): the spec lint reports a
 * body whose end the assembled document would have to escape or close. The lint asks the assembly's own function
 * (`judgeBodyEnd`), so the two agree about what "unterminated" means.
 */
import { describe, expect, it, vi } from 'vitest';
import { BODY_END_MAX_CHARS, BODY_END_REQUEST_BUDGET_MS, SPEC_LINT_MAX_FINDINGS, lintSpec, type SpecLintFinding } from './specLint.js';
import { anchorOf, renderSpecDocument, type DocPart, type LinkResolution } from './specDocument/render.js';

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
];
/** The body of #7593: its fence stays open and the pass has no closing lines for it, so the document shows it as authored. */
const NO_CLOSER = '- i\n  ```\ncode\n```\n</x>\n- a\n\n  ~~~';
const CLOSED: [string, string][] = [
  ['a closed pre', 'Text.\n\n<pre x="1">a</pre>'],
  ['a closed comment', 'Text.\n\n<!-- later -->'],
  ['a closed script', 'Text.\n\n<script>\nlet a = 1;\n</script>'],
  ['a closed fence', 'Text.\n\n```js\ncode\n```'],
  ['an open tag shown as code', 'Text with `<pre x=` in it.\n\n```html\n<pre x=\n```'],
  ['a comparison in prose', 'It holds while a < b.'],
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

  it('an open fence the document finds but cannot close (#7593) is reported too, though the document leaves the body as it is', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try { expect(shown(NO_CLOSER)).toBe(NO_CLOSER); } finally { warn.mockRestore(); }
    expect(open(NO_CLOSER)).toEqual([expect.objectContaining({ severity: 'ERROR', line: null })]);
  });

  it('names the construct and its line when the server would escape it', () => {
    const [f] = open('# X\n\n\n\nText.\n\n<pre x=\n');
    expect(f).toMatchObject({ line: 7 });
    expect(f!.message).toContain('"<pre x="');
    // the same line twice cannot be told apart, so no line is guessed
    expect(open('```\n<pre x=\n```\n\n<pre x=')).toEqual([expect.objectContaining({ line: null })]);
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
    // a bare CR is no line end to the assembly, so the tildes open no fence there; read as a line end they would
    expect(shown('p\r~~~\n')).toBe('p\r~~~');
    expect(open('p\r~~~\n')).toEqual([]);
    expect(open('p\n~~~\n')).toHaveLength(1);
  });

  it('a Rule can carry this finding beside a missing Why; a retired spec, and a node that is no spec, have none', () => {
    expect(lintSpec(spec('# R\n\n<pre x=', { role: 'spec.rule' })).map((f) => f.rule)).toEqual(['RULE_WHY_MISSING', 'BODY_END_UNTERMINATED']);
    expect(open('Text.\n\n<pre x=', { tags: ['superseded'] })).toEqual([]);
    expect(lintSpec({ loc: 'notes:todo', name: 'Todo', content: '<pre x=' })).toEqual([]);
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
    const broken = vi.spyOn(String.prototype, 'lastIndexOf').mockImplementation(() => { throw new Error('judging failed'); });
    try { expect(() => lintSpec(spec('Text.\n\n<pre x='), thrown)).toThrow('judging failed'); } finally { broken.mockRestore(); }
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
