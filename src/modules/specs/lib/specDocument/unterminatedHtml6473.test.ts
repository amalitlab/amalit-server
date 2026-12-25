/** #6473 (cor:spc:030:02 (b)): a textarea behind a bare `<!` with Markdown blocks after it is closed at the body's end, not escaped. */
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { losers, READERS, RENDERERS } from '../../test/specDocumentDifferential.js';
import { renderSpecDocument, type DocPart } from './render.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

const part = (loc: string, body: string, name: string): DocPart => ({
  loc, body, name, isPlaceholder: false, superseded: false, supersededBy: [], approval: { state: 'NOT_APPROVED' },
});
const twoParts = (body: string) => renderSpecDocument({
  memory: 'synthetic:specs', renderedAt: new Date('2026-11-06T00:00:00Z'), links: new Map(),
  feature: part('fx:110', 'Feature body.', 'Feature: F'),
  parts: [part('fx:110:a', body, 'Rule: First'), part('fx:110:b', 'second body', 'Rule: Second')],
});
/** The readers in which the second part keeps its anchor and its `h2` in the assembled document. */
const keeps = (markdown: string) => READERS.filter((r) => {
  const { document } = parseHTML(`<!doctype html><html><body>${RENDERERS[r](markdown)}</body></html>`);
  const anchor = document.getElementById('fx-110-b');
  const h2 = [...document.querySelectorAll('h2')].find((h) => h.textContent?.includes('Rule: Second'));
  return anchor !== null && anchor.closest('textarea') === null && h2 !== undefined && h2.closest('textarea') === null;
});

const HEAD = '<!\n\n<textarea\nfoo>\n<div>text</div>';
const FAILING: ReadonlyArray<[string, string]> = [
  ['a bulleted list', `${HEAD}\n\n- item`],
  ['a numbered list', `${HEAD}\n\n1. item\n2. more`],
  ['a heading', `${HEAD}\n\n# head`],
  ['a quote', `${HEAD}\n\n> quoted`],
  ['a thematic break', `${HEAD}\n\n---`],
  ['a tag with a hyphen in its text', '<!\n\n<textarea\nfoo>\n<div>a-b</div>\n\n- item'],
  ['unclosed markup', '<!\n\n<textarea\nfoo>\n<div>text\n\n- item'],
  ['a one-line start', '<!\n\n<textarea>\n<div>text</div>\n\n- item'],
  ['CRLF', '<!\r\n\r\n<textarea\r\nfoo>\r\n<div>text</div>\r\n\r\n- item'],
  ['text before the opener', `Some text.\n\n${HEAD}\n\n- item`],
];

describe('#6473', () => {
  it.each(FAILING)('%s: closes the textarea, leaves the authored text as written and keeps the next part', (_name, body) => {
    expect(losers(body)).toEqual(READERS);
    const out = neutraliseBodyEnd(body);
    // #7033: the closer's line ending follows the body's (CRLF throughout: CRLF).
    expect(out).toBe(`${body}${body.includes('\r\n') ? '\r\n' : '\n'}</textarea>`);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
    expect(keeps(twoParts(body))).toEqual(READERS);
  });

  it.each([
    `${HEAD}\n\n- item\n</textarea>`,
    `\`\`\`\n${HEAD}\n\n- item\n\`\`\``,
    '<!\n\n    <textarea\nfoo>\n<div>text</div>\n\n- item',
  ])('leaves safe text byte for byte: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });

  it('does not close a script, which would let an unterminated one run', () => {
    const body = '<!\n\n<script\nfoo>\n<div>text</div>\n\n- item';
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});
