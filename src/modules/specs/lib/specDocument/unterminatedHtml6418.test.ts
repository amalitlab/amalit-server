/**
 * #6418 and #6419 (cor:spc:030:02, option (b)): marked ends a line-head processing instruction, CDATA section or declaration block at its
 * closer (`?>`, `]]>`, the declaration's first `>`) and starts the next block right after it, where CommonMark and markdown-it keep the whole
 * line in the HTML block. So in marked alone:
 *
 * - #6418: the rest of the line is a paragraph, where `<!` or `</` with no letter after it is text, and the raw-text start it seemed to hide
 *   (`<title>`, `<script>`, `<style>`) is a live tag that nothing closes: it swallows the server's next anchor.
 * - #6419: the rest of the line may open a fence that nothing closes, which takes the anchor as code. #5320 handled that after a lone
 *   line-head declaration; here the head is a PI or CDATA section, a second declaration, or a declaration after a link reference definition.
 *
 * Each body goes through `neutraliseBodyEnd` (what `render.ts` calls); the oracle is the committed differential helper's (three Markdown
 * readers, then linkedom and parse5).
 */
import { describe, expect, it } from 'vitest';
import { losers } from '../../test/specDocumentDifferential.js';
import { escapeUnterminatedHtml, neutraliseBodyEnd } from './unterminatedHtml.js';

describe('#6418: a raw-text start after a line-head declaration, PI or CDATA block that marked ends at its closer', () => {
  it.each([
    '<??><!<title>',
    '<??></<script>',
    '<![CDATA[]]><!<style>',
    '<![CDATA[]]><a <script>',
    '<!x<script><!<<script>',
    // `</` and no letter is text there too (the end-tag arm's rule).
    '<!x<script></<<script>',
    '<??></<<script>',
  ])('%j: marked lost the anchor as authored, no reader does after the pass', (body) => {
    expect(losers(body)).toEqual(['marked']);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#6419: a fence opened on the run after a one-line block that marked ends at its closer', () => {
  it.each([
    '<??>~~~',
    '<??>```',
    '<![CDATA[]]>```',
    '[a]: /u\n<!e>~~~',
    '<!e>\n<!e>~~~',
    // A second head right after the first one's closer starts a block of its own in marked (as after a declaration, #5320).
    '<??><??>~~~',
    '<![CDATA[]]><??>```',
    '<??><!x>~~~',
    '<!x><??>~~~',
  ])('%j: marked lost the anchor as authored, no reader does after the pass', (body) => {
    expect(losers(body)).toEqual(['marked']);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#6418 / #6419: the over-escape check (the escape pass writes these bodies as authored)', () => {
  it.each([
    // CommonMark keeps the first line raw and opens a fence on the last one, which closeFenceAtEnd closes: the escape pass must leave the
    // fence marked closes as written.
    ['a closed fence after a PI', '<??>~~~\nx\n~~~\n'],
    ['a closed fence after CDATA', '<![CDATA[]]>```\nx\n```\n'],
    ['a raw-text element closed on the line after a PI', '<??><!<title>x</title>'],
    ['a plain paragraph line above a declaration (it continues the paragraph in marked)', 'p\n<!e>~~~'],
    ['a PI that continues a paragraph', 'p\n<??>~~~'],
    ['a PI with text after its closer', '<??> x'],
  ])('%s: %j', (_name, body) => {
    expect(escapeUnterminatedHtml(body)).toBe(body);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
});

describe('#6418 / #6419: a bare CR on the rest of the line keeps main\'s reading (stated limit, the CR-led class is #5336)', () => {
  // The readers break the line at a bare CR and the walk does not, so the rest of a PI or CDATA head's line is judged as on main: the line
  // stays raw and the bogus comment ends at its `>`. Lost in marked on main as well.
  it.each(['<??><!\r<script>', '<??></\r<script>'])('%j stays as written; marked loses it as on main', (body) => {
    expect(escapeUnterminatedHtml(body)).toBe(body);
    expect(losers(neutraliseBodyEnd(body))).toEqual(['marked']);
  });
});
