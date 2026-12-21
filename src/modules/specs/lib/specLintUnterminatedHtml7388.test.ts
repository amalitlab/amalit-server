/**
 * #7388 (hrn:node:hadronmemory.com:specs:cor:spc:030:02, half (a), Decided by Holger 2026-11-25): the spec lint refuses a
 * body whose end the assembled document would have to escape or close. The lint asks the assembly's own function
 * (`judgeBodyEnd`), so the two can never disagree about what "unterminated" means.
 */
import { describe, expect, it, vi } from 'vitest';
import { BODY_END_MAX_CHARS, lintSpec, type SpecLintFinding } from './specLint.js';
import { anchorOf, renderSpecDocument, type DocPart } from './specDocument/render.js';

const spec = (content: string, extra: Record<string, unknown> = {}) =>
  ({ loc: 'cor:api:120:03', name: 'Format: X [cor:api:120:03]', role: 'spec.format', content, ...extra });
const open = (content: string, extra: Record<string, unknown> = {}): SpecLintFinding[] =>
  lintSpec(spec(content, extra)).filter((f) => f.rule === 'BODY_END_UNTERMINATED');

/** What the assembled document shows as this body (the part's own block, without its heading and state line). */
const shown = (body: string): string => {
  const part = (loc: string, name: string, b: string): DocPart =>
    ({ loc, name, body: b, isPlaceholder: false, superseded: false, supersededBy: [], approval: { state: 'NOT_APPROVED' } });
  const doc = renderSpecDocument({
    memory: 'a:b', renderedAt: new Date(0), feature: part('cor:api:120', 'Feature: F', 'F.'),
    parts: [part('cor:api:120:03', 'Format: X', body)], links: new Map(),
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
const CLOSED: [string, string][] = [
  ['a closed pre', 'Text.\n\n<pre x="1">a</pre>'],
  ['a closed comment', 'Text.\n\n<!-- later -->'],
  ['a closed script', 'Text.\n\n<script>\nlet a = 1;\n</script>'],
  ['a closed fence', 'Text.\n\n```js\ncode\n```'],
  ['an open tag shown as code', 'Text with `<pre x=` in it.\n\n```html\n<pre x=\n```'],
  ['a comparison in prose', 'It holds while a < b.'],
];

describe('#7388 a body that ends inside an unterminated construct is refused', () => {
  it.each([...BODIES_7376, ...OPEN])('%s is one ERROR', (_name, body) => {
    expect(open(body)).toEqual([expect.objectContaining({ citation: 'cor:api:120:03', severity: 'ERROR', sentence: null })]);
  });

  it.each(CLOSED)('%s has no finding', (_name, body) => {
    expect(lintSpec(spec(body))).toEqual([]);
  });

  it.each([...BODIES_7376, ...OPEN, ...CLOSED])('%s: the lint refuses it exactly when the assembled document rewrites it', (_name, body) => {
    expect(open(body).length > 0).toBe(shown(body) !== body);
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

  it('a spec too long to judge says so in a WARNING, and costs no quadratic pass', () => {
    const at = (chars: number) => { const b = `Text.\n\n${'x'.repeat(chars)}`; return `${b.slice(0, chars - 8)}\n<pre x=`; };
    expect(open(at(BODY_END_MAX_CHARS))).toEqual([expect.objectContaining({ severity: 'ERROR' })]);
    expect(open(at(BODY_END_MAX_CHARS + 1))).toEqual([expect.objectContaining({ severity: 'WARNING', line: null, message: expect.stringContaining('was not checked') })]);
    // 20 times the length at which this shape takes seconds
    const t0 = performance.now();
    open('> <pre>\n'.repeat(250_000));
    expect(performance.now() - t0).toBeLessThan(5000);
  });

  it('is not pushed out by the findings cap', () => {
    const many = Array.from({ length: 300 }, (_, i) => `- Item ${i} is never shown.`).join('\n');
    expect(open(`${many}\n\n<pre x=`)).toHaveLength(1);
  });

  it('a lint read writes no log line about a document nobody assembled', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const [, body] of [...BODIES_7376, ...OPEN]) open(body);
      expect(warn).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });
});
