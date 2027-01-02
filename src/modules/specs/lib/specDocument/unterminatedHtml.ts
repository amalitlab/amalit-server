/**
 * #5033 (cor:spc:030:02, ruling 0206; option (b), Decided by Holger 2026-11-25): authored text that ends in an UNTERMINATED raw-HTML construct
 * swallows what follows it. The renderer puts the server's own `<a id>` anchor (and the next heading) right after a part's
 * body, so in an HTML5 parser an open tag takes the anchor's `id` as one of its own attributes, an open quoted value takes the
 * anchor and the heading with it, and a raw-text element (`<textarea>`, `<script>`, `<style>`, `<title>`), a comment, a
 * declaration or a CDATA section turns the rest of the document into its text. In a Markdown renderer a line that opens an
 * HTML block of CommonMark's types 1 to 5 does the same: it ends only at its closing marker, so the blank line the spec
 * requires does not end it ("in every reader" is not true for this input).
 *
 * The fix: the opening `<` of such a construct becomes `&lt;`. That is a character reference to the same character, so the
 * text reads exactly as authored in HTML and in Markdown, and the construct never opens. Nothing else is touched, and a text
 * with no unterminated construct comes back as the same string.
 *
 * Reader model (BLIND P2): the document is "one Markdown string" (cor:spc:030:02); the CLI prints it and the portal renders
 * it, so a Markdown pass sits between this renderer and the browser. Where that pass keeps a construct as text (code, fences,
 * a backslash escape) nothing is escaped. Where it passes the construct through as HTML, an HTML5 parser reads it and this
 * pass must have closed it. A reader that parses the raw string as HTML (the filing's) is stricter than any Markdown renderer
 * and is the acceptance oracle for everything the tokenizer reads; the Markdown-level rules below are pinned on the scanner.
 *
 * What counts as a construct (an approximation of the HTML5 tokenizer plus the CommonMark HTML blocks, strict where the two
 * differ so that neither reader is left open):
 *  - a start or end tag with no closing `>` (a quote opens a value only right after `=`; an unquoted value ends at a blank);
 *  - `</` and anything but a letter or `>`: a bogus comment, which runs to the next `>`;
 *  - a raw-text element (`script style textarea title xmp iframe noembed noframes noscript`) with no end tag of its own, and
 *    `plaintext`, which has none; a `template` with no end tag (its content is read as usual, but the anchor would sit in it) An end tag with no `>` leaves the element open. In the middle of a line the
 *    element is inline HTML, so only an end tag outside code, a fence and a backslash escape closes it; at the head of a line
 *    (script, style, textarea) it is a CommonMark type 1 block that ends at the first line holding the end tag, code or not;
 *  - a `pre` at the head of a line (CommonMark type 1) with none of `</pre>`, `</script>`, `</style>`, `</textarea>` after it;
 *  - a comment with no `-->`, a CDATA section with no `]]>`, a processing instruction with no `?>`, a declaration with no `>`
 *    (a construct that holds a `>` before its closer is left unterminated: a browser ends CDATA and a processing instruction at the
 *    first `>`, Markdown and htmlparser2 at the closer, and the readers would resume in different places).
 *  - inline (not at the head of a line), none of these may run past a block boundary: a heading, fence, quote, list item or
 *    blank line ends the paragraph, so a closer beyond one is no closer.
 * A raw-text element at the head of a line that CommonMark does not start a type 1 block with (`title`, `xmp`, `iframe` and the like)
 * is judged like an inline one, so an end tag only inside code leaves it open: stricter than needed, anchor-safe, and deliberate.
 * Not read: fenced code, indented code (also inside a block quote), inline code spans and a backslash-escaped `<` (Markdown
 * shows those as text, and a character reference is not decoded inside code, so escaping there would change what a code
 * sample shows). A four-space continuation of a list item is read as indented code, so an unterminated construct in one is
 * left as written. Line breaks are read as `\n`, as the rest of the renderer reads them.
 *
 * Containers (#5151): an HTML block or a fence may start after a line's own quote and list markers, and ends where those containers end.
 * The markers are read past and never changed. A raw reader takes a quote marker for a `>`, so a construct inside a quote may not cross a line.
 * Limits, pinned in unterminatedHtmlRender5151.test.ts: a tag whose attribute Markdown does not accept, a type 1 end tag alone on a line,
 * `<!-->` at the head of a line, and a four-space continuation of a list item.
 * #5459, #5966: a hidden raw-text start split across lines is handled only with a plain prefix (before the opener and between it and the start) and a tail that is either a balanced
 * plain inline run or holds no raw-text, `template` or `pre` tag (`</ <xmp\nfoo>\n<div>text</div>` keeps the next anchor). A prefix that is not plain,
 * or a tail with such a tag, stays as main left it.
 *
 * Which way to err (#6024, BLIND D4): an escape nobody needed changes no rendered text but breaks the byte-for-byte promise (the over-escape
 * pins); a missing one loses the next anchor. Where the model knows what a reader does with a line, it follows the reader. Where it reads a
 * line but cannot tell which of two things it is (paragraph text or a list item, say), it takes the reading that escapes: the anchor wins.
 * Where it stops reading altogether (a `<` line, a closed fence after a type 1 end tag), it escapes nothing: what follows is not judged.
 *
 * Cost: two reader walks from the start per attempt, with at most {@link MAX_RESTARTS} escapes before the fallback escapes every `<`.
 * Hidden-context prefix and last-`<` indexes are built once per walk. A walk asks {@link Lookups} for what comes next (a closer, a tag's end, a
 * blank line), which keeps each answer for the span it holds in; what depends on a bogus comment's hidden start alone is kept per start
 * ({@link HiddenStart}). A new search over the text belongs there too, not in the walk, and so does anything else kept per text: a cache outside it has
 * to compare texts, which reads both (hadron-internal#153). Some searches still run outside it: for `-->`, `]]>`, `?>` and `<!>`, and for a line's
 * start. No body is known on which they add up to more than the body's length times a constant: `bodyEndLookups153.test.ts` counts what the
 * built-in searches read over many shapes, and times each shape. That is a measurement, not a proof.
 */
import { stepFence, type OpenFence } from './fences.js';
import { Lookups, type LookupMeter } from './lookups.js';

/** Elements whose content is text up to their own end tag. */
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript']);
const MAX_RESTARTS = 32;
/** #5265 — the scans the last call of escapeUnterminatedHtml ran (one per model per escape), for a pin that bounds the work, not the wall clock. */
let scansRun = 0;
/** #5332 — a raw-text element's (or `plaintext`) start: it takes the rest of the page as text once a reader emits it. */
const RAW_TEXT_START = /<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|plaintext)(?=[\s/>]|$)/i;
/** {@link RAW_TEXT_START}, global: one instance for every search from a position. {@link Lookups.match} sets its `lastIndex` before each and clears it after. */
const RAW_TEXT_START_FROM = new RegExp(RAW_TEXT_START.source, 'gi');
/** #6412: this whitelist intentionally excludes quotes, apostrophes and parentheses in text; other tails keep the prior result. */
const BARE_RAW_PLAIN_TAIL = /^\r?\n(?:(?:<div(?: class="[A-Za-z0-9 _-]+")?>[\p{L}\p{M}\p{N} .,!?:;\t-]*<\/div>|<p>[\p{L}\p{M}\p{N} .,!?:;\t-]*<\/p>)(?:\r?\n|$))+(?:\r?\n\p{L}[\p{L}\p{M}\p{N} .,!?:;\t-]*(?:\r?\n)?)?$/u;
// #5384: the span between a bare declaration bracket `<![` and its first `>` (exclusive) ends in a raw-text start's name and attributes (or a
// `template`'s) at a line head, up to three spaces in.
const BARE_DECL_BRACKET_HIDES_RAW_START =
  /\n {0,3}<(?:script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|plaintext|template)(?=[\s/]|$)[^<]*$/i;
/**
 * #5966 — whether a line of the text before a hidden start is indented code: after the line's quote and list markers (`>` and an optional blank; `-`, `*`, `+` or up to
 * nine digits and `.` or `)`, each followed by a blank) are read, four more blanks or a tab remain. A list marker takes one to four blanks as its padding; with five or more,
 * only the first is padding and the rest is the item's content, so four of them make code. Four blanks after other text on the line indent nothing.
 */
function lineIsIndented(line: string): boolean {
  // Four blanks or a tab at the head of the line (or after a quote marker, below) is indented code, whatever follows.
  // A tab among the leading blanks moves the text to a tab stop, so it is read as indentation (stricter than CommonMark, which only makes the escape rarer).
  if (/^ {0,3}\t|^ {4}/.test(line)) return true;
  let rest = line.replace(/^ {1,3}/, '');
  for (;;) {
    const quote = /^>[ ]?/.exec(rest);
    if (quote !== null) {
      rest = rest.slice(quote[0].length);
      if (/^(?: {4}|\t)/.test(rest)) return true;
      rest = rest.replace(/^ {1,3}/, '');
      continue;
    }
    const marker = /^(?:[-*+]|\d{1,9}[.)])([ \t]+)(?=\S)/.exec(rest);
    if (marker !== null) {
      // A tab in the padding moves the content to the next tab stop: read as indentation (stricter than CommonMark, which only makes the escape rarer).
      if (marker[1].includes('\t')) return true;
      const padding = marker[1].length;
      // Five blanks or more after the marker: one is the padding, the rest is the content's own indentation.
      rest = rest.slice(marker[0].length - (padding >= 5 ? padding - 1 : 0));
      if (/^(?: {4}|\t)/.test(rest)) return true;
      rest = rest.replace(/^ {1,3}/, '');
      continue;
    }
    break;
  }
  return false;
}
/** #5966 — the opener's line, up to the hidden start, holds an indented line (see {@link lineIsIndented}). Earlier lines are no context: an indented code block ends at the first line that is not indented, and in a paragraph four blanks indent nothing. */
const hasIndentedLine = (prefix: string): boolean => prefix.split('\n').some(lineIsIndented);
/** #5966 — a start or end tag of a raw-text element, `plaintext`, `template` or `pre`: what a multiline hidden start's tail may not hold (its reading differs between readers, so an escape before it can over-escape). */
const RAW_LIKE_TAG = /<\/?(?:script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|plaintext|template|pre)(?=[\s/>]|$)/gi;
/** A deliberately narrow suffix that cannot leave HTML raw text or markup containers open after an escape. */
function balancedPlainInlineTail(text: string, from: number): boolean {
  const tags: string[] = [];
  const tag = /<\/?(?:a|b|i|em|strong|span)>/iy;
  for (let i = from; i < text.length;) {
    if (text[i] !== '<') {
      if (!/[A-Za-z0-9 .,!?:;\t\n]/.test(text[i])) return false;
      i += 1;
      continue;
    }
    tag.lastIndex = i;
    const m = tag.exec(text);
    if (m === null) return false;
    const end = m[0][1] === '/';
    const name = m[0].slice(end ? 2 : 1, -1).toLowerCase();
    if (end) { if (tags.pop() !== name) return false; } else tags.push(name);
    i = tag.lastIndex;
  }
  return tags.length === 0;
}

/**
 * #6033 — whether the text between a bogus comment's `<!` or `</` and the raw-text start (`text` from `from` to `start.at`) lets the start count as hidden: the start is
 * on the comment's line or the next (as #5332 had it), or it opens a line (up to three spaces in; a tab is four columns, so code) behind a blank-line run, which ends the bogus
 * comment's paragraph so that every reader starts a type 1 block there. What lies before the blank run is not limited, except that a bare CR anywhere in it leaves the start unescaped, as on main: the other tests of
 * {@link bogusHiddenTag} judge it, and the #5369 differential found no regression or over-escape without a bound.
 * #7289 — for a bare `<!` (`bareBang`), the start also counts when it sits further into the first line behind the blank run (`#<a<style>`): the
 * blank line has ended the `<!`'s paragraph, so Markdown reads that line afresh and the start is inline HTML there, live in every reader, while a
 * browser reading the raw string has it inside the bogus comment. The line opens with up to three spaces (no tab), so it is no indented code.
 */
function beforeReachesStart(text: string, from: number, start: HiddenStart, bareBang: boolean, look: Lookups): boolean {
  // At most one line feed between `from` and the start: its line or the next.
  if (start.lineBreakAbove < from) return true;
  // Linear: only the last two lines are looked at. The start sits at a line head (up to three spaces in; a tab is four columns, so code), and the line above it is blank
  // (a CR before its line feed is the CRLF form of the same blank line; a bare CR is not one).
  // A bare CR is a line break to the readers and not to the walk (#6022): the hidden start is then not escaped, as on main.
  if (bareCrBetween(look, from, start.at)) return false;
  const last = start.lineBreak;
  start.lineAboveIsBlank ??= /^[ \t]*\r?$/.test(text.slice(start.lineBreakAbove + 1, last));
  if (!start.lineAboveIsBlank) return bareBang && (text[from] === '\n' || text.startsWith('\r\n', from)) && paragraphReachesStart(text, from, start);
  // #7474: two readings, each its own name. The start opens the line (up to three spaces in), or, behind a bare `<!`, it sits further into the line.
  const opensTheLine = start.at - last <= 4 && /^ {0,3}$/.test(text.slice(last + 1, start.at));
  if (opensTheLine || !bareBang) return opensTheLine;
  start.sitsInsideTheLine ??= ((): boolean => {
    const head = text.slice(last + 1, start.at);
    return /^ {0,3}[^ \t]/.test(head) && !holdsTheStartAsText(head, startLineRest(text, start.at));
  })();
  return start.sitsInsideTheLine;
}

/**
 * #10077 — whether the construct at `at` opens the body: only blanks (spaces, tabs, line ends, bare CRs) stand before it, with at most three spaces of indent on its line. A bare CR is a line end to every reader, so `\r<?` is a line
 * head for them, and nothing above it can hold a paragraph, a container, a fence or an HTML block open. Such a block that no closer ends runs to the end of the text in every reader,
 * so what follows it is emitted as written and a browser reads it as it reads the string. Not where a later `<!>`, `<!->` or `<!-->` stands: linkedom reads those another way than
 * parse5, and the anchor is lost to all three readers with the block left as written.
 */
function blockOpensBody(text: string, at: number): boolean {
  // The first construct of the text is found from its start and stops there, so a text of many `<?` costs each one the blanks before it, not the text.
  const first = /[^ \t\r\n]/.exec(text);
  if ((first === null ? text.length : first.index) < at) return false;
  // At most three spaces of indent on its own line (four, or a tab, make indented code there).
  let line = at;
  while (line > 0 && (text[line - 1] === ' ' || text[line - 1] === '\t')) line -= 1;
  if (at - line > 3 || text.slice(line, at).includes('\t')) return false;
  EMPTY_DECLARATION.lastIndex = at;
  return !EMPTY_DECLARATION.test(text);
}
/** A `<!` with nothing, one to three `-`, or nothing but dashes before its `>`: `<!>`, `<!->`, `<!-->`, `<!--->`. */
const EMPTY_DECLARATION = /<!-{0,3}>/g;

/** Whether a CR that no LF follows stands in `text` from `from` up to `to`; a CR that is the last character there counts, whatever follows it. */
function bareCrBetween(look: Lookups, from: number, to: number): boolean {
  if (to > from && look.text[to - 1] === '\r') return true;
  const { at } = look.match('bare-cr', BARE_CR, from);
  return at !== -1 && at < to;
}
const BARE_CR = /\r(?!\n)/g;

/** #7543 — the most lines of a paragraph {@link paragraphReachesStart} reads between the blank run and the start. */
const PARAGRAPH_LINES_MAX = 4;
/** #7543 — a line that is plain paragraph text to every reader: it opens with a letter or a character reference (an escaped start) and holds no `<`, `>`, backtick or backslash. */
const PLAIN_LINE_TEXT = /(?:&lt;|\p{L})[^<>`\\\r\n]*/u.source;
const PLAIN_PARAGRAPH_LINE = new RegExp(`^ {0,3}${PLAIN_LINE_TEXT}\\r?$`, 'u');
/** #7543 — the same line up to the start (`head`): it has no CR, the start's own line goes on behind it. */
const PLAIN_PARAGRAPH_HEAD = new RegExp(`^ {0,3}${PLAIN_LINE_TEXT}$`, 'u');
/**
 * #7543 — behind a bare `<!` and a blank run, whether the start sits in the paragraph that the blank run opens: one to {@link PARAGRAPH_LINES_MAX} plain lines
 * (from `from` up to the start's own line, which begins after `hidden.lineBreak`), then the start's line up to the start (`head`, plain too, or up to three blanks). Every reader
 * reads that line as the paragraph's continuation, so an inline tag there is live in Markdown while a browser reading the raw string has it inside the bogus comment.
 * A line that could open another block (a list marker, a heading, a quote, a fence, a tag, a table row) is no plain line: the walk stays as on main for it.
 */
function paragraphReachesStart(text: string, from: number, hidden: HiddenStart): boolean {
  // The answer read for one `from` holds for every other one at or before the lines it read.
  const known = hidden.paragraph;
  if (known !== undefined && from <= known.readFrom) return known.reaches;
  let readFrom = hidden.lineBreak;
  const reaches = ((): boolean => {
    const head = text.slice(hidden.lineBreak + 1, hidden.at);
    if (!/^ {0,3}$/.test(head) && !PLAIN_PARAGRAPH_HEAD.test(head)) return false;
    let end = hidden.lineBreak;
    // One read past the last plain line: the blank line that opens the paragraph is the read that ends it, so a paragraph of PARAGRAPH_LINES_MAX lines needs MAX + 1 reads.
    for (let n = 0; n <= PARAGRAPH_LINES_MAX; n += 1) {
      // The line's start, no further back than `from`: the walk back is over the line and no more.
      let start = end;
      while (start > from && text[start - 1] !== '\n') start -= 1;
      // The break before the line belongs to what was read; with none in reach the answer is `from`'s alone.
      readFrom = start > from ? start - 1 : -1;
      const line = text.slice(start, end);
      if (/^[ \t]*\r?$/.test(line)) return n > 0;
      if (!PLAIN_PARAGRAPH_LINE.test(line)) return false;
      // No `start === from` case: `from` stands on the bare `<!`'s line break, so the line there is blank and returned above.
      end = start - 1;
    }
    return false;
  })();
  hidden.paragraph = { readFrom, reaches };
  return reaches;
}

/**
 * #7474 — the rest of the line from a raw-text start, or `null` when it is longer than `LINE_REST_MAX` characters: the line's end is all the definition and fence
 * tests need, and a bound keeps the cost of a hidden tag independent of the text's length (#5369: the work grows with the text, not with its power). A line past the
 * bound is read as no definition and no fence, so the start keeps its escape: the safe side.
 */
const LINE_REST_MAX = 4096;
function startLineRest(text: string, from: number): string | null {
  const rest = text.slice(from, from + LINE_REST_MAX + 1).split(/[\r\n]/, 1)[0];
  return rest.length > LINE_REST_MAX ? null : rest;
}

/**
 * #7289, #7474 — whether the line behind a blank line (`head` up to the raw-text start, `lineRest` from it to the line's end, `null` past the read bound) reads the start as
 * something other than live inline HTML, so that an escape would only change the body: an HTML block of types 1 to 6, the opener of a code fence (the start is in its
 * info string and is no markup; the readers lose the anchor to the fence itself, which is #5288's), or a link reference definition (`[a]: <style>`, `[a]: x<style>`:
 * the start is the destination, a title, or part of one, and every reader keeps the anchor).
 */
function holdsTheStartAsText(head: string, lineRest: string | null): boolean {
  return opensHtmlBlock(head) || (lineRest !== null && (opensFence(head, lineRest) || isLinkReferenceDefinition(head + lineRest)));
}

/** #7474 — a fence opener: three or more backticks (no backtick in the rest of the line, its info string) or tildes, up to three spaces in. */
function opensFence(head: string, lineRest: string): boolean {
  const run = /^ {0,3}(`{3,}|~{3,})/.exec(head);
  if (run === null) return false;
  return run[1][0] === '~' || !(head.slice(run[0].length) + lineRest).includes('`');
}

/**
 * #7474 — a whole line that is a link reference definition (CommonMark 4.7, one line): a label, `:`, a destination (in `<…>`, or a run with no blank) and
 * at most a title in quotes or parentheses. The line is read whole: `[a]: <style>x` and `[a]: /u <style>` are no definition, and the start there is live.
 */
const LINK_REFERENCE_DEFINITION = /^ {0,3}\[((?:[^\\\[\]]|\\.){1,999})\][ \t]*:[ \t]*(?:<(?:[^<>\n\\]|\\.)*>|(?!<)(\S+))(?:[ \t]+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)))?[ \t]*$/;
function isLinkReferenceDefinition(line: string): boolean {
  const m = LINK_REFERENCE_DEFINITION.exec(line);
  // The label needs a non-blank character (`[ ]: <style>` is a paragraph); a bare destination has no control character and balanced parentheses.
  return m !== null && /\S/.test(m[1]) && (m[2] === undefined || bareDestinationHolds(m[2]));
}
function bareDestinationHolds(dest: string): boolean {
  let depth = 0;
  for (let i = 0; i < dest.length; i += 1) {
    const c = dest[i];
    if (c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f) return false;
    if (c === '\\') i += 1;
    else if (c === '(') depth += 1;
    else if (c === ')' && (depth -= 1) < 0) return false;
  }
  return depth === 0;
}

/**
 * #7289 — whether `head` (a line up to a raw-text start) opens an HTML block of types 1 to 6 after up to three spaces and any list item markers
 * (`<?x`, ` <!--x`, `- <div`): the start is then raw in that block, not inline, and every reader keeps it as the bogus comment does.
 */
function opensHtmlBlock(head: string): boolean {
  const lead = /^ {0,3}(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*/.exec(head) as RegExpExecArray;
  const rest = head.slice(lead[0].length);
  if (/^<(?:!--|\?|![A-Za-z]|!\[CDATA\[)/.test(rest)) return true;
  // `head` ends where the raw-text start begins, so its end is no line end: a name right before the start (`<div<style>`) opens no block.
  // Type 1 takes a space, tab or `>` after the name; type 6 also `/>` (CommonMark 4.6).
  const tag = /^<(\/?)([A-Za-z][A-Za-z0-9-]*)/.exec(rest);
  if (tag === null) return false;
  const name = tag[2].toLowerCase();
  const after = rest.slice(tag[0].length);
  if (tag[1] === '' && TYPE1_NAMES.has(name)) return /^[ \t>]/.test(after);
  return BLOCK6_NAMES.has(name) && /^(?:[ \t>]|\/>)/.test(after);
}

/**
 * #5332 — where a bogus comment (`<!` or `</` with no letter after it, at `at`, running to the `>` at `close`) hides a raw-text start that
 * Markdown emits, or -1. Markdown reads the `<!` or `</` as text and the tag before the `>` as a tag (`<!<script>` emits the `<script>` raw);
 * a browser reading the raw string ends a bogus comment at that `>`. Only a start tag Markdown accepts, on one line and ending at that `>`, with nothing
 * before it in the comment that Markdown could read another way (a `<`, a backtick, a backslash), on the comment's line or the next, and
 * not closed later by its own end tag (Markdown's raw text then ends where a browser's reading resumes anyway).
 * #5324 — the same test serves a line-head `<div/` (`at` is its `<`), where a browser reads the hidden tag as an attribute of the tag that
 * ends at `close`. So `close` is always the hidden tag's own `>`; for a bogus comment that is the comment's `>`, and for a `<div/` it is the
 * `>` of the hidden tag, which differs from the `div`'s own end only when a quoted value holds a `>` (`<div/x="<xmp>">`): what lies between `at + 2` and the hidden tag is the rest of the block name and its `/`, which rule nothing out.
 */
function bogusHiddenTag(text: string, at: number, close: number, look: Lookups, ctx: () => HiddenContext): number {
  const bareBang = text.startsWith('<!', at);
  const from = at + 2;
  // With no raw-text start before the `>` nothing is hidden, and the context is not built.
  const first = look.match('raw-start', RAW_TEXT_START_FROM, from).at;
  if (first === -1 || first > close) return -1;
  const start = hiddenStartOf(text, first, close, bareBang, ctx());
  // Before the first hidden start this pass escaped, the earlier, stricter test stands (#5332): a `<`, a backtick or a backslash before the tag
  // rules it out. Behind one, what that element's raw text masked is read afresh, so a tag there that Markdown emits must be caught (#5388 QA at
  // 722ea31f): only what Markdown could read another way rules it out there, a `<` that may start a construct holding the tag (a
  // comment, processing instruction or CDATA section with its closer somewhere after it, a declaration with a blank after its name, or a start
  // tag with a quoted value, the one place a tag holds a `<`; `</`, `<!<`, `<![` and a name followed by `<` are text), a backslash that escapes
  // the tag's own `<`, or a backtick run with a run of its length after the tag. Before a bare CR (a line break to every reader, not to the walk)
  // the stricter test stands there too.
  // #5401 item 3 — use the precise test when no earlier raw-text start can mask this comment.
  const strictHere = bareCrBetween(look, from, start.at) || (at < ctx().escapedFrom && ctx().firstRawStart < at);
  // A continuation quote marker can end or change the surrounding block, so leave this case to the older rules. This check is LF-based;
  // the walk does not treat bare CR as a line break (#5336), even though Markdown readers do.
  // #7474: at a line head, `<style x<title>` is no valid inline tag but still opens a type 1 block (a name and then a blank, tab or `>`), unterminated to the body's end.
  if (!start.isTag || (strictHere ? look.match('strict', STRICT_BEFORE, from).at < start.at : maskedRuledOut(ctx(), from, start)) || !beforeReachesStart(text, from, start, bareBang, look)) return -1;
  const before = text.slice(from, start.at);
  // #6148 / #6412: the blank line ends a bare <! paragraph before a textarea or script block. The new tail case
  // admits single-line closed div/p elements and a letter-led text line; it cannot start another Markdown block.
  const rawName = start.name;
  let blankBareRaw = false;
  if ((rawName === 'textarea' || rawName === 'script') && text.slice(at, at + 2) === '<!'
    && /^(?:\r?\n)[ \t]*(?:\r?\n) {0,3}$/.test(before)) {
    const tail = text.slice(close + 1);
    // Keep #6148's previous textarea/div allowance unchanged, including its multiline content and trailing whitespace.
    const priorTextareaTail = rawName === 'textarea' && start.tagHasLineFeed
      && /^\r?\n<div>(?:[A-Za-z0-9 .,!?:;\t]|\r?\n)*<\/div>\s*$/.test(tail);
    blankBareRaw = priorTextareaTail || BARE_RAW_PLAIN_TAIL.test(tail);
  }
  // Escaping a hidden start can expose a later raw element or move markup across blocks. Restrict multiline starts to a plain prefix and
  // a tail known to be safe under one of the two rules below.
  // #5966: past #5459's own test (a balanced plain tail, or none) a multiline start is still handled when the text between the opener and the start is plain
  // and no line before it is indented (indented code shows it as text), and the tail holds no raw-text, `template` or `pre` tag of either kind: every reader reads such a tail as ordinary markup, so the escape moves nothing in it.
  if (start.tagHasLineFeed) {
    // The existing prefix check is LF-only. For this narrow case accept CRLF too, but never a bare CR.
    if (ctx().plainPrefixEnd < at && !(blankBareRaw && ctx().crlfPlainPrefixEnd >= at)) return -1;
    // The older rule accepts no later `<`, or a balanced plain inline tail. The newer rule admits other markup only with extra
    // restrictions on the intervening prefix, indentation and raw-like tags; it does not relax the earlier rule's cases.
    const matchesPreviousTailRule = ctx().lastLt <= close || (start.balancedTail ??= balancedPlainInlineTail(text, close + 1));
    if (!matchesPreviousTailRule && (/[^A-Za-z0-9 .,!?:;\t\n/]/.test(blankBareRaw ? before.replace(/\r\n/g, '\n') : before) || hasIndentedLine(text.slice(text.lastIndexOf('\n', at - 1) + 1, start.at)) || look.match('raw-like', RAW_LIKE_TAG, close + 1).at !== -1)) return -1;
  }
  // At the head of a line the tag may start an HTML block in one reader and continue a paragraph in another (markdown-it's lazy lines), so
  // escaping it can move what follows into another block: only when nothing after it holds a tag. A block starts there only for a type 1 or 6
  // name, or a tag alone on its line (type 7); any other tag with more on its line is inline in every reader (#5388 QA).
  start.blanksFrom ??= blanksBefore(text, start.at);
  const lineHead = start.blanksFrom > from && (text[start.blanksFrom - 1] === '\n' || text[start.blanksFrom - 1] === '\r');
  const blockish = TYPE1_NAMES.has(rawName) || BLOCK6_NAMES.has(rawName) || /^[ \t]*(?:[\r\n]|$)/.test(text.slice(close + 1, close + 1 + 256));
  if (lineHead && blockish && ctx().lastLt > close && !blankBareRaw) return -1;
  if (start.inBlock ??= inHtmlBlock(text, ctx(), start.at)) return -1;
  if (rawName !== 'plaintext') {
    if (emittedEndTag(text, ctx(), at, close + 1, rawName) !== -1) return -1;
    // #10077 — a live raw-text start right behind a bogus `<!` or `</` (or a line-head `<div/` and one) whose end tag ends the body, on one line, in a text with no bare CR: every reader emits the element as written and
    // closes it at that end tag, so nothing after it is left open, whatever the raw reading of the string makes of the tags inside it (an `<iframe>` there is the element's text).
    // The walk goes on after the end tag, not after the comment's `>`, which is where the raw reading puts it. Where text follows the end tag the raw reading stays the rule.
    const end = emittedEndTag(text, ctx(), at, close + 1, rawName, false);
    if (end !== -1) {
      const stopAt = look.tagEnd(end + 2);
      if (stopAt !== -1 && /^(?:<[A-Za-z][A-Za-z0-9]*\/)?<[!/]$/.test(text.slice(at, start.at)) && /^[ \t]*\r?\n?$/.test(text.slice(stopAt)) && !bareCrBetween(look, 0, text.length) && !/[\r\n]/.test(text.slice(at, stopAt))) {
        (ctx().liveSkip ??= new Map()).set(at, stopAt);
        return -1;
      }
    }
  }
  return start.at;
}

/**
 * #7543 — the raw-text start of a bogus comment's `body` that Markdown can emit: the first one, except behind a bare `<!`, where a type 1 name with a `<` in its
 * attributes that is no complete tag (`<style x<title>`, inline after `<div`) is text, and the live start is the next one (`<title>`). At a line head such a start is a
 * block and stays the first. The next start is judged by the caller's tag test as a tag of its own (one that is none leaves the comment unescaped, as the first would);
 * a body with no later start gives the first, as on main.
 */
function firstLiveRawStart(text: string, first: number, close: number, bareBang: boolean, look: Lookups): { at: number; name: string } {
  const nameAt = (at: number): string => {
    const name = /^<([A-Za-z]+)/.exec(text.slice(at, at + 16))?.[1];
    if (name === undefined) throw new TypeError(`no raw-text start at ${at}`);
    return name.toLowerCase();
  };
  const name = nameAt(first);
  if (!bareBang) return { at: first, name };
  const tag = text.slice(first, close + 1);
  if (CM_OPEN_TAG.test(tag) || opensLine(text, first) || !TYPE1_NAMES.has(name) || !/^<[A-Za-z]+[ \t][^<>\r\n]*</.test(tag)) return { at: first, name };
  const later = look.match('raw-start-next', RAW_TEXT_START_FROM, first + 1 + name.length).at;
  return later === -1 || later > close ? { at: first, name } : { at: later, name: nameAt(later) };
}

/** Whether only up to three spaces stand between `at` and the line feed before it. */
function opensLine(text: string, at: number): boolean {
  let k = at;
  while (k > 0 && at - k < 3 && text[k - 1] === ' ') k -= 1;
  return k > 0 && text[k - 1] === '\n';
}

/**
 * The raw-text start that a bogus comment (or a `<div/`) ending at one `>` hides, with what depends on the start alone. Several openers can end at
 * that `>`, so the last one found is kept in the context ({@link HiddenContext.start}). One is enough: the walk moves forward, so openers that share a
 * `>` come one after another; with another `>` the start is only found again.
 */
interface HiddenStart {
  /** The first raw-text start after the opener, for which this was found: the key, with `close` and `bareBang`. */
  readonly first: number;
  readonly close: number;
  readonly bareBang: boolean;
  /** Where the live start is, and its name. */
  readonly at: number;
  readonly name: string;
  /** Whether Markdown takes it for a tag (or, at a line head, for the start of a type 1 block), on a line that no quote marker continues. */
  readonly isTag: boolean;
  /** Whether a backslash escapes its `<`. */
  readonly escaped: boolean;
  /** Whether a line feed stands between it and `close`. */
  readonly tagHasLineFeed: boolean;
  /** The line feed before it, and the one before that (-1 for none). */
  readonly lineBreak: number;
  readonly lineBreakAbove: number;
  lineAboveIsBlank?: boolean;
  sitsInsideTheLine?: boolean;
  /** {@link paragraphReachesStart}'s last answer, and the first offset it read. */
  paragraph?: { readFrom: number; reaches: boolean };
  /** The next backtick run that a run of its length after `close` could pair with: from where it was looked for, and where it starts (the start's own offset for none). */
  pairedRun?: { from: number; at: number };
  /** Whether what follows `close` is a {@link balancedPlainInlineTail}. */
  balancedTail?: boolean;
  /** Where the spaces and tabs right before it start. */
  blanksFrom?: number;
  /** Whether it stands {@link inHtmlBlock}. */
  inBlock?: boolean;
}

/** Where the spaces and tabs that end right before `at` start. */
function blanksBefore(text: string, at: number): number {
  let k = at;
  while (k > 0 && (text[k - 1] === ' ' || text[k - 1] === '\t')) k -= 1;
  return k;
}

function hiddenStartOf(text: string, first: number, close: number, bareBang: boolean, ctx: HiddenContext): HiddenStart {
  const known = ctx.start;
  if (known !== undefined && known.first === first && known.close === close && known.bareBang === bareBang) return known;
  const { at, name } = firstLiveRawStart(text, first, close, bareBang, ctx.look);
  const rawTag = text.slice(at, close + 1);
  const type1Head = TYPE1_NAMES.has(name) && opensLine(text, at) && /^<[A-Za-z]+(?:[ \t>]|\r?\n)/.test(rawTag);
  let slashes = 0;
  while (text[at - 1 - slashes] === '\\') slashes += 1;
  const lineBreak = ctx.look.lineBreakBefore(at);
  const found: HiddenStart = {
    first, close, bareBang, at, name,
    isTag: (CM_OPEN_TAG.test(rawTag) || type1Head) && !/\n[ \t]*>/.test(rawTag),
    escaped: slashes % 2 === 1,
    tagHasLineFeed: rawTag.includes('\n'),
    lineBreak,
    lineBreakAbove: ctx.look.lineBreakBefore(lineBreak),
  };
  ctx.start = found;
  return found;
}

/** #5388 (QA) — the test of {@link bogusHiddenTag} behind an escaped hidden start: whether the text from `from` to the start holds what Markdown reads another way. */
function maskedRuledOut(ctx: HiddenContext, from: number, start: HiddenStart): boolean {
  const { look } = ctx;
  // Whether `closer` occurs at or after `k`: the last one is looked up once per text, so each hidden tag costs no rescan.
  const after = (closer: string, k: number): boolean => {
    let l = ctx.lastOf.get(closer);
    if (l === undefined) { l = look.text.lastIndexOf(closer); ctx.lastOf.set(closer, l); }
    return l >= k;
  };
  // None of these holds a second `<`, so one that starts before the raw-text start ends there at the latest.
  const opens = (opener: string, closer: string): boolean => { const k = look.index(opener, from, 'masked'); return k !== -1 && k < start.at && after(closer, k + 2); };
  const tagLike = look.match('masked', MASKED_CONSTRUCT, from).at;
  return (tagLike !== -1 && tagLike < start.at) || opens('<!--', '-->') || opens('<![CDATA[', ']]>') || opens('<?', '?>') || start.escaped || pairedRunBefore(ctx, from, start);
}
/** A `<`, a backtick or a backslash. */
const STRICT_BEFORE = /[<`\\]/g;
/** A declaration with a blank after its name, or a start tag with a quote. */
const MASKED_CONSTRUCT = /<(?:![A-Za-z]+[ \t\r\n])|<[A-Za-z][^<]*["']/g;

/** Whether a backtick run between `from` and the start has a run of its length after the hidden tag. */
function pairedRunBefore(ctx: HiddenContext, from: number, start: HiddenStart): boolean {
  const known = start.pairedRun;
  if (known !== undefined && from >= known.from && from <= known.at) return known.at < start.at;
  const { text } = ctx.look;
  let at = start.at;
  for (let k = ctx.look.index('`', from, 'masked'); k !== -1 && k < start.at; k = ctx.look.index('`', k, 'masked')) {
    let len = 1;
    while (text[k + len] === '`') len += 1;
    if (runAfter(text, ctx, len, start.close + 1)) { at = k; break; }
    k += len;
  }
  start.pairedRun = { from, at };
  return at < start.at;
}

/**
 * #5369 — what the two checks below need of one text, built once per scan (#5388 LOCAL P1: each check used to rescan the text per hidden tag,
 * which made a 40 KB body cost seconds). Lines end at LF, CRLF and a bare CR, as in the readers.
 */
interface HiddenContext {
  /** The walk's lookups over the text. */
  readonly look: Lookups;
  /** The hidden start judged last. */
  start?: HiddenStart;
  /** The earliest offset from which an end tag has a fence-like line or a link destination, title or reference definition before it. */
  readonly codeFrom: number;
  /** First non-plain prefix byte and last `<`, computed once for the conservative multiline guard. */
  readonly plainPrefixEnd: number;
  /** First non-plain byte when CRLF is accepted, but a bare CR is not (#6412). */
  readonly crlfPlainPrefixEnd: number;
  readonly lastLt: number;
  /** Per raw-text name, the end tags of that name (see {@link endTagIndex}). */
  readonly endTags: Map<string, EndTagIndex>;
  /** Per closer string, where its last occurrence starts (-1 for none), filled on first use. */
  readonly lastOf: Map<string, number>;
  /** Per backtick run length, where the last run of exactly that length starts (see {@link runAfter}), built on first use. */
  lastRun?: Map<number, number>;
  /** #5388 (QA) — where the first hidden raw-text start this pass escaped (`<!&lt;name`, `</&lt;name`) begins (Infinity for none). */
  readonly escapedFrom: number;
  /** #5401 item 3 — where the first raw-text start (`<script`, `<style`...) of the text begins (Infinity for none). */
  readonly firstRawStart: number;
  /** The raw reader's one pass over the text (see {@link rawReader}), built on first use. */
  raw?: RawWalks;
  /** #10077 — for a bogus comment that hides a live raw-text start: where that start's element ends (just past its end tag). */
  liveSkip?: Map<number, number>;
  /** Where each line starts. */
  readonly lineStarts: readonly number[];
  /** The walk of {@link inHtmlBlock}: where each step starts, and the walk's state before it. */
  readonly steps: number[];
  readonly states: BlockState[];
}
/**
 * The end tags of one name, in order (`at`). `next[i]` is the first end tag from `i` on that decides the search of {@link emittedEndTag} (one
 * not held in indented code or behind a backslash, or one at or after `codeFrom`), -1 for none; `fenced[i]` whether `at[i]` is at or after
 * `codeFrom`; `upTo[i]` the furthest backtick run start before one of the end tags `at[i]` to `at[next[i]]` that a run of its length after
 * that end tag could close (-1 for none).
 */
interface EndTagIndex { readonly at: number[]; readonly next: number[]; readonly fenced: boolean[]; readonly upTo: number[] }
interface BlockState { readonly fence: RegExp | null; readonly opened: boolean; readonly afterText: boolean }

function hiddenContext(text: string, look: Lookups): HiddenContext {
  // The earliest end of a fence-like line (its first three markers) and of a `](` or `]:`: an end tag at or after either is held as code or link text by some reader.
  const fence = /(?:^|[\r\n])[ \t>*+\-\d.)]*(?:`{3}|~{3})/.exec(text);
  const link = /\][ \t\r\n]*[(:]/.exec(text);
  const codeFrom = Math.min(fence === null ? Infinity : fence.index + fence[0].length, link === null ? Infinity : link.index + link[0].length);
  const steps: number[] = [];
  const states: BlockState[] = [];
  walkBlocks(text, 0, { fence: null, opened: false, afterText: false }, Infinity, (s, state) => { steps.push(s); states.push(state); }, look);
  const escaped = /<[!/]&lt;(?:script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|plaintext)(?=[\s/>]|$)/i.exec(text);
  const plainPrefixEnd = /[^A-Za-z0-9 .,!?:;\t\n]/.exec(text)?.index ?? Infinity;
  const crlfPlainPrefixEnd = /\r(?!\n)|[^A-Za-z0-9 .,!?:;\t\n\r]/.exec(text)?.index ?? Infinity;
  const lastLt = text.lastIndexOf('<');
  const firstRaw = RAW_TEXT_START.exec(text);
  return { look, codeFrom, plainPrefixEnd, crlfPlainPrefixEnd, lastLt, endTags: new Map(), lastOf: new Map(), escapedFrom: escaped === null ? Infinity : escaped.index, firstRawStart: firstRaw === null ? Infinity : firstRaw.index, lineStarts: look.lineStarts(), steps, states };
}

/**
 * #5369 (#5370 BLIND P2b) — the end tag of `name` after `from` that closes the hidden element (its offset, -1 for none): one every reader emits raw. Only a tag
 * Markdown accepts (`</name>`, spaces or tabs before the `>`), with no fence-like line, link destination, link title or reference definition
 * anywhere before it, no backtick run between `from` and it that a run of the same length after it could close into a code span, no indent
 * before it on its line that could make the line code (a tab or four spaces among the line's leading blanks and quote and list markers,
 * stacked or not), and no backslash right before it. Anything else is not counted, which keeps the escape. The first end tag that is not
 * held in code or behind a backslash decides; one before it held in a code span keeps the escape as well.
 */
function emittedEndTag(text: string, ctx: HiddenContext, at: number, from: number, name: string, rawReading = true): number {
  let index = ctx.endTags.get(name);
  if (index === undefined) { index = endTagIndex(text, ctx, name); ctx.endTags.set(name, index); }
  let lo = 0;
  let hi = index.at.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (index.at[mid] < from) lo = mid + 1; else hi = mid; }
  if (lo === index.at.length) return -1;
  const stop = index.next[lo];
  if (stop === -1 || index.fenced[stop] || index.upTo[lo] >= from) return -1;
  // #5388 QA F1: Markdown's raw text ends at this end tag, so a browser resumes right after it; a raw reader of the string must be in data
  // there too, or what follows is read two ways. It is when the end tag starts a token in data, or a token ends at its own `>`: a raw-text
  // element of its own name that the reader opened after the bogus comment, or a bogus comment that holds it. The reading is the
  // pass of {@link rawReader} from the start when that pass reads the bogus comment at `at` from data too; otherwise a walk from the comment's
  // `>`, which stops where it meets a token an earlier walk read from data (both read alike from there), so every offset is walked once.
  const end = index.at[stop];
  if (!rawReading) return end;
  const walks = (ctx.raw ??= { owner: new Map(), walks: [] });
  if (walks.walks.length === 0) rawReader(ctx.look, 0, walks);
  let w = walks.owner.get(at) === 0 ? walks.walks[0] : rawReader(ctx.look, from, walks);
  while (w.joinAt !== -1 && end >= w.joinAt) { w = walks.walks[w.joinWalk]; ctx.look.walked(1); }
  return w.data.has(end) || w.ends.has(ctx.look.next('>', ANY_GT, end).end) ? end : -1;
}

/**
 * Where a raw reader's tokens start in data, where each token ends (a raw-text element's at its end tag's `>`), and where the walk
 * joined an earlier one (from `joinAt` on, walk `joinWalk` holds the reading; -1 for none).
 */
interface RawReading { data: Set<number>; ends: Set<number>; joinAt: number; joinWalk: number }
/** The walks of {@link rawReader} over one text: which walk first read each token start from data, and each walk (0 is from the start). */
interface RawWalks { owner: Map<number, number>; walks: RawReading[] }
/**
 * #5388 (QA F1) — an HTML tokenizer's reading of `text` from `from` (in data), up to a token an earlier walk read: the offsets of the `<` that start a token
 * in data, and just past each token. Comments end at `-->` or `--!>`; `<!`, `<?` and `</`
 * before a non-letter are bogus comments to the next `>`; a tag ends at the first `>` outside a quoted value; `<` before anything else is text.
 */
function rawReader(look: Lookups, from: number, walks: RawWalks): RawReading {
  // A walk starts behind each hidden start, so a later one goes back over text an earlier one has passed, and it may share no token with it (it
  // starts inside a comment the earlier one read, say). Every search here is therefore one of Lookups.next, which answers in any order.
  const { text } = look;
  const data = new Set<number>();
  const ends = new Set<number>();
  const self = walks.walks.length;
  const reading: RawReading = { data, ends, joinAt: -1, joinWalk: -1 };
  walks.walks.push(reading);
  let i = look.next('<', ANY_LT, from).at;
  while (i !== -1) {
    const owner = walks.owner.get(i);
    if (owner !== undefined && owner !== self) { reading.joinAt = i; reading.joinWalk = owner; break; }
    walks.owner.set(i, self);
    data.add(i);
    const c = text[i + 1];
    let next: number;
    if (text.startsWith('<!--', i)) {
      // `<!-->` and `<!--->` end at once (handled here); any other comment, `<!---x` included, runs to `-->` or `--!>` (#5388 BLIND P2 at dabc70c5).
      next = text.startsWith('<!-->', i) ? i + 5 : text.startsWith('<!--->', i) ? i + 6 : look.next('comment-end', RAW_COMMENT_END, i + 4).end;
    } else if (c === '!' || c === '?' || (c === '/' && !isLetter(text[i + 2]) && text[i + 2] !== '>')) {
      next = look.next('>', ANY_GT, i + 2).end;
    } else if (c === '/' && text[i + 2] === '>') {
      next = i + 3;
    } else if (isLetter(c) || (c === '/' && isLetter(text[i + 2]))) {
      next = look.rawTagEnd(i + 1);
      const name = c === '/' ? null : (/^[A-Za-z][^\s/>]*/.exec(text.slice(i + 1, i + 40)) as RegExpExecArray)[0].toLowerCase();
      if (next !== -1 && name === 'plaintext') next = -1;
      else if (next !== -1 && name !== null && RAW_TEXT.has(name)) {
        const close = look.next(`raw-end:${name}`, RAW_END_TAGS[name]!, next).at;
        next = close === -1 ? -1 : look.rawTagEnd(close + 2);
      }
    } else {
      next = i + 1;
    }
    if (next === -1) break;
    ends.add(next);
    i = look.next('<', ANY_LT, next).at;
  }
  return reading;
}
const ANY_LT = /</g;
const ANY_GT = />/g;
/** What ends a comment for {@link rawReader}, from four characters past its `<!--` on. */
const RAW_COMMENT_END = /--!?>/g;
/** Per raw-text element, the end tag that ends it for {@link rawReader}. */
const RAW_END_TAGS: Readonly<Record<string, RegExp>> = Object.fromEntries([...RAW_TEXT].map((name) => [name, new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'gi')]));

/** #5388 (QA) — whether a backtick run of exactly `len` starts at or after `k` (the last start per length is found once per text). */
function runAfter(text: string, ctx: HiddenContext, len: number, k: number): boolean {
  if (ctx.lastRun === undefined) {
    const last = new Map<number, number>();
    for (const m of text.matchAll(/`+/g)) last.set(m[0].length, m.index);
    ctx.lastRun = last;
  }
  return (ctx.lastRun.get(len) ?? -1) >= k;
}

/** A blank line, or a line that opens another HTML block: what ends a paragraph for {@link commentLineCrossed}. */
const PARAGRAPH_OVER = /\n[ \t]*\n|\n {0,3}<(?:[?!]|\/?(?:script|style|textarea|pre)[\s>])/gi;
/** A line-head `<!--` or `<![CDATA[`, up to three spaces in. */
const COMMENT_LINE = /\n {0,3}(?:<!--|<!\[CDATA\[)/g;

/**
 * #5388 (QA F2) — whether a line between `at` and `close` that continues the `<!`'s paragraph opens a comment or a CDATA section (up to
 * three spaces in) that runs past `close`: Markdown holds that block to its closer, and a reader that keeps CDATA (htmlparser2) or the comment
 * would too. A bare CR is not a line break here, as in the walk: a stated limit (#5401), pinned in the #5369 tests; treating it as one here
 * alone, while the walk does not, loses anchors main keeps (BLIND P2 at dabc70c5, measured).
 */
function commentLineCrossed(look: Lookups, at: number, close: number): boolean {
  const { text } = look;
  for (let line = look.next('comment-line', COMMENT_LINE, at); line.at !== -1; line = look.next('comment-line', COMMENT_LINE, line.end)) {
    const open = text.lastIndexOf('<', line.end - 1);
    if (open >= close) break;
    // Only a line that continues the `<!`'s paragraph: past a blank line, or a line that opens another HTML block, the opener is in that
    // block, and both readers read it the same way.
    // Several `<!` can share one opener, so both searches are kept. No match of the pattern ends before one that starts earlier.
    const ended = look.match('paragraph-over', PARAGRAPH_OVER, at);
    if (ended.at !== -1 && ended.end <= open - 1) break;
    const end = text.startsWith('<![CDATA[', open) ? look.index(']]>', open + 9, 'crossed')
      : text.startsWith('<!-->', open) ? open + 2 : text.startsWith('<!--->', open) ? open + 3 : look.index('-->', open + 4, 'crossed');
    if (end === -1 || end > close - 2) return true;
  }
  return false;
}

function endTagIndex(text: string, ctx: HiddenContext, name: string): EndTagIndex {
  const at: number[] = [];
  const re = new RegExp(`</${name}[ \\t]*>`, 'gi');
  for (let m = re.exec(text); m !== null; m = re.exec(text)) at.push(m.index);
  // Backtick runs, in order; for each length, where the last run of that length starts.
  const runs: Array<[number, number]> = [];
  const lastOf = new Map<number, number>();
  for (const m of text.matchAll(/`+/g)) { runs.push([m.index, m[0].length]); lastOf.set(m[0].length, m.index); }
  // For each end tag, the latest run before it whose length has a run after it (a max-heap of the latest run start per length, entries
  // dropped once stale or once no run of their length follows).
  const latest = new Map<number, number>();
  const heap: Array<[number, number]> = [];
  const push = (e: [number, number]): void => {
    heap.push(e);
    for (let i = heap.length - 1; i > 0;) { const p = (i - 1) >> 1; if (heap[p][0] >= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; }
  };
  const pop = (): void => {
    const last = heap.pop() as [number, number];
    if (heap.length === 0) return;
    heap[0] = last;
    for (let i = 0; ;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let top = i;
      if (l < heap.length && heap[l][0] > heap[top][0]) top = l;
      if (r < heap.length && heap[r][0] > heap[top][0]) top = r;
      if (top === i) break;
      [heap[top], heap[i]] = [heap[i], heap[top]];
      i = top;
    }
  };
  const open: number[] = [];
  let r = 0;
  for (const pos of at) {
    for (; r < runs.length && runs[r][0] < pos; r += 1) { latest.set(runs[r][1], runs[r][0]); push([runs[r][0], runs[r][1]]); }
    while (heap.length > 0 && (latest.get(heap[0][1]) !== heap[0][0] || (lastOf.get(heap[0][1]) as number) < pos)) pop();
    open.push(heap.length === 0 ? -1 : heap[0][0]);
  }
  const indented = new Map<number, boolean>();
  const fenced = at.map((pos) => pos >= ctx.codeFrom);
  let line = 0;
  const decisive = at.map((pos, i) => {
    if (fenced[i]) return true;
    for (; line + 1 < ctx.lineStarts.length && ctx.lineStarts[line + 1] <= pos; line += 1);
    const start = ctx.lineStarts[line];
    let code = indented.get(start);
    if (code === undefined) {
      // The line's leading blanks and quote and list markers (the end tag's `<` ends them): a tab or four spaces among them may make it code.
      code = /\t| {4}/.test((/^[ \t>*+\-\d.)]*/.exec(text.slice(start, pos)) as RegExpExecArray)[0]);
      indented.set(start, code);
    }
    return !code && text[pos - 1] !== '\\';
  });
  const next = new Array<number>(at.length);
  const upTo = new Array<number>(at.length);
  for (let i = at.length - 1; i >= 0; i -= 1) {
    const tail = decisive[i] || i === at.length - 1;
    next[i] = decisive[i] ? i : i === at.length - 1 ? -1 : next[i + 1];
    upTo[i] = tail ? open[i] : Math.max(open[i], upTo[i + 1]);
  }
  return { at, next, fenced, upTo };
}

/**
 * #5369 — whether every reader has `at` (a raw-text start a bogus comment hides) inside an HTML block, where Markdown passes the bogus comment
 * through and the browser reads it, so the tag it hides is inert. Only blocks that open at column 0 count, so that no list item or quote can
 * hold the line instead: a type 6 block up to the next blank line, and a type 1 to 5 block up to where both readers end it (CommonMark ends
 * one of types 1 and 2 with the line that holds its closer, marked ends types 3 to 5 right after the closer). The lines before are read for
 * what could hold the opener line instead (a fence, a block of types 1 to 5 that is still open): any of those, even one that only looks like
 * it, and the answer is no, which keeps the escape. After a paragraph line an opener counts only as a tag alone on its line: marked reads a
 * paragraph line, an opener line holding more and a `-` line as one heading. The walk is the context's, resumed at the step holding `at`.
 */
function inHtmlBlock(text: string, ctx: HiddenContext, at: number): boolean {
  let lo = 0;
  let hi = ctx.steps.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ctx.steps[mid] <= at) lo = mid; else hi = mid - 1; }
  return walkBlocks(text, ctx.steps[lo], ctx.states[lo], at, () => undefined, ctx.look);
}

/** The walk of {@link inHtmlBlock} from line start `s` in `state`, up to `at` (each step reported before it is taken). */
function walkBlocks(text: string, s0: number, state: BlockState, at: number, step: (s: number, state: BlockState) => void, look: Lookups): boolean {
  let { fence, opened, afterText } = state;
  for (let s = s0; s !== -1 && s <= at;) {
    step(s, { fence, opened, afterText });
    const { end: e, next } = look.lineEndFrom(s);
    const line = text.slice(s, Math.min(e, at));
    // #7474: a line cut at `at` is a line head, not a whole line: `<div` right before a raw-text start is no type 6 opener (`<div<style>`).
    const cut = e > at;
    const before = afterText;
    afterText = false;
    if (fence !== null) { if (fence.test(line)) fence = null; s = next; continue; }
    if (line.trim() === '') { opened = false; s = next; continue; }
    if (opened) { s = next; continue; }
    if ((cut ? BLOCK6_LINE_CUT : BLOCK6_LINE).test(line) && (!before || /^<\/?[A-Za-z0-9]+ *\/?>$/.test(line))) { opened = true; s = next; continue; }
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (f) { fence = new RegExp(`^ {0,3}${f[1][0] === '`' ? '`' : '~'}{${f[1].length},}[ \\t]*$`); s = next; continue; }
    const t = TYPE15.find((x) => x.open.test(text.slice(s, e)));
    if (t) {
      // CommonMark and markdown-it test the closer on the opener's line from its `<` (`<?>` closes at once); marked searches after the opener.
      const find = (from: number): [number, number] => {
        const c = look.match(`block:${t.close.source}`, t.close, from);
        return c.at === -1 ? [text.length, text.length] : [c.at, c.end];
      };
      const [, cmEnd] = find(s);
      const [mAt, mEnd] = find(s + t.from);
      // Where every reader keeps the block raw: CommonMark to the end of the closer's line; marked to its closer, or that line's end for types 1 and 2.
      const rawTo = Math.min(look.lineEndFrom(cmEnd).end, t.wholeLine ? look.lineEndFrom(mEnd).end : mAt);
      if (!before && line[0] === '<' && at < rawTo) return true;
      const closeEnd = Math.max(cmEnd, mEnd);
      const closeLine = look.lineEndFrom(closeEnd);
      afterText = !t.wholeLine && text.slice(mEnd, closeLine.end).trim() !== '';
      s = closeLine.next;
      continue;
    }
    afterText = true;
    s = next;
  }
  return opened;
}
/** #6427 — a line that starts a list item: a marker and a blank or the line's end. */
const LIST_MARKER_LINE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
/** #7767: a thematic break of one character run (`---`, `***`, `___`, `_ _ _`): no list marker, so the item test does not see it. */
const SOLID_BREAK_LINE = /^( {0,3})([-*_])(?:[ \t]*\2){2,}[ \t]*\r?$/;
/** #7716 — a thematic break with blanks after its first character (`- - -`, `* * *`): it looks like a list marker and is none (CommonMark 4.1). */
const SPACED_BREAK_LINE = /^( {0,3})([-*])[ \t]+\2[ \t]*\2(?:[ \t]*\2)*[ \t]*\r?$/;
/** #9900: the two break regexes, for the test that pins SPACED a subset of SOLID and the pass and this copy the same. */
export const breakLinesForTests = { SOLID_BREAK_LINE, SPACED_BREAK_LINE };
/** HTML blocks of types 1 to 5 (CommonMark): the line start that opens one, where its closer is searched from, the closer, and whether marked keeps the rest of the closer's line in the block. */
// The `close` patterns are global for a positioned `exec`: their one user sets `lastIndex` before each call (#5388 BLIND P3).
const TYPE15: ReadonlyArray<{ open: RegExp; from: number; close: RegExp; wholeLine: boolean }> = [
  { open: /^ {0,3}<(?:script|pre|style|textarea)(?:[ \t>]|$)/i, from: 1, close: /<\/(?:script|pre|style|textarea)>/gi, wholeLine: true },
  { open: /^ {0,3}<!--/, from: 2, close: /-->/g, wholeLine: true },
  { open: /^ {0,3}<\?/, from: 2, close: /\?>/g, wholeLine: false },
  { open: /^ {0,3}<![A-Za-z]/, from: 2, close: />/g, wholeLine: false },
  { open: /^ {0,3}<!\[CDATA\[/, from: 9, close: /\]\]>/g, wholeLine: false },
];

const isLetter = (c: string | undefined): boolean => c !== undefined && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'));
const isBlank = (c: string): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
const isAsciiPunct = (c: string | undefined): boolean => c !== undefined && /[!-/:-@[-`{-~]/.test(c);

/**
 * The end of the inline run that holds `i`: where a code span that opened at `i` can no longer close. A code span never crosses a
 * block boundary, so the run ends at a blank line (also with CRLF) or at a line that starts another block: an ATX heading, a fence,
 * a quote, a list item, a thematic break or an HTML block of CommonMark's types 1 to 6 (type 7 cannot interrupt a paragraph). A heading is one line, so a span that opens in one ends with it. Where a line only
 * looks like a block start the run is cut short, which means fewer code spans are skipped and more `<` are judged: the safe side.
 */
/**
 * A CommonMark autolink (spec 0.31, 6.4): `<scheme:...>` or `<local@domain>` with no blank, `<` or `>` inside. It is not an HTML tag, so `=`, a
 * quote and the like are legal in it and the tag rules do not apply: it is complete as written.
 */
const AUTOLINK = /<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/y;

/**
 * #5211 — a tag CommonMark accepts as raw HTML (spec 0.31, 6.6): a name, attributes whose names and unquoted values hold none of the
 * characters it forbids, and a closing `>`. Anything else is text to Markdown, which then reads what the tag holds.
 */
// One pattern (#5462): the whole-text form and the prefix form are built from it, so neither depends on the other's last character.
const CM_OPEN_TAG_BASE = /^<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>/;
const CM_OPEN_TAG = new RegExp(CM_OPEN_TAG_BASE.source + '$');
const CM_CLOSE_TAG = /^<\/[A-Za-z][A-Za-z0-9-]*\s*>$/;
/** #5324 — {@link CM_OPEN_TAG} at the start of a text that may go on after the tag's `>`. */
const CM_OPEN_TAG_PREFIX = new RegExp(CM_OPEN_TAG_BASE.source);

/** CommonMark HTML block type 6 (spec 0.31): the tag names that start a block (the name may be an opening or a closing tag). */
const BLOCK6 = 'address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul';
const BLOCK6_NAMES: ReadonlySet<string> = new Set(BLOCK6.split('|'));
/** #6422 — what follows a type 6 name for the shape `<div/e><!<script>`: `/word>`, at most one plain tag or a line break, a hidden `<!<name>` or `</<name>` start, and no other `<` after it. */
const HIDDEN_AFTER_SLASH_TAG = /\/[A-Za-z0-9]+>(?:<[A-Za-z][A-Za-z0-9]*>)?\n?<[!/]<[A-Za-z][A-Za-z0-9]*>[^<]*$/y;
/** #6733 — what follows a type 6 name for the shape `<div/x<textarea>`: `/`, a word, then a `<` or the `&lt;` an earlier pass wrote for it (the tag never ends there, so no reader starts a block, and the shape holds on the next pass). */
const SLASH_WORD_THEN_LT = /\/[A-Za-z0-9]+(?:<|&lt;)/y;
/**
 * #6423 — what follows a type 6 name for the shape `<div/<pre><!<style>`: `/` then a complete `<pre>` (any case of `pre`, as HTML names are) or a `<![CDATA[>`
 * (the opener is case-sensitive in CommonMark), or the `&lt;` form an earlier pass wrote for that CDATA's `<`. No reader starts a block there (a type 6 start needs
 * a blank, `>` or `/>` after the name). Only these two openers were measured to hide the anchor (a fuzz of 12 seeds x 12,000 bodies: 3 outputs change, all lost on
 * main), and the rewrite is limited to a body that also holds a later hidden `<!<name>` or `</<name>` start ({@link HIDDEN_START}), so a body without one is untouched.
 */
const SLASH_THEN_PRE_OR_CDATA = /\/(?:<[Pp][Rr][Ee]>|(?:<|&lt;)!\[CDATA\[>)/y;
/** #6423 — a hidden raw-text start: `<!<name` or `</<name`, or the `&lt;` form an earlier pass wrote for its second `<`. */
const HIDDEN_START = /<[!/](?:<|&lt;)[A-Za-z]/g;
const matchesAt = (re: RegExp, text: string, at: number): boolean => {
  re.lastIndex = at;
  return re.test(text);
};
/** #5369 — a line that opens an HTML block of type 6 at column 0 in every reader (marked needs a space, not a tab, after the name). */
const BLOCK6_LINE = new RegExp(`^<\\/?(?:${BLOCK6})(?: |>|\\/>|$)`, 'i');
/** #7474 — the same for a line cut short at a raw-text start: the line's end is not there, so a name right before the start (`<div<style>`) opens no block. */
const BLOCK6_LINE_CUT = new RegExp(`^<\\/?(?:${BLOCK6})(?: |>)`, 'i');
/** HTML block type 1: the elements whose block runs to a literal end tag. */
const TYPE1_NAMES: ReadonlySet<string> = new Set(['script', 'style', 'textarea', 'pre']);
/** The literal end tags, any of which ends a type 1 block in CommonMark. */
const TYPE1_LITERAL_END = /<\/(?:pre|script|style|textarea)>/gi;
/** Per type 1 raw-text name: its literal end tag, and any end tag of it a browser takes. */
const type1EndTags = (name: string): { literal: RegExp; any: RegExp } =>
  ({ literal: new RegExp(`</${name}>`, 'gi'), any: new RegExp(`</${name}(?=[\\s/>])`, 'gi') });
const TYPE1_END_TAGS = { script: type1EndTags('script'), style: type1EndTags('style'), textarea: type1EndTags('textarea') } as const;
/** What opens a block at the head of a line, after up to three spaces. */
const LINE_OPENERS = [
  '#{1,6}(?:[ \\t\\r]|$)', '`{3,}', '~{3,}', '>', '[-+*][ \\t]+\\S', '1[.)][ \\t]+\\S', '(?:[-*_][ \\t]*){3,}\\r?(?:\\n|$)',
  '<(?:script|pre|style|textarea)(?:[ \\t>\\r]|$)', '<!--', '<\\?', '<![A-Za-z]', '<!\\[CDATA\\[',
  `<\\/?(?:${BLOCK6})(?:[ \\t>\\r]|\\/>|$)`,
].join('|');
const BLOCK_START = new RegExp(`\\n(?: {0,3}(?:${LINE_OPENERS})|[ \\t\\r]*\\n)`, 'gim');
/**
 * #5401 item 2 — the same line starts after a bare CR, which every reader breaks a line at (the walk does not): a code span does not cross one.
 * The blank line after a bare CR (`\r(?!\n)[ \t\r]*\n`) is asked apart, of {@link Lookups.blankLineAfterBareCr}, and the earlier answer taken.
 */
const BLOCK_START_AFTER_CR = new RegExp(`\\r(?!\\n) {0,3}(?:${LINE_OPENERS})`, 'gim');
/**
 * #5211, #5265 — a line that starts another block, and so closes an open list item rather than continuing it lazily: a heading, a quote, a
 * fence, a thematic break (one character repeated: `-*-` is paragraph text) or an HTML block of types 1 to 6.
 */
const LIST_CLOSING_LINE = new RegExp(
  `^ {0,3}(?:#{1,6}(?:[ \\t]|$)|>|\`{3,}|~{3,}|(?:-[ \\t]*){3,}$|(?:\\*[ \\t]*){3,}$|(?:_[ \\t]*){3,}$|<(?:script|pre|style|textarea)(?:[\\s>]|$)|<!--|<\\?|<![A-Za-z]|<!\\[CDATA\\[|<\\/?(?:${BLOCK6})(?:[\\s/>]|$))`,
  'i',
);
/** The smaller of two offsets, where -1 means none: -1 only when both are. */
const minFound = (a: number, b: number): number => (a === -1 ? b : b === -1 ? a : Math.min(a, b));
const BACKTICK_RUN = /`+/g;
/**
 * #5401 item 4 — whether the text between `from` and `to` holds a backtick run of a length that occurs an odd number of times (one such run
 * pairs with none). A run that starts before `to` counts whole. `from` follows a `[`, so it is never inside a run.
 */
function hasUnpairedRun(look: Lookups, from: number, to: number): boolean {
  const counts = new Map<number, number>();
  for (let run = look.next('backtick-run', BACKTICK_RUN, from); run.at !== -1 && run.at < to; run = look.next('backtick-run', BACKTICK_RUN, run.end)) {
    const m = run.end - run.at;
    counts.set(m, (counts.get(m) ?? 0) + 1);
  }
  for (const c of counts.values()) if (c % 2 === 1) return true;
  return false;
}

/** #5401 item 1 — what a `<?>` before it makes a difference to: a `?>`, or the start of a comment, CDATA section, declaration or processing instruction. */
const SPECIAL_AFTER = /\?>|<!--|<!\[CDATA\[|<![A-Za-z]|<\?/g;
function paragraphEnd(text: string, i: number): number {
  const lineStart = text.lastIndexOf('\n', i - 1) + 1;
  const eol = text.indexOf('\n', i);
  const lineEnd = eol === -1 ? text.length : eol;
  if (/^ {0,3}#{1,6}(?:[ \t\r]|$)/.test(text.slice(lineStart, lineEnd))) return lineEnd;
  const re = new RegExp(BLOCK_START.source, BLOCK_START.flags);
  re.lastIndex = i;
  const m = re.exec(text);
  return m ? m.index : text.length;
}

/** The column `s` ends at when it starts at column `col` (tab stops of four). */
function columnAfter(s: string, col = 0): number {
  let c = col;
  for (const ch of s) c += ch === '\t' ? 4 - (c % 4) : 1;
  return c;
}

/** A container a line sits in: a block quote, or a list item whose content starts `width` columns further in. */
type Container = { quote: true } | { quote: false; width: number };

/** How many block quotes a line's containers open or continue: the depth a line is judged at. */
const quoteDepth = (list: readonly Container[]): number => list.filter((c) => c.quote).length;

/** The containers a line's own markers open or continue, outermost first, and the index in `line` where its content starts. */
function containersOf(line: string): { list: Container[]; at: number } {
  const list: Container[] = [];
  let at = 0;
  let col = 0;
  for (;;) {
    let p = at;
    while (line[p] === ' ') p += 1;
    const indent = p - at;
    if (indent > 3) break;
    if (line[p] === '>') {
      at = p + 1;
      col += indent + 1;
      // The one blank after the marker belongs to it (of a tab, one column does: the rest is content indent, which only `<` at a tab's far side sees).
      if (line[at] === ' ' || line[at] === '\t') { col += line[at] === '\t' ? 4 - (col % 4) : 1; at += 1; }
      list.push({ quote: true });
      continue;
    }
    const m = /^(?:[-+*]|\d{1,9}[.)])/.exec(line.slice(p, p + 10));
    if (!m) break;
    let q = p + m[0].length;
    const markerEnd = col + indent + m[0].length;
    let c = markerEnd;
    while (line[q] === ' ' || line[q] === '\t') { c += line[q] === '\t' ? 4 - (c % 4) : 1; q += 1; }
    // Nothing after the marker, or content five or more columns in (indented code inside the item): no HTML block on this line.
    if (c === markerEnd || c - markerEnd > 4 || q >= (line.endsWith('\r') ? line.length - 1 : line.length)) break; // #9601: the CR of a CRLF line is no content
    list.push({ quote: false, width: c - col });
    at = q;
    col = c;
  }
  return { list, at };
}

/**
 * #9512 — marked 17's list item loop, for the lines that would end an item's fence (marked's `list` tokenizer): a line indented short of the
 * item's content `f` stays in the item, as a lazy line, unless it starts a fence, a heading, an HTML block of an open tag or a comment, a quote,
 * another item or a thematic break (each at most `min(3, f - 1)` spaces in), or the line before it was blank, a fence start, a heading or a
 * thematic break, or four or more columns into the item. An end tag (`</div>`) is none of these, so marked keeps the item's fence open over it
 * where CommonMark ends the item. `at` is where `line` starts in `text`.
 */
function markedLazyInItem(text: string, at: number, line: string, f: number): boolean {
  const k = Math.min(3, f - 1);
  if (MARKED_ITEM_BREAK[k]!.test(line.replace(/\r$/, ''))) return false;
  const above = text.lastIndexOf('\n', at - 2) + 1;
  const prevLine = text.slice(above, Math.max(above, at - 1)).replace(/\r$/, '');
  if (prevLine.trim() === '') return false;
  const d = prevLine.replace(/\t/g, '    ').slice(f);
  return d.search(/[^ ]/) < 4 && !MARKED_LAZY_BREAK_AFTER[k]!.test(d);
}
/** #9512 — a list marker alone on its line (an item that starts with a blank line), at the top level. */
const BARE_ITEM_LINE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]*\r?$/;
/** #9721 — a bare list marker at any indent (the caller measures the indent against the open items). */
const BARE_MARKER_ANY_INDENT = /^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]*$/;
/** #9512 — marked 17's `fencesBeginRegex`, `headingBeginRegex`, `htmlBeginRegex`, `blockquoteBeginRegex`, `nextBulletRegex` and `hrRegex`, by indent 0 to 3. */
const MARKED_ITEM_BREAK = [0, 1, 2, 3].map((k) => new RegExp(`^ {0,${k}}(?:\`\`\`|~~~|#|>|<(?:[a-z].*>|!--)|(?:[*+-]|\\d{1,9}[.)])(?:[ \t]|$)|(?:(?:- *){3,}|(?:_ *){3,}|(?:\\* *){3,})$)`, 'i'));
/** #9512 — the lines after which marked 17 takes no lazy line into the item: a fence start, a heading, a thematic break. */
const MARKED_LAZY_BREAK_AFTER = [0, 1, 2, 3].map((k) => new RegExp(`^ {0,${k}}(?:\`\`\`|~~~|#|(?:(?:- *){3,}|(?:_ *){3,}|(?:\\* *){3,})$)`));

/** The content of `line` inside `list`, or null when the line is outside one of them (a lazy continuation is outside: it never continues an HTML block). */
function contentInside(line: string, list: readonly Container[]): string | null {
  let at = 0;
  let col = 0;
  const textEnd = line.trimEnd().length;
  for (const c of list) {
    if (c.quote) {
      let p = at;
      while (line[p] === ' ') p += 1;
      if (p - at > 3 || line[p] !== '>') return null;
      col += p - at + 1;
      at = p + 1;
      if (line[at] === ' ' || line[at] === '\t') { col += line[at] === '\t' ? 4 - (col % 4) : 1; at += 1; }
    } else {
      if (at >= textEnd) return '';
      const to = col + c.width;
      while (col < to && (line[at] === ' ' || line[at] === '\t')) { col += line[at] === '\t' ? 4 - (col % 4) : 1; at += 1; }
      if (col < to) return null;
    }
  }
  return line.slice(at);
}

/**
 * The columns of the `k`-th quote marker of `line` (1-based) and of the content after it (the one blank that belongs to the marker
 * included), in one walk; Infinity for both when the line has fewer markers. `k = 0` is the line's own start.
 */
function quoteColumns(line: string, k: number): { marker: number; content: number } {
  let at = 0;
  let col = 0;
  for (let q = 1; q <= k; q += 1) {
    let p = at;
    while (line[p] === ' ' || line[p] === '\t') p += 1;
    if (line[p] !== '>') return { marker: Infinity, content: Infinity };
    const marker = columnAfter(line.slice(at, p), col);
    col = marker + 1;
    at = p + 1;
    // The marker's one blank: a space, or one column of a tab. The rest of the tab is the content's indent, so the walk stays on it,
    // unless that column was all of it (a tab at column 3, 7, ...), which the next pass would otherwise measure again as a whole tab.
    if (line[at] === ' ') { col += 1; at += 1; } else if (line[at] === '\t') { col += 1; if (col % 4 === 0) at += 1; }
    if (q === k) return { marker, content: col };
  }
  return { marker: 0, content: 0 };
}

/** Main's list-closing line, kept for a text with a bare CR (#5265). */
const LIST_CLOSING_LINE_MAIN = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|`{3,}|~{3,}|(?:[-*_][ \t]*){3,}$)/;
/** #5265 — marked's line: any HTML tag or comment closes the item, but no instruction, CDATA or declaration. The mixed `-*-` line is left as main
 * reads it here: CommonMark's line decides those bodies (one escape serves both models). */
const LIST_CLOSING_LINE_MARKED = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|`{3,}|~{3,}|(?:[-*_][ \t]*){3,}$|<(?:[a-z].*>|!--))/i;
/** What a line of the text was, for the rules that depend on whether a paragraph is open. 'fence' is a fence line (an opener, a body line or a closer): no paragraph is open after it, as after 'nonpara'. */
type LineKind = 'blank' | 'code' | 'nonpara' | 'fence' | 'marker' | 'other';

/**
 * #5211 — the Markdown reader a scan models. They differ on three shapes, and the pass escapes what either needs (escapeUnterminatedHtml):
 * CommonMark (commonmark.js, markdown-it) starts a type 7 block at a type 1 end tag alone on a line and reads any `<!` and a name as a
 * declaration; marked (the portal's) does neither (it needs a blank after the name), and reads a line after a fence its containers ended
 * as markup.
 */
type ReaderModel = 'commonmark' | 'marked';

/**
 * Whether the text at `i` is `<!` and a name that no blank or letter follows (so marked takes no declaration there, #5211). Sticky on the whole
 * text, so a text with no line break costs no search for one (#5476). The regex is shared: `lastIndex` is set before every use and nothing
 * else reads it.
 */
/** #6425 — a blank line: a line break, then blanks, then another line break. Global: the walk sets `lastIndex` before each search. */
const BLANK_LINE = /\r?\n[ \t]*\r?\n/g;
/** #6425 — {@link DECLARATION_NAME} as a global search. */
const BARE_DECLARATION = /<![A-Za-z]+(?![A-Za-z\s])/g;
const DECLARATION_NAME = /<![A-Za-z]+(?![A-Za-z\s])/y;
function declarationWithoutBlankAt(text: string, i: number): boolean {
  DECLARATION_NAME.lastIndex = i;
  const found = DECLARATION_NAME.test(text);
  DECLARATION_NAME.lastIndex = 0;
  return found;
}

/**
 * #6419 — a link reference definition that marked takes whole on one line (its `def` rule: up to three spaces, `[label]:`, a destination,
 * an optional title, blanks). marked's grammar is stricter than CommonMark's, so a line the walk took for a definition may be a paragraph to
 * marked; on such a line marked consumes the line break too, and the next line starts a block of its own. A tab, a CR or a definition that
 * runs over more than one line is left out (the caller then keeps main's reading: the safe side, nothing escaped).
 */
const MARKED_DEFINITION_LINE =
  /^ {0,3}\[(?!\s*\])(?:\\[^\t\r\n]|[^[\]\\\t\r\n])+\]: *(?:[^<\s][^\s]*|<[^\t\r\n>]*>)(?: +(?:"(?:\\"?|[^"\\\t\r\n])*"|'[^'\t\r\n]*'|\([^()\t\r\n]*\)))? *$/;

/** #6418 / #6419 — sticky: a fence opener may start here (up to three spaces, then three backticks or tildes); {@link markedFenceAfter} decides. */
const FENCE_START = / {0,3}(?:`{3}|~{3})/y;
/** #6418 / #6419 — sticky: blanks only up to the line's end (a CR of a CRLF included); the match must end at the line end. */
const BLANK_REST = /[ \t]*\r?(?=\n|$)/y;

/**
 * #7593 — set only while {@link tryCloseFenceAtEnd} checks a closer that {@link topFenceOpenPastItems} found: the walk then places a fence on an
 * item's continuation line in the item, as the readers do. Everywhere else the walk keeps its older reading, which other pins rely on.
 */
let itemContinuationFences = false;
/** #9919 (tags), #9954 (declarations and instructions, below): a line that is a tag and nothing else, with nothing after its `>` (`</x> ` and `<?x?> y` are no refused line: marked's rule ends at the `>`). Marked's `lheading` refuses a heading whose text holds one. A declaration and a processing instruction are {@link DECLARATION_OR_PI_LINE}; a comment (already right), a CDATA section, a tag that does not start the line and the raw-text tags (`script`, `style`, `pre`, `textarea`: their own rules read them) are not. */
/**
 * #9994: whether `header` is a line markdown-it's table rule takes as the header row of a ONE-column table: indented by at most three columns,
 * holding a `|`, and (split at the pipes that no backslash escapes, with an empty first and last cell dropped) exactly one cell. markdown-it's
 * `escapedSplit`, as its table rule reads the header.
 */
function oneColumnPipeHeader(header: string): boolean {
  if (!/^ {0,3}\S/.test(header)) return false;
  const line = header.trim();
  if (!line.includes('|')) return false;
  const cells: string[] = [];
  let from = 0;
  let escaped = false;
  for (let k = 0; k < line.length; k += 1) {
    if (line[k] === '|' && !escaped) { cells.push(line.slice(from, k)); from = k + 1; }
    escaped = line[k] === '\\';
  }
  cells.push(line.slice(from));
  if (cells[0] === '') cells.shift();
  if (cells.length > 0 && cells[cells.length - 1] === '') cells.pop();
  return cells.length === 1;
}

const TAG_ONLY_LINE = /^ {0,3}<\/?(?!(?:script|style|pre|textarea)[\s/>])[A-Za-z][A-Za-z0-9-]*(?:[ \t][^\n>]*)?\/?>$/;
/** #9954: a declaration or a processing-instruction line (`<?x?>`: a `<?x>` line is no instruction in CommonMark and stays with its own reading), nothing after its `>` (spaces and tabs after it are not taken: marked's rule ends at the `>`), counted only below a paragraph line (as the first line of a block it is raw HTML of its own). */
const DECLARATION_OR_PI_LINE = /^ {0,3}(?:<![A-Za-z][^\n>]*>|<\?[^\n>]*\?>)$/;
/** #9919: the refused-paragraph reading of a `=` line is on; the closing pass turns it off for one read, to see whether a body is hidden only through it. */
let equalsGateOn = true;
/** #9954: whether a declaration or a processing-instruction line counts in the refused-paragraph reading; off in the escape stage, which keeps main's reading of every body (QA, Colette; QA's carry at f68e6fc2). */
let declarationsOn = true;
/** #9919: set when the refused-paragraph reading made a `=` line paragraph text, so the closing pass asks the second question only for such a body. */
let equalsGateUsed = false;
/** #9994: set where the table-delimiter reading (a dash line under a one-column pipe header is markdown-it's delimiter row) decided a line in the walk that read it. */
let tableDelimiterUsed = false;
/** #9994: whether that reading is on: only while the closer's `hidden` asks whether the fence is held under it; every other walk reads as before. */
let tableDelimiterOn = false;
/** #9534 — set only while {@link liveInItemReading} is asked to (`endOnCut`), for {@link closePastItemFence}: an item's continuation-line fence that a less indented line cuts then ends its item in the walk. */
let itemEndsOnCut = false;
/** #7593 — set while the closer found with {@link itemContinuationFences} is checked to be a fixed point of a second pass. */
let verifyingStable = false;
/** #9830: set while the closing pass asks what a second run would add, so that call does not ask again. */
let askingSecondRun = false;
// #7779: both flags are module state read inside the walk, and are safe because each is set and reset (try/finally) around calls that are
// synchronous. Keep every function between a set and its reset synchronous (no `await`), or another call would read this one's flag; or pass
// the flag to the walk as a parameter instead.

/** #9873 / #9916: the lines that make a text no plain one for a `--` or `-` underline (`plainForUnderline` in {@link firstUnterminated}). Global, for {@link Lookups.match}. */
const PLAIN_QUOTE_LINE = /^ {0,3}>/gm;
const PLAIN_BULLET_LINE = /^ {0,3}(?:(?:[*+]|\d{1,9}[.)])(?:[ \t]|$)|-[ \t]+\S)/gm;
const PLAIN_DASH_LINE = /^ {0,3}-+[ \t]*$/gm;
const PLAIN_DEFINITION_LINE = /^ {0,3}\[[^\]]*\]:/gm;
const PLAIN_BARE_CR = /\r(?!\n)/g;

/**
 * #9916 (PR #9965, LOCAL seat): what starts an HTML block in marked (its `html` block rule, types 1 to 7, spaces only before it). Marked's type 7 refuses any
 * name that starts with `script`, `pre`, `style` or `textarea` (`</pre>`, `<prex>`: paragraph text to marked, a block to CommonMark), and its type 6 list is its
 * own and wants a space, `>`, `/>` or the line end after the name. `meta` is left out of it: CommonMark's list has no `meta`, and a start marked alone takes is not one here.
 */
const MARKED_HTML_START = '<(?:script|pre|style|textarea)[\\s>]|<!--|<\\?|<![a-z]|<!\\[CDATA\\[' +
  '|</?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?: +|/?>|$)' +
  '|<(?!script|pre|style|textarea)[a-z][\\w-]*(?: +[a-z:_][\\w.:-]*(?: *= *"[^"]*"| *= *\'[^\']*\'| *= *[^\\s"\'=<>`]+)?)*? */?>[ \\t]*$' +
  '|</(?!script|pre|style|textarea)[a-z][\\w-]*\\s*>[ \\t]*$';
const MARKED_HTML_START_LINE = new RegExp(`^ {0,3}(?:${MARKED_HTML_START})`, 'i');
/**
 * #9916 (PR #9965, LOCAL delta): the lines from `from` on hold one that {@link markedTopFenceOpenAtEnd} reads as a tag line (an HTML block start to CommonMark)
 * and marked reads as text: no HTML block start in marked ({@link MARKED_HTML_START_LINE}), as `</pre>`, `</presto>` or `<prex>`.
 */
function markedTextTagLineFrom(lines: readonly string[], from: number): boolean {
  for (let j = from; j < lines.length; j += 1) {
    const line = lines[j]!.replace(/\r$/, '');
    if ((HTML_BLOCK_START_LINE.test(line) || HTML_ONE_TAG_LINE.test(trimEndCrAndBlanks(line.replace(/^ {0,3}/, '')))) && !MARKED_HTML_START_LINE.test(line)) return true;
  }
  return false;
}

/** The index of the `<` that opens the first unterminated construct at or after `from`, or -1, as `model` reads the text. */
function firstUnterminated(text: string, from: number, model: ReaderModel = 'commonmark', meter?: LookupMeter, itemEndCloses = false): number {
  scansRun += 1;
  // #5265 — a bare CR ends a line for the readers but not for this walk, which then misreads the code line it sits in once the item-2 rule
  // has closed the list: a text holding one keeps main's list close.
  const bareCr = /\r(?!\n)/.test(text);
  // #6423: the start of the last hidden `<!<name>` / `</<name>` start in the text, found once and on the first use (-2: not yet looked for), so a body of many `<div/<pre>` lines costs one scan.
  let lastHiddenStart = -2;
  const hiddenStartAfter = (at: number): boolean => {
    if (lastHiddenStart === -2) {
      lastHiddenStart = -1;
      for (const m of text.matchAll(HIDDEN_START)) lastHiddenStart = m.index;
    }
    return lastHiddenStart > at;
  };
  let blocks: HiddenContext | undefined;
  const look = new Lookups(text, meter);
  const hiddenCtx = (): HiddenContext => (blocks ??= hiddenContext(text, look));
  const n = text.length;
  // #9873: a `--` line (spaces only after it) is read as a setext underline, as every reader reads it, only in a plain text: no block quote line, bullet line, link definition or bare carriage
  // return, at most one `-` line (this one), nothing above it that starts a tag (`firstLtAt`) and no paragraph line indented four or more right above it (marked refuses the heading there, #9701).
  // Elsewhere the walk's reading of what follows the underline is not the readers', and the old reading's closer is what kept marked's fence closed. #9916: a bare `-` (nothing after it) is
  // read so too, over an indented line as well (marked takes it for an empty item, and the tag after it starts a block), and a `--` under a paragraph line that is not indented is an
  // underline although a line above that one is (marked's heading starts after the indented line); both only where marked reads the lines after it as the walk does (`markedBlockAfter`). Each condition has a row in unterminatedHtml9873.test.ts or unterminatedHtml9916.test.ts that fails without it.
  // #9916: read once, and only where an underline line is reached; through the lookups (so the meter counts it), from `from` on.
  let plainText: boolean | undefined;
  const plainForUnderline = (): boolean => {
    if (plainText !== undefined) return plainText;
    const none = (key: string, re: RegExp): boolean => look.match(key, re, from).at === -1;
    const dash = look.match('plainDash', PLAIN_DASH_LINE, from);
    return (plainText = none('plainQuote', PLAIN_QUOTE_LINE) && none('plainBullet', PLAIN_BULLET_LINE) && (dash.at === -1 || look.match('plainDash2', PLAIN_DASH_LINE, dash.end).at === -1) &&
      none('plainDefinition', PLAIN_DEFINITION_LINE) && none('plainBareCr', PLAIN_BARE_CR));
  };
  let firstLtAt: number | undefined;
  // #9916: the readings #9916 adds hold only in a text with no form feed (marked reads no tag with one in it, where CommonMark does).
  let noFormFeed: boolean | undefined;
  // #9916 (PR #9965, LOCAL and BLIND seats): the readings #9916 adds drop main's closer only where the line right after the `-` line starts an HTML block in marked
  // ({@link MARKED_HTML_START_LINE}), which CommonMark and the walk take for one too. Every reader then holds the lines up to the next blank line as raw HTML, and reads
  // alike after it. Any other line there may be read otherwise by marked: a `</pre>` or `<prex>` line is paragraph text to marked and a block to CommonMark, and a `=`
  // or `-` line under a paragraph holding an indented line is an underline to CommonMark and text to marked (#9701), so a tag after it starts no block in marked.
  // Under a paragraph holding an indented line a bare `-` is an empty item to marked, so the tag line must also stand left of its content column (two past the `-`).
  // A one-line block (`<?x?>`, which marked ends at the line holding `?>`) leaves the lines after it to be read again, so no later line may be a tag line to CommonMark
  // and the walk that starts no HTML block in marked either ({@link markedTextTagLineFrom}: `<prex>`, `</pre>`; PR #9965 BLIND delta at 18ba91d4).
  const markedBlockAfter = (dashLine: string, lineEnd: number): boolean => {
    if (lineEnd >= n) return false;
    const e = text.indexOf('\n', lineEnd + 1);
    const next = text.slice(lineEnd + 1, e === -1 ? n : e).replace(/\r$/, '');
    return MARKED_HTML_START_LINE.test(next) && (!paraIndented || dashLine.trim() !== '-' || /^ */.exec(next)![0].length < /^ */.exec(dashLine)![0].length + 2) &&
      (e === -1 || look.index('<', e + 1, 'markedAfterLt') === -1 || !markedTextTagLineFrom(text.slice(e + 1).split('\n'), 0));
  };
  let fence: OpenFence | null = null;
  let fenceContainers: Container[] = [];
  // #9512 — the content column of the list item the item reading (#7593) placed the open fence in, or -1.
  let fenceItemCol = -1;
  let fenceInItem = false; // #9534: the open fence is an item's continuation-line fence (only while itemContinuationFences is set)
  let paraEnd = -1;
  // What the previous line was. 'other' is a line of a paragraph (or anything that a following line can continue); every other kind leaves
  // no paragraph open: after it a four-space line is indented code and a type 7 tag may start an HTML block. 'nonpara' is a heading (ATX, or a setext underline), a
  // thematic break, a link reference definition (one line, or a label alone with the destination and a title on the next lines), a fence
  // line or the last line of an HTML block. A line is judged after its block quote markers are taken off (`> # h`, a bare `>`); the lines
  // of a quote or list item that continue a paragraph lazily are paragraph lines. A line that only looks like one of these
  // is taken for it: an extra raw region means extra escaping, the safe side. 'marker' is a bare list marker (`-`, `1.`): no paragraph is open, so a
  // type 7 tag at the line head starts a block, but an indented line after it is the item's content. Content four
  // columns past the marker is code in the item; it is still read (more `<` are judged), and leaves no paragraph open.
  let prev: LineKind = 'blank';
  // #9873: the paragraph the walk is in holds a line indented four or more (marked's setext heading refuses it: #9701), read per line.
  let paraIndented = false;
  // #9916: the paragraph line just read is indented four or more. A `--` under a line that is not is an underline to marked too (its heading starts after the indented line).
  let paraLastIndented = false;
  // #9919: the paragraph the walk is in holds a line marked's `lheading` refuses (a line that is only a tag, `LHEADING_REFUSES`), so marked reads no setext heading in it and a `=` line
  // after it is paragraph text, not an underline (CommonMark and markdown-it read the underline). Only this paragraph counts, read per line.
  let paraRefused = false;
  // #9919: the quote depth the flag was set at, and a list item's line starts another paragraph: the flag does not carry into either.
  let paraRefusedDepth = 0;
  // The kind of the line before the one being read (`prev` is already the current line's kind once its head is handled).
  let prevBefore: LineKind = 'blank';
  // #9994: whether the walk is inside a table a delimiter row opened, in the paragraph that is open (a row takes every line until the paragraph ends).
  let tableOpen = false;
  // #9994: whether that table is one a dash delimiter row opened: a line indented four columns or more ends it (markdown-it's table rule) and is code, so a tag line after it opens an HTML block.
  let dashTable = false;
  // A link reference definition may spread over lines: its destination (and then its title) can sit on the next line. 1: the line before was a
  // label alone (`[a]:`), so this line is the destination; 2: the line before was a definition with a destination, so a title may follow; 3: inside a title that opened on an earlier line.
  let lrd: 0 | 1 | 2 | 3 = 0;
  // The closing delimiter of the title that is open (lrd 3).
  let titleCloser = '';
  // Whether the line before was a line of a link reference definition: to Markdown a paragraph is still open there.
  let inDefinition = false;
  // How wide the last bare list marker is, with its one blank: content that much plus four columns in is code in its item.
  let markerWidth = 0;
  // Whether the line before was in a list, so that an item with any number continues it.
  let inList = false;
  // #5211 — the column the content of the innermost open list item starts at, or -1: a line indented to it continues the item.
  let listCol = -1;
  // #9805 — the content columns of the open list items, outermost first (the last is {@link listCol}): a nested marker line replaces `listCol` with its own, and a fence indented to an outer item's column belongs to that item.
  let itemCols: number[] = [];
  let listDepth = 0;
  // The quote depth of the line before: a line that opens a deeper quote starts a container, with no paragraph open in it.
  let prevDepth = 0;
  // A raw-text element opened in the middle of a line is inline HTML: Markdown goes on parsing after it, so only an end tag
  // that Markdown also reads as HTML (outside code, a fence and a backslash escape) closes it. -1 when none is open.
  let rawStart = -1;
  let rawName = '';
  // Open `<template>` elements: their content is tokenized as usual, but the anchor of the next block would sit in the inert content.
  const templates: number[] = [];
  // How far a construct that starts at `j` may run. A construct opened inside a line is inline HTML, which never crosses a block boundary, so
  // its end must come before the boundary or it is unterminated (and the scan must not jump past a fence opener or a heading to find one).
  // At the head of a line, a tag runs to the next blank line, and an HTML block of type 2 to 5 (a comment, CDATA, a processing instruction, a
  // declaration) runs to its closer wherever that is. A bound found at `j` holds for every later position below it.
  let inlineFrom = -1;
  let inlineTo = -1;
  const inlineBound = (j: number): number => {
    if (j >= inlineFrom && j < inlineTo) return inlineTo;
    inlineFrom = j;
    inlineTo = paragraphEnd(text, j);
    return inlineTo;
  };
  // #5401 item 4 — the last `[` of the current run with no `]` after it, and where that run ends (-1 for none).
  let unclosedBracketAt = -1;
  let bracketRunUntil = -1;
  let nextClose = -2;
  let unclosedBracketUntil = -1;
  let blankFrom = -1;
  let blankTo = -1;
  const blankBound = (j: number): number => {
    if (j >= blankFrom && j < blankTo) return blankTo;
    blankFrom = j;
    const re = /\n[ \t\r]*\n/g;
    re.lastIndex = j;
    const m = re.exec(text);
    blankTo = m ? m.index : n;
    return blankTo;
  };
  // Whether the `<` at `j` is the first non-space of its line after its container markers, within three spaces of indent (where CommonMark starts an HTML block). The
  // facts of a line are found once, so a line of many constructs costs its length once, not once per construct.
  let lineFrom = -1;
  let lineTo = -2;
  let lineFirst = -1;
  // marked ends a line-head declaration block at its first `>` and starts the next block right after it (#5211).
  let markedBlockAt = -1;
  // #6420: the line-head `<?>` that marked never ends (no `?>` after it): its block runs to the end, and a `<!>` inside is read by an HTML parser as a PI's end.
  let markedPiOpen = false;
  // #6420: the first `<!>` after that `<?>`, wherever it sits: marked's raw block takes indented-code, code-span and backslash lines as raw too, so the walk's shortcuts never reach it.
  let markedPiBang = -1;
  // #6418 — the rest of the line after such a block's end, [markedRestFrom, markedRestTo): a paragraph in marked, where `<!` or `</` and no
  // letter is text, so the raw-text start it seems to hide is a live tag.
  let markedRestFrom = -1;
  let markedRestTo = -1;
  // Whether the line before was taken for a link reference definition: marked's grammar for one is stricter, so it may be a paragraph there.
  let prevDefinition = false;
  // #6419 — where the last definition-shaped line that starts a block (no paragraph line above it) starts, or -1.
  let definitionLineAt = -1;
  let lineContent = -1;
  let lineContainers: Container[] = [];
  // What the constructs of a line ask of its containers, found once per line: a line can hold many constructs and many containers.
  let lineQuoted = false;
  let lineOnlyQuotes = true;
  let lineKey = '';
  const startsLine = (j: number): boolean => {
    if (j < lineFrom || j > lineTo) {
      lineFrom = text.lastIndexOf('\n', j - 1) + 1;
      const nl = text.indexOf('\n', j);
      lineTo = nl === -1 ? n : nl;
      const line = text.slice(lineFrom, lineTo);
      // A line inside an HTML block opens no container: it sits in the block's own.
      const inner = lineFrom > 0 && lineFrom < rawUntil ? contentInside(line, rawContainers) : null;
      const c = inner === null ? containersOf(line) : { list: rawContainers, at: line.length - inner.length };
      lineContainers = c.list;
      lineQuoted = lineContainers.some((x) => x.quote);
      lineOnlyQuotes = lineContainers.every((x) => x.quote);
      lineKey = lineContainers.map((x) => (x.quote ? '>' : x.width)).join();
      lineContent = lineFrom + c.at;
      let f = lineContent;
      while (f < lineTo && (text[f] === ' ' || text[f] === '\t')) f += 1;
      const from = columnAfter(text.slice(lineFrom, lineContent));
      lineFirst = columnAfter(text.slice(lineContent, f), from) - from <= 3 ? f : -1;
    }
    return lineFirst === j || j === markedBlockAt;
  };
  // Where the containers of the line at `j` end (`blank`: or the first line that is blank inside them). `startsLine(j)` was asked first. A line
  // in the same containers below a known end has the same end, so a long quote is walked once. A caller that only asks whether a construct ending
  // at `upTo` fits passes it: the walk stops there (the answer is then `upTo` or more), and goes on from there when more is asked.
  const containerEnds = new Map<string, { from: number; to: number; done: boolean }>();
  const containerEnd = (j: number, blank: boolean, upTo = Infinity): number => {
    if (lineContainers.length === 0) return blank ? blankBound(j) : n;
    const key = `${blank}${lineKey}`;
    let known = containerEnds.get(key);
    if (known === undefined || j < known.from || j >= known.to) {
      known = { from: j, to: lineTo, done: false };
      containerEnds.set(key, known);
    }
    while (!known.done && known.to < upTo) {
      if (known.to >= n) { known.done = true; break; }
      const nl = text.indexOf('\n', known.to + 1);
      const end = nl === -1 ? n : nl;
      look.walked(end - known.to);
      const content = contentInside(text.slice(known.to + 1, end), lineContainers);
      if (content === null || (blank && content.trim() === '')) known.done = true;
      else known.to = end;
    }
    return known.to;
  };
  const inQuote = (): boolean => lineQuoted;
  // Whether a type 7 tag at the head of the line at `j` would interrupt a paragraph. A line that opens a list item or a deeper quote starts afresh.
  const interrupts = (): boolean => {
    if (prevBefore !== 'other') return false;
    if (lineContainers.some((c) => !c.quote)) return false;
    const before = lineFrom === 0 ? '' : text.slice(text.lastIndexOf('\n', lineFrom - 2) + 1, lineFrom - 1);
    return quoteDepth(lineContainers) <= quoteDepth(containersOf(before).list);
  };
  // A tag runs to the next blank line only where it opens an HTML block (a type 6 name, or a type 1 start tag); anywhere else it is inline
  // HTML, which no block boundary lets through, even at the head of a line.
  // Inside an HTML block (types 1 to 7) Markdown reads no fence, code span, backslash escape or indented code: the lines are raw HTML, and
  // a browser reads them as markup. `rawUntil` is the end of the last such line; the scan skips the Markdown rules below it.
  let rawUntil = -1;
  // #10077: a PI that opens the body with no `?>` after it made the rest of the text one raw block (see the PI branch).
  let piBlockToEnd = false;
  // Whether that block sits in a block quote. Markdown takes the quote markers off and a reader of the raw text does not (a marker is a `>` to
  // it), so a construct there may not run past its line.
  let rawQuoted = false;
  let rawContainers: Container[] = [];
  const raw = (to: number): void => {
    if (to <= rawUntil) return;
    rawUntil = to;
    rawQuoted = inQuote();
    rawContainers = lineContainers;
  };
  const rawLimit = (j: number): number => (rawQuoted ? Math.min(rawUntil, lineEndAt(j)) : rawUntil);
  // `upTo` (here and in the two limits below): where the construct ends that is judged against the limit, see containerEnd.
  const headLimit = (j: number, blank: boolean, upTo: number): number => (inQuote() ? lineEndAt(j) : containerEnd(j, blank, upTo));
  // Inside an HTML block's raw region no Markdown block start applies: a construct there runs to the end of the region.
  const tagLimit = (j: number, opensBlock: boolean, upTo: number): number =>
    (j < rawUntil ? rawLimit(j) : opensBlock && startsLine(j) ? headLimit(j, true, upTo) : inlineBound(j));
  const blockLimit = (j: number, upTo: number): number => (j < rawUntil ? rawLimit(j) : startsLine(j) ? headLimit(j, false, upTo) : inlineBound(j));
  const lineEndAt = (j: number): number => {
    if (j >= lineFrom && j <= lineTo) return lineTo;
    const nl = look.index('\n', j, 'line-end');
    return nl === -1 ? n : nl;
  };
  // A backtick run of length N that found no closer in its paragraph: no later run of N in the same paragraph has one either.
  const noCloser = new Map<number, number>();
  // Where the next backtick run of exactly `len` starts, at or after `k` (the end of a run, so no run is cut), or -1.
  let runStarts: Map<number, { at: number[]; next: number }> | undefined;
  const nextRun = (len: number, k: number): number => {
    if (runStarts === undefined) {
      runStarts = new Map();
      for (const m of text.matchAll(/`+/g)) {
        const known = runStarts.get(m[0].length);
        if (known === undefined) runStarts.set(m[0].length, { at: [m.index], next: 0 }); else known.at.push(m.index);
      }
    }
    const runs = runStarts.get(len);
    if (runs === undefined) return -1;
    // The walk only moves forward, so what lies before `k` is passed for good.
    while (runs.next < runs.at.length && runs.at[runs.next]! < k) runs.next += 1;
    return runs.at[runs.next] ?? -1;
  };
  // #5428 — the end of the line that closes a fence marked opened after a line-head declaration's `>`: lines up to it are fence lines, not read.
  let markedFenceUntil = -1;
  /**
   * #6418 / #6419 — a line-head declaration, processing instruction or CDATA section at `at` whose block marked ends at `end` (just past the
   * closer: the declaration's first `>`, `?>`, `]]>`). Whether marked starts a block there is judged as for #5320: at the top level (no
   * container), below any HTML block's raw lines, and not on a paragraph's continuation line (marked lets none of the three interrupt a
   * paragraph). Returns -2 when it starts none (the caller keeps its reading), or what the walk returns for the block: the first character of a
   * fence opener after the closer that nothing closes (#5320), or -1. For -1 the walk goes on with the rest of the line as a block of its own:
   * a fence there that a later line closes holds its lines as code (#5428); a closer followed by blanks only ends the block with the line, so
   * the next line starts afresh (`prev` is `nonpara`, as after an HTML block's last raw line); otherwise the rest is a paragraph.
   * A bare CR breaks the line for the readers and not for the walk (#5336): a rest that holds one keeps main's reading, which for a PI or
   * CDATA head (`keepOnBareCr`) is the raw line, and for a declaration the #5320 fence checks alone.
   */
  const markedBlockEnd = (at: number, end: number, keepOnBareCr: boolean): number => {
    // Constant work per head (several heads may share one long line, #5033's linear pins): nothing here searches or slices the line; its
    // bounds are the ones startsLine(at) found (the caller asked it first). A closer on a later line (a PI over two lines) is searched once.
    if (at < rawUntil || lineContainers.length !== 0 || prevBefore === 'other' || loneEquals()) return -2;
    const lineEnd = end <= lineTo ? lineTo : lineEndAt(end);
    const crFree = lastBareCrBefore(lineEnd) < end;
    if (!crFree && keepOnBareCr) return -2;
    FENCE_START.lastIndex = end;
    if (FENCE_START.test(text)) {
      const fence = markedFenceAfter(text, end);
      // #5320: nothing closes the fence, so its opener is what is escaped. #5428: a closed one holds its lines as code.
      if (fence !== null && fence.closeEnd === -1) return fence.opener;
      if (fence !== null) markedFenceUntil = Math.max(markedFenceUntil, fence.closeEnd);
    }
    markedBlockAt = end;
    markedRestFrom = crFree ? end : -1;
    markedRestTo = crFree ? lineEnd : -1;
    BLANK_REST.lastIndex = end;
    if (BLANK_REST.test(text) && BLANK_REST.lastIndex === lineEnd) prev = 'nonpara';
    return -1;
  };
  // The last bare CR (no LF after it) before `lineEnd` on its line, or -1; found once per line.
  let bareCrLineEnd = -1;
  let bareCrLast = -1;
  const lastBareCrBefore = (lineEnd: number): number => {
    if (lineEnd !== bareCrLineEnd) {
      // Back over the line and no further: a text with no CR is not searched to its start.
      let k = lineEnd - 1;
      if (k >= 0 && text[k] === '\r' && text[lineEnd] === '\n') k -= 1;
      while (k >= 0 && text[k] !== '\r' && text[k] !== '\n') k -= 1;
      bareCrLineEnd = lineEnd;
      bareCrLast = k >= 0 && text[k] === '\r' ? k : -1;
    }
    return bareCrLast;
  };
  // #6419 — whether the line above the one starting at `from` is a definition marked takes whole (MARKED_DEFINITION_LINE) where a block starts
  // (a definition-shaped line that continues a paragraph is paragraph text to every reader).
  const markedDefinitionAbove = (from: number): boolean => {
    if (from <= 0) return false;
    const above = text.lastIndexOf('\n', from - 2) + 1;
    return above === definitionLineAt && MARKED_DEFINITION_LINE.test(text.slice(above, from - 1));
  };
  // #6418 — `<!` or `</` with no letter after it on the rest of such a line: text to marked (no block or inline rule takes it).
  // #6714 — the containers of the paragraph open before the current line, outermost first, one character each (`>` a block quote, `-` a list item): `>>` is a paragraph in
  // a quote in a quote, `->` one in a quote inside a list item. Meaningful only where `prevBefore` says a paragraph is open. A lazy continuation line (`> a\nb`, `> - a\n> b`)
  // names fewer containers and keeps it; a line whose containers are not a prefix of it starts a paragraph afresh, unless a list item is involved and the line's indentation shows
  // it still sits inside the item (the item's content width); a blank line or any other block ends the paragraph. `paraNext` is what the last line classified
  // leaves open, taken over at the next line head.
  let paraSeq: string = '';
  let paraNext: string = '';
  // The content width of the outermost list item among them (columns from where its marker starts), 0 when none.
  let paraWidth: number = 0;
  let paraNextWidth: number = 0;
  // #6421, #6714 — whether the line-head construct at `j` sits on a paragraph's continuation line, where marked lets no PI start a block: at the top level, or in
  // block quotes alone (no list item among the containers) when the open paragraph sits in exactly these quotes. A deeper quote on this line starts a paragraph afresh,
  // and a shallower one (`> > e\n> <?>`) is another quote's.
  const markedParagraphLine = (j: number): boolean => {
    if (model !== 'marked' || j < rawUntil || prevBefore !== 'other' || loneEquals()) return false;
    if (lineContainers.length === 0) return true;
    return lineOnlyQuotes && lineContainers.length === paraSeq.length && !paraListed();
  };
  // #6425 — whether a blank line starts between `from` and `to` and a `<!` and a name no blank or letter follows (text to marked, #5211) comes after it
  // and before `to`. Both are looked up once and kept, so a text of many `<!` costs one scan of each.
  let blankAt = -2;
  let declAt = -2;
  const blankThenDeclaration = (from: number, to: number): boolean => {
    if (blankAt !== -1 && blankAt < from) {
      BLANK_LINE.lastIndex = from;
      const m = BLANK_LINE.exec(text);
      BLANK_LINE.lastIndex = 0;
      blankAt = m === null ? -1 : m.index;
    }
    if (blankAt === -1 || blankAt >= to) return false;
    if (declAt !== -1 && declAt < blankAt) {
      BARE_DECLARATION.lastIndex = blankAt;
      const m = BARE_DECLARATION.exec(text);
      BARE_DECLARATION.lastIndex = 0;
      declAt = m === null ? -1 : m.index;
    }
    return declAt !== -1 && declAt < to;
  };
  const markedRestText = (j: number): boolean => model === 'marked' && j >= markedRestFrom && j < markedRestTo && j >= rawUntil && !isLetter(text[j + 2]);
  // The two facts below are the line's (of the line that starts at `lineFrom`), and a line can hold many heads that ask for them.
  let equalsLine = -1;
  let equalsAbove = false;
  const loneEquals = (): boolean => {
    if (equalsLine !== lineFrom) { equalsLine = lineFrom; equalsAbove = loneEqualsAbove(text, lineFrom); }
    return equalsAbove;
  };
  let definitionLine = -1;
  let definitionAbove = false;
  const definitionIsAbove = (): boolean => {
    if (definitionLine !== lineFrom) { definitionLine = lineFrom; definitionAbove = markedDefinitionAbove(lineFrom); }
    return definitionAbove;
  };
  // Whether a list item is among the containers of the open paragraph, kept while they stay the same.
  let listedSeq = '';
  let seqListed = false;
  const paraListed = (): boolean => {
    if (listedSeq !== paraSeq) { listedSeq = paraSeq; seqListed = paraSeq.includes('-'); }
    return seqListed;
  };
  // What depends on a bogus comment's `>` alone, for the several `<!` that can end at one (#5384, #5323).
  let bracketClose = -1;
  let bracketStart = -1;
  const bracketHidesRawStart = (at: number, close: number): boolean => {
    if (bracketClose !== close) {
      bracketClose = close;
      // The pattern takes the last `<` before the `>` and nothing earlier but the line feed and up to three spaces.
      const lt = text.lastIndexOf('<', close - 1);
      const head = Math.max(0, lt - 4);
      const m = BARE_DECL_BRACKET_HIDES_RAW_START.exec(text.slice(head, close));
      bracketStart = m === null ? -1 : head + m.index;
    }
    return bracketStart >= at;
  };
  let bogusClose = -1;
  let bogusBreak = -1;
  let bogusFence = -1;
  const fenceBehindBogus = (at: number, close: number): number => {
    const next = look.index('\n', at, 'bogus');
    if (next === -1 || next > close) return -1;
    if (bogusClose !== close) {
      bogusClose = close;
      bogusBreak = text.lastIndexOf('\n', close);
      bogusFence = markedFenceBehindBogus(text, bogusBreak, close, look);
    }
    return bogusFence;
  };
  // Whether the text ends at `end` or goes on there with a blank line.
  let blankLineAt = -1;
  let blankLineThere = false;
  const blankLineFrom = (end: number): boolean => {
    if (blankLineAt !== end) { blankLineAt = end; blankLineThere = /^(?:\r?\n[ \t]*(?:\r?\n|$)|$)/.test(text.slice(end)); }
    return blankLineThere;
  };
  let i = from;
  while (i < n) {
    if (i === 0 || text[i - 1] === '\n') { paraSeq = paraNext; paraWidth = paraNextWidth; }
    if ((i === 0 || text[i - 1] === '\n') && i < markedFenceUntil && i >= rawUntil) {
      prevBefore = prev;
      prev = 'nonpara';
      lrd = 0;
      inDefinition = false;
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? n : nl + 1;
      continue;
    }
    if ((i === 0 || text[i - 1] === '\n') && i < rawUntil) {
      prevBefore = prev;
      prev = 'nonpara';
      lrd = 0;
      inDefinition = false;
    } else if (i === 0 || text[i - 1] === '\n') {
      // The line before was the last raw line of an HTML block: nothing is open after it.
      if (i - 1 === rawUntil) { prev = 'nonpara'; lrd = 0; inDefinition = false; }
      prevBefore = prev;
      const nl = text.indexOf('\n', i);
      const end = nl === -1 ? n : nl;
      const line = text.slice(i, end);
      // Block quote markers do not change what is code inside them.
      const inner = line.replace(/^ {0,3}(?:> ?)+/, '');
      // #9526 — `inner` without its line's CRLF carriage return, for the patterns that end a line with `[ \t]*$` (a thematic break, a setext
      // underline): the walk ends a line at LF only, so a CRLF line keeps its CR, and `---\r` would read as paragraph text where `---` is a break.
      // Only the CR right before the LF (or at the text's end) is dropped; a bare CR inside the line stays the stated limit (#5401).
      const innerNoCr = inner.endsWith('\r') ? inner.slice(0, -1) : inner;
      let here = containersOf(line);
      const listed = here.list.some((c) => !c.quote);
      // A number other than 1 starts no list in the middle of a paragraph; it is an item only where a list is open already.
      if (listed && prev === 'other' && !inList && /^ {0,3}(?:> ?)*(?!0*1[.)])\d/.test(line)) here = { list: [], at: 0 };
      if (here.list.some((c) => !c.quote)) inList = true;
      else if (line.trim() !== '' && prev === 'blank' && !/^[ \t]{2}/.test(line)) inList = false;
      const hereListed = here.list.some((c) => !c.quote);
      const lineSeq = here.list.map((c) => (c.quote ? '>' : '-')).join('');
      const hereWidth = ((here.list.find((c) => !c.quote) ?? { width: 0 }) as { width: number }).width;
      if (hereListed || prevBefore !== 'other') { paraNext = lineSeq; paraNextWidth = hereWidth; }
      else if (paraSeq.startsWith(lineSeq)) { paraNext = paraSeq; paraNextWidth = paraWidth; }
      else if (!paraSeq.includes('-')) { paraNext = lineSeq; paraNextWidth = 0; }
      else {
        // A list item is involved and the line's containers are no prefix of the paragraph's: after the quotes outside the item, its indentation (in columns, tabs to the stop)
        // against the item's content width says whether the line is still in the item (the paragraph stays) or leaves it (it opens its own).
        const outside = paraSeq.indexOf('-');
        let rest = line;
        let outsideQuotes = true;
        for (let k = 0; k < outside && outsideQuotes; k += 1) {
          const m = /^ {0,3}> ?/.exec(rest);
          if (m === null) outsideQuotes = false; else rest = rest.slice(m[0].length);
        }
        // #7042 — `rest` is `line` less the outer quote markers (a pure suffix: the loop above only slices markers off its front). Its indentation is counted from the
        // line's start, so a tab stop falls where the line has it, less the columns the markers used (`columnAfter(s, col)` is the absolute column); a tab right after
        // the last marker gives its first column to the marker, as CommonMark has it.
        const markers = line.slice(0, line.length - rest.length);
        const restCol = columnAfter(markers);
        const tabAfterMarker = rest.startsWith('\t') && markers.endsWith('>');
        const restIndent = columnAfter((/^[ \t]*/.exec(rest) as RegExpExecArray)[0], restCol) - restCol - (tabAfterMarker ? 1 : 0);
        const leaves = outsideQuotes && paraWidth > 0 && restIndent < paraWidth;
        paraNext = leaves ? lineSeq : paraSeq;
        paraNextWidth = leaves ? 0 : paraWidth;
      }
      const content = line.slice(here.at);
      // A fence lives in the containers of the line that opened it, and ends with them.
      let within = fence === null ? null : contentInside(line, fenceContainers);
      // #9512 (item reading, marked only): marked keeps the item's fence open over a lazy line ({@link markedLazyInItem}), so the line is the fence's.
      if (within === null && fence !== null && fenceItemCol > 0 && itemContinuationFences && model === 'marked' && markedLazyInItem(text, i, line, fenceItemCol)) within = line;
      // #5211 — the fence ended because its containers did: marked reads the next line as markup, whatever its indent.
      const fenceCut = fence !== null && within === null;
      if (within === null) fence = null;
      // #9534: an item's continuation-line fence that a less indented line cut has ended its item (no paragraph is open after a fence), so a later line at the item's column is no longer its.
      // #9721: a line that cuts an item's fence ends the items whose content column it does not reach, at every level; an outer item it reaches holds it.
      // #9534's reading (itemEndsOnCut) ends them all where none is reached (the item's own line was its last); the other reading moves only from a nested item to an outer one.
      if (fenceCut && fenceInItem && (itemEndsOnCut || itemCols.length > 1)) {
        const cutIndent = columnAfter((/^[ \t]*/.exec(line) as RegExpExecArray)[0]);
        const reached = itemCols.filter((c) => c <= cutIndent);
        if (itemEndsOnCut || (reached.length > 0 && reached.length < itemCols.length)) { itemCols = reached; listCol = reached[reached.length - 1] ?? -1; }
      }
      const wasOpen = fence !== null;
      // #5557 — marked closes on its own closer (the run, then any backticks and tildes, then spaces); CommonMark's walk keeps its own.
      // #9512 (item reading only): a line indented to the item's content is read from that column, as the readers read the item, so a run up to three
      // columns past the item's content opens the item's fence even at four or more columns from the line's start (the plain walk reads that as code).
      // #9721: a line left of a nested item's content column that reaches an outer item's is read from the outer item's column (it ended the inner items).
      const lineIndent = columnAfter((/^[ \t]*/.exec(line) as RegExpExecArray)[0]);
      const readCol = itemCols.length > 1 && lineIndent < listCol ? itemCols.filter((c) => c <= lineIndent).pop() ?? listCol : listCol;
      const itemContent = fence === null && itemContinuationFences && here.list.length === 0 && listCol > 0 && listDepth === 0 && !/>/.test(line) ? contentInside(line, [{ quote: false, width: readCol }]) : null;
      const step = stepFence(within ?? itemContent ?? content, fence, model === 'marked' ? 'marked' : 'commonmark');
      if (!wasOpen && step.open !== null) {
        // #7593 (only while {@link itemContinuationFences} is set): a fence on an item's continuation line (no marker of its own, indented to the item's content, no quote anywhere) is the item's,
        // as a fence after its marker is: it ends with the item, so a bare run after the item opens a fence of its own. Without this the walk
        // read it as a top-level fence and paired the runs differently from the readers.
        // #7779: of these conditions the flag and the column are pinned (drop either and tests fail: bodyEndLookups153, unterminatedHtml6416 and 6580 for the flag; fenceListState6202's #7593
        // cases and bodyEndLookups153 for the column). Dropping any one of `here.list.length === 0`, `listCol > 0`, `listDepth === 0` or the quote test changed no output of
        // `neutraliseBodyEnd` in 20,000 generated bodies (and `listDepth === 0` changes one only with the flag forced on, in bodies the flagged pass never reaches), so no test can pin
        // them from outside; they say which lines cannot be the item's (a line with a container of its own, no item open, an item inside a quote, a quote marker).
        const fenceIndent = columnAfter((/^[ \t]*/.exec(line) as RegExpExecArray)[0]);
        // #9805: the item the fence is indented to is the innermost open one whose content column it reaches, not the last marker line's: a nested item above the fence has a deeper column.
        const itemCol = itemContinuationFences && here.list.length === 0 && listCol > 0 && listDepth === 0 && !/>/.test(line.slice(0, here.at + 1))
          ? itemCols.filter((c) => c <= fenceIndent).pop() ?? -1 : -1;
        const inItem = itemCol > 0;
        fenceContainers = inItem ? [{ quote: false, width: itemCol }] : here.list;
        fenceItemCol = inItem ? itemCol : -1;
        // #9512 (item reading only): a fence opened at a column short of the item's content interrupts the item and ends it; the walk skips the
        // item check below on fence lines, so without this a later line indented to the old item read as the item's. A line that cut the item's own
        // fence is #9534's to judge (it ends the item only where itemEndsOnCut says so), so it is left to that rule.
        if (itemContinuationFences && !fenceCut && !inItem && here.list.length === 0 && listCol > 0 && columnAfter((/^[ \t]*/.exec(line) as RegExpExecArray)[0]) < listCol) listCol = -1;
        fenceInItem = inItem;
        // #9721: a fence opened in an outer item, left of the nested item's column, ended the nested items.
        if (inItem && itemCol < listCol && itemCols.length > 1) { itemCols = itemCols.filter((c) => c <= itemCol); listCol = itemCol; }
      }
      fence = step.open;
      // A fence line is a line at its quote depth too: the line after a closed fence in a quote is judged against that depth (#7260), in either model.
      if (step.fenceLine || wasOpen) { prev = 'fence'; lrd = 0; tableOpen = dashTable = false; inDefinition = false; prevDepth = quoteDepth(here.list); i = end + 1; continue; }
      // An indented code block: a line of four spaces or a tab, after a blank line, the start of the text or another such line.
      const quotes = line.slice(0, line.length - inner.length);
      const from = columnAfter(quotes);
      // A tab right after a quote marker gives its first column to the marker.
      const tabAfterQuote = quotes.endsWith('>') && inner.startsWith('\t');
      const indent = model === 'marked' && tabAfterQuote
        ? columnAfter((/^[ \t]*/.exec(inner.slice(1)) as RegExpExecArray)[0])
        : columnAfter((/^[ \t]*/.exec(inner) as RegExpExecArray)[0], from) - from - (tabAfterQuote ? 1 : 0);
      // A line right after a definition's line continues its paragraph, so its indent makes no code of it.
      const afterDefinition = inDefinition;
      prevDefinition = afterDefinition;
      inDefinition = false;
      // #5211 — a list item: a line indented to its content continues it, and is code only four columns past that.
      // Columns are counted inside the line's quotes, and a list belongs to the quote depth it opened at.
      const depth = quoteDepth(here.list);
      const lineCols = columnAfter((/^[ \t]*/.exec(inner) as RegExpExecArray)[0], from) - from;
      const listedHere = here.list.some((c) => !c.quote);
      if (listedHere) {
        // #9805: a marker at an indent an open item's content column does not reach is a sibling or a parent of it, and ends it; one inside is nested in it.
        itemCols = listCol > 0 && depth === listDepth ? itemCols.filter((c) => c <= lineCols) : [];
        listCol = columnAfter(line.slice(0, here.at)) - from; listDepth = depth;
        itemCols.push(listCol);
      }
      // #9721 (item reading only): a bare marker (no content on its line, which containersOf does not take for a container) indented to an open
      // item's content is an empty item nested in it, or a sibling of a deeper one: its content column is one past the marker, as the readers have it.
      else if (itemContinuationFences && depth === 0 && listDepth === 0 && listCol > 0 && BARE_MARKER_ANY_INDENT.test(innerNoCr)
        && lineCols - (itemCols.filter((c) => c <= lineCols).pop() ?? 0) <= 3 && (itemCols[0] ?? listCol) <= lineCols
        // Inside the innermost item's content after a paragraph line, `-` is a setext underline and an empty item cannot interrupt a paragraph.
        && (lineCols < listCol || (prev !== 'other' && prev !== 'marker'))) {
        itemCols = itemCols.filter((c) => c <= lineCols);
        listCol = lineCols + (/\S+/.exec(inner) as RegExpExecArray)[0].length + 1;
        itemCols.push(listCol);
      }
      // A quote that opens inside the item continues it when its marker sits at the item's content; leaving the item's own quote ends it.
      else if (depth > listDepth && listCol > 0 && quoteColumns(line, listDepth + 1).marker - quoteColumns(line, listDepth).content < listCol) listCol = -1;
      else if (depth < listDepth) listCol = -1;
      // A line that starts another block closes the item; only a paragraph line may continue it lazily.
      else if (depth === listDepth && inner.trim() !== '' && lineCols < listCol && (prev !== 'other' || (bareCr ? LIST_CLOSING_LINE_MAIN : model === 'marked' ? LIST_CLOSING_LINE_MARKED : LIST_CLOSING_LINE).test(innerNoCr))) listCol = -1;
      // #9512 (item reading only): an item that starts with a blank line and has a blank line next is empty and ends there (CommonMark 5.2, as
      // #6416 reads it), so a fence indented below it is at the top level.
      else if (itemContinuationFences && listCol > 0 && inner.trim() === '' && i > 0 && BARE_ITEM_LINE.test(text.slice(text.lastIndexOf('\n', i - 2) + 1, i - 1))) listCol = -1;
      // Inside a deeper quote the item's content is that quote's to measure from.
      const opensQuote = depth > prevDepth;
      // markdown-it reads a line of four or more columns of indent whose first non-blank character is `>` as a quote line, not as indented code, when
      // the line before it was a quote line that is no paragraph (an empty one, a heading, a thematic break, a fence line, an HTML block, indented
      // code); a raw-text start in it is live to markdown-it. CommonMark and marked read it as code, and after a paragraph line it is no code to any
      // reader. The walk is CommonMark's with this one exception: it reads such a line as a quote line, so the start is judged as inline HTML (#6424, #7260).
      const quoteLineToMarkdownIt = model === 'commonmark' && prevDepth > 0 && depth === 0 && /^[ \t]*>/.test(inner);
      prevDepth = depth;
      const codeIndent = listCol > 0 && !listedHere && depth === listDepth && lineCols >= listCol ? lineCols - listCol : indent;
      // An indented code block starts after a line that leaves no paragraph open (or at a deeper quote), never right after a definition.
      const afterNoParagraph = (prev !== 'other' && prev !== 'marker') || opensQuote || dashTable;
      const indentedCode = codeIndent >= 4 && inner.trim() !== '' && afterNoParagraph && !afterDefinition && !(fenceCut && model === 'marked') && !quoteLineToMarkdownIt;
      if (indentedCode) { prev = 'code'; lrd = 0; tableOpen = dashTable = false; i = end + 1; continue; }
      if (lrd === 3) {
        // Inside a title that opened on an earlier line: still the definition, until the line that closes it (or a blank line, which ends the attempt).
        if (inner.trim() === '') { prev = prev === 'code' ? 'code' : 'blank'; lrd = 0; } else { prev = 'nonpara'; inDefinition = true; lrd = hasCloser(inner, titleCloser) ? 0 : 3; }
      } else if (lrd === 1 && inner.trim() !== '') {
        prev = 'nonpara';
        inDefinition = true;
        titleCloser = titleOpens(inner);
        lrd = titleCloser ? 3 : 2;
      } else if (lrd === 2 && /^[ \t]*["'(]/.test(inner)) {
        prev = 'nonpara';
        inDefinition = true;
        titleCloser = titleOpens(inner);
        lrd = titleCloser ? 3 : 0;
      } else {
        const label = /^ {0,3}\[(?:[^\]\\]|\\.)+\]:([ \t]*)/.exec(content);
        titleCloser = label && label[0].length !== content.length ? titleOpens(content.slice(label[0].length)) : '';
        inDefinition = label !== null;
        if (label !== null && prevBefore !== 'other') definitionLineAt = i;
        lrd = label ? (label[0].length === content.length ? 1 : titleCloser ? 3 : 2) : 0;
        // #9596 — a `=` line underlines a paragraph only where a paragraph of the same containers is directly above it and the line is no lazy one;
        // anywhere else (the start, after a blank line, a heading, a rule, a fence, a definition, under a lazy line, or at other containers) it is paragraph text.
        // Where the containers are a quote inside an item the walk does not follow, the line keeps its old reading, as an underline.
        const underlinesAbove = (): boolean => {
          if (prevBefore !== 'other') return false;
          if (!paraSeq.includes('-')) return lineSeq === paraSeq;
          if (!/^>*-+$/.test(paraSeq)) return true;
          const lead = paraSeq.replace(/-+$/, '');
          // A quote inside the item: the walk does not follow its paragraph, so it is an underline when the line before was in a quote already (the old reading), and text when the quote opens on this line.
          // `opensQuote` (set above for this line) is true when the line's quote depth is deeper than the line before's: the quote starts on this line.
          if (lineSeq !== lead && lineSeq.startsWith(lead) && /^>+$/.test(lineSeq.slice(lead.length))) return !opensQuote;
          // The item is open here (nothing between the paragraph line and this one can close it), so `listCol` is the item's content column and needs no `> 0` test.
          return depth === listDepth && lineCols >= listCol;
        };
        // #9994: in the `commonmark` model (commonmark.js and markdown-it), a line of two dashes or more under a paragraph line that is the header of a one-column
        // table is markdown-it's delimiter row, not an underline: the rows of the table take the lines after it, so a tag line there opens no HTML block and a fence
        // line after it opens a fence that holds the anchor. (commonmark.js reads the same two lines as a setext heading and keeps the anchor; the closer the walk then
        // asks for is one it does not need, and no more than the plain one.) A lone `-` is no delimiter row there, nor is a line in a container or with other cells.
        const tableDelimiterAbove = (): boolean => {
          if (model !== 'commonmark' || !tableDelimiterOn || tableOpen || !/^ {0,3}--+ *$/.test(innerNoCr) || prevBefore !== 'other' || paraSeq !== '' || lineSeq !== '') return false;
          const before = i === 0 ? '' : text.slice(text.lastIndexOf('\n', i - 2) + 1, i - 1).replace(/\r$/, '');
          return containersOf(before).list.length === 0 && !/^ {0,3}>/.test(before) && oneColumnPipeHeader(before) && (tableDelimiterUsed = true);
        };
        const tableHere = tableDelimiterAbove();
        prev = inner.trim() === '' ? (prev === 'code' ? 'code' : 'blank') : label || (/^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:[-*_][ \t]*){3,}$)/.test(innerNoCr) && !tableHere) || (/^ {0,3}=+[ \t]*$/.test(innerNoCr) && underlinesAbove() && !(model === 'marked' && equalsGateOn && paraRefused && (equalsGateUsed = true))) || (/^ {0,3}(?:--+ *|-)$/.test(innerNoCr) && !tableHere && plainForUnderline() && ((firstLtAt ??= look.index('<', from, 'plain')) === -1 || firstLtAt >= i) && ((!paraIndented && innerNoCr.trim() !== '-') || ((noFormFeed ??= look.index('\f', from, 'plainFormFeed') === -1) && markedBlockAfter(innerNoCr, end))) && (!paraIndented || !paraLastIndented || innerNoCr.trim() === '-') && underlinesAbove()) || /^ {0,3}#{1,6}(?:[ \t]|$)/.test(content) ? 'nonpara' : /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]*\r?$/.test(inner)
          ? (prev === 'other' ? 'other' : 'marker')
          : prev === 'marker' && indent >= markerWidth + 4 ? 'marker' : 'other';
        if (prev === 'marker' && indent < 4) markerWidth = inner.trim().length + 1;
        // #9994: a table is open from its delimiter row to the end of the paragraph (its rows take every line); another dash line in it is a row, not a delimiter row.
        dashTable = prev === 'other' && (dashTable || tableHere);
        tableOpen = prev === 'other' && (tableOpen || tableHere || (prevBefore === 'other' && /^ {0,3}(?=[^|]*\|)[ \t|:-]+\r?$/.test(innerNoCr)));
        paraIndented = prev === 'other' && inner.trim() !== '' && (indent >= 4 || (prevBefore === 'other' && paraIndented));
        paraLastIndented = paraIndented && indent >= 4; // a line indented four or more that leaves paraIndented set is one of the paragraph's (no second trim: #153's budget)
        paraRefused = prev === 'other' && (((innerNoCr.charCodeAt(0) === 60 || /^ {1,3}</.test(innerNoCr.slice(0, 4))) && (TAG_ONLY_LINE.test(innerNoCr) || (prevBefore === 'other' && declarationsOn && DECLARATION_OR_PI_LINE.test(innerNoCr)))) || (paraRefused && paraRefusedDepth === depth && !LIST_MARKER_LINE.test(innerNoCr)));
        paraRefusedDepth = depth;
      }
    }
    const c = text[i];
    if (c === '\\' && i >= rawUntil) { i += isAsciiPunct(text[i + 1]) ? 2 : 1; continue; }
    if (c === '[' && i >= rawUntil) {
      // #5401 item 4 — see the backtick rule below: where the run's last `[` has no `]` after it.
      const bound = inlineBound(i);
      // Stated limit (#5401, blind F2): any `]` closes a `[` here, a backslash-escaped one, one inside a code span and the closer of a nested `[`
      // included, so those bodies keep main's reading (the anchor is not made worse, only not fixed).
      // The first `]` after `i`, found once for every `[` before it (no `]` lies between them), so a text of brackets costs one search per `]`.
      if (nextClose !== -1 && nextClose <= i) nextClose = text.indexOf(']', i + 1);
      const closeAt = nextClose;
      // Only a run holding a backtick run that nothing pairs can mark the paragraph scanned (blind F1): runs of one length pair off in order,
      // so a length with an odd count leaves one unpaired. A run is judged once, at its first unclosed `[`.
      if ((closeAt === -1 || closeAt >= bound) && bracketRunUntil !== bound) {
        bracketRunUntil = bound;
        if (hasUnpairedRun(look, i + 1, bound)) { unclosedBracketAt = i; unclosedBracketUntil = bound; }
      }
      i += 1;
      continue;
    }
    if (c === '`' && i >= rawUntil) {
      let len = 1;
      while (text[i + len] === '`') len += 1;
      // #5388 QA (at 722ea31f): marked never opens a code span with a run right after an unescaped `~` (its text rule takes the run).
      if (model === 'marked' && text[i - 1] === '~' && /(?:^|[^\\])(?:\\\\)*$/.test(text.slice(Math.max(0, i - 65), i - 1))) { i += len; continue; }
      paraEnd = inlineBound(i);
      // #5401 item 4 — markdown-it reads a `[` label by running the code-span rule over what follows, and one run of N backticks that nothing
      // closes marks the rest of the paragraph "scanned": every run after it with no closer cached reads as literal text, an earlier matched
      // pair included. So where a `[` in this run is never closed by a `]`, a pair of runs is no code span to it, and what sits between them is
      // judged as written (more `<` are judged: the safe side).
      if (unclosedBracketAt !== -1 && i > unclosedBracketAt && i < unclosedBracketUntil) { i += len; continue; }
      if ((noCloser.get(len) ?? -1) >= paraEnd) { i += len; continue; }
      const closer = nextRun(len, i + len);
      const closed = closer === -1 || closer >= paraEnd ? -1 : closer + len;
      // #5401 item 2 — a bare CR inside the span breaks the line for every reader, and a line that opens a block there (CDATA, a comment...) ends
      // the paragraph, so the span never closes to them: what it holds is judged as written.
      if (closed !== -1 && bareCr) {
        // Such a line start before the closing run is over by that run: the pattern takes no backtick but a line's leading run.
        const opens = look.match('block-after-cr', BLOCK_START_AFTER_CR, i).at;
        const blank = look.blankLineAfterBareCr(i);
        const cut = minFound(opens, blank);
        if (cut !== -1 && cut < closed) { i += len; continue; }
      }
      if (closed === -1) noCloser.set(len, paraEnd);
      i = closed === -1 ? i + len : closed;
      continue;
    }
    if (c !== '<') { i += 1; continue; }

    if (rawStart !== -1) {
      // Inside an inline raw-text element: the only markup is its own end tag.
      if (text[i + 1] === '/' && text.slice(i + 2, i + 2 + rawName.length).toLowerCase() === rawName && /[\s/>]/.test(text[i + 2 + rawName.length] ?? 'x')) {
        // Same rule as at the head of a line: `</name/` is an end tag for a browser and not for the others, so the element stays open.
        if (text[i + 2 + rawName.length] === '/') return rawStart;
        const end = look.tagEnd(i + 2);
        if (end === -1 || end > tagLimit(i, false, end)) return rawStart;
        rawStart = -1;
        i = end;
      } else i += 1;
      continue;
    }
    if (text.startsWith('<!--', i)) {
      // #5211 — at the head of a line these are a whole type 2 block, so the rest of their line is raw.
      // marked takes such a line as a block only when a blank line or the end follows it; otherwise it is inline.
      const wholeBlock = (): void => {
        if (!startsLine(i)) return;
        const e = lineEndAt(i);
        if (model === 'commonmark' || e >= n || /^[ \t]*(?:\n|$)/.test(text.slice(e + 1))) raw(e);
      };
      if (text.startsWith('<!-->', i)) { wholeBlock(); i += 5; continue; }
      if (text.startsWith('<!--->', i)) { wholeBlock(); i += 6; continue; }
      const close = text.indexOf('-->', i + 4);
      if (close === -1 || close + 3 > blockLimit(i, close + 3)) return i;
      if (startsLine(i)) raw(lineEndAt(close));
      i = close + 3;
      continue;
    }
    // CDATA and a processing instruction: Markdown (and htmlparser2) end the construct at `]]>` / `?>`, a browser reads either as a bogus
    // comment that ends at the FIRST `>`. Where the two are the same `>` there is one answer; where a `>` comes before the closer the readers
    // resume in different places, so the construct is left unterminated (escaped) rather than guessed. The closer is searched RAW, on purpose:
    // inline HTML of this kind takes everything up to its closer, backticks included, so a closer inside what looks like a code span
    // is still its closer (unlike a raw-text element, whose end tag is a separate tag that code can hide).
    if (text.startsWith('<![CDATA[', i)) {
      const first = look.index('>', i + 2);
      const closer = text.indexOf(']]>', i + 9);
      if (first === -1 || closer === -1 || first !== closer + 2 || closer + 3 > blockLimit(i, closer + 3)) return i;
      // #6418 / #6419 — marked ends the block at `]]>` and reads the rest of the line as a block of its own; CommonMark keeps it raw.
      const marked = model === 'marked' && startsLine(i) ? markedBlockEnd(i, first + 1, true) : -2;
      if (marked >= 0) return marked;
      if (marked === -2 && startsLine(i)) raw(lineEndAt(closer));
      i = first + 1;
      continue;
    }
    if (text.startsWith('<?', i)) {
      // #5401 item 1 — `<?>` mid-line is no complete processing instruction to a Markdown reader: its closer is searched after the `<?`, so
      // markdown-it and CommonMark read it as text, or as the start of a run to the next `?>` (all three), and markdown-it then reads every later
      // comment, declaration, CDATA and processing instruction of the paragraph as text (an unclosed one stops them: `skipHtmlSpecial`). A browser
      // ends it at its own `>`. Escaped, no reader has a construct there. At a line head the block ends at once (CommonMark, markdown-it), so it
      // stays as written there.
      if (text[i + 2] === '>' && i >= rawUntil && !startsLine(i) && !/\r[ ]{0,3}$/.test(text.slice(Math.max(0, i - 4), i))) {
        // Only when something a reader could read as such a construct follows in the run (a `?>` to end a run, or another comment, declaration,
        // CDATA section or processing instruction that markdown-it would then take as text): a `<?>` alone is text to every reader.
        const later = look.match('special', SPECIAL_AFTER, i + 3).at;
        if (later !== -1 && later < inlineBound(i)) return i;
      }
      if (model === 'marked' && startsLine(i) && i >= rawUntil && lineContainers.length === 0 && text[i + 2] === '>' && look.index('?>', i + 2) === -1) { markedPiOpen = true; markedPiBang = text.indexOf('<!>', i + 3); }
      const first = look.index('>', i + 2);
      const closer = text.indexOf('?>', i + 1);
      // #10077 — a PI that no `?>` ever closes is a type 3 block to the end of the text where it opens the body ({@link blockOpensBody}): every reader emits what follows as
      // written, and a browser reads it as a bogus comment to the first `>` and then as markup, which is the reading here. Escaping the PI turns the rest into text, where a tag it hid is live.
      if (first !== -1 && closer === -1 && (blockOpensBody(text, i) || (piBlockToEnd && i < rawUntil))) {
        piBlockToEnd = true;
        raw(n);
        i = first + 1;
        continue;
      }
      if (first === -1 || closer === -1 || first !== closer + 1 || closer + 2 > blockLimit(i, closer + 2)) return i;
      // #6418 / #6419 — marked ends the block at `?>` and reads the rest of the line as a block of its own; CommonMark keeps it raw. Not for
      // `<?>`: marked looks for its `?>` after the `<?`, so that block runs on past this `>` (#6420), and the line keeps main's reading.
      const marked = model === 'marked' && startsLine(i) && text[i + 2] !== '>' ? markedBlockEnd(i, first + 1, true) : -2;
      if (marked >= 0) return marked;
      // #6421 — a PI does not interrupt a paragraph in marked: on a continuation line it is inline text, so no raw block starts and what
      // follows it on the line is read as inline (a `<!<script>` there is text and a live tag to marked, a bogus comment to a browser).
      if (marked === -2 && startsLine(i) && !markedParagraphLine(i)) raw(lineEndAt(closer));
      i = first + 1;
      continue;
    }
    // #5211 — marked takes a declaration only when a blank follows its name; any other `<!` and a name is text to it, so what follows is read.
    // At the head of a line that interrupts no paragraph it starts an HTML block in marked too, and is complete there.
    // #6419 — a definition above stops it only where marked's stricter grammar may read that line as a paragraph; one marked takes ends with
    // its line break, and the declaration starts a block.
    if (model === 'marked' && declarationWithoutBlankAt(text, i) && !(startsLine(i) && prevBefore !== 'other' && prevBefore !== 'marker' && (!prevDefinition || definitionIsAbove()))) { i += 2; continue; }
    if (text.startsWith('<!', i)) {
      if (markedRestText(i)) { i += 2; continue; }
      const close = look.index('>', i + 2);
      if (close === -1 || close + 1 > blockLimit(i, close + 1)) return i;
      if (markedPiOpen && close === i + 2) return i;
      // #5384 — a bare `<![` (no `CDATA[`) starts nothing in Markdown: no HTML block (type 5 needs `<![CDATA[`) and no inline HTML, so the
      // readers write it as paragraph text and read on. Only inside an HTML block's raw lines does a browser see it raw, as a bogus comment to its
      // first `>`. Below those lines, when that `>` ends a raw-text start at a line head (a new line, up to three spaces in), the jump would
      // leave that start as written: the walk reads on after the `<![` instead, so the start is judged as without it. The rule is that narrow on purpose: reading past every bare `<![` exposes later constructs (a `<?` that
      // interrupts the paragraph, a start four columns into a list item) to escapes that lose the anchor where the jump kept it (fuzz at f27a59aa,
      // 87 regressing pairs). With no `>` in reach the `<!` is escaped as above: a reader that keeps the line raw (marked after a line-head
      // `<?>`) would have the bogus comment take what follows.
      const bareBracketHidesRawStart = i >= rawUntil && text[i + 2] === '[' && bracketHidesRawStart(i + 3, close);
      if (bareBracketHidesRawStart) {
        i += 3;
        continue;
      }
      // #5388 QA F2 (at 722ea31f): `<!` and no letter is text to Markdown, so a later line that opens a comment block (type 2, which
      // interrupts a paragraph) is read afresh there, while a browser reading the raw string has that `<!--` inside the bogus comment. When the
      // comment it opens does not end before the bogus comment's `>`, the two readings resume in different places: escape the `<!`.
      if (i >= rawUntil && !isLetter(text[i + 2]) && commentLineCrossed(look, i, close)) return i;
      if (i >= rawUntil && !isLetter(text[i + 2])) {
        const hidden = bogusHiddenTag(text, i, close, look, hiddenCtx);
        if (hidden !== -1) return hidden;
        const skip = blocks?.liveSkip?.get(i);
        if (skip !== undefined) { i = skip; continue; }
      }
      // #5323 — the `>` that ends the bogus comment may be that of a type 1 end tag alone at the head of a later line (`<!\n\n</textarea>`):
      // Markdown reads that line afresh, so the end tag's rule below applies to it as well.
      if (model === 'marked' && i >= rawUntil && !isLetter(text[i + 2])) {
        const f = fenceBehindBogus(i, close);
        if (f !== -1) return f;
      }
      // marked ends such a block at the declaration's first `>` and reads the rest of the line as text (#5211); CommonMark keeps it raw.
      if (startsLine(i) && isLetter(text[i + 2]) && model === 'commonmark') raw(lineEndAt(close));
      // #6425 — marked ends the paragraph of a bare `<!` at a blank line and reads what follows afresh, so a `<!x` there is text and the tag after
      // it is live; the browser's bogus comment to the same `>` hides that tag, so the jump below would leave it as written. Read on after the `<!`.
      if (model === 'marked' && !isLetter(text[i + 2]) && blankThenDeclaration(i + 2, close)) { i += 2; continue; }
      if (startsLine(i) && isLetter(text[i + 2]) && model === 'marked') {
        markedBlockAt = close + 1;
        // #5320 — marked starts the next block right after the `>`: a fence opener there that nothing closes takes the anchor with it. The
        // declaration stays as written (escaping it turns the line into paragraph text and moves later lines' readings, #5291); the opener's
        // first character is written as a character reference instead, which a browser decodes to the same character.
        // The line above is judged for both declarations of a line alike, so a declaration right after another one's `>` starts a block exactly when
        // that one did; a line above that is a link reference definition does not stop it (marked reads the definition as a block of its own).
        // #6418 / #6419 — the same judgement as for a PI or CDATA head (markedBlockEnd), which also reads the rest of the line.
        const marked = markedBlockEnd(i, close + 1, false);
        if (marked >= 0) return marked;
      }
      i = close + 1;
      continue;
    }
    const isEnd = text[i + 1] === '/';
    if (isEnd && !isLetter(text[i + 2]) && text[i + 2] !== '>') {
      if (markedRestText(i)) { i += 2; continue; }
      // `</` and anything but a letter or `>` is a bogus comment, which runs to the next `>`.
      const close = look.index('>', i + 2);
      if (close === -1 || close + 1 > tagLimit(i, false, close + 1)) return i;
      if (i >= rawUntil) {
        const hidden = bogusHiddenTag(text, i, close, look, hiddenCtx);
        if (hidden !== -1) return hidden;
        const skip = blocks?.liveSkip?.get(i);
        if (skip !== undefined) { i = skip; continue; }
      }
      i = close + 1;
      continue;
    }
    if (!isLetter(text[i + (isEnd ? 2 : 1)])) { i += 1; continue; }

    // A complete autolink is not a tag: it is inert as written. Inside an HTML block Markdown reads no autolink, and a browser reads a tag.
    if (!isEnd && i >= rawUntil) {
      AUTOLINK.lastIndex = i;
      const link = AUTOLINK.exec(text);
      if (link) { i += link[0].length; continue; }
    }
    // A start or end tag: the name, then attributes up to the `>` outside a quoted value.
    const nameStart = i + (isEnd ? 2 : 1);
    let nameEnd = nameStart;
    while (nameEnd < n && !isBlank(text[nameEnd]) && text[nameEnd] !== '/' && text[nameEnd] !== '>') nameEnd += 1;
    const name = text.slice(nameStart, nameEnd).toLowerCase();
    const opensBlock = BLOCK6_NAMES.has(name) || (!isEnd && TYPE1_NAMES.has(name));
    // A name that holds `=`, `<` or a quote is read as a name by a browser and fails in htmlparser2: ambiguous, so unterminated.
    if (/[=<"'`]/.test(name)) return i;
    const tagEnd = look.tagEnd(nameStart);
    if (tagEnd === -1 || tagEnd > tagLimit(i, opensBlock, tagEnd)) return i;
    // An end tag takes attributes in a browser (a quote hides a `>`) but htmlparser2 ends it at the first `>`; where the two ends differ the
    // readers resume in different places, so the tag is left unterminated rather than guessed.
    if (isEnd && tagEnd !== look.index('>', i + 2) + 1) return i;
    // #5211 — outside an HTML block, a tag CommonMark does not accept is text to Markdown, which reads what it holds: the scan goes on inside
    // it. A raw-text element, a template and a block opener at the head of a line keep the browser's reading, which is the stricter one.
    // #5289 — that holds for a tag whose value holds `<template` too: Markdown emits it live and the anchor lands in its content (parse5).
    // #5324 — a block name at the head of a line starts no block when a `/` follows it with no `>` after (`<div/<xmp>`): CommonMark needs a
    // blank, `>`, `/>` or the line's end there, and marked a space, newline or `>`. Markdown reads `<div/` as text and emits a raw-text
    // start after it, which a browser reading the raw string takes for an attribute: that start is escaped, as behind a bogus comment
    // (#5332). The rest of the line keeps the reading below, so no body whose anchor already survives changes. (`<div/>` ends at its `/>`
    // and hides nothing, so the test needs no exception for it.)
    // #5457 — the same holds for a tab after the name in marked alone (it needs a space, `>` or the line's end; CommonMark starts the block, so
    // `afterNameHides` is true for a tab in marked's walk only). The reasoning below (the hidden tag ends at its own `>`) applies to the tab case too.
    // The hidden tag ends at its own `>`, which a quoted value of the `<div/` can hold (`<div/x="<xmp>">`): Markdown reads the quote as text.
    const afterNameHides = text[nameEnd] === '/' || (model === 'marked' && text[nameEnd] === '\t');
    // #6105 — the tab case only: where the tab line is a complete open tag to CommonMark's grammar, marked reads it as one inline tag and a
    // raw-text start inside a quoted value stays inside it (all three readers keep the anchor as written), so nothing is escaped. The `/` case
    // is not narrowed: Markdown reads `<div/` as text there and emits the quoted start raw.
    const tabLineIsOneTag = text[nameEnd] === '\t' && CM_OPEN_TAG.test(text.slice(i, tagEnd));
    if (i >= rawUntil && startsLine(i) && opensBlock && afterNameHides && !tabLineIsOneTag) {
      // The first raw-text start only (#5462): a later one is never tried, which fails closed (`<div/<xmp"><xmp>` keeps its first `<`
      // and escapes the second, as main does, and no reader loses the anchor).
      const start = look.match('raw-start', RAW_TEXT_START_FROM, i + 2).at;
      const own = start === -1 || start >= tagEnd ? null : CM_OPEN_TAG_PREFIX.exec(text.slice(start, tagEnd));
      if (own !== null) {
        const hidden = bogusHiddenTag(text, i, start + own[0].length - 1, look, hiddenCtx);
        if (hidden !== -1) return hidden;
        const skip = blocks?.liveSkip?.get(i);
        if (skip !== undefined) { i = skip; continue; }
      }
    }
    // #6422 — a type 6 start needs a blank, `>`, `/>` or the line's end after the name (CommonMark, markdown-it, marked alike): `<div/e>` starts no
    // block for any reader, so the line is a paragraph and what follows the tag on it is read as inline (a `<!<script>` there is text and a live tag).
    // Only for the shape measured: the complete tag, at most one plain tag or a line break, then one `<!<name>` or `</<name>` start that is the last `<` of the body, so no later construct (a second hidden start, a raw-text element that hid one) can change. Anything else keeps main's reading (#6727).
    // #6733 — the same for `/`, a word and a `<` (or its `&lt;`) straight after it (`<div/x<textarea>`): no reader starts a block there, so the line is a paragraph and
    // the walk reads on, escaping each raw-text start that is live once the one before it is escaped. Only where the body holds no bare CR (`bareCr`, once per walk): the walk is CR-blind
    // (#5336), and a CR makes a later line head that can start a block the readers see and the walk does not (the three bodies every reader keeps, in
    // unterminatedHtml6733.test.ts). A body with a bare CR keeps main's reading, and the one that loses its anchor that way stays a stated limit of #5336.
    // #6423 — and the same for `/` straight followed by a complete `<pre>` or a `<![CDATA[>` (SLASH_THEN_PRE_OR_CDATA), where a later hidden start exists: `slashThenName` is "a slash and then a name-ish `<`", not only a word.
    const slashThenName = !bareCr && (matchesAt(SLASH_WORD_THEN_LT, text, nameEnd) || (matchesAt(SLASH_THEN_PRE_OR_CDATA, text, nameEnd) && hiddenStartAfter(nameEnd)));
    const startsBlock = opensBlock && !(isEnd === false && text[nameEnd] === '/' && BLOCK6_NAMES.has(name) && (matchesAt(HIDDEN_AFTER_SLASH_TAG, text, nameEnd) || slashThenName));
    if (i >= rawUntil && !RAW_TEXT.has(name) && name !== 'template' && name !== 'plaintext' && !(startsLine(i) && startsBlock)
      && !(isEnd ? CM_CLOSE_TAG : CM_OPEN_TAG).test(text.slice(i, tagEnd))) { i += 1; continue; }
    // A block-level tag at the head of a line (type 6), or a complete tag alone on its line that does not interrupt a paragraph (type 7),
    // starts an HTML block that runs to the next blank line.
    if (startsLine(i)) {
      // The tag is complete on one line and nothing but blanks follows it there (#5465: one condition for both type 7 branches).
      const aloneOnItsLine = !text.slice(i, tagEnd).includes('\n') && text.slice(tagEnd, lineEndAt(tagEnd)).trim() === '';
      if (BLOCK6_NAMES.has(name) && startsBlock) raw(containerEnd(i, true));
      else if ((!TYPE1_NAMES.has(name) || (isEnd && model === 'commonmark')) && aloneOnItsLine && !interrupts()) {
        raw(containerEnd(i, true));
      } else if (isEnd && model === 'marked' && i >= rawUntil && lineContainers.length === 0 && aloneOnItsLine && !interrupts()) {
        // #5323 — reached for a type 1 end tag alone on its line (any other name took the branch above): it starts a type 7 block in
        // CommonMark and markdown-it, and none in marked, which reads the block's later lines as markup: a fence opener there that nothing
        // closes takes the anchor in marked alone. It is written as character references, which the other readers' block passes on raw and
        // a browser decodes to the same characters (#5320's escape).
        const f = markedFenceUnder(text, lineEndAt(tagEnd), containerEnd(i, true), look, itemEndCloses);
        if (f !== -1) return f;
      }
    }
    if (isEnd) {
      if (name === 'template') templates.pop();
      i = tagEnd;
      continue;
    }
    if (name === 'template') templates.push(i);

    if (name === 'plaintext') return i;
    if (RAW_TEXT.has(name)) {
      if (startsLine(i) && (name === 'script' || name === 'style' || name === 'textarea')) {
        // CommonMark type 1: the block runs raw to the first line that holds an end tag, code or not.
        // Markdown ends the block only at a line that holds `</name>` itself, so that literal end tag must exist. A browser ends the element
        // at the first `</name` followed by a blank, `/` or `>` (and that tag's own `>`), and reads as markup what comes after it, inside the
        // block: the scan resumes there.
        const patterns = TYPE1_END_TAGS[name];
        const literal = look.match(`literal:${name}`, patterns.literal, tagEnd);
        // The block is cut where its containers end, so an end tag beyond them is none of its own.
        if (literal.at === -1 || literal.end > containerEnd(i, false, literal.end)) return i;
        raw(lineEndAt(literal.end));
        const m = look.match(`end:${name}`, patterns.any, tagEnd);
        if (m.at === -1) return i;
        // `</name/`: a browser ends the element there, htmlparser2 and CommonMark do not. The readers disagree on where the markup resumes,
        // so the element is left unterminated rather than guessed.
        if (text[m.at + 2 + name.length] === '/') return i;
        const end = look.tagEnd(m.at + 2);
        if (end === -1 || (inQuote() && end > lineEndAt(m.at))) return i;
        i = end;
      } else {
        rawStart = i;
        rawName = name;
        i = tagEnd;
      }
      continue;
    }
    if (name === 'pre' && startsLine(i)) {
      // CommonMark type 1 ends at a line holding any one of these four end tags.
      const closer = look.match('type1-end', TYPE1_LITERAL_END, i);
      if (closer.at !== -1 && closer.end <= containerEnd(i, false, closer.end)) raw(lineEndAt(closer.end));
      // #5332 — in a quote the block ends with the quote, which ends before the next part's anchor: it absorbs nothing, and what it holds is
      // read as a browser reads it. Not in a list item: marked ends a list's HTML block elsewhere.
      // Only where the quote ends at a blank line or the end of the text with no bare CR inside: markdown-it carries a quote on through a
      // lazy line, and every reader breaks a line at a bare CR, which this walk does not.
      else {
        const end = containerEnd(i, false);
        if (lineContainers.length === 0 || !lineOnlyQuotes || bareCrBetween(look, i, end) || !blankLineFrom(end)) return i;
        raw(end);
      }
    }
    i = tagEnd;
  }
  const open = [rawStart, ...templates.slice(0, 1), markedPiBang].filter((x) => x !== -1);
  return open.length === 0 ? -1 : Math.min(...open);
}

/** The delimiter that closes the title a line leaves open, or '' when it leaves none: a quote or parenthesis that starts a title (at the start or after a blank) with no closing delimiter after it on the line. An empty answer only widens the definition, which escapes more. */
function titleOpens(rest: string): string {
  const m = /(?:^|[ \t])(["'(])/.exec(rest);
  if (!m) return '';
  const close = m[1] === '(' ? ')' : m[1];
  const after = rest.slice(m.index + m[0].length);
  for (let k = 0; k < after.length; k += 1) {
    if (after[k] === '\\') k += 1;
    else if (after[k] === close) return '';
  }
  return close;
}

/** Whether a line holds an unescaped `close`: the title that is open ends there (any text after it only makes the definition invalid, which escapes more). */
function hasCloser(line: string, close: string): boolean {
  for (let k = 0; k < line.length; k += 1) {
    if (line[k] === '\\') k += 1;
    else if (line[k] === close) return true;
  }
  return false;
}

/**
 * `text` with the opening `<` of every unterminated raw-HTML construct written as `&lt;`; the same string when there is none.
 * Each escape rescans the whole escaped text from the start: a construct that was open may have hidden another, and a `<template>`
 * opened before the construct just escaped is still open after it, so no scan state is carried over. The result is a fixed point.
 */
export function escapeUnterminatedHtml(text: string, meter?: LookupMeter): string {
  scansRun = 0;
  if (!text.includes('<')) return text;
  return escapeLoop(text, meter);
}

/**
 * #5543 (F3, F6) — the fence marked opens right after a declaration's `>` (the rest of the line at `from`: up to three spaces, then three or more
 * backticks with none in the info string, or three or more tildes), or null when that rest opens none. `opener` is where the opener's first
 * character is; `closeEnd` is the end of the line that closes the fence: the index of that line's LF (`\n`), or `text.length` when the closer is
 * the last line and has no LF; -1 when no line after the opener closes it. On a CRLF line the LF index is one past the CR, so `closeEnd` is never
 * the CR's index (#5722). A closer is marked's (its fences rule):
 * up to three spaces, the opener's own run, then any run of backticks and tildes, then blanks (so `~~~` then backticks closes). The run goes into the closer's pattern
 * escaped: backticks and tildes are not pattern characters today, and the escape keeps that from being something the pattern relies on.
 */
function markedFenceAfter(text: string, from: number): { opener: number; closeEnd: number } | null {
  const fence = markedFenceOpener(text, from);
  if (fence === null) return null;
  const { opener, run } = fence;
  const nl = text.indexOf('\n', from);
  const closer = new RegExp(`^ {0,3}${escapeRegExpSource(run)}[~\`]* *$`);
  for (let s = nl === -1 ? text.length : nl + 1; s < text.length;) {
    const e = text.indexOf('\n', s);
    const end = e === -1 ? text.length : e;
    if (closer.test(text.slice(s, end).replace(/\r$/, ''))) return { opener, closeEnd: end };
    if (e === -1) break;
    s = e + 1;
  }
  return { opener, closeEnd: -1 };
}

/** The opener {@link markedFenceAfter} reads, without the search for its closer: where its first character is, and its run. */
function markedFenceOpener(text: string, from: number): { opener: number; run: string } | null {
  const nl = text.indexOf('\n', from);
  const rest = text.slice(from, nl === -1 ? text.length : nl).replace(/\r$/, '');
  const m = /^( {0,3})(`{3,}(?=[^`]*$)|~{3,})/.exec(rest);
  return m === null ? null : { opener: from + m[1]!.length, run: m[2]! };
}

/** #5543 (F6) — `s` with every regular-expression pattern character escaped, so it matches itself literally inside `new RegExp`. */
function escapeRegExpSource(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// A line marked's `lheading` refuses as a setext heading's text, first line or later (marked 17's pattern, read from its item's column and
// without its line end): a marker then a space, indented code, a fence, a block quote, a `#` run, a line that is one tag, a pipe delimiter row.
export const LHEADING_REFUSES = /^(?: {0,3}(?:[*+-]|\d{1,9}[.)]) |(?: {4}| {0,3}\t)| {0,3}(?:`{3,}|~{3,})| {0,3}>| {0,3}#{1,6}| {0,3}<[^\n>]+>$| {0,3}\|?(?:[:\- ]*\|)+[:\- ]*$)/;

/** {@link markedFenceUnder}: a line that ends an open item (a `#` or `>` start, a thematic break with spaces only), and the same at the top level, where a break takes tabs too. */
const ENDS_ITEM_SHAPE = /^(?:#|>|(?:- *){3,}\r?$|(?:_ *){3,}\r?$|(?:\* *){3,}\r?$)/;
const ENDS_TOP_SHAPE = /^(?:#|>|(?:-[ \t]*){3,}\r?$|(?:_[ \t]*){3,}\r?$|(?:\*[ \t]*){3,}\r?$)/;

/** {@link lastBlankLineOf}'s memo: the last text asked about and its answer. */
let lastBlankText: string | null = null;
let lastBlankAt = -1;
/** The start of the text's last blank line (one between two line breaks), or -1: found by one backward scan per text, so many walks over one text cost one scan. */
function lastBlankLineOf(text: string): number {
  if (text === lastBlankText) return lastBlankAt;
  let at = -1;
  for (let end = text.length; ;) {
    const st = text.lastIndexOf('\n', end - 1);
    if (st === -1) break;
    if (end < text.length && /^[ \t]*\r?$/.test(text.slice(st + 1, end))) { at = st + 1; break; }
    end = st;
  }
  lastBlankText = text;
  lastBlankAt = at;
  return at;
}

/**
 * #5323 — where the first character of a fence opener is that marked opens on a line after `from` (the end of a line-head type 1 end tag's
 * line) and before `to` (the end of the HTML block that tag starts in CommonMark) with no line after it closing it; -1 otherwise. A line that
 * opens a closed fence or starts with a `<` ends the search: what marked reads after it is not judged here, so nothing is escaped (the safe
 * side for bytes; the over-escape check pins it). A fence inside an open list item is the exception: it is the item's code, closed or not
 * only by the item's own lines (read past `to` when the item goes on). One the item ends while it is still open is returned, unless
 * `itemEndCloses` (the escape step, #9789) and the ending line starts HTML that runs to the end of the text. Only the item's
 * first fence is looked for: once it closes, a later fence in the same item is not examined and the result is -1 (#6712 item 4: marked, CommonMark
 * and markdown-it all keep the anchor there, so escaping it would only over-escape; `unterminatedHtml6712.test.ts` pins it).
 */
function markedFenceUnder(text: string, from: number, to: number, look: Lookups, itemEndCloses: boolean): number {
  // After a list item's marker line, a fence indented to the item's content column is the item's content, which the item ends (#5465: a fence
  // indented less than that column is not). `listed` holds the content columns of the items still open, outermost first; the innermost one
  // decides, and with none open nothing is listed.
  const listed: number[] = [];
  // Each open item's bullet (the character of an unordered one, the delimiter of an ordered one), by the same index as `listed`. Every change to
  // `listed` but a push only shortens it, so this is cut to its length before it is read and pushed with it (Charles's QA delta at d13a3066).
  const kinds: string[] = [];
  // Whether the line before is one a list item cannot interrupt with an empty or non-1 ordered marker (CommonMark 5.2; marked's paragraph lets
  // only a literal `1.` or `1)` followed by a blank interrupt it): any non-blank line but a heading or a thematic break. The end tag's own line
  // is one. Taking a doubtful line for paragraph text opens no item, so a later fence is escaped (which way to err: the module doc).
  let underParagraph = true;
  // QA delta at 5d9a09e9: what the line before was, for a bare `-` under a paragraph: the end tag's own line (`prevTag`), or a paragraph line
  // indented four or more past the innermost open item's column or starting with a tab there (`prevCode`), which a setext heading's text
  // cannot be (marked's `lheading` excludes a `blockCode` start, and HTML).
  let prevTag = true;
  let prevCode = false;
  // Whether the open paragraph is a block quote's (it began on a `>` line): there a bare `-` stays paragraph text, as before (Bradley's D15 pins).
  let quotePara = false;
  // Whether the line before is paragraph text marked's `lheading` refuses as a heading's text (`LHEADING_REFUSES`). A bare `-` or `- ` under
  // a paragraph line is a delimiter row, so GFM's table lookahead cuts the paragraph before that line, which then starts a block of its own:
  // refused, it is paragraph text again and the `-` goes on under it (Charles's QA delta at d13a3066: `1. ` / `-`); otherwise the two lines
  // are a setext heading (Charles's QA delta at 89183500: `* ` / `x` / `-`).
  let prevRefused: boolean = false;
  // Whether the line before is paragraph text that is a marker, a space and more (an ordered marker other than 1, which interrupts no
  // paragraph): with a delimiter-row-shaped line under it (`-`, `- `) marked's paragraph stops before it (GFM's table lookahead) and its
  // `lheading` cannot take it, so it opens a list item there, which that line ends (Charles's QA delta at d13a3066).
  let prevMarkerText = false;
  // A bare marker (nothing after it) that is paragraph text in a paragraph marked's `lheading` refuses (`paraNoSetext`): its indent (the item
  // regex takes spaces only before a marker, so this length is also its column), the marker's length and its bullet, or null. With a bare `-` or `- ` at most three columns in under it, the table lookahead cuts the paragraph before it as
  // above and marked's list rule takes it as an empty item, the line under it included (Charles's QA delta at d53358b6: `*` / `- ` / `*`, the
  // `- ` no setext underline). Elsewhere `x` / `*` / `-` is a setext heading (Charles's QA delta at 3d84487a); in a block quote's paragraph the
  // `-` stays paragraph text (Bradley's D15 pins).
  let prevBareMarker: { at: number; len: number; kind: string } | null = null;
  // Whether the open paragraph holds a line marked's `lheading` refuses (the end tag's own line, or one `LHEADING_REFUSES` matches), so the
  // paragraph from its first line is no setext heading's text: marked tries that before the paragraph, and only then cuts it (Charles's QA
  // delta at 3d84487a; Bradley's BLIND delta at 89183500, F1 and F3: `2. b`, `#tag`, `|-|-|` in the middle of the paragraph).
  let paraNoSetext: boolean = true;
  // Whether a line shaped like a GFM delimiter row (`|`, `-`, `:` and blanks only, with a `|`) has followed a paragraph line: marked may read a
  // table there, whose rows take the lines after it, and tables are not modelled. From then on an unclosed fence is escaped wherever it stands
  // (which way to err: the module doc; Bill's scope ruling on #6535, chat #183835).
  let tableDoubt = false;
  // Whether the paragraph open is still the end tag's own (no line since has ended it).
  let ownParagraph = true;
  // Whether marked takes no lazy line after the line before (its list tokenizer): that line is blank, an item's marker line with nothing after
  // the marker (QA delta at c6db935a), or, read from the innermost open item's content column, indented four or more, or a `#`, fence or
  // thematic-break start (QA delta at 85f590d3). Then a line indented less than an open item's content column ends that item. The end tag's
  // own line is none of these.
  let noLazy = false;
  // QA delta at 3ac421a4: the content column of the open item whose unclosed fence marked is inside, or 0. Marked's item loop does not follow
  // fences: the item ends at its first non-blank line indented less than that column (taking such a line for a lazy code line is not
  // modelled: ending there errs toward escaping), and the fence ends with it. Until then every line is code; after, a fence is judged again.
  let codeCol = 0;
  // QA delta at 5d9a09e9: where that fence opens, and whether a line of the item has closed it. A fence the item ends while it is still open is
  // harmless in marked, but the closing pass's marked walk does not end a fence with its item, so no closer it tries can pass and the anchor is
  // lost. Such a fence is returned (which way to err: the module doc), as is one still open where this range ends with text after it. The
  // escape step does not escape one whose item ends into HTML that runs to the end (#9789, `itemEndCloses`); the closing pass's check does.
  let codeAt = -1;
  let codeCloser = /^$/;
  // Whether `line`, one of the open item's own lines, closes its fence: marked's closer (as in markedFenceAfter), up to three spaces past the
  // item's column, the opener's run, any backticks and tildes, blanks. marked's list tokenizer turns every tab of an item's line into four
  // spaces before it drops the item's columns, so the line is cut the same way (Bradley's BLIND delta at d13a3066, F1).
  const itemLineCloses = (line: string): boolean =>
    codeCloser.test(line.replace(/\t/g, '    ').slice(codeCol).replace(/\r$/, ''));
  // Whether `line` is still the open item's: blank, or indented to its column. Measured on the line as marked keeps it (every tab four spaces, as in
  // `itemLineCloses`), so the two read one line one way (#6712 item 3). `codeCol` is never past 3 (a fence opener has at most three spaces before
  // it), where this and a tab stop's width agree, so no body reads differently.
  const inOpenItem = (line: string): boolean => /^[ \t]*\r?$/.test(line) || /^ */.exec(line.replace(/\t/g, '    '))![0].length >= codeCol;
  // #6600 (item 6): whether marked's item loop takes `line`, indented less than the item's column, as a lazy line of the item (so of its open
  // fence): the line starts no fence, heading, HTML, quote, item or break within min(3, column - 1) spaces, and the line before it, cut at
  // the item's column, is neither indented four or more nor a fence, heading or break start. A lazy line closes nothing (a closer
  // starts a fence). Only for a fence in the outermost open item (`codeTop`): an enclosing item judges the line first, which is not modelled.
  let codeTop = false;
  let prevCodeLine = '';
  // marked's break patterns for the item's column, built when its fence opens (`lazyPatterns`): a fence, heading or thematic break start
  // (`breaksAt`), and the other starts that end an item (`endsItemAt`: a quote, an HTML block, a list item).
  let breaksAt = /$^/;
  let endsItemAt = /$^/;
  const lazyPatterns = (): void => {
    const indent = Math.min(3, codeCol - 1);
    breaksAt = new RegExp(`^ {0,${indent}}(?:\`\`\`|~~~|#|(?:(?:- *){3,}|(?:_ *){3,}|(?:\\* *){3,})$)`);
    endsItemAt = new RegExp(`^ {0,${indent}}(?:>|<(?:[a-z].*>|!--)|(?:[*+-]|\\d{1,9}[.)])(?:[ \t]|$))`, 'i');
  };
  const lazyCodeLine = (line: string): boolean => {
    if (!codeTop) return false;
    const candidate = line.replace(/\r$/, '');
    if (breaksAt.test(candidate) || endsItemAt.test(candidate)) return false;
    // marked takes no lazy line after a blank one either, but no blank line comes before this line here: a blank line ends the end tag's
    // HTML block, which is where this walk's range ends.
    const prev = prevCodeLine.replace(/\r$/, '');
    // The line before, cut at the item's column as marked keeps it (every tab four spaces).
    const prevInItem = prev.replace(/\t/g, '    ').slice(codeCol);
    return !/^ {4}/.test(prevInItem) && !breaksAt.test(prevInItem);
  };
  // fenceRunBeforeMayClose for a fence here, which every in-item fence now asks, closed or not: its prefix is the same for all of them, so the
  // shortest run of each fence character before it is found once (Bradley's BLIND delta at d13a3066: a scan per fence cost prefix times fences).
  const prefixEnd = text.lastIndexOf('\n', from - 1) + 1;
  const runBeforeMayClose = (f: number): boolean => fenceRunBeforeMayClose(text, f, prefixEnd, look);
  // Whether the line before is a thematic break that came after paragraph text `lheading` may take (not the end tag's own): it may be that
  // heading's text, so a `-` and spaces under it may be its underline.
  let breakAfterPara = false;
  // Whether a line with a marker and two blanks or more after it opened no item here (see the closed top-level fence below).
  let markerBlanksDoubt = false;
  // Whether the line above the range opens an HTML block that CommonMark runs down to a blank line, and one follows the line ending at `e`
  // (anywhere in the text, past the range too): CommonMark then holds that line as HTML, where marked may read a thematic break with tabs
  // (E001's LOCAL delta at a99c4fdc: `</textarea>` / `- -\t-` / `  ```` / blank / ` ````). The line above is read once per walk; the last
  // blank line once per text ({@link lastBlankLineOf}), as a walk runs once per end tag (E001's LOCAL delta at 1d8e7e77, F1).
  const htmlAbove = from >= 0 && text[from] === '\n' && ((above: string): boolean => HTML_BLOCK_START_LINE.test(above) ||
    HTML_ONE_TAG_LINE.test(trimSpacesTabsEnd(above.replace(/^ {0,3}/, ''))))(text.slice(text.lastIndexOf('\n', from - 1) + 1, from).replace(/\r$/, ''));
  const htmlHoldsLine = (e: number): boolean => htmlAbove && e !== -1 && lastBlankLineOf(text) > e;
  // Whether a line after the one ending at `e`, before `to`, is a setext underline (`=` or `-` runs, trailing spaces). The start of the last
  // such line in the range is found once, on the first question, so each later one is a comparison (Jorge's BLIND delta at f093476c: a scan
  // per tab-break line made `a` / `_\t__` repeated quadratic).
  let lastUnderline: number | undefined;
  const underlineAhead = (e: number): boolean => {
    if (lastUnderline === undefined) {
      lastUnderline = -1;
      for (let c = from; c !== -1 && c + 1 < to;) {
        const ce = text.indexOf('\n', c + 1);
        if (/^ {0,3}(?:=+|-+) *\r?$/.test(text.slice(c + 1, ce === -1 ? text.length : ce))) lastUnderline = c + 1;
        c = ce;
      }
    }
    return e !== -1 && lastUnderline > e;
  };
  for (let s = from + 1; s < to;) {
    const e = text.indexOf('\n', s);
    const line = text.slice(s, e === -1 ? text.length : e);
    if (codeCol > 0) {
      const lead = /^[ \t]*/.exec(line)![0];
      const inItemColumn = inOpenItem(line);
      if (inItemColumn || lazyCodeLine(line)) {
        if (inItemColumn && codeAt !== -1 && itemLineCloses(line)) codeAt = -1;
        prevCodeLine = line;
        if (e === -1) return -1;
        s = e + 1;
        continue;
      }
      // #9789: ended by a line that starts an HTML block no blank line closes, the item leaves only raw HTML behind it, where no later fence
      // opens: the fence ended with its item and the escape step has nothing to escape.
      if (codeAt !== -1) return itemEndCloses && lastBlankLineOf(text) < s && text.indexOf('<!', s) === -1 && htmlRunsFrom(text, s) ? -1 : codeAt;
      codeCol = 0;
      const out = columnAfter(lead);
      while (listed.length > 0 && listed.at(-1)! > out) listed.pop();
      underParagraph = false;
      ownParagraph = false;
      noLazy = false;
    }
    const fence = markedFenceOpener(text, s);
    if (fence !== null) {
      const f = fence.opener;
      const closed = look.fenceClosedAfter(s, fence.run);
      // A fence in an open item is the item's code whether or not a later line closes it: that line may come after the item ends (QA delta at
      // 5d9a09e9), so whether the fence closes is judged on the item's own lines.
      // A fence line takes no lazy line, so it ends every open item whose column it falls short of and belongs to the innermost one it reaches
      // (Charles's QA delta at d13a3066: `  ~~~` under `-` then `  - b` is the code of `-`, not a line after both items).
      let owner = listed.length;
      while (owner > 0 && listed[owner - 1]! > f - s) owner -= 1;
      const inItem = owner > 0;
      if ((inItem || !closed) && runBeforeMayClose(f)) return -1;
      if (tableDoubt && !closed) return f;
      if (inItem) {
        codeCol = listed[owner - 1]!;
        codeTop = owner === 1;
        prevCodeLine = line;
        if (codeTop) lazyPatterns();
        listed.length = owner;
        codeAt = f;
        codeCloser = new RegExp(`^ {0,3}${escapeRegExpSource(fence.run)}[~\`]* *$`);
        if (e === -1) return -1;
        s = e + 1;
        continue;
      }
      if (!closed) return f;
      // A closed fence at the top level ends every open item and holds its lines as code to its closer: the walk goes on after that line, where
      // a later fence may open that nothing closes (E001's LOCAL delta at b7db1861, F2: `*` / `--` / `  ~~~` / `~~~` / ` ~~~`). A closer past
      // this range is not followed: nothing is escaped, as before.
      // Not after a bare `[b]:` (marked takes this line for the definition's destination: no fence opens), nor after a marker and two blanks
      // that opened no item here (#6600 item 10: under a paragraph marked opens an item there, which may hold a fence the walk put at the top).
      if (markerBlanksDoubt || DANGLING_LINK_LABEL.test(text.slice(text.lastIndexOf('\n', s - 2) + 1, s - 1))) return -1;
      const closer = new RegExp(`^ {0,3}${escapeRegExpSource(fence.run)}[~\`]* *$`);
      let c = e;
      while (c !== -1 && c + 1 < to) {
        const ce = text.indexOf('\n', c + 1);
        if (closer.test(text.slice(c + 1, ce === -1 ? text.length : ce).replace(/\r$/, ''))) break;
        c = ce;
      }
      if (c === -1 || c + 1 >= to) return -1;
      const ce = text.indexOf('\n', c + 1);
      if (ce === -1) return -1;
      // Nor where the closer stands left of an opener right under a bare marker or an HTML line: an item the walk did not see may hold the
      // opener, and that line then ends the item and opens a fence of its own (E001's LOCAL delta at a99c4fdc, F3: `>` / `*` / `  ```` /
      // ```` / ````, and `1. <y>` / `</pre>` / `   ```` / ```` / ````).
      if (/^ */.exec(text.slice(c + 1))![0].length < /^ */.exec(line)![0].length &&
        /^ {0,3}(?:(?:[-*+]|\d{1,9}[.)])[ \t]*|<.*)\r?$/.test(text.slice(text.lastIndexOf('\n', s - 2) + 1, s - 1))) return -1;
      listed.length = 0;
      kinds.length = 0;
      underParagraph = ownParagraph = noLazy = prevTag = prevCode = quotePara = prevRefused = paraNoSetext = prevMarkerText = false;
      prevBareMarker = null;
      s = ce + 1;
      continue;
    }
    if (/^ {0,3}(?:`{3,}|~{3,}|<)/.test(line)) return -1;
    if (underParagraph && /^(?=[^|]*\|)[ \t|:-]+\r?$/.test(line)) tableDoubt = true;
    // Whether a paragraph `lheading` may take is open before this line (see `breakAfterPara`).
    const paraBefore = underParagraph && !ownParagraph;
    if (prevBareMarker !== null && /^ {0,3}- *\r?$/.test(line)) {
      // The bare marker above is an empty item: it ends every open item whose column is past it and opens inside the rest, one column past its
      // marker, and takes no lazy line, so this line is read under it as a new block.
      while (listed.length > 0 && listed.at(-1)! > prevBareMarker.at) listed.pop();
      kinds.length = listed.length;
      listed.push(prevBareMarker.at + prevBareMarker.len + 1);
      kinds.push(prevBareMarker.kind);
      underParagraph = false;
      ownParagraph = false;
      noLazy = true;
    }
    // #6024: marked ends an open item at a line that starts with `#` (a heading or not), `>` or a thematic break, indented at most
    // min(3, column - 1) past the content column of the item around it (its `headingBeginRegex`, `blockquoteBeginRegex` and `hrRegex`). Each
    // level is checked from the outermost in, as marked tokenizes an item's content; the first level ended closes every item inside it, so a
    // later fence is judged against the column of the item the line stays in. A thematic break is never a list item (`- - -`).
    const indent = /^ */.exec(line)![0].length;
    // Bradley's BLIND delta at 208112a5 (D15): such a line counts only within three columns of where it would start (the content column of the
    // innermost open item at or before its indent, or 0 at the top level). Indented further, it starts nothing: under a paragraph (a quote's
    // included) marked takes it as one more paragraph line.
    // The line's shape is tested first and `base` found only for a line that has it, so a long run of plain lines costs nothing per open item.
    // A thematic break takes tabs between its marks as well as spaces at the top level (marked's `hr`: ` *  \t**`, E001's LOCAL delta at
    // fc3f77cd). marked's list loop tests a line with spaces only, so one with a tab ends an open item only where the item ends there anyway:
    // it takes no lazy line, or the line starts like a bullet (`* `, `- `: its next-item test). A lazy line stays the item's (`_\t__` under
    // `* >`: E001's LOCAL delta at b7db1861, F1). Under a paragraph with a setext underline ahead in this range, `lheading` may take the line
    // as heading text, so it is read as main reads it there (`--` / `_\t__` / `-`); not a line `lheading` refuses (` -  \t--`: a bullet and a space),
    // nor the end tag's own paragraph (`lheading` starts at no HTML line, and the paragraph stops at the break: `-\t--` / `- `), nor a line
    // after one that takes no lazy line (an empty item: a block of its own starts there), nor one before the innermost open item's column (the
    // item ends there, and its paragraph with it: `- \t` / `  x` / `-\t--`).
    const shapeAt = line.slice(indent);
    let endsShape = ENDS_ITEM_SHAPE.exec(shapeAt);
    if (endsShape === null && !htmlHoldsLine(e) && (listed.length === 0 || noLazy || /^[-*][ \t]/.test(shapeAt))) {
      const top = ENDS_TOP_SHAPE.exec(shapeAt);
      if (top !== null && !(underParagraph && !ownParagraph && !noLazy && (listed.length === 0 || indent >= listed.at(-1)!) && !LHEADING_REFUSES.test(line.replace(/\r$/, '')) && underlineAhead(e))) endsShape = top;
    }
    const ends = endsShape === null || indent - [0, ...listed].filter((c) => c <= indent).at(-1)! > 3 ? null : endsShape;
    if (ends !== null) {
      for (let k = 0; k < listed.length; k += 1) {
        const outer = k === 0 ? 0 : listed[k - 1]!;
        if (indent < outer) break;
        if (indent - outer <= Math.min(3, listed[k]! - outer - 1)) {
          listed.length = k;
          break;
        }
      }
    }
    const item = ends === null ? /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]*)/.exec(line) : null;
    const blank = /^[ \t]*\r?$/.test(line);
    // #6600: measured as marked measures it, every tab four spaces (`indent` counts spaces only, so a tab-led line read as column 0 ended
    // items it stays in).
    // A marker with neither a blank nor the line's end after it (`->`, `1.*`, `*q`) starts no item: it is a line like any other here (E001's
    // LOCAL at 4e1078ff).
    const textMarker = item !== null && !/^(?:[ \t]|\r?$)/.test(line.slice(item[1].length + item[2].length));
    if (noLazy && !blank && (item === null || textMarker) && ends === null) {
      const column = /^ */.exec(line.replace(/\t/g, '    '))![0].length;
      while (listed.length > 0 && listed.at(-1)! > column) listed.pop();
    }
    // A marker with nothing after it, or an ordered one other than 1, under a paragraph line at or inside the innermost open item opens no
    // item: marked reads a bare `-` there as a setext underline and the rest as paragraph text (QA delta at d4fa9c72). Before an open item's
    // column it is that item's sibling and opens one.
    const atBlock = item !== null && (listed.length === 0 || item[1].length >= listed.at(-1)!);
    // Charles's QA delta at d13a3066: a marker followed by blanks and nothing else is no list item where a block starts (marked's `list` rule
    // wants a character after the blank, or none at all), only as an open item's sibling: it is paragraph text, starting one or going on.
    // #6600 item 10 (marked opens an empty item after two blanks or more) is not modelled: each way tried traded new losses in marked where a
    // setext heading's text or underline takes the line (E001's LOCAL and Cedric's QA deltas at fc3f77cd).
    const blankAfter = item !== null && /^[ \t]+\r?$/.test(line.slice(item[1].length + item[2].length));
    // A marker before an open item's column whose bullet differs from that item's ends that list (marked's list loop matches its own bullet
    // only), so where blanks alone follow it, it starts a block, as above.
    kinds.length = listed.length;
    const kind = item === null ? '' : /^\d/.test(item[2]) ? item[2].slice(-1) : item[2];
    const sibling = item === null || atBlock ? -1 : listed.findIndex((c) => c > item[1].length);
    const endsList = sibling !== -1 && kinds[sibling] !== kind && blankAfter;
    if (endsList) listed.length = sibling;
    // Under a paragraph, a marker with nothing after it or an ordered one other than `1.` / `1)` interrupts nothing (see above).
    const interruptsNothing = (it: RegExpExecArray): boolean =>
      /^[ \t]*\r?$/.test(line.slice(it[1].length + it[2].length)) || (/^\d/.test(it[2]) && !/^1[.)]$/.test(it[2]));
    let opensNoItem: boolean = endsList || (atBlock && (blankAfter || (underParagraph && interruptsNothing(item!))));
    // Two blanks or more after the marker are a character after the first for marked's `list` rule, so where no paragraph is open (after a
    // thematic break or a heading) the line is an empty item (`-\t--` / `- \t`, `-\t--` / `-    `: E001's LOCAL delta at b7db1861, F1;
    // Cedric's QA delta at f093476c). Under a paragraph too
    // where the marker interrupts one (`-`, `*`, `+`, `1.` or `1)` then a blank: marked's paragraph rule) and `lheading` cannot take the line:
    // as text it is a bullet and a space, which no heading's text holds, and as an underline it has a tab (`=` / `* \t`, `--` / `- \t`: E001's
    // LOCAL delta at f093476c, F3). Not for `-` and spaces alone under a paragraph or right after a break that followed paragraph text: that
    // is a setext underline, whose text may run back across the break (`--` / `***` / `-  `); that form is what stays of #6600 item 10 (#8211).
    const rest = line.slice(item === null ? 0 : item[1].length + item[2].length);
    if (opensNoItem && !endsList && /^[ \t]{2,}\r?$/.test(rest) && !(item![2] === '-' && /^ *\r?$/.test(rest) && (underParagraph || breakAfterPara)) &&
      (!underParagraph || (!quotePara && !ownParagraph && /^(?:[-*+]|1[.)])$/.test(item![2]) && /^ /.test(rest)))) opensNoItem = false;
    // A marker with a tab right after it (`1.\t>`, `-\t--`) is no bullet-and-space to `lheading`, so in a paragraph `lheading` may take from its
    // first line (`1.\t`, which is no item: marked's list rule wants a character after the blank) it is heading text when an underline follows
    // in this range: it opens no item there (Cedric's QA delta at f093476c: `1.\t` / `1.\t>` / `-`). A bare marker is an empty item, which
    // marked's list rule takes before `lheading` (`-` / `-` / `=`), and a line after one that takes no lazy line (an empty item) starts a
    // block of its own, which no heading's text runs into (`-` / `-` / `-\t--` / `--`).
    if (!opensNoItem && atBlock && underParagraph && !paraNoSetext && !noLazy && !quotePara && rest.startsWith('\t') &&
      !LHEADING_REFUSES.test(line.replace(/\r$/, '')) && underlineAhead(e)) opensNoItem = true;
    if (item !== null && opensNoItem && /^[ \t]{2,}\r?$/.test(rest)) markerBlanksDoubt = true;
    // QA delta at 5d9a09e9: a bare `-` under a paragraph line ends the paragraph in marked: the lines above it back to the first one a heading's
    // text cannot hold become a setext heading (the paragraph before them ends, the end tag's own included), and a bare marker after it opens
    // an item. Right under a line a heading's text cannot be, it opens an item instead; right under the end tag's own line it stays paragraph
    // text (marked's tokens for each, QA delta at 5d9a09e9).
    let setext = false;
    // A setext underline takes trailing spaces only (marked's `lheading`): `-\t` there stays paragraph text (Bradley's BLIND delta at d13a3066).
    if (opensNoItem && !endsList && underParagraph && !prevTag && !quotePara && item![2] === '-' && /^ *\r?$/.test(line.slice(item![1].length + 1))) {
      // The whole paragraph is the heading's text when marked's `lheading` takes it from its first line; else the line before starts a block:
      // code or a list item (then this line, a marker, opens an item if it has nothing after it), refused text (this line stays paragraph
      // text), or a heading's one line of text.
      if (!paraNoSetext) setext = true;
      else if (prevCode || prevMarkerText) {
        if (!blankAfter) opensNoItem = false;
      } else if (!prevRefused) setext = true;
    }
    // Bradley's BLIND delta at c6db935a (D1): every `#`-led line ends an item above, but only `#{1,6}` then a blank or the line's end, at most
    // three columns past the content column of the item it stays in, is a heading (marked's `heading`); `#x` and `#######` are paragraph text.
    const inCol = listed.at(-1) ?? 0;
    const heading = ends !== null && ends[0] === '#' && indent >= inCol && indent - inCol <= 3 &&
      /^#{1,6}(?:[ \t]|\r?$)/.test(line.slice(indent));
    // Charles's QA delta at dc8e6e16: where a paragraph starts a block, marked first tries a setext heading, whose text takes a thematic
    // break that does not start like a bullet (`_ _ _`, `***`) as one more line when an underline follows. Under such a paragraph the break
    // is taken for paragraph text (which way to err: a doubtful line opens no item). The end tag's own paragraph continues one that started
    // before it, so there the break ends the paragraph as in marked.
    // An item that opens, or a line after one that takes no lazy line, starts a block: a paragraph from there is not the end tag's.
    // A marker with blanks alone after it that interrupts a paragraph (marked's paragraph rule: `-`, `*`, `+`, `1.` or `1)` then a blank) and
    // opens no item starts a paragraph of its own (Charles's QA delta at d13a3066).
    const startsParagraph: boolean = blankAfter && opensNoItem && /^(?:[-*+]|1[.)])$/.test(item![2]);
    if ((item !== null && !opensNoItem) || (noLazy && !blank) || startsParagraph) ownParagraph = false;
    // Only where `lheading` could take the paragraph from its first line: with a refused line in it (`paraNoSetext`) marked tries no heading
    // there, and the break interrupts the paragraph (exhaustive run at 89183500: `* ` / `***` / `- ` is a break, then a new block).
    const breakInParagraph: boolean = underParagraph && !ownParagraph && !paraNoSetext && ends !== null && /^(?:_|\*(?![ \t]))/.test(ends[0]);
    // A line after one that takes no lazy line starts a block, so a paragraph from it is a new one.
    const continues: boolean = underParagraph && !(noLazy && !blank);
    // Charles's QA delta at d53358b6: a line indented four or more past the innermost open item's column (or starting with a tab there) where
    // no paragraph goes on is indented code, which leaves no paragraph open (`_ _ _` / `\t~~~` / `  - `: the `- ` is no setext underline).
    // Both this and `prevCode` below ask the same question of the line, so it is asked once.
    const deepIndent: boolean = columnAfter(/^[ \t]*/.exec(line)![0]) - inCol >= 4 || line.slice(Math.min(indent, inCol)).startsWith('\t');
    const indentedCode: boolean = !continues && !blank && item === null && ends === null && deepIndent;
    underParagraph = !blank && !heading && !setext && !indentedCode && (ends === null || !/^[-_*]/.test(ends[0]) || breakInParagraph);
    if (!underParagraph) ownParagraph = false;
    prevTag = false;
    quotePara = underParagraph && ((continues && quotePara) || (ends !== null && ends[0] === '>'));
    prevRefused = underParagraph && LHEADING_REFUSES.test(line.slice(Math.min(indent, inCol)).replace(/\r$/, ''));
    prevCode = underParagraph && continues && !quotePara && item === null && ends === null && deepIndent;
    paraNoSetext = underParagraph && (ownParagraph || prevRefused || prevCode || (continues && !startsParagraph && paraNoSetext));
    prevMarkerText = underParagraph && item !== null && opensNoItem && /^ (?![ \t]*\r?$)/.test(line.slice(item[1].length + item[2].length));
    prevBareMarker = paraNoSetext && !quotePara && item !== null && opensNoItem && /^\r?$/.test(line.slice(item[1].length + item[2].length))
      ? { at: item[1].length, len: item[2].length, kind: /^\d/.test(item[2]) ? item[2].slice(-1) : item[2] } : null;
    let emptyItem = false;
    // #6600 (D10): marked judges the marker line for a lazy line with the blanks after the marker still on it (its list tokenizer's first
    // `nonSpaceChar` search), so four or more columns there take no lazy line, though four still set the content column past them.
    let wideGap = false;
    if (item !== null && !opensNoItem && /^(?:[ \t]|\r?$)/.test(line.slice(item[1].length + item[2].length))) {
      emptyItem = /^[ \t]*\r?$/.test(line.slice(item[1].length + item[2].length));
      // Content starts after the marker and the blanks that follow it (one to four columns; five or more is indented code, so the column is one past
      // the marker). A tab advances to the next multiple of four (CommonMark), so the blanks are measured in columns, not characters.
      const markerEnd = item[1].length + item[2].length;
      let col = markerEnd;
      for (const ch of item[3]) col = ch === '\t' ? col + 4 - (col % 4) : col + 1;
      const gap = col - markerEnd;
      wideGap = !emptyItem && gap >= 4;
      // An item ends every open item whose content column is past its marker; it opens inside the rest.
      while (listed.length > 0 && listed.at(-1)! > item[1].length) listed.pop();
      // An item whose marker line holds blanks alone has its content one column past the marker (CommonMark 5.2; marked's list tokenizer),
      // however wide the blanks (Charles's QA delta at d53358b6: `-\t` then `  ```` is that item's fence).
      listed.push(markerEnd + (!emptyItem && gap >= 1 && gap <= 4 ? gap : 1));
      kinds.length = listed.length - 1;
      kinds.push(kind);
    }
    const lazyCol = listed.at(-1) ?? 0;
    // marked tests the item's line as it keeps it: every tab turned into four spaces, then the item's columns dropped (Charles's QA delta at
    // d13a3066: `\t***` in an item is a thematic break there, so the next line less indented ends the item).
    const rel = line.replace(/\t/g, '    ').slice(lazyCol);
    noLazy = blank || emptyItem || wideGap || (lazyCol > 0 && (/^ {4}/.test(rel) ||
      new RegExp(`^ {0,${Math.min(3, lazyCol - 1)}}(?:#|\`{3,}|~{3,}|(?:- *){3,}\\r?$|(?:_ *){3,}\\r?$|(?:\\* *){3,}\\r?$)`).test(rel)));
    breakAfterPara = paraBefore && ends !== null && /^[-_*]/.test(ends[0]);
    if (e === -1) return -1;
    s = e + 1;
  }
  if (codeAt === -1 || to >= text.length) return -1;
  // The fence is still open where this range ends, but its item may go on past `to` and close it there, as marked reads it (Bradley's BLIND
  // delta at d13a3066, F2): read the item's own lines on, and escape nothing when one of them closes the fence.
  for (let s = to + 1; s <= text.length;) {
    const e = text.indexOf('\n', s);
    const line = text.slice(s, e === -1 ? text.length : e);
    if (!inOpenItem(line)) break;
    if (itemLineCloses(line)) return -1;
    if (e === -1) break;
    s = e + 1;
  }
  return codeAt;
}

/**
 * #5323 (fuzz at 2c4cc253) — whether the text before `before` holds a run of the fence character at `at` no longer than the run there: a fence
 * that run opened (at the head of a line, or after a declaration's `>` in marked) would be closed by the line at `at`, which is then a closer and
 * must stay. The walk does not follow every such fence (a construct may run across its opener), so any run counts. The runs of a text are
 * read once ({@link Lookups.shortestRunBefore}).
 */
function fenceRunBeforeMayClose(text: string, at: number, before: number, look: Lookups): boolean {
  const c = text[at]!;
  let len = 0;
  while (text[at + len] === c) len += 1;
  return look.shortestRunBefore(c, before) <= len;
}

/** #5323 — a line that is a type 1 end tag alone (up to three spaces before it), built from {@link TYPE1_NAMES} so the two cannot drift (#5465). */
const TYPE1_END_TAG_LINE = new RegExp(`^ {0,3}<\\/(?:${[...TYPE1_NAMES].join('|')})[ \\t]*>$`, 'i');
/**
 * #5323 — a line above a type 1 end tag that leaves no paragraph open: a setext underline, an ATX heading, a thematic break (`*` or `_`, #5465) or
 * a fence's own line (a closed fence's closer, #5465).
 */
const LEAVES_NO_PARAGRAPH_OPEN =
  /^ {0,3}(?:(?:=+|-+)[ \t]*|#{1,6}(?:[ \t].*)?|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:`{3,}|~{3,})[ \t]*)\r?$/;

/** A blank line, for a search from a position. */
const BLANK_UNDER = /\n[ \t\r]*\n/g;
/**
 * #5323 — {@link markedFenceUnder} for a type 1 end tag that ends a bogus comment (its `>` at `close`, the last line break inside it at `brk`) on a later line: the tag
 * must be alone on its line (up to three spaces before it, blanks only after it), and the line above must leave no paragraph open (blank, a
 * setext underline or an ATX heading), where it starts a type 7 block in CommonMark.
 */
function markedFenceBehindBogus(text: string, brk: number, close: number, look: Lookups): number {
  const ls = brk + 1;
  if (!TYPE1_END_TAG_LINE.test(text.slice(ls, close + 1))) return -1;
  const nl = text.indexOf('\n', close);
  const le = nl === -1 ? text.length : nl;
  if (text.slice(close + 1, le).trim() !== '') return -1;
  const above = text.slice(text.lastIndexOf('\n', ls - 2) + 1, ls - 1);
  const aboveStart = text.lastIndexOf('\n', ls - 2) + 1;
  if (!(above.trim() === '' || LEAVES_NO_PARAGRAPH_OPEN.test(above))) return -1;
  // A fence line above counts only as a closer (#5465): one that a run of its character no longer than it, earlier, can have opened. An opener
  // there takes the end tag and everything after it as code in every reader, so nothing diverges and nothing is escaped.
  const fenceAt = /^ {0,3}(?:`{3,}|~{3,})[ \t]*\r?$/.test(above) ? aboveStart + above.search(/[`~]/) : -1;
  if (fenceAt !== -1 && !fenceRunBeforeMayClose(text, fenceAt, aboveStart, look)) return -1;
  const blank = look.match('blank-under', BLANK_UNDER, ls).at;
  // #9789: behind a bogus comment an ended item's fence is still returned: the walk past it misses openers that must be escaped.
  return markedFenceUnder(text, le, blank === -1 ? text.length : blank, look, false);
}

/**
 * #5320 — whether the line above the one at `at` is `=` signs alone with no paragraph line above them: then it is paragraph text, not a setext
 * underline (the scan files every such line as a heading), and the declaration after it continues that paragraph, which starts no block in marked.
 */
function loneEqualsAbove(text: string, at: number): boolean {
  const end = text.lastIndexOf('\n', at - 1);
  if (end <= 0) return false;
  const start = text.lastIndexOf('\n', end - 1) + 1;
  if (!/^ {0,3}=+[ \t]*\r?$/.test(text.slice(start, end))) return false;
  if (start === 0) return true;
  const above = text.slice(text.lastIndexOf('\n', start - 2) + 1, start - 1);
  return above.trim() === '';
}

/** The one-character escape for `c`: `<` as `&lt;`; a fence character (#5320) as its numeric reference. */
const ESCAPES: Readonly<Record<string, string>> = { '<': '&lt;', '`': '&#96;', '~': '&#126;' };

/** #9560 — cheap shape test before the item reading: a list marker line and a later indented fence opener; no other body can differ between the two readings. */
const MAY_HAVE_ITEM_FENCE = (text: string): boolean => /^[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/m.test(text) && /^[ \t]+(?:`{3}|~{3})/m.test(text);

/**
 * #9560 (cor:spc:030:02 (b)) — the walk's answer in both models with an item's continuation-line fence placed in the item and ended with it, as the readers
 * have it ({@link itemContinuationFences}, #7593; a 1.1M-body run with {@link itemEndsOnCut} on and off found no difference, so it stays off). The older reading keeps such a fence open to the end of the text, so it
 * reads a `<!--` at column 0 after it as code and escapes nothing; the item's end closed that fence, so every reader opens an HTML comment there.
 * Where the older reading finds a construct it is the same index, so the loop's minimum is unchanged; this adds only openers the older reading hid.
 */
function firstUnterminatedInItemReading(text: string, meter?: LookupMeter): number[] {
  const previous = itemContinuationFences;
  itemContinuationFences = true;
  try {
    // Only a `<` opener: a fence opener the item reading finds is no part of #9560, and escaping it changes a body that lost nothing.
    return [firstUnterminated(text, 0, 'commonmark', meter), firstUnterminated(text, 0, 'marked', meter)].filter((at) => text[at] === '<');
  } finally {
    itemContinuationFences = previous;
  }
}

/**
 * #9816 (cor:spc:030:02 (b)) — {@link firstUnterminatedInItemReading} for an item inside a block quote: `> - i\n>   ```\n> <!--`. The walk places an item's
 * continuation-line fence only where no quote is anywhere on the line (#7593), so a `<!--` at the quote's column 0 after such a fence reads as code to it, while
 * every reader ends the item and its fence there and opens a comment nothing ends. Each run of quote lines is read with ONE level of quote markers taken off (the
 * quote is its own container, whose content is parsed as a document), by the item reading and, one level deeper, by this function again, so a quote inside a quote
 * keeps its levels apart (a fence of the outer quote holds the inner one's lines as code). An opener found is mapped back to its place in the text. A run that stands
 * inside a fence or an HTML block above it is code to the readers and is left alone, as is any run whose inner reading finds nothing, so a body that lost nothing
 * stays as it is. Only a `<` opener, as in the item reading.
 *
 * #9862: a list item that opens with a quote (`- > - i`, F3) is a container too: its marker line and the lines indented to its content are read with that width taken off;
 * and an item the walk placed a fence in is not judged past a quote line that ends it before the fence (F5, {@link itemEndedBeforeFence}).
 *
 * NOT claimed (LOCAL P3, Anita): a quote run is the consecutive lines that start with `>`; a lazy continuation line (no marker) ends the run here
 * while the readers continue the quote, so an item fence whose `<!--` follows such a line is not read by this function.
 *
 * The cost is bounded: the first run with an accepted opener answers (every later run's positions are larger, and the loop takes the smallest), at most
 * {@link MAX_QUOTE_PROBES} runs are refused by the walk above them before the next one is read as not refused (each probe reads the text above its run; #9862 F6: a run a column-0 fence holds open in every reader, {@link heldInColumn0Fence}, is refused past the cap without a probe), and the nesting is read to
 * {@link MAX_QUOTE_DEPTH} levels.
 */
function firstUnterminatedInQuotedItemReading(text: string, meter: LookupMeter | undefined, depth = 0): number[] {
  if (depth >= MAX_QUOTE_DEPTH || !/^ {0,3}(?:(?:[-+*]|\d{1,9}[.)]) {1,4})?>/m.test(text)) return [];
  const lines = text.split('\n');
  const offsets: number[] = []; // where each line starts in the text
  for (let j = 0, at = 0; j < lines.length; at += lines[j]!.length + 1, j += 1) offsets.push(at);
  let refused = 0;
  let held: boolean[] | undefined; // #9862 F6: read once, and only where the cap is reached
  /** One container's run: lines `from` on, each with `prefixes[j]` characters taken off. The positions of an accepted opener in the text, or `[]`. */
  const readRun = (from: number, run: ContainerRun): number[] => {
    // #9862 F6: past the cap a run that a column-0 fence above holds open in every reader is code to all of them: it is refused without being read or probed, so 8 or more fenced examples are left as they are.
    if (offsets[from]! > 0 && refused >= MAX_QUOTE_PROBES - 1 && (held ??= heldInColumn0Fence(lines))[from]) return [];
    const inner: string[] = [];
    const starts: Array<[number, number]> = []; // per line: where its inner text starts in the inner body, and in the text
    let innerLen = 0;
    run.forEach((prefix, j) => {
      const line = lines[from + j]!;
      starts.push([innerLen, offsets[from + j]! + prefix]);
      inner.push(line.slice(prefix));
      innerLen += line.length - prefix + 1;
    });
    const body = inner.join('\n');
    const hits = [
      // An item that opens with a quote (#9862 F3) is its own container: only the quote inside it is read, not the item's own fences (those are the walk's).
      ...(run.itemQuote || !MAY_HAVE_ITEM_FENCE(body) ? [] : firstUnterminatedInItemReading(body, meter).filter((hit) => !itemEndedBeforeFence(body, hit))),
      ...firstUnterminatedInQuotedItemReading(body, meter, depth + 1),
    ];
    if (hits.length === 0) return [];
    if (offsets[from]! > 0) {
      const above = text.slice(0, offsets[from]! - 1);
      if (hidesAt(above, 'commonmark', meter) || hidesAt(above, 'marked', meter)) {
        refused += 1;
        // Fail closed, as {@link MAX_RESTARTS} does: past the cap the run is read as not refused, so a real opener below many fenced examples is escaped (an example that
        // is escaped too shows `&lt;` in its code, which is harmless) and never left to lose the anchor (LOCAL delta P2, BLIND F4).
        if (refused < MAX_QUOTE_PROBES) return [];
      }
    }
    return hits.map((hit) => {
      let e = starts.length - 1;
      while (starts[e]![0] > hit) e -= 1;
      return starts[e]![1] + (hit - starts[e]![0]);
    });
  };
  let itemEnd = -1; // the line after the last item run read: a quote run that reaches into that item is also read from there (#9862)
  for (let k = 0; k < lines.length; ) {
    const run = containerRunAt(lines, k);
    if (run === null) { k += 1; continue; }
    if (run.itemQuote) {
      // An item's run only lends its lines to this reading: the scan goes on from the next line, so a quote that starts inside it is still read as the run it is.
      const hits = readRun(k, run);
      if (hits.length > 0) return hits;
      itemEnd = k + run.length;
      k += 1;
      continue;
    }
    if (k < itemEnd && k + run.length > itemEnd) {
      // The quote run started inside an item's run (`- > i` and `   > x`): the readers end the item where its indent ends, and the lines after it are a quote of their own.
      const hits = readRun(itemEnd, run.slice(itemEnd - k));
      if (hits.length > 0) return hits;
    }
    const hits = readRun(k, run);
    if (hits.length > 0) return hits;
    k += run.length;
  }
  return [];
}
/**
 * #9862 (F6, cor:spc:030:02 (b)) — per line, whether it starts inside a column-0 code fence that every reader holds open: one forward pass over the lines, three values
 * (the open fence, `off`, `untilBlank`). SOUND, not complete: it answers `true` only for a fence it saw open and not closed, in a body where nothing above could have
 * been read differently by the readers; everywhere else it answers `false` and the probe decides as before. It is not the hidden state of every run (a run held by an HTML block, an
 * item's fence or a quote's fence gets no answer, #9960), because no single answer was found that keeps every body `main` keeps: the design (F2a, F2b) is in
 * `hrn:node:hadronmemory.com:hadron-dev-team-shared:sprints:current:designs:amalit-server-9862-f6-forward-walk`.
 *
 * `off` (nothing is claimed for the rest of the body) is set by what the readers read differently or this pass does not model: a tab or a CR outside a fence; a fence-like
 * line indented one to three; a backtick fence whose info text holds a backtick; a line that starts an HTML block of types 1 to 5; a fence-like or type 1 to 5 line inside an
 * `untilBlank` stretch; inside a fence, a line of its run that a plain closer is not (marked closes ```` ``` ```` at ```` ```~ ````, the other readers do not), a closer with a tab or CR after
 * the run, and a bare CR. `untilBlank` is set by a line-start tag or a line that starts with `[` (a link reference definition may take the next line as its destination) and cleared by
 * the next blank line (spaces only: NBSP is not blank). A line whose first character cannot start any of these is skipped at once.
 */
function heldInColumn0Fence(lines: readonly string[]): boolean[] {
  const held: boolean[] = new Array<boolean>(lines.length).fill(false);
  let fence: { ch: string; len: number } | null = null;
  let off = false;
  let untilBlank = false;
  for (let k = 0; k < lines.length; k += 1) {
    const line = lines[k]!;
    held[k] = fence !== null;
    if (fence !== null) {
      const cr = line.indexOf('\r');
      if (cr !== -1 && cr !== line.length - 1) { fence = null; off = true; continue; }
      const m = /^ {0,3}(`{3,}|~{3,})([^]*)$/.exec(line);
      if (m && m[1]![0] === fence.ch && m[1]!.length >= fence.len) {
        // A plain closer (spaces only after the run) closes the fence in every reader. A mixed line (```~), or a tab or CR after the run, does not in all of them: claim nothing after it.
        if (/^ *$/.test(m[2]!)) fence = null;
        else if (/^[ \t\r`~]*$/.test(m[2]!)) { fence = null; off = true; }
      }
      continue;
    }
    if (off) continue;
    if (line.includes('\r') || line.includes('\t')) { off = true; continue; }
    if (untilBlank) {
      if (/^ *$/.test(line)) untilBlank = false;
      else if (/^ {0,3}(?:`{3}|~{3}|<(?:script|pre|style|textarea|!--|\?|![A-Za-z]|!\[CDATA\[))/i.test(line)) off = true;
      continue;
    }
    const c0 = line.charCodeAt(0);
    if (c0 !== 96 && c0 !== 126 && c0 !== 60 && c0 !== 91 && c0 !== 32) continue; // none of ` ~ < [ or a space: no construct below can start here
    const open = /^(`{3,}|~{3,})([^]*)$/.exec(line);
    if (open) {
      if (open[1]![0] === '`' && open[2]!.includes('`')) { off = true; continue; }
      fence = { ch: open[1]![0]!, len: open[1]!.length };
      continue;
    }
    if (/^ {1,3}(?:`{3}|~{3})/.test(line)) { off = true; continue; }
    if (/^ {0,3}<(?:script|pre|style|textarea|!--|\?|![A-Za-z]|!\[CDATA\[)/i.test(line)) { off = true; continue; }
    if (/^ {0,3}(?:<[!?/A-Za-z]|\[)/.test(line)) untilBlank = true;
  }
  return held;
}
/** Test seam (#9862 F6): the scan's answer, for a test that judges it against the readers and against the reference copy. */
export const heldInColumn0FenceForTests = heldInColumn0Fence;
/**
 * #9862 (F5) — the item reading placed the fence on a line after the item's marker line in the item, but a quote line outside the item's content column stands between that marker line and the
 * fence line: the quote ends the item, so the fence is the container's own and stays open past the line the reading ended it at (`- i\n> ```\n  ```\n<!--` inside a
 * quote: the last line is code). Only a quote line BEFORE the fence line counts: one after it ends an item that holds a fence, as the reading has it. The nearest
 * marker line above `hit` is the item taken; a body with no such line is not judged.
 */
function itemEndedBeforeFence(body: string, hit: number): boolean {
  const lines = body.slice(0, hit).split('\n');
  lines.pop(); // the hit's own line: its prefix is the hit's, not a line between an item and its fence
  // A tab in a line's indent or after a marker is a tab stop of the whole line, quote marker included, which this body no longer has: such a body is not judged (main's reading stands).
  if (lines.some((line) => /^[ \t]*\t|^ {0,3}(?:[-+*]|\d{1,9}[.)])[ ]*\t/.test(line))) return false;
  const columns = lines.map((line) => /^ */.exec(line)![0].length);
  let judged = false;
  for (let j = 0; j < lines.length; j += 1) {
    const m = BARE_ITEM_START.exec(lines[j]!);
    if (m === null) continue;
    const gap = (m[3] ?? '').length;
    const width = m[1]!.length + m[2]!.length + (gap >= 1 && gap <= 4 ? gap : 1); // the item's content column
    // This item's fence is the first line after its marker indented to its content column; a quote line outside that column before it ended the item.
    for (let i = j + 1; i < lines.length; i += 1) {
      if (columns[i]! >= width) { if (INDENTED_FENCE.test(lines[i]!)) return false; continue; } // the item's own quote does not end it
      if (QUOTE_LINE.test(lines[i]!)) { judged = true; break; }
    }
  }
  return judged;
}
const BARE_ITEM_START = /^( {0,3})([-+*]|\d{1,9}[.)])(?:([ \t]+)|$)/;
const INDENTED_FENCE = /^[ \t]+(?:`{3}|~{3})/;
/** #9862 (F3) — a run of one container: per line, how many characters of its marker or indent come off. `itemQuote` for a list item that opens with a quote. */
type ContainerRun = number[] & { itemQuote?: true };
/**
 * The run of lines that starts at `lines[k]` and is the content of ONE container whose content is read as a document: a block quote (the consecutive lines that
 * start with `>`), or (#9862 F3) a list item that opens with a quote (`- > - i`): the marker line and the lines after it indented to the item's content column,
 * each with that many characters taken off. A blank line ends an item's run (reading less than the readers do is the status quo, never a loss). `null` when no run starts here.
 */
function containerRunAt(lines: string[], k: number): ContainerRun | null {
  const first = lines[k]!;
  if (QUOTE_LINE.test(first)) {
    const run: ContainerRun = [];
    for (let j = k; j < lines.length && QUOTE_LINE.test(lines[j]!); j += 1) run.push(QUOTE_PREFIX.exec(lines[j]!)![0].length);
    return run;
  }
  const item = ITEM_QUOTE_LINE.exec(first);
  if (item === null) return null;
  const width = item[0].length - 1; // the content column: indent, marker and the spaces after it, up to the quote marker
  const run: ContainerRun = [width];
  run.itemQuote = true;
  for (let j = k + 1; j < lines.length && lines[j]!.length > width && lines[j]!.slice(0, width).trim() === '' && lines[j]!.slice(width).trim() !== ''; j += 1) run.push(width);
  return run;
}
/** #9862 (F3) — a list item whose content starts with a block quote: up to three spaces, a marker, one to four spaces, then `>`. */
const ITEM_QUOTE_LINE = /^ {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4}>/;
/** #9816 — a line of a block quote (up to three spaces, then `>`), and its marker: one `>` with the one space after it. */
const QUOTE_LINE = /^ {0,3}>/;
const QUOTE_PREFIX = /^ {0,3}> ?/;
/** #9816 — how many runs the walk above may refuse, and how many levels of quote are read, before {@link firstUnterminatedInQuotedItemReading} stops looking. */
const MAX_QUOTE_PROBES = 8;
const MAX_QUOTE_DEPTH = 6;
/** #9816 — {@link fenceHides} with the pin's meter: whether `model`'s walk finds markup written after `text` and a blank line hidden. */
const hidesAt = (text: string, model: ReaderModel, meter?: LookupMeter): boolean => firstUnterminated(`${text}\n\n<!--`, 0, model, meter) !== text.length + 2;

function escapeLoop(text: string, meter?: LookupMeter): string {
  let cur = text;
  for (let k = 0; ; k += 1) {
    const ats = [
      firstUnterminated(cur, 0, 'commonmark', meter, true), firstUnterminated(cur, 0, 'marked', meter, true),
      ...(MAY_HAVE_ITEM_FENCE(cur) ? firstUnterminatedInItemReading(cur, meter) : []),
      ...firstUnterminatedInQuotedItemReading(cur, meter),
    ].filter((x) => x !== -1);
    const at = ats.length === 0 ? -1 : Math.min(...ats);
    if (at === -1) return cur;
    // A text that keeps hiding another construct behind the one just escaped: close the question for every `<` it holds.
    if (k === MAX_RESTARTS) return cur.replace(/</g, '&lt;');
    // #5320: a fence opener is written whole (every character of its run), so no part of the run is left to pair with a later one as a code span.
    const c = cur[at]!;
    let end = at + 1;
    if (c !== '<') while (cur[end] === c) end += 1;
    cur = `${cur.slice(0, at)}${(ESCAPES[c] ?? '&lt;').repeat(end - at)}${cur.slice(end)}`;
  }
}

/** The walk itself, for a test that judges one reader model directly (#7415). */
export const firstUnterminatedForTests = firstUnterminated;

/** Test seam: the scans the last call of {@link escapeUnterminatedHtml} ran. */
export const scansOfLastCallForTests = (): number => scansRun;

/** #5523 — the scans the last call of {@link closeFenceAtEnd} ran, for a pin that bounds the work. */
let closeScans = 0;
export const scansOfLastCloseForTests = (): number => closeScans;
/** The most scans one call of {@link closeFenceAtEnd} runs: two for the probe, two per candidate, at most {@link MAX_CLOSE_CANDIDATES} candidates. */
const MAX_CLOSE_CANDIDATES = 8;
/** Whether `model`'s walk finds markup written after `text` and a blank line hidden, as it is when a fence is still open at the end. */
const fenceHides = (text: string, model: ReaderModel): boolean => firstUnterminated(`${text}\n\n<!--`, 0, model) !== text.length + 2;

/** An ATX heading at column 0: one to six `#`, then a blank or the line's end. */
const isAtxHeading = (line: string): boolean => /^#{1,6}(?:[ \t\r]|$)/.test(line);

/**
 * hadron-internal#205 — `line` without the blanks (spaces, tabs, carriage returns) at its end, read once from the end: what
 * `line.replace(/[ \t\r]+$/, '')` gives. The pattern is not used because it restarts at every blank of a long run inside the line (one try
 * per blank, each reading to the run's end), so a line of n blanks and a letter takes n squared steps.
 */
function trimBlankEnd(line: string): string {
  let end = line.length;
  while (end > 0) {
    const c = line.charCodeAt(end - 1);
    if (c !== 32 && c !== 9 && c !== 13) break;
    end -= 1;
  }
  return end === line.length ? line : line.slice(0, end);
}

/**
 * hadron-internal#205 — `line` without a final carriage return (if there is one) and the spaces and tabs before it, read once from the end: what
 * `line.replace(/[ \t]*\r?$/, '')` gives (spaces and tabs, then an optional CR at the very end; a CR with blanks after it is left in place).
 */
function trimEndCrAndBlanks(line: string): string {
  let end = line.length;
  if (end > 0 && line.charCodeAt(end - 1) === 13) end -= 1;
  while (end > 0) {
    const c = line.charCodeAt(end - 1);
    if (c !== 32 && c !== 9) break;
    end -= 1;
  }
  return end === line.length ? line : line.slice(0, end);
}

/**
 * hadron-internal#205 — `line` without the spaces and tabs at its end (a carriage return is not one), read once from the end: what
 * `line.replace(/[ \t]*$/, '')` gives. The pattern is not used because a carriage return after a long run of blanks stops it at the run's end, and it
 * restarts at every blank (a closer line that holds a run and a CR is "alone on its line", as `trim()` reads a CR as a blank).
 */
function trimSpacesTabsEnd(line: string): string {
  let end = line.length;
  while (end > 0) {
    const c = line.charCodeAt(end - 1);
    if (c !== 32 && c !== 9) break;
    end -= 1;
  }
  return end === line.length ? line : line.slice(0, end);
}

/** Test seams for the trims above, compared with the patterns they replace (bodyEndBlankRun205.test.ts). */
export const trimBlankEndForTests = trimBlankEnd;
export const trimEndCrAndBlanksForTests = trimEndCrAndBlanks;
export const trimSpacesTabsEndForTests = trimSpacesTabsEnd;

/**
 * #6427 — a complete tag alone on its line, as CommonMark's type 7 HTML block starts (it cannot interrupt a paragraph): a start tag of types 1 to
 * 5 is not one (those blocks end elsewhere), and an end tag is. A type 6 name never reaches here: the block walk has opened it. Trailing blanks are allowed.
 */
function isType7Line(line: string): boolean {
  const l = trimBlankEnd(line);
  const name = /^<\/?([A-Za-z][A-Za-z0-9-]*)/.exec(l)?.[1]?.toLowerCase();
  if (name === undefined) return false;
  if (l.startsWith('</')) return CM_CLOSE_TAG.test(l);
  return CM_OPEN_TAG.test(l) && !TYPE1_NAMES.has(name);
}

/**
 * #6427 — whether line `j` sits inside an HTML block that an earlier line of its blank-line-delimited run opened at column 0, and which kind
 * (6, or 7 for a lone tag opening the run; 0 for neither). The block runs to the next blank line, so a list marker there is a line of the
 * block, not a list item, and a fence after the blank line is at the top level. What opens a block is the block walk's ({@link walkBlocks}),
 * which skips a fence's lines and a comment's or declaration's, so a tag in a closed fence or comment opens nothing; a line the walk did not
 * stop at (inside such a skipped block, or after a bare CR) is judged as before: no block. Type 7 is CommonMark's and markdown-it's: marked
 * reads a lone `</textarea>` as text, so there the marker still starts a list item.
 */
function htmlBlockTypeOfLine(lines: string[], starts: number[], states: ReadonlyMap<number, BlockState>, j: number, type7Above: boolean[]): 0 | 6 | 7 {
  const here = states.get(starts[j]!);
  if (here === undefined) return 0;
  if (here.opened) return 6;
  return type7Above[j] ? 7 : 0;
}

/** #6427 — `above[j]`: whether an earlier line of line `j`'s blank-line-delimited run opens a type 7 block (one pass, so a long run of marker lines stays linear). */
function type7OpenerAbove(lines: string[], starts: number[], states: ReadonlyMap<number, BlockState>): boolean[] {
  const above = new Array<boolean>(lines.length).fill(false);
  let seen = false;
  for (let k = 0; k < lines.length; k += 1) {
    if (lines[k]!.trim() === '') { seen = false; continue; }
    above[k] = seen;
    if (k > 0 && lines[k - 1]!.trim() !== '') continue;
    const at = states.get(starts[k]!);
    if (at !== undefined && at.fence === null && isType7Line(lines[k]!)) seen = true;
  }
  return above;
}

/** #6585 — the lines of the one shape {@link htmlBlockBeforeFence} recognises. */
const SHAPE_FINISHED_HEADING_OR_BREAK = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|([-*_])(?:[ \t]*\1){2,}[ \t]*$)/;
const SHAPE_BARE_FENCE = /^(`{3,}|~{3,})[ \t]*$/;
/** #7583 — a fence's closer: a run indented at most three columns with nothing but blanks after it (CommonMark 4.5; four columns or a tab is code). */
const SHAPE_FENCE_CLOSER = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
/** #7376 — a column-0 fence that opens a completed block before the HTML block: its info string may hold anything, but a backtick fence's holds no backtick (CommonMark 4.5). */
/**
 * hadron-internal#205 — a line that opens a fence: a run of three or more of one fence character, then the rest (the info string, which may hold the other
 * character). What `/^(`{3,}|~{3,})(.*)$/` gave, with the same groups: the run is the whole run of its character (`(?!`)` after it), so a carriage return
 * that fails the match does not give the run back one character at a time while `.*` takes it again (time quadratic in the run).
 */
const SHAPE_FENCE_OPENER = /^(`{3,}(?!`)|~{3,}(?!~))(.*)$/;
/**
 * hadron-internal#205 — a run of backticks or of three tildes or more, then no backtick to the end: what `/^(?:`{3,}|~{3,})[^`]*$/` gave. After three
 * tildes `[^`]*` takes the rest of the tildes itself, so a backtick that fails the match does not make the run be given back one tilde at a time.
 */
const FENCE_RUN_NO_BACKTICK = /^(?:`{3,}[^`]*|~{3}[^`]*)$/;
/** Test seams for the two patterns above, compared with the ones they replaced (bodyEndBlankRun205.test.ts). */
export const shapeFenceOpenerForTests = () => SHAPE_FENCE_OPENER;
export const fenceRunNoBacktickForTests = () => FENCE_RUN_NO_BACKTICK;
const SHAPE_TYPE6_OPENER = new RegExp(`^ {0,3}<\\/?(?:${BLOCK6})(?:[ \\t]|>|\\/>|$)`, 'i');
const SHAPE_BLOCK_MARKER_LINE = /^(?:[-*+]|\d{1,9}[.)])[ \t]+[\p{L}\p{N}][^`~<]*$/u;
const SHAPE_BLOCK_TEXT_LINE = /^[\p{L}\p{N}][^`~<]*$/u;

/**
 * #6585 (cor:spc:030:02 (b)) — whether lines `0..i-1` are exactly: completed blocks (blank lines, headings, thematic breaks, closed bare
 * fences), then an HTML block opener indented at most three spaces (type 6, or a lone type 7 tag), then marker and plain lines of that block,
 * then a blank line. The markers are lines of the block, not list items, so the fence after the blank is at the top
 * level. Deliberately narrow: #6427's backward walk judges every other text as before (a paragraph, a quote, an indented or fenced line keeps
 * the old answer, since a reader may hold a list item there). Returns the block's type, or 0.
 *
 * #6940 — what the shape answers 0 for, so that #6427's walk decides as it did on `main` (the shape does not look at the anchor, so nothing
 * here says those bodies keep it): a block line whose text after the marker does not start with a letter or digit (`- *a*`, `> x`, `- <b>`)
 * or holds a backtick, a tilde or `<`; an opener indented four or more spaces (an indented code block); a block after a list item or a
 * quote; a second item after a blank; a blank-free run (the fence is then inside the block: `k >= i`); and a completed block before the
 * HTML block that is not a column-0 fence, a heading or a thematic break (#7376 made a fence with an info string one, where a marker line is in
 * the block: a backtick fence's info string holds no backtick; #7583: a fence's closer may be indented one to three columns, its opener not; and
 * a tab-indented line before the block is {@link outerFenceOpenAtEnd}'s). What it DOES take, since only the marker and text lines' first character is constrained: `<p>` (type 6), an
 * entity such as `&amp;` in a block line, several blank lines, CRLF line ends. The LAST fence line (the one at `i`) is never read, so an info string or a tab
 * on it changes nothing here. htmlBlockShapes6585.test.ts pins the answer row by row.
 */
export function htmlBlockBeforeFence(lines: string[], i: number, legacy = false): 0 | 6 | 7 {
  const at = (k: number): string => lines[k]!.replace(/\r$/, '');
  let k = 0;
  let infoFence = false;
  for (; k < i; k += 1) {
    const l = at(k);
    if (l.trim() === '' || SHAPE_FINISHED_HEADING_OR_BREAK.test(l)) continue;
    const open = legacy ? SHAPE_BARE_FENCE.exec(l) : SHAPE_FENCE_OPENER.exec(l);
    if (!open || (open[1]![0] === '`' && open[2]?.includes('`'))) break;
    if (open[2] !== undefined && open[2].trim() !== '') infoFence = true;
    let c = k + 1;
    const run = open[1]!;
    for (; c < i; c += 1) {
      // #7583: the closer may be indented one to three columns, as {@link outerFenceOpenAtEnd} pairs it. The legacy pass pairs a column-0 one only.
      if ((legacy ? SHAPE_BARE_FENCE : SHAPE_FENCE_CLOSER).exec(at(c))?.[1]?.startsWith(run)) break;
    }
    if (c >= i) return 0;
    k = c;
  }
  if (k >= i) return 0;
  const opener = at(k);
  const type = SHAPE_TYPE6_OPENER.test(opener) ? 6 : /^ {0,3}</.test(opener) && isType7Line(opener.replace(/^ {1,3}/, '')) ? 7 : 0;
  if (type === 0) return 0;
  let markers = false;
  for (k += 1; k < i && at(k).trim() !== ''; k += 1) {
    if (SHAPE_BLOCK_MARKER_LINE.test(at(k))) markers = true;
    else if (!SHAPE_BLOCK_TEXT_LINE.test(at(k))) return 0;
  }
  // #7376: a block with no marker line has no list item for marked to hold the fence in, and #6427's walk already closes it right; the shape
  // is taken after an info-string fence only where a marker line is what loses the anchor (the comparison with main changed no other body).
  if (infoFence && !markers) return 0;
  if (k >= i) return 0; // no blank: the fence is inside the block (#6024's pin for a heading line, #6940's rows for plain lines after a closed fence)
  for (; k < i; k += 1) if (at(k).trim() !== '') return 0;
  return type;
}

/** The head of a line that carries a fence run: a quote or list marker, or indentation, then the run (#5523). */
const FENCE_LINE_HEAD = /^(?:[ ]{0,3}(?:>[ \t]*)+|[ ]{0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+|[ \t]*)(?:`{3,}|~{3,})/;

/**
 * The fence run of a line `fenceLine` matched: `[1]` what precedes it, `[2]` the run, `[3]` the rest. A bare CR ends a line for the readers, so the run is read on the line's first
 * segment; `[^]` (not `.`) so a U+2028 or U+2029 on the line, which `.` does not match either, cannot make the match fail. `fenceLine` (FENCE_LINE_HEAD at every call) holds no CR before the run, so it is there.
 */
function fenceRunOf(l: string): RegExpExecArray {
  const end = l.indexOf('\r');
  return /^([^]*?)(`{3,}|~{3,})([^]*)$/.exec(end === -1 ? l : l.slice(0, end))!;
}

/**
 * #6417 — whether a fence MAY be open at the start of line `at`: a deliberately rough walk that errs toward "open", so the caller keeps its
 * conservative decision. A run opens a fence (a backtick run with a backtick in its info string does not); a bare run of the same character,
 * at least as long, closes it. A quote prefix on a closer, or a container that ends before its closer, leave the fence open here.
 */
function fenceMayBeOpenAt(lines: string[], fenceLine: RegExp, at: number, anyFence = false): boolean {
  return fenceMayBeOpenBefore(lines, fenceLine, at, anyFence)[at]!;
}

/** {@link fenceMayBeOpenAt} for every line up to `to`, in one pass. */
function fenceMayBeOpenBefore(lines: string[], fenceLine: RegExp, to: number, anyFence = false): boolean[] {
  const answers: boolean[] = [];
  let open: { ch: string; len: number; col: number; afterList: boolean } | null = null;
  let seenItem = false;
  for (let k = 0; ; k += 1) {
    // A fence opened before any list marker is a top-level fence: it is the walk's, as before (main answers for it).
    // #7241: `anyFence` also counts a fence opened before any list marker (a quote's fence, whose closer the walk does not read, stays open here).
    answers.push(open !== null && (anyFence || open.afterList));
    if (k >= to) return answers;
    const l = lines[k]!.replace(/\r$/, '');
    if (open) {
      // A closer is taken only at the opener's own column or less: a run further in may be code of the container (its bound is the container's, not the opener's).
      const close = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/.exec(l);
      if (close && close[2]![0] === open.ch && close[2]!.length >= open.len && columnAfter(close[1]!) <= open.col) open = null;
      continue;
    }
    const marker = /^[ ]{0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/.test(l);
    if (!fenceLine.test(l)) { if (marker) seenItem = true; continue; }
    const run = fenceRunOf(l);
    if (marker) seenItem = true;
    if (run[2]![0] === '`' && run[3]!.includes('`')) continue;
    open = { ch: run[2]![0]!, len: run[2]!.length, col: columnAfter(/^[ \t]*/.exec(l)![0]), afterList: seenItem && (marker || run[1]!.includes('>') || columnAfter(/^[ \t]*/.exec(l)![0]) > 0) };
  }
}

/**
 * #5523 (QA, blind delta) — whether the LAST fence line of `text` (the only one that can be open at its end) sits in a container: it carries a quote
 * or list marker, or it is indented under a list item (the nearest line above it with no indent starts with a list marker). A column-0 closer after
 * such a fence would open a fence once the container ends. A fence indented one to three spaces under no list item is a top-level fence.
 * An earlier container fence says nothing about the end of the text.
 * #7716: `spacedBreaks` reads a spaced thematic break as the break it is, not as an item (see the walk below).
 */
function lastFenceInContainer(text: string, legacy = false, spacedBreaks = !legacy): boolean | 'marked-item' {
  const rawLines = text.split('\n');
  // #9601: a line is read without the CR of its CRLF, as its LF twin is (the offsets below keep it: the block walk's states are keyed by text offset). The CR of a text's last line has no LF after it.
  const lines = rawLines.map((l, k) => (k < rawLines.length - 1 && l.endsWith('\r') ? l.slice(0, -1) : l));
  let starts: number[] | undefined;
  const lineStarts = (): number[] => (starts ??= ((): number[] => { let o = 0; return rawLines.map((l) => { const at = o; o += l.length + 1; return at; }); })());
  let walked: Map<number, BlockState> | undefined;
  let above: boolean[] | undefined;
  const type7Above = (): boolean[] => (above ??= type7OpenerAbove(lines, lineStarts(), blockStates()));
  // The block walk's state at each line it stops at (#6427): once per call, lazily, for the lines that need it.
  const blockStates = (): ReadonlyMap<number, BlockState> => {
    if (walked === undefined) {
      const seen = new Map<number, BlockState>();
      walkBlocks(text, 0, { fence: null, opened: false, afterText: false }, text.length, (at, state) => { seen.set(at, state); }, new Lookups(text));
      walked = seen;
    }
    return walked;
  };
  const fenceLine = FENCE_LINE_HEAD;
  let i = lines.length - 1;
  while (i >= 0 && !fenceLine.test(lines[i]!)) i -= 1;
  if (i < 0) return false;
  const line = lines[i]!;
  if (/^[ ]{0,3}(?:>|[-*+][ \t]|\d{1,9}[.)][ \t])/.test(line)) return true;
  if (!/^[ \t]/.test(line)) return false;
  // #6585: a block that holds the markers leaves the fence at the top level; marked may read a type 7 block's markers as a list.
  const shape = htmlBlockBeforeFence(lines, i, legacy);
  if (shape !== 0) return shape === 7 ? 'marked-item' : false;
  // The reader walk does not model every container fence closer. An earlier fence after a list marker can have been
  // inside that item: keep the old conservative decision so a false open-fence report cannot add a new opener (#6414 QA).
  // An unrelated fence before any list marker does not suppress the #6202 fix.
  let seenList = false;
  let earlierListFence = false;
  for (let j = 0; j < i; j += 1) {
    const previous = lines[j]!;
    if (/^[ ]{0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/.test(previous)) seenList = true;
    if (seenList && fenceLine.test(previous)) { earlierListFence = true; break; }
  }
  // #7716 / #8029: a spaced break is read as the break it is only where no HTML block can be open at it (the break may be a line of the block).
  // A `<` line above does not say so: a closed comment, a tag with its end tag, an inline tag, a block that a blank line ended hold nothing open.
  // `ltAbove[k]`: a `<` line stands above line k in its blank-delimited run (one pass, so a long tight list stays linear).
  let ltAbove: boolean[] | undefined;
  const ltInRun = (): boolean[] => (ltAbove ??= ((): boolean[] => {
    const found = new Array<boolean>(lines.length).fill(false);
    let seen = false;
    for (let k = 0; k < lines.length; k += 1) {
      if (lines[k]!.trim() === '') { seen = false; continue; }
      found[k] = seen;
      if (/^ {0,3}</.test(lines[k]!)) seen = true;
    }
    return found;
  })());
  const htmlMayBeOpenAt = (at: number): boolean => {
    const start = lineStarts()[at];
    const here = start === undefined ? undefined : blockStates().get(start);
    // A line the walk did not stop at, or one the walk or #6427's type 7 pass says an HTML block holds: open. A `<` line in the break's own run
    // may open a block that the break is a line of (as after a thematic break); so may a line this pass cannot place.
    return here === undefined || here.opened || (type7Above()[at] ?? true) || ltInRun()[at]!;
  };
  // #7716 / #8029: whether a fence of an item above line `at` may still be open there, or ends with its item before its own closer
  // (`fenceMayBeOpenAt` pairs a run with an indented closer that the item's end has already passed). A fence is settled only when its bare
  // closer stands at the opener's own column, before any line that is less indented (which ends the item). Anything else keeps the old answer.
  const indentOf = (l: string): number => columnAfter(/^[ \t]*/.exec(l)![0]);
  const itemFenceUnsettledAt = (at: number): boolean => {
    const item = lines.findIndex((l) => LIST_MARKER_LINE.test(l) && !SPACED_BREAK_LINE.test(l));
    if (item === -1) return false;
    let open: { ch: string; len: number; col: number } | null = null;
    for (let k = item; k < at; k += 1) {
      const l = lines[k]!.replace(/\r$/, '');
      if (open !== null) {
        if (l.trim() === '') continue;
        const col = indentOf(l);
        const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(l);
        if (close && close[1]![0] === open.ch && close[1]!.length >= open.len) {
          if (col === open.col) { open = null; continue; }
          return true; // a closer further in or further out: the container's bound is not the opener's
        }
        if (col < open.col) return true; // the item ended before its fence closed
        continue;
      }
      if (!fenceLine.test(l)) continue;
      const run = fenceRunOf(l);
      if (run[2]![0] === '`' && run[3]!.includes('`')) continue; // no fence: a backtick run with a backtick after it
      open = { ch: run[2]![0]!, len: run[2]!.length, col: indentOf(l) };
    }
    return open !== null;
  };
  let outerIndent = Infinity;
  let breakIndent = Infinity; // #7716: the least indent of a spaced thematic break below the line being read
  let markedItem = false;
  // Asked per item below, from the last one up: where a fence may be open (up to the first item that asks), and (#6417) the last fence line before the last one of the text.
  let mayBeOpen: boolean[] | undefined;
  let fenceBefore = i - 1;
  if (earlierListFence) while (fenceBefore >= 0 && !fenceLine.test(lines[fenceBefore]!)) fenceBefore -= 1;
  // cleanBelow[j]: every line between line j and the fence is blank or a marker line (#6427).
  const cleanBelow: boolean[] = new Array<boolean>(lines.length).fill(false);
  for (let j = i - 1, ok = true; j >= 0; j -= 1) { cleanBelow[j] = ok; ok = ok && (lines[j]!.trim() === '' || LIST_MARKER_LINE.test(lines[j]!)); }
  // #6600 (comment 1): or the lines after line j are marker lines up to a blank line before the fence, which ends the HTML block they share:
  // what follows that blank line (paragraph text here) is read after the block, so the marker is still no item in CommonMark. Not in the
  // legacy pass, which stays main's.
  const blankEndsRun: boolean[] = new Array<boolean>(lines.length).fill(false);
  if (!legacy) for (let j = i - 2; j >= 0; j -= 1) blankEndsRun[j] = lines[j + 1]!.trim() === '' || (LIST_MARKER_LINE.test(lines[j + 1]!) && blankEndsRun[j + 1]!);
  // `true` where every reader takes it; 'marked-item' where CommonMark and markdown-it do but marked reads an item there: its `lheading` takes
  // trailing spaces only after the dashes and refuses a run with a line it cannot hold (a pipe row: E001's LOCAL F4 at 4e1078ff).
  const setextUnderlineAt = (j: number): boolean | 'marked-item' => {
    if (!/^-[ \t]*\r?$/.test(lines[j]!) || j === 0) return false;
    // Nothing but blank lines between it and the fence: a block there (an HTML block, code) may hold the fence.
    for (let k = j + 1; k < i; k += 1) if (lines[k]!.trim() !== '') return false;
    let markedRefuses = !/^- *\r?$/.test(lines[j]!);
    let top = j - 1;
    for (; top >= 0 && lines[top]!.trim() !== ''; top -= 1) {
      const l = lines[top]!;
      if (/^[ \t]/.test(l) || /^(?:[-*+]|\d{1,9}[.)])[ \t]+\S/.test(l) || /^(?:>|#|\[|`{3}|~{3}|=+[ \t]*\r?$|-+[ \t]*\r?$)/.test(l) ||
        /^([-*_])(?:[ \t]*\1){2,}[ \t]*\r?$/.test(l)) return false;
      if (l.startsWith('<') && (type7Above()[top] ?? true)) return false;
      // A line that starts an HTML block, of any type, is no paragraph text, though the block ends on that line (`<!-- c -->`, `<?x ?>`,
      // `<pre></pre>`, a lone tag: E001's LOCAL F1 at 4e1078ff). Text after an end tag (`</textarea> x`) starts none.
      if (l.startsWith('<') && (opensHtmlBlock(`${l} `) || isType7Line(l))) return false;
      if (LHEADING_REFUSES.test(l.replace(/\r$/, ''))) markedRefuses = true;
    }
    top += 1;
    if (/^(?:[-*+]|\d{1,9}[.)])[ \t]*\r?$/.test(lines[top]!)) return false;
    const state = blockStates().get(lineStarts()[top]!);
    if (state === undefined || state.fence !== null || state.opened) return false;
    // A `<` line that starts a block in the walk (types 1 to 6) is no paragraph text either.
    for (let k = top; k < j; k += 1) if (lines[k]!.startsWith('<') && (blockStates().get(lineStarts()[k + 1]!)?.opened ?? true)) return false;
    return markedRefuses ? 'marked-item' : true;
  };
  for (let j = i - 1; j >= 0; j -= 1) {
    const above = lines[j]!;
    if (above.trim() === '') continue;
    // A nested marker may end before the fence while an enclosing item still contains it.
    const item = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+|$)/.exec(above);
    // #6427: a marker line inside an HTML block is no item. Judged only where each line between it and the fence is blank or another marker
    // line (several can sit in one block): a heading or text between them is #6024's, whose pin keeps that variant as it is.
    // Through `blankEndsRun` only a type 7 block counts, whose markers marked still reads as items: marked ends a type 6 block elsewhere
    // (`</div>` is a lazy line of an item above it) and reads a definition across the blank line, so there the answer stays main's (E001's
    // LOCAL delta at fc3f77cd, F2).
    const htmlTypeHere = item && (cleanBelow[j] || blankEndsRun[j])
      ? htmlBlockTypeOfLine(lines, lineStarts(), blockStates(), j, type7Above()) : 0;
    const htmlType = htmlTypeHere === 7 || cleanBelow[j] ? htmlTypeHere : 0;
    if (htmlType !== 0) {
      if (htmlType === 7) markedItem = true;
      continue;
    }
    // #7716: a spaced thematic break is no item. It ends each item above whose content starts further in than the break stands. A line
    // that may itself be code of an earlier fence, any fence, is not taken for one: the body stays as written. Asked only where the break's
    // indent falls, so at most four times.
    // #7767: a break that is no list marker (`---`, `***`, `_ _ _`) ends the items above it just as a spaced one: a column-0 one is no lazy line of
    // the item above (it interrupts the paragraph), one indented less than the item's content stands outside it. It was read past as paragraph text.
    let spacedBreak = spacedBreaks ? (item ? SPACED_BREAK_LINE.exec(above) : SOLID_BREAK_LINE.exec(above)) : null;
    if (spacedBreak && htmlMayBeOpenAt(j)) spacedBreak = null; // asked only of a line that is a spaced break
    // #7767 (QA, Cedric): a break with no marker that may be code of an earlier fence keeps the old reading (the line is skipped), not the conservative answer a spaced one gets.
    if (spacedBreak && !item && (itemFenceUnsettledAt(j) || fenceMayBeOpenAt(lines, fenceLine, j, true))) spacedBreak = null;
    if (spacedBreak) {
      const breakCol = spacedBreak[1]!.length;
      if (breakCol >= breakIndent) continue;
      if (itemFenceUnsettledAt(j) || fenceMayBeOpenAt(lines, fenceLine, j, true)) return true;
      breakIndent = breakCol;
      if (breakIndent === 0) return markedItem ? 'marked-item' : false;
      continue;
    }
    // #6600 (comment 4): a bare `-` at column 0 right under paragraph text is a setext underline in every reader, not an empty item (an empty
    // item interrupts no paragraph): the heading leaves no container open, so the fence below it is at the top level. Taken only where the
    // paragraph is plainly one: every line of its run (back to a blank line or the start) at column 0, none a list marker with content, a
    // quote, a heading, a fence, a thematic break, a setext underline (`=` or `-` runs; `--` too: Cedric's QA at 4e1078ff), a `[` line (a link reference definition, which may span lines, is no
    // paragraph: Jorge's BLIND F8 at 4e1078ff) or a `<` line an HTML block may start at, its first line no bare marker
    // (that would be an empty item), no fence or HTML block open at that first line, and only blank lines between the underline and the fence.
    // Not in the legacy pass, which stays main's.
    const underline = item && !legacy ? setextUnderlineAt(j) : false;
    if (underline !== false) return markedItem || underline === 'marked-item' ? 'marked-item' : false;
    if (item) {
      const blankItem = above.slice(item[0].length).trim() === '';
      // #6416: an item that starts with a blank line and has a blank line next is empty and ends there (CommonMark 5.2): it holds nothing below it.
      const emptyItem = blankItem && lines[j + 1]!.trim() === '';
      // #6417: the conservative answer stays where a fence sits between this item and the last fence (the walk does not model that container's
      // closer) or where this marker line may itself be code of an earlier fence. A fence closed above the item, which then starts a new one, is no reason.
      // An empty-looking marker line inside an open fence is code, not an item: the safeguard holds for it too.
      // Only where the old fallback applied (a fence after a list marker, as `earlierListFence` finds it): the checks relax it, never add to it.
      if (earlierListFence && ((mayBeOpen ??= fenceMayBeOpenBefore(lines, fenceLine, j))[j]! || (!emptyItem && fenceBefore > j))) return true;
      const indent = item[1]!.length;
      if (indent >= outerIndent) continue; // a sibling cannot enclose the later item
      const markerEnd = item[1]!.length + item[2]!.length;
      const padding = columnAfter(item[3]!, markerEnd) - markerEnd;
      const contentCol = markerEnd + (!blankItem && padding >= 1 && padding <= 4 ? padding : 1);
      if (!emptyItem && contentCol <= breakIndent && columnAfter(/^[ \t]*/.exec(line)![0]) >= contentCol) return true;
      outerIndent = indent;
      if (indent === 0) return markedItem ? 'marked-item' : false;
      continue;
    }
    // #6204: a heading at column 0 ends the list in every reader. A `#x` line is no heading: CommonMark keeps the item open there. The end-tag/list/heading shape belongs to #6024's earlier escape pass.
    if (!earlierListFence && isAtxHeading(above) && !(j >= 2 && TYPE1_END_TAG_LINE.test(lines[j - 2]!) && /^[ ]{0,3}(?:[-*+]|\d{1,9}[.)])[ \t]/.test(lines[j - 1]!))) {
      // A marker below it that CommonMark took into a type 7 block is marked's item (E001's LOCAL F4 at 4e1078ff). Not in the legacy pass.
      return markedItem && !legacy ? 'marked-item' : false;
    }
    if (/^[ \t]/.test(above)) continue;
    // An unindented line with a line above it is a lazy continuation of that paragraph, which may be a list item's: read on (#5523 local delta).
    // With a blank (or nothing) above it, it is a paragraph of its own at the top level.
    if (j > 0 && lines[j - 1]!.trim() !== '') continue;
    return markedItem ? 'marked-item' : false;
  }
  return markedItem ? 'marked-item' : false;
}

/** #7241 — what {@link outerFenceOpenAtEnd} found: a column-0 fence still open, none open, or text the walk does not model (it says nothing either way). */
export type OuterFence = 'open' | 'not-open' | 'cannot-tell';

/** #9527 — a line at the top level that is an ATX heading (one to six `#`, then a blank or the line's end) or a thematic break of three or more `-`, `*` or `_` alone. */
const HEADING_OR_RULE_LINE = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:-{3,}|\*{3,}|_{3,})[ \t]*$)/;
/** #9527 — a fence line whose run is followed by the other fence character (`` ```~ ``, `~~~` then a backtick) and nothing else but more of the two: marked reads it as a closer. */
const OTHER_CHARACTER_TRAILER = /^ {0,3}(?:`{3,}~|~{3,}`)[~`]*[ \t]*\r?$/m;

/**
 * #6580 — whether a fence opened at column 0 is still open at the end of `text`, with only plain prose and blank lines before its opener. Every
 * line after the opener is its code, so the last fence line (which {@link lastFenceInContainer} judges) is no fence of its own, and the
 * closer for the open fence is a bare run at column 0. #7241: `'cannot-tell'` for a text the walk does not model (a backtick in an opener's
 * info string, a line that is not plain prose); the caller then judges it as it judges `'not-open'`.
 */
export function outerFenceOpenAtEnd(text: string, legacy = false): OuterFence {
  let open: { ch: string; len: number } | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (open) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1]![0] === open.ch && close[1]!.length >= open.len) open = null;
      continue;
    }
    if (line.trim() === '') continue;
    // #9527: an ATX heading or a thematic break at the top level is one line of its own, never a container, and it ends the paragraph above it, so
    // it changes no fence's state; it was 'cannot-tell' here and the container walk then judged the fence under it (a list marker inside it read as an item).
    if (!legacy && HEADING_OR_RULE_LINE.test(line)) {
      // marked reads a closer's trailing `~` or backtick run as part of the closer (#7708's family, not yet handled): the closer written below can then
      // open a fence there that takes the anchor. A text with such a line keeps the answer it had ('cannot-tell').
      if (OTHER_CHARACTER_TRAILER.test(text)) return 'cannot-tell';
      continue;
    }
    const opener = SHAPE_FENCE_OPENER.exec(line);
    if (opener) {
      if (opener[1]![0] === '`' && opener[2]!.includes('`')) return 'cannot-tell';
      open = { ch: opener[1]![0]!, len: opener[1]!.length };
      continue;
    }
    // #7376: a line indented four columns or more (a tab is to the next tab stop, so any leading tab) is indented code, or a paragraph's
    // continuation: never a fence, and (outside a list item, which the walk judges) never a container, so a fence run in it opens nothing (CommonMark 4.4).
    // What follows the indent is judged as any line is: a fence run (with its info string) or plain prose; anything else is left to the caller's walk.
    const indented = legacy ? null : INDENTED_LINE.exec(line);
    const unindented = indented ? indented[1]! : line;
    if (indented && (unindented === '' || FENCE_RUN_NO_BACKTICK.test(unindented))) continue;
    if (!/^[A-Za-z][A-Za-z0-9 .,;:'"()-]*$/.test(unindented)) return 'cannot-tell';
  }
  return open !== null ? 'open' : 'not-open';
}

/** #7453 — a line of a paragraph with nothing a reader could read as markup. The character list is deliberate (#7593): a line with any other one (`/`, `&`, `*`) is not plain, and {@link topFenceOpenPastItems} then answers null, which means "no answer" and keeps the caller's decision. #9515: a line may also open with the `&lt;` the first pass writes for an escaped start, then `!`, `?` or `/` (`&lt;!--`, `&lt;?php`, `&lt;/x`), as {@link PLAIN_LINE_TEXT} lets it (#7543): no reader starts a block at a `&`, so such a line continues a paragraph, an item's too, as a letter does. A backtick run with a backtick in its info string is one too: it opens no fence (CommonMark 4.5). */
const PLAIN_TEXT_LINE = /^(?:(?:[A-Za-z]|&lt;[!?/]?)[A-Za-z0-9 .,;:'"()-]*|`{3,}(?!`)[A-Za-z0-9 .,;:'"()-]*`[A-Za-z0-9 .,;:'"()`-]*)$/;

/** #9534: a tag line alone that starts an HTML block of type 7: not a block-level name and not an opening raw-text tag (types 1 and 6 interrupt a paragraph; type 7 does not, and a closing `</pre>` starts no type 1 block). */
const isType7TagLine = (line: string): boolean => HTML_ONE_TAG_LINE.test(line) && !BLOCK6_LINE.test(line) && !/^<(?:script|pre|style|textarea)(?:[\s>/]|$)/i.test(line);

/** #9534: a fence run followed by backticks or tildes (and spaces): a closer for marked, code for CommonMark. */
const MARKED_ONLY_CLOSER = /^(?:(`{3,})~[~`]*|(~{3,})`[~`]*)[ \t]*$/;

/** #9534: a line {@link topFenceOpenPastItems} models outside every item: an ATX heading (#9683: with a closing hash run, `# h #`) or a quote with plain text after the mark, or a thematic break of one character (#9683: its marks may be spaced, `- - -`, and blanks may follow). The heading text keeps the plain-text character class of the other lines: a heading with any other character in it (`# h! #`) is not modelled and the body is left as before. */
const TOP_LEVEL_BLOCK_LINE = /^(?:#{1,6}(?:[ \t][A-Za-z0-9 .,;:'"()-]*)?(?:[ \t]#+[ \t]*)?|>[ \t]?[A-Za-z][A-Za-z0-9 .,;:'"()-]*|(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;

/**
 * #7453 (cor:spc:030:02 (b)) — the run of the top-level fence that is certainly open at the end of `text`, or null. It reads past the two
 * things {@link outerFenceOpenAtEnd} answers 'cannot-tell' for: a backtick run with a backtick in its info string, which is a paragraph's
 * line, and a list item with a fence of its own, which ends with the item at the first non-blank line outside it (CommonMark 4.5, 5.2). A
 * bare run after either OPENS a fence, every line behind it is code, whatever it looks like, and the same run closes it in every reader.
 *
 * Certain means that each line before that opener is modelled (blank and plain text lines, fences, and items one level deep that start with
 * plain text) and that marked reads it as CommonMark does. Marked keeps an item open past a plain line that CommonMark ends it at (`held`),
 * until a fence run, a marker or a line after a blank stands outside the item. Null for everything else: the caller keeps its decision.
 *
 * `onlyCertain` (#9514) also answers null for a fence run right under an item's paragraph line, which marked may read on in the item; without
 * it the walk names the run CommonMark opens there, as #7453's caller has always had it.
 *
 * `openOnly` (#9682) names the run CommonMark holds open even where a line of #9534's reading and a closer only marked takes stand in the text: the run is then
 * the one only CommonMark and markdown-it hold open (the answer without it is null there, which keeps the caller's decision).
 */
export function topFenceOpenPastItems(text: string, onlyCertain = false, openOnly = false): string | null {
  let open: { run: string; inItem: boolean } | null = null;
  let item = 0; // the content column of the item the walk is in; 0 for none
  // #9721: the content columns of the open items, outermost first (the last is `item`): a line left of an item's column ends that item and the fence it holds, at every level, and stays in the outer item whose column it reaches.
  const items: number[] = [];
  let sawNested = false; // #9721: an item nested in another has stood in the text
  let held = 0; // the content column of an item that ended for CommonMark and may still be open for marked; 0 for none
  let paragraph = false; // whether the line above is a paragraph's, which a plain line continues, even from outside the item
  let afterBlank = false;
  let sawModelledLine = false; // #9534: a line only the new reading models has stood in the text (a heading, a quote, a thematic break, a one or two backtick line, a type 7 tag line)
  let sawMarkedOnlyCloser = false; // #9534: a fence was closed for marked only (its run, then backticks or tildes), which CommonMark reads as code
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const lead = /^[ \t]*/.exec(line)![0];
    const rest = line.slice(lead.length);
    const col = columnAfter(lead);
    const blankAbove = afterBlank;
    afterBlank = rest === '';
    if (open !== null && (rest === '' || !open.inItem || col >= item)) {
      const inner = open.inItem ? col - item : col;
      // #9534: once a line of the new reading stands in the text, marked's lax closer (its run and any backticks and tildes after it, code to CommonMark) leaves the answer uncertain: with a modelled line in the text it is null.
      const laxCloser = inner < 4 ? MARKED_ONLY_CLOSER.exec(rest) : null;
      if (laxCloser && rest[0] === open.run[0] && (laxCloser[1] ?? laxCloser[2]!).length >= open.run.length) sawMarkedOnlyCloser = true;
      if (inner < 4 && /^(?:`{3,}|~{3,})[ \t]*$/.test(rest) && rest.startsWith(open.run)) open = null;
      continue;
    }
    open = null; // an item's fence, and this line is outside the item: the fence ends with it
    if (rest === '') { paragraph = false; continue; }
    // #9534: a run of one or two backticks opens no fence, and is a paragraph's text as any plain line is.
    const backtickLine = /^`{1,2}$/.test(rest);
    if (backtickLine) sawModelledLine = true;
    const plain = PLAIN_TEXT_LINE.test(rest) || backtickLine;
    const run = /^(?:`{3,}|~{3,})/.exec(rest)?.[0];
    let endedItem = false; // #9534: this line ends the item the walk was in
    if (col < item) {
      if (plain && run !== undefined) return null; // marked ends the item at any fence run, CommonMark reads on in its paragraph
      // #9514: a fence run right under the item's paragraph interrupts it for CommonMark and opens a top-level fence there, while marked
      // can read on in the item (#9523 sorts those bodies). Not certain, so `onlyCertain` names no run.
      if (onlyCertain && paragraph && run !== undefined) return null;
      // #9534: a tag line alone (`</x>`, `<x>`) is an HTML block of type 7, which no paragraph line yields to: it reads on in the item's paragraph.
      const tagLine = paragraph && !plain && isType7TagLine(rest.trimEnd());
      if (tagLine) sawModelledLine = true;
      if (paragraph && (plain || tagLine)) continue;
      // #9721: marked may keep any item the line ended open (it reads a plain line on in an item CommonMark ends), so `held` is the outermost of them.
      held = item;
      while (items.length > 0 && items[items.length - 1]! > col) held = items.pop()!;
      item = items[items.length - 1] ?? 0;
      paragraph = false;
      endedItem = true;
    }
    if (held > 0) {
      if (col >= held) return null;
      if (blankAbove || !plain) held = 0;
    }
    if (col - item >= 4) { // indented code, or a paragraph's continuation: it opens nothing
      if (!plain && run === undefined) return null;
      // #9721 (BLIND re-check): once a nested item has stood in the text, a fence run four or more columns into an item is not certain: marked may
      // read it as the item's code and pair the later runs otherwise, so a closer could cost marked an anchor it keeps as written. main gave no
      // answer for any nested body; this keeps that for the one shape the nested reading could not be sure of.
      if (sawNested && item > 0 && run !== undefined) return null;
      continue;
    }
    // #9534: a heading, a quote of plain text or a thematic break outside every item (and not the line that ends one: marked reads a hash line there as its own) opens nothing and ends a paragraph: modelled, so the walk reads on.
    if (item === 0 && held === 0 && !endedItem && !plain && col < 4 && TOP_LEVEL_BLOCK_LINE.test(rest)) { sawModelledLine = true; paragraph = false; continue; }
    if (plain) { paragraph = true; continue; }
    if (run !== undefined) {
      if (run[0] === '`' && rest.slice(run.length).includes('`')) return null;
      open = { run, inItem: item > 0 };
      paragraph = false;
      continue;
    }
    const marker = LIST_MARKER_REST.exec(rest);
    // #9721: a marker in an item's content opens an item nested in it (the line above ended every item it does not reach).
    if (!marker || !PLAIN_TEXT_LINE.test(marker[4]!)) return null;
    // An ordered marker interrupts a paragraph only when it is 1 (CommonMark 5.2).
    if (paragraph && marker[2] !== undefined && Number(marker[2]) !== 1) return null;
    const markerEnd = col + marker[1]!.length;
    const content = columnAfter(marker[3]!, markerEnd);
    if (content - markerEnd > 4) return null; // the item starts with indented code
    item = content;
    items.push(content);
    if (items.length > 1) sawNested = true;
    paragraph = true;
  }
  return open !== null && !open.inItem && (openOnly || !(sawModelledLine && sawMarkedOnlyCloser)) ? open.run : null;
}

/**
 * #5523 (cor:spc:030:02, option (b): the server "escapes or closes such a construct at a body's end"): `text` with the closing lines
 * a fence needs, when one is still open at its end in a reader, so that the server's anchor after the body is a block of its own.
 *
 * The readers disagree about where a fence opens. `<!DOCTYPE html>```` then `x` then a line of backticks: CommonMark and markdown-it read
 * line 1 as a declaration's block, so line 3 OPENS a fence nothing closes, while marked reads line 1's backticks as an opener and line 3
 * as its closer. After `<?php` is escaped (#5033) a line of backticks can pair differently again. So the test is a probe, not a state:
 * a comment opener written after the text and a blank line (the join `render.ts` uses between a body and what follows it) is "live" when a
 * reader's walk reaches it as markup, and hidden when a fence holds it. The walks are CommonMark's, which stands for markdown-it too (the
 * two agree on every fence shape pinned in fenceAtEnd5523.test.ts), and marked's. Which of the two hides the probe picks the closing lines:
 *  - both: a bare run closes a fence in the readers that hold one open (on a run at least as long, of its own character);
 *  - CommonMark only (marked closed the fence on a line CommonMark reads as code): a run followed by a character is code to a reader
 *    with a fence open, so it brings marked's parity back, and a bare run after it closes both;
 *  - marked only: a backtick run whose info string holds a backtick is no opener in CommonMark and closes marked's fence; for a tilde fence
 *    (#5852), a blank line, an empty list item and the tilde run indented into it.
 *  - both, each holding a fence of the other character (#7708: a tab or a tilde after a closer that one reader takes and the other does not):
 *    a bare run closes one, the other character's run with `x` after it brings the second into a fence of that character, a bare run closes both.
 * At most {@link MAX_CLOSE_CANDIDATES} candidates are tried, each by two scans, so a call runs at most 2 + 2 * 8 scans however long the text is.
 * Nothing is added when the probe is live already, and a text with no fence run in it comes back as the same string. A fence still open inside a list
 * item or a quote (the last fence line carries a container marker or is indented under a list item) is left as it is: a column-0 closer there would
 * open a fence once the container ends (#5523 QA). When no candidate works the text is returned as it was, with one warning line.
 * The closer lines are not part of any stored body: the document is rendered output and nothing parses it back into part bodies.
 */
export function closeFenceAtEnd(text: string, onNoCloser: () => void = warnNoCloser): string {
  // #7376 (QA at 196597f6): the new readings of an info-string fence and of an indented line act only on a body main's own pass leaves as it is
  // (such a body loses the anchor); where main already changed it, main's closer stands, so no body that kept its anchor is changed.
  const closed = closeOnce(text);
  if (closed !== null) return closed;
  // The anchor stays swallowed in a reader, as it was before this pass; the text is unchanged.
  onNoCloser();
  return text;
}

/**
 * #7593 — whether `text` is a text this pass closed past an item's continuation-line fence: its last line is the run that the text before it
 * leaves open ({@link topFenceOpenPastItems}), and the readers' walk, with the item's fence placed in the item, finds the next anchor live. A
 * second pass leaves such a text as it is (the plain walk still reads it as hidden, and main's pass would close it again).
 */
function closedPastItems(text: string): boolean {
  const cut = text.lastIndexOf('\n');
  const last = text.slice(cut + 1);
  if (cut <= 0 || !/^(?:`{3,}|~{3,})$/.test(last) || topFenceOpenPastItems(text.slice(0, cut)) !== last) return false;
  // #9534: also where the walk reads an item's fence that a less indented line cut as ended (the reading closePastItemFence falls back to), so a second pass leaves that closer too.
  return liveInItemReading(text) || liveInItemReading(text, true);
}

/** {@link closeFenceAtEnd} without its warning: the closed text (the text itself where nothing needs closing), or null where no closing lines work. */
function closeOnce(text: string): string | null {
  const result = closeOnceMain(text);
  // #9922: no closer the walk can stand behind: the text stays as it is. The bare-marker fallback below is not tried either: it would read the same line the walk could not (pinned by the rows in bareCrNeverThrows9922.test.ts, each unchanged).
  if (result === UNANSWERED) return null;
  if (result === null || result === text) {
    const mine = closeFenceAfterBareMarker(text);
    return mine === null || mine === text ? result : mine;
  }
  // A closer the walk still reads as leaving a top-level fence open (the plain walk takes an item's fence that its end closed for the open one
  // and writes its run) is no closer: the walk's own is taken in its place.
  const left = bareMarkerWalk(result);
  return left !== null && left !== 'bail' && left !== 'closed' && !('inItem' in left && left.inItem) ? closeFenceAfterBareMarker(text) ?? result : result;
}

function closeOnceMain(text: string): string | null {
  if (closedPastItems(text)) return text;
  // #9682: this pass's own output (the run CommonMark holds open, `Gx`, `G`): left as it is by a second pass.
  if (closedCommonmarkOnlyPair(text)) return text;
  // #9524: this pass's own output (a fence that stands after an ended item, closed) is left as it is by a second pass.
  const settled = closeFenceAfterEndedItem(text, fenceHides, true);
  if (settled === SETTLED) return text;
  if (settled === UNANSWERED) return UNANSWERED; // #9922: the walk cannot read an item's marker line here; no closer is one it can stand behind
  // #9681: this pass's own output (an item's run, then marked's run), which the plain walk reads as hidden: left as it is by a second pass.
  if (closedItemFenceAndMarkedRun(text)) return text;
  const main = tryCloseFenceAtEnd(text, true);
  const closed = main !== null && main !== text ? main : tryCloseFenceAtEnd(text, false);
  // #9512 (cor:spc:030:02 (b)): where the item reading finds the anchor live in the text as written and hidden after the closer, the closer
  // opens a fence instead of closing one (the item's end already closed the item's fence: `1. i` / `   ```` / `# h` / `  ~~~` / `~~~`), so
  // the text comes back as written. Only against a closer the pass chose, so a body it leaves as it is keeps its output. The reading ends the item
  // at a line that cuts its fence (#9534's endOnCut): the walk's own reset leaves that line to #9534, and without it a cut item read as open would
  // keep a body main repairs (`- i` / `  ```` / ```` ```js ```` / `  ```` / `  ~~~`).
  if (closed !== null && closed !== text && liveInItemReading(text, true) && !liveInItemReading(closed, true)) return text;
  const result = closePastItemFence(text, closed) ?? closed;
  // #9704: the plain walk reads an item's fence that a less indented fence line ends as a fence the next line closes, and so finds the anchor hidden
  // in a body the readers keep it in (`- b` / `  ~~~` / ` ~~~` / `~~~~`: the item ends at the second line, a top-level fence opens and the third closes it),
  // and what it appended opens a fence of its own. A body the readers' own walk ({@link topFenceOpenPastItems}, certain answers only) leaves nothing open
  // at its end stays as written.
  // #9721: `result !== text` includes a null (no closer works): where the readers keep the body as written, null becomes the text and the caller does not warn.
  // The caller's warning means that no closing lines work AND the body loses the anchor in a reader as written, so a body that is live has no warning to
  // give. Measured on 600,000 generated item-fence bodies: 316 find no closer, none of them live as written, so on those the null never reaches this line
  // as a body to keep. This branch is therefore UNREACHABLE on that table and pinned by nothing but the property row of itemFenceLiveBody9704.test.ts (a
  // warning only for a body that loses the anchor as written), which would go red if a body ever reached it and warned; making null stay null here is green.
  if (result !== text && nothingOpenPastItems(text) && liveInItemReading(text)) return text;
  return result;
}

/**
 * #9704 — whether {@link topFenceOpenPastItems} reads `text` as the readers do and leaves no fence open at its end: a run of either character put after a
 * blank line is then the open fence the walk names (a fence open in `text` would hold or close it, and a text the walk has no answer for names nothing).
 *
 * #9721: the tilde probe is REDUNDANT, and is kept as the symmetric check. Whatever `text` leaves open, a run of the other character is content to it
 * or closes it (a fence of at most six of the same character closes it, and the walk then names nothing; a longer one, or one of the other character,
 * holds the probe and is named in its place), so neither probe names itself unless nothing is open. Pinned in itemFenceLiveBody9704.test.ts (the two
 * probes agree on 30,000 generated bodies); no row can be red without it.
 */
function nothingOpenPastItems(text: string): boolean {
  return topFenceOpenPastItems(`${text}\n\n${'`'.repeat(6)}`, true) === '`'.repeat(6) && topFenceOpenPastItems(`${text}\n\n${'~'.repeat(6)}`, true) === '~'.repeat(6);
}

/** Whether the walk, with an item's continuation-line fence placed in the item (#7593's reading), finds the next anchor live after `text` in both models. */
function liveInItemReading(text: string, endOnCut = false): boolean {
  // The flags' previous values come back (BLIND at a62bf08d, P2; #9534 BLIND at c8d037d6, P2): no caller sets them today, and a nested reading would not clear the outer one's.
  const previous = itemContinuationFences;
  const previousCut = itemEndsOnCut;
  itemContinuationFences = true;
  itemEndsOnCut = endOnCut;
  try {
    return !fenceHides(text, 'commonmark') && !fenceHides(text, 'marked');
  } finally {
    itemContinuationFences = previous;
    itemEndsOnCut = previousCut;
  }
}

/**
 * #9514 (cor:spc:030:02 (b)) — a fence opened in a list item that a column-0 run then ends: the run ends the item, and the item's fence with
 * it, and opens a top-level fence that nothing closes (`- i` / `  ```` / ```` ``` ````; `1. i` / `   ```` / `~~~`). The plain walk reads the
 * item's fence at the top level, so it pairs the two runs: it finds the anchor live and adds nothing, or it closes the item's fence, which
 * every reader has already ended. {@link topFenceOpenPastItems} reads such a body as the readers do and names the run that is certainly open.
 *
 * `closed` is what the rest of the pass chose (the text itself, a closed text, or null). It stands where the item's reading already finds the
 * anchor live after it, so a body the pass keeps today keeps its output. Otherwise that run is appended, and taken only where the item's
 * reading then finds the anchor live in both models; {@link closedPastItems} leaves the result as it is on a second pass. Null keeps `closed`.
 * Cost: one line walk, and at most four scans (two for `closed`, two for the closed text), only where a run is named.
 */
function closePastItemFence(text: string, closed: string | null): string | null {
  const run = topFenceOpenPastItems(text, true);
  if (run === null) return null;
  // #9534: a closer that is a bare run which does not close the named run (another character, or shorter) closes nothing the readers hold open, whatever
  // the walk thinks of it: the named run replaces it, where the item's reading finds the anchor live after that.
  const added = closed !== null && closed.startsWith(text) ? closed.slice(text.length).replace(/^\r?\n/, '') : '';
  const closesNothing = /^(?:`{3,}|~{3,})$/.test(added) && !(added[0] === run[0] && added.length >= run.length);
  if (closed !== null && !closesNothing && liveInItemReading(closed)) return null;
  const t = `${text}${text.endsWith('\n') ? '' : '\n'}${run}`;
  if (liveInItemReading(t)) return t;
  // #9534: the pass's closer closes nothing, and the walk would not take the run either: it reads an item's fence that a less indented line cut as still the item's. Read it as ended.
  return closesNothing && liveInItemReading(t, true) ? t : null;
}

/** {@link tryCloseFenceAtEnd}: a line that is a link label and a colon with nothing after them (marked reads its destination on the next line). */
const DANGLING_LINK_LABEL = /^ {0,3}\[(?!\s*\])(?:\\[^]|[^[\]\\])+\]:[ \t]*\r?$/;

/** A line that opens an HTML block of type 1 to 6 (CommonMark 0.31; marked's `html` rule starts at the same lines). */
const HTML_BLOCK_START_LINE = new RegExp(`^ {0,3}(?:<(?:script|pre|style|textarea)(?:[\\s>]|$)|<!|<\\?|<\\/?(?:${BLOCK6})(?:[\\s/>]|$))`, 'i');
/** A line, indent and trailing blanks cut, that is one complete open or close tag alone: an HTML block of type 7. */
const HTML_ONE_TAG_LINE = { test: (line: string): boolean => CM_OPEN_TAG.test(line) || CM_CLOSE_TAG.test(line) };
/** #9789 — a tag the pass may itself escape (its element holds raw text): once escaped, the line is no HTML and the reasoning below fails. */
const RAW_TEXT_TAG = /^<\/?(?:script|pre|style|textarea|title|xmp|iframe|noembed|noframes|noscript|template|plaintext)(?![a-z0-9-])/i;
/** #9789 — a line that is only paragraph text: a letter, or one or two backticks, at its start, and no pipe, bracket or `<`. */
const PARAGRAPH_ONLY_LINE = /^ {0,3}(?:`{1,2}(?!`)|[A-Za-z])[^|[<]*\r?$/;
/**
 * #9789 — whether the text from the line at `at` is HTML for every reader up to its end, given that no blank line follows: that line, or the
 * first after plain text lines, is a tag in column 0 whose whole name is in lower case that starts a block of type 6 (after text) or of type 6 or 7 (at once).
 * An indented or upper-case tag is not counted: after paragraph text marked starts no HTML there, and the next fence opens. Nor is a
 * line with a tab: marked's rule for a tag on a line of its own takes spaces only.
 */
function htmlRunsFrom(text: string, at: number): boolean {
  for (let s = at, first = true; s < text.length; first = false) {
    const e = text.indexOf('\n', s);
    const line = text.slice(s, e === -1 ? text.length : e);
    const rest = line.replace(/\r$/, '').replace(/[ \t]+$/, '');
    if (/^<\/?[a-z][a-z0-9-]*(?![A-Za-z0-9-])/.test(rest) && !rest.includes('\t') && (HTML_BLOCK_START_LINE.test(rest) || (first && HTML_ONE_TAG_LINE.test(rest))) &&
      !RAW_TEXT_TAG.test(rest)) return true;
    if (e === -1 || !PARAGRAPH_ONLY_LINE.test(line)) return false;
    s = e + 1;
  }
  return false;
}
/**
 * {@link tryCloseFenceAtEnd}: whether a line of the text's last block (back to a blank line) opens an HTML block, so the block may hold a label
 * at its end. A bare `<` or a tag with text after it (`<y></y>`) opens none (E001's LOCAL delta at a99c4fdc, F2). Read from the end.
 */
function lastBlockMayHoldHtml(text: string): boolean {
  for (let end = text.length; ;) {
    const start = text.lastIndexOf('\n', end - 1) + 1;
    const line = text.slice(start, end);
    if (/^[ \t]*\r?$/.test(line)) return false;
    if (HTML_BLOCK_START_LINE.test(line.replace(/\r$/, '')) || HTML_ONE_TAG_LINE.test(trimEndCrAndBlanks(line.replace(/^ {0,3}/, '')))) return true;
    if (start === 0) return false;
    end = start - 1;
  }
}

/** Fixed text: no body, no length. */
function warnNoCloser(): void {
  console.warn('spec_document_fence_close_failed: no closing lines leave the next anchor live; the body is shown as authored');
}

/** #9524 — a line that ends the list item above it in CommonMark: a quote, an ATX heading, a thematic break, or the start of a type 6 HTML block. */
const ITEM_ENDING_LINE = new RegExp(`^ {0,3}(?:>|#{1,6}(?:[ \\t]|$)|<\\/?(?:${BLOCK6})(?:[\\s/>]|$))`, 'i');

/** #9524: how many lines above a fence line {@link fenceStandsOutsideItem} reads; past it the fence is not judged outside an item, so the body stays as it is (the walk stays linear in the body). */
const ITEM_SCAN_LINES = 200;

/**
 * #9602 — whether the empty list item whose marker line is `j` (nothing after the marker, content column `content`) is over before line `k`: the line
 * under the marker is not blank and stands left of the content column. An item that starts with a blank line takes at most one (CommonMark 5.2), and
 * with no paragraph in it there is nothing a lazy continuation line could continue, so that line ends the item: what follows is no part of it.
 */
function emptyItemOverBefore(lines: string[], j: number, k: number, content: number): boolean {
  if (k <= j + 1) return false;
  const next = lines[j + 1]!;
  // A lone tag there starts a type 7 HTML block, since no paragraph is left for it to interrupt: the block holds the lines to its blank line, a fence line among them.
  if (isType7Line(next.replace(/^ {1,3}/, ''))) return false;
  return next.trim() !== '' && columnAfter(/^[ \t]*/.exec(next)![0]) < content;
}

/**
 * #9602 — whether the empty marker line `j` begins no item: it follows paragraph text, which an empty item cannot interrupt (CommonMark 5.2), so the
 * line is that paragraph's text. Asked only of a run of plain text lines (the {@link PLAIN_TEXT_LINE} shape) that a blank line or the body's start bounds:
 * under a marker line with text the same line is a sibling item, a lone dash is a setext underline, and under any other line the answer is not modelled here.
 */
function markerBeginsNoItem(lines: string[], j: number): boolean {
  if (/^ {0,3}-/.test(lines[j]!)) return false; // a lone dash under a paragraph is a setext underline: the line is no paragraph text, and what follows is another question
  for (let m = j - 1; m >= 0; m -= 1) {
    if (lines[m]!.trim() === '') return m < j - 1;
    if (!PLAIN_TEXT_LINE.test(lines[m]!) || j - m > ITEM_SCAN_LINES) return false;
  }
  return j > 0;
}

/**
 * #9601 / #9602 — whether the marker line `j` (indented one to three columns) stands inside an item or a quote above it: a quote line in its run, or a marker line
 * above whose content column the marker's indent reaches. An item indented under no such line is a top-level item, as the one at column 0 is (the same list, with
 * a fence two or three columns in that the item's own content column falls past).
 */
function markerEnclosedAbove(lines: string[], j: number): boolean {
  const indent = columnAfter(/^[ \t]*/.exec(lines[j]!)![0]);
  for (let m = j - 1; m >= Math.max(0, j - ITEM_SCAN_LINES); m -= 1) {
    const l = lines[m]!;
    if (/^ {0,3}>/.test(l)) return true;
    const above = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]*)(.*)$/.exec(l);
    if (above && LIST_MARKER_LINE.test(l)) {
      const end = above[1]!.length + above[2]!.length;
      const padding = columnAfter(above[3]!, end) - end;
      if (indent >= end + (above[4]!.trim() !== '' && padding >= 1 && padding <= 4 ? padding : 1)) return true;
    }
  }
  return false;
}

/**
 * #9524 — whether the fence line at `k` (indented two or three columns) stands outside the list item above it: the nearest marker line above it
 * (no other marker between them) belongs to an item that a line between them ended ({@link ITEM_ENDING_LINE}, a break), or whose content
 * column the fence's indent falls short of. No marker above it: the fence is no item's.
 */
function fenceStandsOutsideItem(lines: string[], k: number): boolean {
  // An HTML block (types 1 to 6, or a lone tag of type 7 that follows no paragraph text) that a line of this run starts runs to a blank line, or to its
  // end marker: a fence line in it is its text, whatever marker lines stand between.
  for (let j = k - 1; j >= Math.max(0, k - ITEM_SCAN_LINES) && lines[j]!.trim() !== ''; j -= 1) {
    itemLinesScanned += 1;
    const l = lines[j]!;
    // #9891: a comment that its own line closes (`<!-- c -->`) opens no block that runs on: a fence line below it is no text of it.
    if (HTML_BLOCK_START_LINE.test(l) && !/^ {0,3}<!--.*-->/.test(l)) return false;
    // #9900: SOLID alone decides here: SPACED is a subset of SOLID (pinned in breakLineSubset9900.test.ts), and `---`, `___` never reach this test.
    // A lone type-7 tag right after a thematic break starts an HTML block (a rule is no paragraph text for it to interrupt): #7716, pinned in fenceAfterListColumn0_9523.test.ts.
    if (isType7Line(l.replace(/^ {1,3}/, '')) && !(j > 0 && (PLAIN_TEXT_LINE.test(lines[j - 1]!) || LIST_MARKER_LINE.test(lines[j - 1]!)) && !SOLID_BREAK_LINE.test(lines[j - 1]!))) return false;
  }
  // #9523: a fence at column 0 or 1 is no item's (an item's content starts at column 2 or later): it stands outside when a list item stands above it.
  if (/^ {0,1}\S/.test(lines[k]!)) {
    // No stop at a blank line: a blank line does not end the list above, and stopping there loses the anchor (#9843).
    for (let j = k - 1; j >= Math.max(0, k - ITEM_SCAN_LINES); j -= 1) if (LIST_MARKER_LINE.test(lines[j]!)) return true;
    return false;
  }
  let endIndent = Infinity; // the least indent of a line above that ends an item: it ends the item only where it stands left of its content
  for (let j = k - 1; j >= Math.max(0, k - ITEM_SCAN_LINES); j -= 1) {
    itemLinesScanned += 1;
    const l = lines[j]!;
    if (SOLID_BREAK_LINE.test(l) || SPACED_BREAK_LINE.test(l)) { endIndent = Math.min(endIndent, columnAfter(/^[ \t]*/.exec(l)![0])); continue; }
    const marker = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]*)(.*)$/.exec(l);
    if (marker && LIST_MARKER_LINE.test(l)) {
      if (marker[1]!.length > 0 && (markerEnclosedAbove(lines, j) || lines.slice(j + 1, k).some((x) => /^ {0,3}</.test(x)))) return false; // #9601: an indented marker under no item is a top-level item's; a `<` line below it is a question the walk's HTML model answers, so that stays as it was; a nested item: an enclosing item may still hold the fence
      const markerEnd = marker[1]!.length + marker[2]!.length;
      const padding = columnAfter(marker[3]!, markerEnd) - markerEnd;
      const content = markerEnd + (marker[4]!.trim() !== '' && padding >= 1 && padding <= 4 ? padding : 1);
      // #9602: an empty item that a line under its marker has ended, or an empty marker that follows paragraph text and so begins no item.
      if (marker[4]!.trim() === '' && (emptyItemOverBefore(lines, j, k, content) || markerBeginsNoItem(lines, j))) return true;
      return endIndent < content || columnAfter(/^[ \t]*/.exec(lines[k]!)![0]) < content;
    }
    // #9891: a comment its own line closes interrupts the item's paragraph like a tag line does.
    if (ITEM_ENDING_LINE.test(l) || /^ {0,3}<!--.*-->/.test(l)) endIndent = Math.min(endIndent, columnAfter(/^[ \t]*/.exec(l)![0]));
  }
  return false;
}

/**
 * #9524 — whether the fence line at `k` is a line of the list item whose marker line is the nearest one above it (no line between them that ends an item or starts an HTML block), indented to that item's content column, with `to` the first line after the item.
 */
function fenceHeldByItemBelowMarker(lines: string[], k: number, to: number): boolean | null {
  let j = k - 1;
  while (j >= 0 && !LIST_MARKER_LINE.test(lines[j]!)) j -= 1;
  if (j < 0) return false;
  const marker = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]*)(.*)$/.exec(lines[j]!);
  if (marker === null) return null; // #9922: a line the list-marker test takes for an item line but the marker regex cannot split (a bare CR ends the `.`): no answer
  const markerEnd = marker[1]!.length + marker[2]!.length;
  const padding = columnAfter(marker[3]!, markerEnd) - markerEnd;
  const content = markerEnd + (marker[4]!.trim() !== '' && padding >= 1 && padding <= 4 ? padding : 1);
  // #9800: a quote, heading or tag line indented to the item's content column is a line of the item, not a line that ends it (the fence below it is still the item's);
  // only such a line left of that column is item-ending. The other breaks end the item at any indent, as before.
  for (let m = j + 1; m < k; m += 1) {
    const l = lines[m]!;
    if ((ITEM_ENDING_LINE.test(l) && columnAfter(/^[ \t]*/.exec(l)![0]) < content) || SOLID_BREAK_LINE.test(l) || SPACED_BREAK_LINE.test(l) || HTML_BLOCK_START_LINE.test(l)) return false;
  }
  // The opener's own marker line is this one: no marker line stands between the fence and the opener.
  for (let m = k + 1; m < to; m += 1) if (LIST_MARKER_LINE.test(lines[m]!)) return false;
  return (marker[1]!.length === 0 || !markerEnclosedAbove(lines, j)) && columnAfter(/^[ \t]*/.exec(lines[k]!)![0]) >= content && k < to;
}

/**
 * #9601 / #9602 — whether the fence line `e` is a line of the top-level item whose marker line is the nearest one above it (indented to its content column) and that item
 * ended before line `to`: a plain text line between them stands left of that content column. The item's fence ended with it, closed or not, so it is no opener of the run
 * at `to`, which stands outside the item.
 */
function itemFenceEndedBefore(lines: string[], e: number, to: number): boolean | null {
  let j = e - 1;
  while (j >= 0 && !LIST_MARKER_LINE.test(lines[j]!)) j -= 1;
  if (j < 0 || (/^ /.test(lines[j]!) && markerEnclosedAbove(lines, j))) return false;
  const marker = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]*)(.*)$/.exec(lines[j]!);
  if (marker === null) return null; // #9922: as in fenceHeldByItemBelowMarker
  const markerEnd = marker[1]!.length + marker[2]!.length;
  const padding = columnAfter(marker[3]!, markerEnd) - markerEnd;
  const content = markerEnd + (marker[4]!.trim() !== '' && padding >= 1 && padding <= 4 ? padding : 1);
  if (columnAfter(/^[ \t]*/.exec(lines[e]!)![0]) < content) return false;
  for (let m = e + 1; m < to; m += 1) if (PLAIN_TEXT_LINE.test(lines[m]!) && columnAfter(/^[ \t]*/.exec(lines[m]!)![0]) < content) return true; // plain text only: a marker or heading line there is a question #9524's pins hold as it is
  return false;
}

/** #9602 — whether line `e` is a fence line that stands right under an empty top-level marker line and left of its content column, so that it ends the empty item. */
function fenceEndsEmptyItem(lines: string[], e: number): boolean {
  const marker = e > 0 ? /^([-*+]|\d{1,9}[.)])[ \t]*$/.exec(lines[e - 1]!) : null;
  return marker !== null && /^ {0,3}(?:`{3,}|~{3,})/.test(lines[e]!) && columnAfter(/^[ \t]*/.exec(lines[e]!)![0]) < marker[1]!.length + 1;
}

/** #9524: the answer of {@link closeFenceAfterEndedItem} in `settledOnly` mode for a text that needs no closer. */
const SETTLED = '\u0000settled';
/**
 * #9922: the answer of {@link closeFenceAfterEndedItem} where it cannot tell whether a fence stands in an item, because the line it took for the item's marker line cannot be split
 * by the marker regex (a bare CR ends the `.`). No closer is one the walk can stand behind then: the caller treats it as "no closing lines work", so the body stays as it is and the lint reports it.
 */
const UNANSWERED = '\u0000unanswered';

// TEST-ONLY EXPORTS (#9686): the five below (`itemLinesScannedForTests` over its counter `itemLinesScanned`, `itemContinuationFencesForTests`,
// `closeFenceAfterEndedItemForTests` and `SETTLED_FOR_TESTS`) exist for the tests and nothing else: no caller of the pass reads them. Keep them as
// they are; whether the counter should move into a wrapper module or be injected is a separate decision (#9686).
/** #9634: how many lines {@link fenceStandsOutsideItem} has read in all (a counter for the linearity test, which counts lines instead of reading a clock). */
let itemLinesScanned = 0;
export const itemLinesScannedForTests = (): number => itemLinesScanned;

/** #9634: test access to the item-fence flag and to the `settledOnly` branch, which no caller of the pass reaches with the flag set. */
export const itemContinuationFencesForTests = {
  get: (): boolean => itemContinuationFences,
  set: (value: boolean): void => { itemContinuationFences = value; },
};
export const closeFenceAfterEndedItemForTests = (text: string, settledOnly: boolean): string => closeFenceAfterEndedItem(text, fenceHides, settledOnly);
export const SETTLED_FOR_TESTS = SETTLED;

/**
 * #9891 (cor:spc:030:02 (b), Victor's FIT): a fence-looking line of four columns or more that stands below a line that ended the list item above it is no fence: with no item open at
 * that line it is indented code (after a heading, a break, a blank line or a quote with no paragraph) or a lazy line of a quote's paragraph, so it is not "the one fence above" the opener
 * that {@link closeFenceAfterEndedItem} asks an item to hold. Two limits: the four columns count only where no item is open at the line (a new marker line between, or an outer item the nearest
 * marker is enclosed by, leaves the line as it was), and nothing is taken while an HTML block is open at the line ({@link htmlBlockOpenAt}: its lines are raw HTML, code to no reader).
 */
/** Exported for the limit rows of fenceLeftOfColumn9891.test.ts: the closer that the pass would append is refused downstream too, so only the helper's own answer is red without a limit. */
export function deepLineAfterEndedItem(lines: string[], k: number): boolean {
  const line = lines[k]!;
  if (!/^[ \t]*(?:`{3,}|~{3,})/.test(line) || columnAfter(/^[ \t]*/.exec(line)![0]) < 4) return false;
  let j = k - 1;
  while (j >= Math.max(0, k - ITEM_SCAN_LINES) && !LIST_MARKER_LINE.test(lines[j]!)) j -= 1;
  if (j < 0 || !LIST_MARKER_LINE.test(lines[j]!)) return false;
  const marker = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]*)(.*)$/.exec(lines[j]!)!;
  if (marker[1]!.length > 0 && markerEnclosedAbove(lines, j)) return false;
  const markerEnd = marker[1]!.length + marker[2]!.length;
  const padding = columnAfter(marker[3]!, markerEnd) - markerEnd;
  const content = markerEnd + (marker[4]!.trim() !== '' && padding >= 1 && padding <= 4 ? padding : 1);
  let ended = false;
  for (let m = j + 1; m < k; m += 1) {
    const l = lines[m]!;
    if (SOLID_BREAK_LINE.test(l) || SPACED_BREAK_LINE.test(l)) { ended = true; break; }
    if ((ITEM_ENDING_LINE.test(l) || HTML_BLOCK_START_LINE.test(l)) && columnAfter(/^[ \t]*/.exec(l)![0]) < content) { ended = true; break; }
  }
  return ended && !htmlBlockOpenAt(lines, j + 1, k);
}

/** #9891 — whether an HTML block that a line in `from..to - 1` starts (types 1 to 6, as {@link HTML_BLOCK_START_LINE}) is still open after the line before `to`: a comment, an instruction, a declaration and the raw-text tags run to their end marker, the others to a blank line. */
function htmlBlockOpenAt(lines: string[], from: number, to: number): boolean {
  let end: RegExp | 'blank' | null = null;
  for (let m = from; m < to; m += 1) {
    const l = lines[m]!;
    if (end !== null) {
      if (end === 'blank' ? l.trim() === '' : end.test(l)) end = null;
      continue;
    }
    if (!HTML_BLOCK_START_LINE.test(l)) continue;
    const t = l.trim();
    const e: RegExp | 'blank' = /^<!--/.test(t) ? /-->/ : /^<\?/.test(t) ? /\?>/ : /^<!\[CDATA\[/.test(t) ? /\]\]>/ : /^<![A-Za-z]/.test(t) ? />/ : /^<(?:script|pre|style|textarea)(?:[\s>]|$)/i.test(t) ? /<\/(?:script|pre|style|textarea)>/i : 'blank';
    const startAt = t.indexOf('<') + 1;
    end = e !== 'blank' && e.test(t.slice(startAt + (e.source === '-->' ? 3 : 0))) ? null : e;
  }
  return end !== null;
}

/**
 * #9524 (cor:spc:030:02 (b)) — a fence indented two or three columns that stands at the top level because a list item ended above it (a quote line,
 * a type 6 HTML block, a heading or a rule, or a line under the item's content column) is no fence of that item, though {@link lastFenceInContainer}
 * answers "in a container" for it (an indented fence under an earlier marker line) and {@link topFenceOpenPastItems} does not model the line that ended
 * the item. Asked only where the body would be left as it is (a null from that walk), so no body that gets a closer today gets another one.
 * The first such fence line is the opener; from there the tail may hold only fence runs, blank lines and plain text (every other line leaves the
 * body as it is), and the closer is a bare run of the fence that is open at the end. It is taken only where both walks then find the next anchor
 * live, with an item's continuation-line fences placed in the item ({@link itemContinuationFences}, #7593).
 */
function closeFenceAfterEndedItem(text: string, hidden: (t: string, model: ReaderModel) => boolean, settledOnly = false): string {
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  let first = lines.findIndex((l, k) => /^ {0,3}(?:`{3,}|~{3,})/.test(l) && fenceStandsOutsideItem(lines, k));
  if (first === -1) return text;
  // What stands above the opener may be one thing: a fence line the item held on a continuation line (indented to its content column), opened and
  // never closed. Any other fence line above it (a closed fence, a fence outside the item, several) makes the pairing of the runs below a question
  // this walk does not answer: the body stays as it is.
  let above = lines.slice(0, first).map((l, k) => (FENCE_LINE_HEAD.test(l) ? k : -1)).filter((k) => k !== -1);
  // #9602: the one fence above is the opener itself where the line right under an empty marker line, left of its content column, is that fence: the item
  // is over, the fence stands at the top level, and the run indented two or three columns below it is its code.
  // #9891: a fence-looking line of four columns or more under an ended item is indented code, not a fence opened above the run.
  above = above.filter((k) => !deepLineAfterEndedItem(lines, k));
  if (above.length === 1 && fenceEndsEmptyItem(lines, above[0]!)) { first = above[0]!; above = []; }
  else if (above.length === 1) {
    const ended = itemFenceEndedBefore(lines, above[0]!, first);
    if (ended === null) return UNANSWERED;
    if (ended) above = [];
  }
  if (above.length > 1) return text;
  if (above.length === 1) {
    const held = fenceHeldByItemBelowMarker(lines, above[0]!, first);
    if (held === null) return UNANSWERED;
    if (!held) return text;
  }
  let open: { ch: string; len: number } | null = null;
  for (let k = first; k < lines.length; k += 1) {
    const l = lines[k]!;
    if (open !== null) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(l);
      if (close && close[1]![0] === open.ch && close[1]!.length >= open.len) open = null;
      continue;
    }
    if (l.trim() === '' || PLAIN_TEXT_LINE.test(l)) continue;
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
    if (!fence || (fence[1]![0] === '`' && fence[2]!.includes('`'))) return text;
    open = { ch: fence[1]![0]!, len: fence[1]!.length };
  }
  if (settledOnly) {
    // The text's fences are all closed: it is this pass's own output (or a body that ends with its closer). A second pass leaves it as it is when
    // the readers keep the next anchor with the item's fences placed as the item holds them.
    if (open !== null) return text;
    // The flag's previous value comes back, as {@link liveInItemReading} does it (#9634): no caller sets it here today, and a nested reading would not clear the outer one's.
    const previous = itemContinuationFences;
    itemContinuationFences = true;
    try {
      return !hidden(text, 'commonmark') && !hidden(text, 'marked') ? SETTLED : text;
    } finally {
      itemContinuationFences = previous;
    }
  }
  if (open === null) return text;
  const t = `${text}${text.endsWith('\n') ? '' : '\n'}${open.ch.repeat(open.len)}`;
  // The walk places an item's continuation-line fence at the top level unless told otherwise ({@link itemContinuationFences}, #7593): the item
  // that ended above the fence may have held a fence of its own on a continuation line, so the closer is judged with those placed in the item.
  // The flag's previous value comes back, as in the `settledOnly` branch above (#9686): no caller sets it here today, and a nested reading would not clear the outer one's.
  const previousFlag = itemContinuationFences;
  itemContinuationFences = true;
  try {
    if (!hidden(t, 'commonmark') && !hidden(t, 'marked')) return t;
    // #9804 and #10031 (cor:spc:030:02 (b), Victor's ruling: all three readers keep the anchor): where the one closer fails, the readers part on the run that closes the
    // fence in the tail: CommonMark and markdown-it close it on a run a tab follows and marked does not; marked closes it on a run the other fence character follows (`~~~` then a
    // backtick) and the other two do not. The appended run then opens a fence in one reader instead of closing one. Two lines hold all three: the run with a letter after it (no closer in
    // CommonMark and markdown-it, which take it as text of a fence they hold open; an opener in marked, which holds none), then the run (the closer of whichever fence is open in each).
    // Only for a body that loses the anchor as written, so a body that keeps it stays byte for byte, and only appended, so a second run finds every fence closed (the `settledOnly` walk above).
    if (!hidden(text, 'commonmark') && !hidden(text, 'marked')) return text;
    const run = open.ch.repeat(open.len);
    const two = `${text}${text.endsWith('\n') ? '' : '\n'}${run}x\n${run}`;
    return !hidden(two, 'commonmark') && !hidden(two, 'marked') ? two : text;
  } finally {
    itemContinuationFences = previousFlag;
  }
}

/** The run of backticks or tildes of three or more that starts at `at` in `line`, read by a loop (a regex over a long run backtracks, #205). */
function fenceRunAt(line: string, at: number): { ch: string; len: number; rest: string } | null {
  const ch = line[at];
  if (ch !== '`' && ch !== '~') return null;
  let end = at;
  while (line[end] === ch) end += 1;
  return end - at >= 3 ? { ch, len: end - at, rest: line.slice(end) } : null;
}

/**
 * #9766 — an HTML block start no blank line ends (CommonMark types 1 to 5), read at the start of a line already stripped of its indent: the pattern of
 * the line that ends it, and the line that is written to end it. A `<pre` start is left out: the anchor stays an element in it in the three readers.
 */
function htmlBlockNoBlankEnd(lead: string): { end: RegExp; close: string; bogus: boolean } | null {
  if (lead.charCodeAt(0) !== 60) return null; // `<`
  if (lead.startsWith('<!--')) return { end: /-->/, close: '-->', bogus: false };
  if (lead.startsWith('<?')) return { end: /\?>/, close: '?>', bogus: true };
  if (lead.startsWith('<![CDATA[')) return { end: /\]\]>/, close: ']]>', bogus: true };
  if (/^<![A-Za-z]/.test(lead)) return { end: />/, close: '>', bogus: false };
  const raw = /^<(script|style|textarea)(?=[ \t>]|$)/i.exec(lead);
  if (raw === null) return null;
  // The readers end the block at any of four closing tags, a browser leaves the text of its element only at its own: the walk ends it at its own.
  const name = raw[1]!.toLowerCase();
  return { end: new RegExp(`</${name}>`, 'i'), close: `</${name}>`, bogus: false };
}

/**
 * #9658 (cor:spc:030:02 (b)) — a body made only of blank lines, plain text lines, fence lines and bare list marker lines (a marker and nothing
 * after it: `-`, `*`, `+`, `1.`, `2)`), at least one of them a marker, read line by line as CommonMark reads them: a bare marker opens an empty
 * item with content column `marker + 1`, unless it follows a paragraph (an empty item cannot interrupt one, and a lone dash there is a setext
 * underline, which this walk refuses); a line indented less than that column ends the item, and its fence with it, unless it continues a
 * paragraph of the item; a fence line stands in the item or outside it by its indent. Answers the fence left open at the end of the body, `null`
 * for no marker, `'closed'` for none open, and `{ html }` (the line that ends it) for an HTML block of CommonMark types 1 to 5 left open (#9766), and `'bail'` for any other line (an HTML line of the other types, an item with text, a tab, an indented code line): that is the
 * bound of this walk, and what it leaves is reported on the issue.
 */
function bareMarkerWalk(text: string): { ch: string; len: number; inItem: boolean } | { html: string } | null | 'closed' | 'bail' {
  let item: { c: number } | null = null; // the open empty item's content column
  let fence: { ch: string; len: number; inItem: boolean; c: number } | null = null;
  let para: 'none' | 'text' | 'item' | 'quote' = 'none'; // what stands directly above: nothing, a top-level paragraph line, a line of the item's paragraph
  let sawMarker = false;
  let fresh = false; // the open item is empty so far: a blank line ends it
  let html: { end: RegExp; close: string; bogus: boolean } | null = null; // an HTML block that no blank line ends, and the line that ends it
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (html !== null) { // every line, a blank one too, is inside it until one holds its end
      if (html.end.test(line)) { html = null; para = 'none'; }
      else if (html.bogus && line.includes('>')) return 'bail'; // a browser ends a `<?` or CDATA comment at the first `>`, not at its own end
      continue;
    }
    if (line.trim() === '') {
      if (fence === null) { para = 'none'; if (fresh) { item = null; fresh = false; } }
      continue;
    }
    if (/^ *\t/.test(line)) return 'bail';
    const indent = /^ */.exec(line)![0].length;
    if (fence !== null) {
      if (fence.inItem && indent < fence.c) { fence = null; item = null; } // the item ends, and its fence with it: the line is read again below
      else {
        const rel = fence.inItem ? indent - fence.c : indent;
        const close = rel <= 3 ? fenceRunAt(line, indent) : null;
        if (close && close.ch === fence.ch && close.len >= fence.len && close.rest.trim() === '') { fence = null; para = 'none'; }
        continue;
      }
    }
    const marker = /^( {0,3})([-*+]|\d{1,9}[.)])[ \t]*$/.exec(line);
    if (marker) {
      sawMarker = true;
      if (para === 'quote') return 'bail'; // the readers differ on a marker under a quote's paragraph
      if (para === 'text') {
        if (marker[2] === '-') return 'bail'; // a setext underline
        continue; // an empty item cannot interrupt a paragraph: the line is its text
      }
      if (item !== null && marker[1]!.length >= item.c) return 'bail'; // a marker inside the open item: an item in an item
      item = { c: marker[1]!.length + marker[2]!.length + 1 };
      fresh = true;
      para = 'none';
      continue;
    }
    fresh = false;
    const lead = line.trimStart();
    if ((lead.startsWith('>') || /^#{1,6}(?:[ \t]|$)/.test(lead)) && indent <= 3) { // a quote or a heading line at the top level: it ends an item
      if (item !== null && indent >= item.c) return 'bail';
      item = null;
      para = lead.startsWith('>') ? 'quote' : 'none';
      continue;
    }
    const block = indent <= 3 ? htmlBlockNoBlankEnd(lead) : null;
    if (block !== null) { // it ends an item and interrupts a paragraph
      if (item !== null && indent >= item.c) return 'bail';
      item = null;
      para = 'none';
      if (!block.end.test(line)) {
        if (block.bogus && line.includes('>')) return 'bail';
        html = block;
      }
      continue;
    }
    if (para === 'quote' && PLAIN_TEXT_LINE.test(line.trim())) continue; // a lazy line of the quote's paragraph
    if (PLAIN_TEXT_LINE.test(line.trim()) && indent <= 3 + (item === null ? 0 : item.c)) {
      if (item !== null && indent >= item.c) para = 'item';
      else if (item !== null && para === 'item') continue; // a lazy line of the item's paragraph
      else { item = null; para = 'text'; }
      continue;
    }
    if (indent >= (item === null ? 4 : item.c + 4)) { // indented code, or a lazy line of the paragraph above: no fence, no marker
      if (para !== 'text') para = 'none';
      continue;
    }
    const open = fenceRunAt(line, indent);
    if (!open || (open.ch === '`' && open.rest.includes('`'))) return 'bail';
    let inItem = false;
    if (item !== null && indent >= item.c) {
      if (indent - item.c > 3) return 'bail';
      inItem = true;
    } else if (indent > 3) return 'bail';
    else item = null;
    fence = { ch: open.ch, len: open.len, inItem, c: item?.c ?? 0 };
    para = 'none';
  }
  if (!sawMarker) return null;
  if (html !== null) return { html: html.close };
  return fence === null ? 'closed' : { ch: fence.ch, len: fence.len, inItem: fence.inItem };
}

/**
 * #9658 — the closer for a body {@link bareMarkerWalk} reads as ending inside a top-level fence (not an item's: the anchor ends that with its
 * item): the run of that fence, taken only where the walk then reads the closed text with nothing open. Asked only where the closing pass left
 * the body as it was (a null or the text itself), so no body that gets a closer today gets another one, and a second pass changes nothing.
 */
function closeFenceAfterBareMarker(text: string): string | null {
  if (!/^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]*\r?$/m.test(text) || !/`{3}|~{3}/.test(text)) return null;
  const open = bareMarkerWalk(text);
  if (open === 'closed') return text; // nothing open: the text as it stands is settled
  if (open === null || open === 'bail' || ('inItem' in open && open.inItem)) return null;
  const t = `${text}${text.endsWith('\n') ? '' : '\n'}${'html' in open ? open.html : open.ch.repeat(open.len)}`;
  return bareMarkerWalk(t) === 'closed' ? t : null;
}

/** #7241 — {@link closeFenceAtEnd} without its warning: the closed text (the text itself where nothing needs closing), or null where no closing lines work. `legacy` is main's pass before #7376 and must stay byte-identical to it. */
export function tryCloseFenceAtEnd(text: string, legacy = false): string | null {
  closeScans = 0;
  if (!/`{3}|~{3}/.test(text)) return text;
  // #9994: the `commonmark` model is two readers'. Where the walk read a dash line under a one-column pipe header as markdown-it's table delimiter row, commonmark.js reads
  // a setext heading there and the two disagree. Only a body that is hidden through that reading and not without it is read with both (`tableMode`: hidden if either reading
  // hides it, so a closer must save both); every other body is read as before, so nothing that was answered without this reading changes.
  const readBoth = (t: string): { withTable: boolean; without: boolean; used: boolean } => {
    tableDelimiterUsed = false;
    tableDelimiterOn = true;
    let withTable: boolean;
    try {
      withTable = fenceHides(t, 'commonmark');
    } finally {
      tableDelimiterOn = false;
    }
    if (!tableDelimiterUsed) return { withTable, without: withTable, used: false };
    return { withTable, without: fenceHides(t, 'commonmark'), used: true };
  };
  const first = readBoth(text);
  const tableMode = first.used && first.withTable && !first.without;
  const hidden = (t: string, model: ReaderModel): boolean => {
    closeScans += 1;
    if (model !== 'commonmark' || !tableMode) return fenceHides(t, model);
    const both = readBoth(t);
    return both.withTable || both.without;
  };
  const hiddenCm = tableMode || first.without;
  const tableUsed = tableMode;
  equalsGateUsed = false;
  const hiddenMk = hidden(text, 'marked');
  if (!hiddenCm && !hiddenMk) return text;
  // #6580: a fence opened at column 0 and never closed holds every later line as code, whatever the lines in it look like.
  // #7241: 'cannot-tell' is handled as 'not-open' (the container walk judges it), as it was when the answer was a boolean.
  const container = outerFenceOpenAtEnd(text, legacy) === 'open' ? false : lastFenceInContainer(text, legacy);
  // A last line that is a link label and a colon alone is a definition whose destination marked takes from the next line, so a closer right
  // under it would be that destination, not a fence line: a blank line keeps them apart (E001's LOCAL delta at b7db1861, F2: `x` / `- \t` /
  // `  ~~~` / `[b]:`). Not in the legacy pass.
  // Not where a line of that last block may open an HTML block (`<y>` above `[b]:`): there the label is the block's text, and a blank line
  // would end the block before the closer (E001's LOCAL delta at f093476c, F2).
  // Only before a closer of two lines or more: a one-line closer is the destination there and changes nothing, while after a blank line it
  // opens a fence in marked wherever the label stands outside the fence (E001's LOCAL delta at a99c4fdc, F3: `- --` / `  ```` / `[b]:`).
  const trimmed = text.replace(/\r?\n$/, '');
  const blankFirst = !legacy && DANGLING_LINK_LABEL.test(trimmed.slice(trimmed.lastIndexOf('\n') + 1)) && !lastBlockMayHoldHtml(trimmed);
  const sep = (closer: string): string => (text.endsWith('\n') ? '' : '\n') + (blankFirst && closer.includes('\n') ? '\n' : '');
  // #9919 (Victor's FIT): a body only marked hides, and only through the refused-paragraph reading of `=` (marked's `lheading` refuses a paragraph that
  // holds a tag-only line, so the `=` after it is no underline, and the `</x>` after that opens no HTML block around the fence): CommonMark and markdown-it
  // read the fence line as the block's text and need nothing, so the plain closer, the fence character three times alone on its own line, is taken,
  // and none of the closers that answer a fence the two readers hold differently.
  if (!hiddenCm && hiddenMk && equalsGateUsed) {
    equalsGateOn = false;
    let hiddenWithoutGate: boolean;
    try {
      hiddenWithoutGate = hidden(text, 'marked');
    } finally {
      equalsGateOn = true;
    }
    if (!hiddenWithoutGate) {
      let longest = 3;
      for (const m of text.matchAll(/`{3,}|~{3,}/g)) if (m[0].length > longest) longest = m[0].length;
      for (const ch of ['`', '~']) {
        const t = `${text}${sep(ch.repeat(longest))}${ch.repeat(longest)}`;
        if (!hidden(t, 'commonmark') && !hidden(t, 'marked')) return t;
      }
      return null;
    }
  }
  // #9994: a body only CommonMark's walk hides, and only through the table-delimiter reading (markdown-it's: the rows of a one-column table take the tag line, so the
  // fence line after it opens a fence; commonmark.js reads a heading and an HTML block there and marked no table): the reader that does not hold the fence needs nothing,
  // so the plain closer is taken, as for #9919, and none of the closers that answer a fence the readers hold differently.
  if (hiddenCm && !hiddenMk && tableUsed && container === false) {
    let longest = 3;
    for (const m of text.matchAll(/`{3,}|~{3,}/g)) if (m[0].length > longest) longest = m[0].length;
    for (const ch of ['`', '~']) {
      const t = `${text}${sep(ch.repeat(longest))}${ch.repeat(longest)}`;
      if (!hidden(t, 'commonmark') && !hidden(t, 'marked')) return t;
    }
    return null;
  }
  if (container === true) {
    // #7453: asked only here, where the body would be left as it is, so no body that gets a closer today gets another one.
    const run = legacy ? null : topFenceOpenPastItems(text);
    if (run === null) {
      if (legacy) return text;
      const ended = closeFenceAfterEndedItem(text, hidden);
      return ended === UNANSWERED ? null : ended; // #9922: the sentinel never leaves as text
    }
    // Taken only where both walks then find the anchor live: marked can still hold a fence open here, and half a rescue is none.
    const t = `${text}${sep(run)}${run}`;
    if (!hidden(t, 'commonmark') && !hidden(t, 'marked')) return t;
    // #7593: only where that failed, so a body the plain check takes keeps its output; the walk then places an item's continuation-line fence in the item.
    // Taken only when a second pass leaves it as it is: a closer the plain walk still reads as hidden would get another one.
    if (verifyingStable) return null;
    itemContinuationFences = true;
    let live: boolean;
    try {
      live = !hidden(t, 'commonmark') && !hidden(t, 'marked');
    } finally {
      itemContinuationFences = false;
    }
    if (!live) return null;
    verifyingStable = true;
    try {
      return closeOnce(t) === t ? t : null;
    } finally {
      verifyingStable = false;
    }
  }
  let k = 3;
  for (const m of text.matchAll(/`{3,}|~{3,}/g)) if (m[0].length > k) k = m[0].length;
  const bare = (c: string): string => c.repeat(k);
  // #6427: behind a type 7 block marked's item holds the fence; a backtick run then `~` is read there as a closer-with-info, so `x` follows the run.
  const inert = (c: string): string => (c === '`' && container !== 'marked-item' ? `${bare(c)}~` : `${bare(c)}x`);
  // A candidate's closing lines, and (#5852) the lines CommonMark's walk judges in their place when the walk does not model them.
  // #6427: a fence CommonMark reads at the top level behind a type 7 block while marked reads it in a list item: a bare run closes the first
  // and opens a fence in the second (the item ends at the anchor's column), so the CommonMark-only lines are used: they leave marked's parity.
  // #7708: the two readers can hold fences of different characters, one each: CommonMark's tilde fence and marked's backtick fence, where they
  // disagree on a closer (a tab after the run closes for CommonMark, not for marked; a tilde after a backtick run closes for marked, not for
  // CommonMark). Every bare run then closes one and opens a fence in the other, so the two-line closers above leave one reader holding a fence.
  // Three lines bring the two together: a bare run of one character closes that reader's fence (the other reads it as code); the other
  // character's run with `x` after it is code to the reader still inside, and opens a fence of that character in the reader now outside; a
  // bare run of that character closes both. Where both walks hide the probe, behind a type 7 block too (the tab body's walk answers
  // 'marked-item'), and only in the new pass; tried after the lines main tries, so a body those close keeps its output.
  const crossed = hiddenCm && hiddenMk && !legacy
    ? [['`', '~'], ['~', '`']].map(([first, second]) => [bare(first!), `${bare(second!)}x`, bare(second!)])
    : [];
  const liveWithItemFences = (t: string): boolean => {
    itemContinuationFences = true;
    try {
      return !hidden(t, 'commonmark') && !hidden(t, 'marked');
    } finally {
      itemContinuationFences = false;
    }
  };
  const candidates: { closingLines: string[]; commonmarkProbeLines?: string[] }[] = hiddenCm && hiddenMk && container === false
    ? [[bare('`')], [bare('~')], [bare('`'), bare('~')], [bare('~'), bare('`')], ...crossed].map((closingLines) => ({ closingLines }))
    : hiddenCm || (hiddenMk && container === 'marked-item')
      ? [[inert('`'), bare('`')], [inert('~'), bare('~')], ...crossed].map((closingLines) => ({ closingLines }))
      : [
        { closingLines: [`${bare('`')}~\``] },
        // #5852: a tilde fence only marked holds open (CommonMark closed it on the run then a tab) has no line of its own: a tilde run opens a
        // fence in CommonMark whatever follows it. Inside a list item the run closes marked's fence (the marker line is code to marked, and the
        // run is indented two spaces), while in CommonMark it opens a fence in the item. That fence and the item end at the first non-blank line
        // indented less than two spaces, which is the anchor `render.ts` writes at column 0 after a blank line. The blank line before the marker
        // ends a paragraph, which would read the marker as a heading underline. The walk does not place a fence opened on an item's
        // continuation line in the item, so CommonMark is judged on the item's one-line form, `- ~~~`: after a blank line the two are the same
        // item holding the same empty fence (CommonMark 5.2, an item that starts with a blank line; fenceCloser5557.test.ts parses both).
        // Only a tilde fence reaches this candidate: a backtick fence marked holds open is closed by the one above (pinned there too).
        // The lines are seen, as the inert lines above are: marked shows a blank line and `-` at the end of the author's code block, and
        // CommonMark and markdown-it an empty bullet holding an empty code block. A visible stray is the price of a live anchor.
        { closingLines: ['', '-', `  ${bare('~')}`], commonmarkProbeLines: ['', `- ${bare('~')}`] },
      ];
  let itemReadingHides: boolean | undefined;
  for (const { closingLines, commonmarkProbeLines } of candidates.slice(0, MAX_CLOSE_CANDIDATES)) {
    const t = `${text}${sep(closingLines.join('\n'))}${closingLines.join('\n')}`;
    const probe = commonmarkProbeLines ? `${text}${sep(closingLines.join('\n'))}${commonmarkProbeLines.join('\n')}` : t;
    if (!crossed.includes(closingLines)) {
      if (hidden(probe, 'commonmark') || hidden(t, 'marked')) continue;
      // #9830: the empty-item closer is judged by a walk that may read a fence as open where its item's end closed it, so it saves nothing
      // and a second run appends the bare run that does. The document runs the pass once: where a second run would add a bare run, and that
      // run alone is live with the item's fence placed in the item, the run is the closer.
      if (commonmarkProbeLines && !askingSecondRun) {
        askingSecondRun = true;
        let next: string | null;
        try {
          next = closeOnce(t);
        } finally {
          askingSecondRun = false;
        }
        const run = next?.startsWith(t) ? /^\n(`{3,}|~{3,})$/.exec(next.slice(t.length))?.[1] : undefined;
        if (run !== undefined && liveWithItemFences(`${text}${sep(run)}${run}`)) return `${text}${sep(run)}${run}`;
      }
      return t;
    }
    // #7708: a crossed closer adds a line (`~~~x`, ```` ```x ````) that opens a fence in any reader outside one, and the plain walk reads a fence
    // on an item's continuation line at the top level: there it took closers that made a body lose the anchor, or that a body which kept it did
    // not need (old-against-new run, 3 to 9 and 4 to 8 bodies a seed). Crossed closers are judged with the item's fence placed in the item
    // (#7593's reading, closer to the readers): only where that reading hides the anchor in the text too, and finds it live after the lines.
    // Two scans for the text, once, and two a candidate, so the call stays within 2 + 2 * 8 scans.
    itemReadingHides ??= !liveWithItemFences(text);
    if (!itemReadingHides) continue;
    if (liveWithItemFences(t)) return t;
  }
  return null;
}

/**
 * #6204 — marked ends a list at a `#x` line at column 0; CommonMark reads it as a lazy continuation and keeps the item open. A fence opener on
 * the last line, two or three spaces in, under `item`, `#x` and at most one blank line, is then inside the item for CommonMark and at the top
 * level for marked, where it takes in what follows the body. No closer serves both, so the opener is escaped.
 * Only where the closing walk would leave the fence alone ({@link lastFenceInContainer}): a fence no item contains gets a closer instead.
 * Read line by line from the end, so a long line is read once.
 */
function escapeHashInterruptedListFence(text: string): string {
  const lines = text.split('\n');
  // #6580: the lines after the opener are plain prose (no markup a reader could start a block with), so the escaped opener leaves nothing live.
  // #7241: blank lines and a bare run at column 0 may sit among them: the escaped opener makes each reader read the same prose, a blank line
  // is a gap in it, and a bare run opens a fence in every reader (nothing is left open above it), which the closing pass then closes.
  let k = lines.length - 1;
  while (k > 0 && (HASH_FENCE_PROSE.test(lines[k]!) || HASH_FENCE_BLANK.test(lines[k]!) || HASH_FENCE_BARE_RUN.test(lines[k]!))) k -= 1;
  const fence = HASH_FENCE_OPENER.exec(lines[k]!);
  if (!fence) return text;
  // #7241: a blank line or a bare run in the tail is taken only where no earlier fence may still be open above the opener (an item's, which the
  // walk does not model): the opener is then its code, which must stay as written. A fence closed above does not count.
  // #7241: the wider tail is taken only where main's closing pass is known to leave the anchor lost: a bare run of the opener's own length (a
  // run of another length may fail to pair, and the body is then kept by every reader or fixed by the closing pass, which must not be rewritten),
  // and no line above that could start an HTML block (the opener would be markup of it, not a fence).
  if (lines.slice(k + 1).some((l) => HASH_FENCE_BLANK.test(l) || HASH_FENCE_BARE_RUN.test(l))) {
    if (fenceMayBeOpenAt(lines, FENCE_LINE_HEAD, k, true)) return text;
    const length = fence[2]!.length;
    if (lines.slice(k + 1).some((l) => HASH_FENCE_BARE_RUN.test(l) && /^(?:`+|~+)/.exec(l)![0].length !== length)) return text;
    if (lines.slice(0, k).some((l) => /^ {0,3}</.test(l))) return text;
  }
  let i = k - 1;
  if (i >= 0 && /^[ \t]*\r?$/.test(lines[i]!)) i -= 1;
  // #6580: one or more hash lines, each no heading.
  let hashes = 0;
  while (i >= 0 && /^ ?#[^ \t\r]/.test(lines[i]!) && !isAtxHeading(lines[i]!)) { i -= 1; hashes += 1; }
  if (hashes === 0) return text;
  // #6580: the item's own continuation lines (lazy or indented) sit between its marker line and the hash line.
  while (i >= 0 && !HASH_FENCE_ITEM.test(lines[i]!)) {
    if (!HASH_FENCE_CONTINUATION.test(lines[i]!)) return text;
    i -= 1;
  }
  if (i < 0) return text;
  // k >= 1 here: a hash line and an item line sit above the opener, so the opener is never line 0.
  const start = lines.slice(0, k).join('\n').length + 1;
  const at = start + fence[1]!.length;
  const above = text.slice(0, start - 1);
  // A fence already open above makes this line code, which must stay as written.
  if (fenceHides(above, 'commonmark') || fenceHides(above, 'marked')) return text;
  // #7716: a spaced break counts as an item here, as before: the escape already keeps the anchor of such a body, which must not change.
  // #7241: the opener is judged on the text up to its own line, as the last fence line there (a bare run after it is no part of its container).
  if (fenceRunBeforeMayClose(text, at, start, new Lookups(text)) || !lastFenceInContainer(lines.slice(0, k + 1).join('\n'), false, false)) return text;
  const run = fence[2]!;
  return `${text.slice(0, at)}${(ESCAPES[run[0]!]!).repeat(run.length)}${text.slice(at + run.length)}`;
}

/**
 * hadron-internal#205 — a line indented four columns or more (a tab is to the next tab stop, so any leading tab), and what follows the indent. What
 * `/^(?: {4,}| {0,3}\t)[ \t]*(.*)$/` gave, with the same groups: four spaces and then any blanks are the spaces of `{4,}` and the blanks after them, so
 * the run is read by one `[ \t]*`, and `(.*)` starts at a character that is no blank (the blanks are all before it), so a carriage return that fails the
 * match does not split the run between the two in every way (the old shape took time cubic in the run).
 */
const INDENTED_LINE = /^(?: {4}| {0,3}\t)[ \t]*((?:[^ \t\r\n\u2028\u2029].*)?)$/;
/**
 * hadron-internal#205 — a list marker, the blanks after it and the rest of the line: what `/^([-*+]|(\d{1,9})[.)])([ \t]+)(.*)$/` gave, with the same
 * groups. The rest starts at a character that is no blank, as the old pattern's did (its `[ \t]+` took every blank), so a carriage return that fails
 * the match does not hand the run to `.*` one blank at a time.
 */
const LIST_MARKER_REST = /^([-*+]|(\d{1,9})[.)])([ \t]+)((?:[^ \t\r\n\u2028\u2029].*)?)$/;
/** Test seams for the two patterns above, compared with the ones they replaced (bodyEndBlankRun205.test.ts). */
export const indentedLineForTests = INDENTED_LINE;
export const listMarkerRestForTests = LIST_MARKER_REST;

/** #6580 — the fence line #6204's escape reads: two or three spaces, a run, and at most a short word or two of info string.
 * hadron-internal#205 — the blanks after the info string follow a character of it (`(?:…{1,40}[ \t]*)?`), not a second `[ \t]*` beside the first: the same
 * lines match, but a long run of blanks that a carriage return then fails is no longer split between the two in every way. */
const HASH_FENCE_OPENER = /^( {2,3})(`{3,}|~{3,})([ \t]*(?:[A-Za-z0-9_+.-]{1,40}[ \t]*)?)\r?$/;
/** Test seam for the pattern above, compared with the one it replaced (bodyEndBlankRun205.test.ts). */
export const hashFenceOpenerForTests = HASH_FENCE_OPENER;
/**
 * #6580 — a line of prose after the opener: it starts with a letter and holds none of the characters that start or change a block or an inline.
 * Deliberately narrow and fail-open: ASCII letters only, at most 200 characters, and no blank line; anything else leaves the body as authored (the
 * anchor may then still be lost, as before). `:` and `/` stay in the set; a bare URL is no live link in the readers this module covers.
 */
const HASH_FENCE_PROSE = /^ {0,3}[A-Za-z][A-Za-z0-9 .,;:'"()=+/-]{0,200}\r?$/;
/** #7241 — a blank line after the opener. */
const HASH_FENCE_BLANK = /^[ \t]*\r?$/;
/** #7241 — a bare fence run at column 0 after the opener. */
const HASH_FENCE_BARE_RUN = /^(?:`{3,}|~{3,})[ \t]*\r?$/;
/** #6580 — a list item's marker line. */
const HASH_FENCE_ITEM = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+[^ \t\r]/;
/** #6580 — a line that continues the item's paragraph, lazily or indented. */
const HASH_FENCE_CONTINUATION = /^[ \t]*[\p{L}\p{N}]/u;

/**
 * #6473 / #7033 — the textarea start of the shape: one complete open tag (the grammar of {@link CM_OPEN_TAG_BASE}, so the attributes may be
 * quoted, unquoted or bare and the tag may end in `/>`; a start that never completes does not match and stays as the first pass leaves it).
 */
const TEXTAREA_OPEN = CM_OPEN_TAG_BASE.source.replace('^<[A-Za-z][A-Za-z0-9-]*', '<textarea');
// A change to CM_OPEN_TAG_BASE's head must not leave the start matching nothing without a word: the head's `^` has to be gone (it would also be a hazard under the sticky flag).
if (TEXTAREA_OPEN === CM_OPEN_TAG_BASE.source || !TEXTAREA_OPEN.startsWith('<textarea')) throw new Error('unterminatedHtml: TEXTAREA_OPEN is not derived from CM_OPEN_TAG_BASE');
/** #7033 V3 — a bare `<!`, then one or more blank lines, then up to three spaces and the start. */
const BARE_TEXTAREA_HEAD = `<!\\r?\\n(?:[ \\t]*\\r?\\n)+ {0,3}${TEXTAREA_OPEN}`;
/** #6473 — the shape with only plain lines (if any) before the `<!`, anchored at the body's start. */
const BARE_TEXTAREA_START = new RegExp(`^(?:\\p{L}[^<\`~\\r\\n]*\\r?\\n|\\r?\\n)*${BARE_TEXTAREA_HEAD}`, 'iu');
/** #7033 V2 — the same, tried at a line-head `<!` that complete blocks and a blank line precede. */
const BARE_TEXTAREA_AT = new RegExp(BARE_TEXTAREA_HEAD, 'iuy');
/** #7033 V2 — a `<!` alone on its line, at a line head. */
const BARE_BANG_LINE = /(?:^|\n)(?=<!\r?\n)/g;
/** The most line-head `<!` {@link bareTextareaEnd} tries: each costs two scans of the text before it, as in {@link closeFenceAtEnd}. */
const MAX_BARE_BANGS = 8;
/**
 * #6473 / #7033 — an end tag that ends a type 1 HTML block in some reader, so what follows it is Markdown again. Whole tag names: `</scripting>`
 * is no end tag of `script` to any reader.
 */
const TYPE1_END_TAG = /<\/(?:textarea|pre|script|style)(?=[\s/>]|$)/i;

/**
 * #6473 / #7033 — where the textarea start of the shape ends (one past its `>`), or -1. Either only plain lines stand before the `<!`
 * (#6473), or the `<!` is alone on a line below a blank line (or at the body's start) and what stands before it holds no construct a reader
 * could read past the blank line: no open fence and nothing unterminated, as {@link fenceHides} tests in both readers (#7033 V2). A fence or
 * a comment still open before the `<!`, and a `<!` that a quote or list item carries, are not matched.
 */
function bareTextareaEnd(text: string): number {
  const plain = BARE_TEXTAREA_START.exec(text);
  if (plain !== null) return plain[0].length;
  BARE_BANG_LINE.lastIndex = 0;
  for (let tried = 0; tried < MAX_BARE_BANGS; tried += 1) {
    const head = BARE_BANG_LINE.exec(text);
    if (head === null) return -1;
    const at = head.index + head[0].length;
    if (head[0].length === 0) BARE_BANG_LINE.lastIndex += 1;
    if (at > 0) {
      const above = text.lastIndexOf('\n', at - 2) + 1;
      if (!/^[ \t]*\r?$/.test(text.slice(above, at - 1))) continue;
      const before = text.slice(0, at);
      if (fenceHides(before, 'commonmark') || fenceHides(before, 'marked')) continue;
    }
    BARE_TEXTAREA_AT.lastIndex = at;
    const start = BARE_TEXTAREA_AT.exec(text);
    BARE_TEXTAREA_AT.lastIndex = 0;
    if (start !== null) return at + start[0].length;
  }
  return -1;
}

/** #7033 — the line ending the closer takes: CRLF when every line feed of the body follows a CR, else LF (an LF body, a mixed body, no line feed). */
function bodyLineEnding(text: string): string {
  let crlf = false;
  for (let k = text.indexOf('\n'); k !== -1; k = text.indexOf('\n', k + 1)) {
    if (text[k - 1] !== '\r') return '\n';
    crlf = true;
  }
  return crlf ? '\r\n' : '\n';
}

/**
 * #6473 (cor:spc:030:02 (b)) — the textarea start {@link escapeUnterminatedHtml} leaves alone because escaping it would turn the blocks behind
 * it (a list, a heading, a quote) from the textarea's text into blocks of the page. It is closed instead: with no type 1 end tag after it, the
 * HTML block runs to the end of the body in every reader, so a `</textarea>` line appended there ends it and moves nothing. Only `textarea`:
 * closing a `script` would let an unterminated one run. #7033: the closer's line ending follows the body's (CRLF throughout: CRLF).
 */
function closeBareTextareaAtEnd(text: string): string {
  const end = bareTextareaEnd(text);
  if (end === -1 || TYPE1_END_TAG.test(text.slice(end))) return text;
  return `${text}${text.endsWith('\n') ? '' : bodyLineEnding(text)}</textarea>`;
}

/** How many lines above the last two the closer reads (#9529). A marker farther up is not found by M2; #9530's walk reads the whole body. */
const MARKED_HELD_LOOKBACK = 8;
const CLOSING_TAG_LINE = /^ {0,3}<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>[ \t]*$/;
const CLOSING_TYPE6_LINE = new RegExp(`^ {0,3}<\\/(?:${BLOCK6})[ \\t]*>[ \\t]*$`, 'i');
const THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const ITEM_MARKER = /^( {0,3})([-*+]|\d{1,9}[.)])( +)\S/;
const ANY_MARKER = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
/** A line of an item's paragraph the readers read as plain text: up to three spaces, then none of a fence, a tag, a quote, a heading, a break or a marker. */
const PLAIN_ITEM_LINE = /^ {0,3}(?!`{3}|~{3}|<|>|#)\S/;
/** The column an item's content starts at (a marker, then its spaces, at most four), or -1 for a line that is no item marker. */
function itemContentColumn(line: string): number {
  const m = ITEM_MARKER.exec(line);
  // Spaces only (a tab after the marker is left to the other passes); five or more make the content start one column after the marker.
  return m === null || THEMATIC_BREAK.test(line) ? -1 : m[1]!.length + m[2]!.length + (m[3]!.length > 4 ? 1 : m[3]!.length);
}
/**
 * #9758: a marker line the readers hold NO paragraph for a closing tag to be a lazy line of: its content is a heading, or four or more spaces follow the
 * marker (the content is code). When the closing tag stands directly under such a line (nothing between), the readers end the item at the tag and all
 * three keep the anchor as written, so the closers read no item there. With a line between (a paragraph the heading item does not hold) marked still
 * holds the fence, and the item is read as before.
 */
function marksNoParagraph(line: string, tagLine: string, above: string | null): boolean {
  const m = ITEM_MARKER.exec(line);
  if (m === null) return false;
  // A numbered marker other than 1 cannot interrupt a paragraph: under a text line it is paragraph text, no item (QA F1 at 1c589d7f): left to the closer as before.
  if (above !== null && above.trim() !== '' && /^\d+[.)]$/.test(m[2]!) && !/^1[.)]$/.test(m[2]!)) return false;
  // A tag indented to the item's content column is a line of the item (the fence below stays held): the rule applies only left of that column.
  if (/^ */.exec(tagLine)![0].length >= itemContentColumn(line)) return false;
  const content = line.slice(m[1]!.length + m[2]!.length + m[3]!.length);
  return m[3]!.length > 3 || /^#{1,6}(?:[ \t]|$)/.test(content);
}
/**
 * #9529 (cor:spc:030:02 (b)) — marked holds a fence open that CommonMark ends with a list item, and the pass otherwise appends nothing (its walks
 * read the text as CommonMark does, where no fence is open). Two shapes, each ending in a fence opener on the body's last line:
 *  - M1: a closing tag of an HTML block of type 6 (`</div>`) under a list item. A type 6 block may interrupt a paragraph, so CommonMark and
 *    markdown-it end the item there and read the fence line as text of the HTML block; marked takes the tag as a lazy line of the item, and the
 *    fence opens at the top level, where the opener is less indented than the item's content.
 *  - M2: a closing tag line (`</x>`, `</div>`, and `</textarea>`, which the readers do not agree on either) right under a fence indented four or five columns under a `-`, `*` or `+` item.
 * What keeps the anchor in all three readers is the bare run of that last fence line, on a line of its own: it closes marked's fence and is one more
 * line of the HTML block the other two read. Another run, the other fence character, an info string or an HTML line still loses it in marked
 * (markedFenceCloser9529.test.ts says so row by row), so the closer is that run and no generic one. Nothing of the body is cut. It is read from the
 * end, {@link MARKED_HELD_LOOKBACK} + 3 lines at most, and not at all where an earlier fence may still be open (the last line then closes it).
 * What stays as it was (marked still loses the anchor there; each needs its own reading and its own corpus run, amalit-server#9568 and #9530): a fence
 * opener that is not the last line, a line between the closing tag and the fence (a heading, a rule, a quote, text, another tag), an earlier fence in
 * the body, an M2 under a numbered item, and a nested item. A top-level item indented one to three spaces is read as nested, so it stays as it is
 * too (marked keeps losing the anchor there; #9568 pins it). A marker line whose content is a heading, or with four or more spaces
 * after the marker, is no item when the closing tag stands directly under it (#9758, {@link marksNoParagraph}): the readers end the item at the tag. With a line
 * between, or with a thematic break as the content, it is read as an item, as marked holds the fence there.
 */
function closeMarkedHeldFenceAtEnd(text: string): string {
  const eol = /\r?\n$/.exec(text);
  const body = eol === null ? text : text.slice(0, eol.index);
  // The last lines, from the end: a body with a bare CR (a line end to the readers) is left to the other passes.
  const lines: string[] = [];
  let windowStart = body.length;
  for (let end = body.length; lines.length < MARKED_HELD_LOOKBACK + 3; ) {
    const start = body.lastIndexOf('\n', end - 1) + 1;
    lines.unshift(body.slice(start, end).replace(/\r$/, ''));
    windowStart = start;
    if (start === 0) break;
    end = start - 1;
  }
  if (lines.length < 3 || lines.some((l) => l.includes('\r'))) return text;
  const n = lines.length;
  const last = /^( {0,3})(`{3,}|~{3,})([^]*)$/.exec(lines[n - 1]!);
  if (last === null || (last[2]![0] === '`' && last[3]!.includes('`'))) return text;
  const indent = last[1]!.length;
  const above = lines[n - 2]!;
  // The first column the fence's items would hold it at: the opener is at the top level for marked only when it is less indented than that.
  const shape = (): { column: number; m2: boolean } | null => {
    // M1: the closing type 6 tag under plain lines and the item's marker line.
    if (CLOSING_TYPE6_LINE.test(above)) {
      for (let k = n - 3; k >= 0; k -= 1) {
        const col = itemContentColumn(lines[k]!);
        // An indented marker may be a nested item, whose content column is not the one marked takes the fence against: left to the other passes.
        if (col !== -1) {
          // #9758: the closing tag directly under a heading or code item: no item holds it (the M2 reading below may still apply).
          if (k === n - 3 && marksNoParagraph(lines[k]!, lines[n - 2]!, k > 0 ? lines[k - 1]! : null)) break;
          return /^ /.test(lines[k]!) ? null : { column: col, m2: false };
        }
        if (ANY_MARKER.test(lines[k]!) || THEMATIC_BREAK.test(lines[k]!) || !PLAIN_ITEM_LINE.test(lines[k]!)) break;
      }
    }
    // M2: the closing tag line under a fence opener indented four or five, in a `-`, `*` or `+` item that is still open.
    if (CLOSING_TAG_LINE.test(above)) {
      const opener = /^( {4,5})(`{3,}|~{3,})([^]*)$/.exec(lines[n - 3]!);
      if (opener !== null && !(opener[2]![0] === '`' && opener[3]!.includes('`'))) {
        for (let k = n - 4; k >= 0; k -= 1) {
          const l = lines[k]!;
          if (l.trim() === '' || /^ {2}/.test(l)) continue;
          // A `-`, `*` or `+` item with one space: its content starts at column 2, which the fence's four or five columns of indent are inside.
          return /^[-*+] \S/.test(l) && !THEMATIC_BREAK.test(l) ? { column: 2, m2: true } : null;
        }
      }
    }
    return null;
  };
  const found = shape();
  if (found === null || indent >= found.column) return text;
  // No other fence run in the lines read: M2's opener (three lines up) is the one fence there may be.
  if (lines.some((l, k) => k < n - 1 && /`{3}|~{3}/.test(l) && !(found.m2 && k === n - 3))) return text;
  // An earlier fence that may still be open holds these lines as code, and the last line closes it.
  if (windowStart > 0 && /`{3}|~{3}/.test(body.slice(0, windowStart))) return text;
  // #9759: a body that ends in a lone CR has its last line ended already: the LF alone completes it to one CRLF (the body's own line ending, `\r\n`, would
  // add an empty line between the opener and the closer on a CRLF body).
  const lead = eol !== null ? '' : text.endsWith('\r') ? '\n' : bodyLineEnding(text);
  return `${text}${lead}${last[2]}`;
}

/**
 * #9530 (cor:spc:030:02 (b)) — marked holds a fence open at the end of the body that CommonMark does not: the pass's CommonMark walk finds the anchor
 * live, its marked walk finds it hidden, and nothing above wrote a closer. The closer is a fixed rule over the pass's own tracking of the fences it sees,
 * with marked's closing rule ({@link stepFence}, `'marked'`): with `F` the run of the fence marked holds open at the end,
 *  - append `F` where CommonMark ends inside an HTML block (the lines are more of the block, and `F` closes marked's fence; #9529's rule), else
 *  - append `Fx`, then `F`: marked reads `Fx` as a line of its fence and closes on `F`, while CommonMark and markdown-it, with nothing open, read the
 *    pair as a fence of their own.
 * Which of the two is no new reading: the two are tried in that order and the first that leaves the anchor live in both walks is taken, so a body the
 * first closes keeps that output. No reader is called: the walks are the pass's own ({@link fenceHides}). Nothing is cut or escaped, the author's
 * lines stay as they are, and a body the walks already find live comes back as the same string, so a second pass writes nothing.
 * `F` is the run of the last fence opener the flat marked walk leaves open, at the top level (indent up to three): a body whose marked fence is
 * not found that way (an item's fence, a quote's) is left as it is.
 */
function closeMarkedOnlyFenceAtEnd(text: string): string {
  if (!/`{3}|~{3}/.test(text)) return text;
  // #9681: the pass's walk holds an item's fence at the end open, where CommonMark ends it with the item. The body is the case below when its last line
  // is that fence and the walk finds the text above it live.
  const itemRun = trailingItemFenceRun(text);
  const itemFenceOnly = itemRun !== null && fenceHides(text, 'commonmark') && !fenceHides(text.slice(0, text.replace(/\r?\n$/, '').lastIndexOf('\n')), 'commonmark');
  if (fenceHides(text, 'commonmark') && !itemFenceOnly) return text;
  // A bare CR is a line end to the readers and not to this walk: left to the other passes.
  if (/\r(?!\n)/.test(text)) return text;
  const run = markedTopFenceOpenAtEnd(text);
  if (run === null) return text;
  const lead = text.endsWith('\n') ? '' : bodyLineEnding(text);
  const eol = bodyLineEnding(text);
  if (itemFenceOnly) {
    // CommonMark ends the item's fence at a line of column 0, so `F` alone would open a fence of its own there. The item's run first (a column-0 run
    // that opens a fence in CommonMark and is code in marked's fence), then `F`, which closes both. Only where `F` closes that run: its character.
    // No length test: `F` is never shorter than the item's run here (#9762). At an indent a closer can have, a longer run of that character closes `F` in
    // marked, so `markedTopFenceOpenAtEnd` answers null; at an indent of four or more the line is not read as the item's fence and this branch is not taken.
    // A differential run with and without the test (150,000 generated bodies, 1,034 of them on this branch) found no body whose output differs.
    return itemRun![0] === run[0] ? `${text}${lead}${itemRun}${eol}${run}` : text;
  }
  for (const closer of [run, `${run}x${eol}${run}`]) {
    const t = `${text}${lead}${closer}`;
    if (!fenceHides(t, 'commonmark')) return t;
  }
  return text;
}

/**
 * #9682 (cor:spc:030:02 (b), Victor's rule on #9679, "only G") — the fence `G` that CommonMark and markdown-it hold open at the end of the body, where the passes
 * before this one left it open: a heading, a quote or a thematic break above it, a tag line that is no block of its own, or a closer of the other character. `G` is the
 * run {@link topFenceOpenPastItems} names with `openOnly`, read on the output of the passes before. The closer is `Gx`, then `G`: marked reads `Gx` as a line of whatever it
 * holds open and closes on `G`, CommonMark and markdown-it read `Gx` as code and close on `G`. It goes
 *  - on `pre`, the body before {@link closeFenceAtEnd}, where the body itself ends on `G` and the walk names the same `G` there (the closer that pass wrote leaves `G` open: it is dropped), else
 *  - after `closed`, the closer of the passes above staying (it may close a fence marked holds open: `~~~js` or a run with a character after it at the end).
 * Not where marked holds a top-level fence open too ({@link markedTopFenceOpenAtEnd}): that is #9683's case (both open), and a closer for each is needed. Only appends to the
 * author's lines, with the body's own line ending; a body whose `G` is closed comes back as the same string, and {@link closedCommonmarkOnlyPair} leaves the output as it is, so a second pass writes nothing.
 */
function closeCommonmarkOnlyFenceAtEnd(pre: string, fenceClosed: string, closed: string): string {
  const g = topFenceOpenPastItems(closed, false, true);
  if (g === null || /\r(?!\n)/.test(closed)) return closed;
  // Only G: where marked holds a top-level fence open too, the pair is #9683's (both open) and a closer for each is needed: left as the passes above wrote it.
  if (markedTopFenceOpenAtEnd(closed) !== null) return closed;
  const pairOn = (base: string): string => {
    const eol = bodyLineEnding(base);
    return `${base}${base.endsWith('\n') ? '' : eol}${g}x${eol}${g}`;
  };
  // The text before the closer, where the walk names the same `G` there: the closer the passes above wrote leaves `G` open and is dropped.
  // Only where the marked passes wrote nothing (`fenceClosed` is `closeFenceAtEnd`'s output, `closed` the text after the marked passes): their closers are not the pass's to drop.
  const lead = pre !== fenceClosed && closed === fenceClosed && topFenceOpenPastItems(pre, false, true) === g && !/\r(?!\n)/.test(pre) ? pre : null;
  // Where the body itself ends on `G`, the pair closes it.
  if (lead !== null && lead.replace(/\r?\n$/, '').split('\n').pop()!.replace(/\r$/, '') === g) return pairOn(lead);
  // Else the closer of the passes above stays: it may be marked's (it closes a fence marked holds open at the end: `~~~js`, a run with a character after it), and the pair goes after it.
  return pairOn(closed);
}

/** #9682: whether `text` ends in the pair {@link closeCommonmarkOnlyFenceAtEnd} writes (`Gx`, then `G`) after a body whose walk names `G` open. */
function closedCommonmarkOnlyPair(text: string): boolean {
  const lines = text.replace(/\r?\n$/, '').split('\n').map(l => l.replace(/\r$/, ''));
  const n = lines.length;
  if (n < 3) return false;
  const run = lines[n - 1]!;
  if (!/^(?:`{3,}|~{3,})$/.test(run) || lines[n - 2] !== `${run}x`) return false;
  const base = lines.slice(0, n - 2).join('\n');
  // The writer's refusals, the same here: a bare CR (a line end to the readers and not to the walk), and a top-level fence marked holds open (#9683's case). The pair is no settled output there.
  if (/\r(?!\n)/.test(text)) return false;
  return topFenceOpenPastItems(base, false, true) === run && markedTopFenceOpenAtEnd(base) === null;
}

/** #9681: the run of the fence opener that is the last line of `text`, when the line above it is a list item's marker line and the opener stands in that item (no info string: the run is bare). Else null. */
function trailingItemFenceRun(text: string): string | null {
  const lines = text.replace(/\r?\n$/, '').split('\n').map(l => l.replace(/\r$/, ''));
  if (lines.length < 2) return null;
  const column = markerContentColumn(lines[lines.length - 2]!);
  const m = /^( +)(`{3,}|~{3,})[ \t]*$/.exec(lines[lines.length - 1]!);
  return column > 0 && m !== null && m[1]!.length >= column && m[1]!.length <= column + 3 ? m[2]! : null;
}

/**
 * #9681: whether `text` is what {@link closeMarkedOnlyFenceAtEnd} wrote after an item's fence: the body above its last two lines, given the same rule, comes back as `text`.
 *
 * #9762, the cost: this is a settled check that {@link closeOnce} runs before it tries to close anything, and it calls {@link closeMarkedOnlyFenceAtEnd} up to twice
 * (the body above the last two lines, with and without a line end of its own), each on the text above those two lines. That function is a fixed number of linear scans
 * (at most five {@link fenceHides} walks and one {@link markedTopFenceOpenAtEnd} walk) with no loop over candidates beyond its two closers and no call back into
 * {@link closeOnce}, so the check adds a constant number of scans to a call and does not multiply {@link MAX_CLOSE_CANDIDATES}.
 * The check relies on {@link closeMarkedOnlyFenceAtEnd} staying deterministic: a function of its text alone, with no stored state of its own (the two flags the walks
 * read, {@link itemContinuationFences} and {@link itemEndsOnCut}, are unset wherever {@link closeOnce} runs; the second is read only under the first). If a change
 * made it depend on anything else, the writing pass and this check could disagree, and a second pass would append again (#9542).
 */
function closedItemFenceAndMarkedRun(text: string): boolean {
  const last = text.lastIndexOf('\n');
  const above = last > 0 ? text.lastIndexOf('\n', last - 1) : -1;
  if (above <= 0) return false;
  const base = text.slice(0, above).replace(/\r$/, '');
  // The body may have ended with a line end of its own, which the closer then took no line end for.
  return [base, `${base}${bodyLineEnding(text)}`].some(b => closeMarkedOnlyFenceAtEnd(b) === text);
}

/** The content column of a list item whose marker line is `line` (a marker, then one to four spaces), or 0 for any other line. */
function markerContentColumn(line: string): number {
  const m = /^( {0,3})([-*+]|\d{1,9}[.)])( +)\S/.exec(line);
  return m === null || THEMATIC_BREAK.test(line) ? 0 : m[1]!.length + m[2]!.length + (m[3]!.length > 4 ? 1 : m[3]!.length);
}

/** #9916: #9873's plain text, for {@link markedTopFenceOpenAtEnd}: no block quote line, bullet line, link definition or bare carriage return, one `-` line at most. */
function plainForMarkedDash(text: string): boolean {
  return !/^ {0,3}>/m.test(text) && !/^ {0,3}(?:(?:[*+]|\d{1,9}[.)])(?:[ \t]|$)|-[ \t]+\S)/m.test(text) &&
    (text.match(/^ {0,3}-+[ \t]*$/gm)?.length ?? 0) <= 1 && !/^ {0,3}\[[^\]]*\]:/m.test(text) && !/\r(?!\n)/.test(text);
}

/**
 * #9916: the lines from `at + 1` to the next blank or underline line hold no `<`, except a line that is a closing tag followed by text (the #9810 F4 body's
 * `</x>`xp`), which marked takes as text of the block the `-` line starts. Any other `<` there may end that block or open an HTML block in marked.
 */
function noTagBeforeUnderline(lines: readonly string[], at: number): boolean {
  for (let j = at + 1; j < lines.length; j += 1) {
    const line = lines[j]!.replace(/\r$/, '');
    if (line.trim() === '' || /^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) return true;
    if (line.includes('<') && !/^ {0,3}<\/[A-Za-z][\w-]*>[^\s<][^<]*$/.test(line)) return false;
  }
  return true;
}

/**
 * #9530 — the run of the fence marked holds open at the end of `text`, read as marked closes it ({@link stepFence}, `'marked'`), or null. A fence
 * opener counts where marked reads it at the top level: at most three spaces in, and less indented than the content column of the last list item
 * above it (a fence line breaks that item). An opener at or past that column is an item's fence, which the item's end closes: null, the text is not
 * modelled. So is a quote line above, whose lazy lines this walk does not follow.
 */
function markedTopFenceOpenAtEnd(text: string): string | null {
  let open: OpenFence | null = null;
  let run = '';
  let itemColumn = 0;
  let blankAbove = true;
  let htmlBlock = false;
  // #9681: an item's own fence (an opener at the item's content column). Marked ends the item, and the fence with it, at a fence opener at column 0 to
  // 3 (less indented than the item), so that opener is a top-level fence of its own: the one marked holds open at the end. Any other line less
  // indented than the item, and a bare run of the fence's own character that could close it or break the item, is not modelled.
  let itemFence: OpenFence | null = null;
  let itemClosingTag = false; // a closing type 6 tag line stands under the paragraph of the item the walk is in
  let itemFenceRun = '';
  // #9701: the top-level paragraph the walk is in holds a line indented four or more. Marked's setext heading refuses such a paragraph, so a `===`
  // under it is text, and a type 7 closing tag after it is one more line of the paragraph (a type 7 tag interrupts no paragraph in marked).
  let paragraphOpen = false;
  let paragraphIndented = false;
  // A list marker or a fence run on an earlier line: the walk's reading of what follows may differ from marked's, so the rule above is not applied.
  let markerOrFenceSeen = false;
  // The rule took a tag line as paragraph text: a later `<` or list marker line is read differently by the readers and by this walk (a second pass could write again): not modelled.
  let paragraphTagTaken = false;
  let plain: boolean | undefined; // #9916: read once, where the rule below is reached
  let lastLineIndented = false; // #9916: the paragraph line just read is indented four or more
  const textLines = text.split('\n');
  for (let at = 0; at < textLines.length; at += 1) {
    const line = textLines[at]!.replace(/\r$/, '');
    const blank = line.trim() === '';
    if (paragraphTagTaken && (line.includes('<') || ANY_MARKER.test(line))) return null;
    if (!markerOrFenceSeen && (ANY_MARKER.test(line) || /`{3}|~{3}/.test(line))) markerOrFenceSeen = true;
    if (open !== null && itemFence !== null && !blank && /^ */.exec(line)![0].length < itemColumn) {
      const breaker = stepFence(line, null);
      const breakerRun = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (breaker.open === null || breakerRun === undefined) return null;
      if (breakerRun[0] === itemFenceRun[0] && breakerRun.length >= itemFenceRun.length) return null;
      open = null;
      itemFence = null;
      itemColumn = 0;
    }
    if (open !== null) {
      open = stepFence(line, open, 'marked').open;
      // The item's fence closed inside the item: what follows is not modelled.
      if (open === null && itemFence !== null) return null;
      blankAbove = false;
      continue;
    }
    if (blank) { htmlBlock = false; blankAbove = true; paragraphOpen = false; paragraphIndented = false; continue; }
    // An HTML block runs to the next blank line, and every fence line in it is raw HTML (a type 1 to 5 block has its own end: not modelled).
    if (htmlBlock) { blankAbove = false; continue; }
    // An indented setext underline (an item's paragraph) ends it, so an HTML line after it opens a block of its own; a column-0 `===` is paragraph text, which the rows pin: not modelled, like a quote or an HTML block of types 1 to 5.
    if (/^ {0,3}>/.test(line) || /^ +=+[ \t]*$/.test(line) || /^ {0,3}<(?:script|pre|style|textarea|!|\?)/i.test(line)) return null;
    const tag = HTML_BLOCK_START_LINE.test(line) || HTML_ONE_TAG_LINE.test(trimEndCrAndBlanks(line.replace(/^ {0,3}/, '')));
    const indent = /^ */.exec(line)![0].length;
    const opener = stepFence(line, null);
    if (opener.open !== null) {
      if (itemColumn > 0 && indent >= itemColumn) {
        // Modelled only right under the closing type 6 line of the item's paragraph (the shape of #9681); any other item fence is not.
        if (!itemClosingTag) return null;
        itemFence = opener.open;
        itemFenceRun = /^ *(`{3,}|~{3,})/.exec(line)![1]!;
        open = opener.open;
        blankAbove = false;
        continue;
      }
      open = opener.open;
      run = /^ {0,3}(`{3,}|~{3,})/.exec(line)![1]!;
      itemColumn = 0;
    } else if (tag && blankAbove) {
      htmlBlock = true;
    // Only a closing tag line: an opening type 7 tag (`<x>`, `<x/>`) takes the path below as before (not modelled; pinned in markedSetextContinuation9701.test.ts).
    } else if (tag && itemColumn === 0 && paragraphIndented && !markerOrFenceSeen && CLOSING_TAG_LINE.test(line) && !CLOSING_TYPE6_LINE.test(line)) {
      // #9701: one more line of the paragraph.
      paragraphTagTaken = true;
    } else if (tag) {
      // Under an item's paragraph marked takes a closing type 6 tag, or a tag that opens no block of types 1 to 6, as one of its lines (#9529;
      // CommonMark ends the item at the first, and the block runs on). Anywhere else a tag that follows a line is not modelled.
      if (itemColumn === 0 || indent > 0 || (HTML_BLOCK_START_LINE.test(line) && !CLOSING_TYPE6_LINE.test(line))) return null;
      if (CLOSING_TYPE6_LINE.test(line)) itemClosingTag = true;
    } else {
      const column = markerContentColumn(line);
      // marked ends an item at a heading or a break that is less indented than the item's content.
      if (HEADING_OR_RULE_LINE.test(line) && indent < itemColumn) itemColumn = 0;
      else if (column > 0) {
        // An indented marker may be a nested item, whose content column is not the one marked reads the fence against (#9529): not modelled.
        if (indent > 0) return null;
        // #9758: a heading or code item with the closing tag directly under it holds no paragraph: not an item here (the tag then returns null).
        itemColumn = marksNoParagraph(line, (textLines[at + 1] ?? '').replace(/\r$/, ''), at > 0 ? textLines[at - 1]!.replace(/\r$/, '') : null) && CLOSING_TAG_LINE.test((textLines[at + 1] ?? '').replace(/\r$/, '')) ? 0 : column;
        itemClosingTag = false;
      }
      else if (blankAbove && indent < itemColumn) itemColumn = 0;
      if (itemColumn === 0) {
        // #9701: a heading or a break ends the paragraph; any other line is a line of it.
        // A `=` or `-` line over a paragraph with no indented line is a real setext underline: the heading ends the paragraph (a later indented line is code, a tag line a block of its own).
        if (HEADING_OR_RULE_LINE.test(line) || THEMATIC_BREAK.test(line) || (paragraphOpen && !paragraphIndented && /^ {0,3}(?:=+|-+)[ \t]*$/.test(line))) { paragraphOpen = false; paragraphIndented = false; }
        // #9916: marked ends a paragraph that holds a line indented four or more at a `-` line (spaces only after it): the `-` line starts a block of its own
        // (a setext heading where an underline follows, as in the #9810 F4 body), or it underlines the line above it as a heading of its own. Either way what
        // follows is read as after a paragraph with no indented line. Only in a plain text (#9873's gate) and where the next line is text, not an
        // underline or a blank: elsewhere the pass's CommonMark walk misreads what follows, and the closer this walk wrote is what kept CommonMark's fence closed.
        // Right after the indented line, the lines up to the next underline hold no tag but the F4 shape ({@link noTagBeforeUnderline}): marked's heading stops at one.
        // No line after the `-` line is a tag line this walk reads as a block and marked as text ({@link markedTextTagLineFrom}; PR #9965 LOCAL delta).
        else if (paragraphIndented && /^ {0,3}-+ *$/.test(line) && /^ {0,3}[^ \t=-]/.test((textLines[at + 1] ?? '').replace(/\r$/, '')) && (plain ??= plainForMarkedDash(text)) && (!lastLineIndented || noTagBeforeUnderline(textLines, at)) && !markedTextTagLineFrom(textLines, at + 1)) paragraphIndented = false;
        else {
          if (paragraphOpen && indent >= 4) paragraphIndented = true;
          lastLineIndented = indent >= 4;
          paragraphOpen = true;
        }
      }
    }
    if (opener.open !== null) { paragraphOpen = false; paragraphIndented = false; }
    blankAbove = false;
  }
  return open !== null && itemFence === null ? run : null;
}

// ---- #9975 BEGIN: the fences marked (F) and CommonMark (G) hold open at the end of a body, read line by line ----
/**
 * #9975 (cor:spc:030:02 (b), Victor's design on the issue, Xenophon's gate) — the fence each family holds open at the end of a body, read from the lines
 * alone, for the bodies whose two families disagree through a list item: a fence in an item, or a lazy line. No reader runs at write time, and neither walk
 * of the pass ({@link fenceHides}) is the judge here: the pass's own marked walk disagrees with the real readers on 9 to 23 percent of appended closers.
 *
 * `F` is the run marked holds open at the end, `G` the run CommonMark and markdown-it do. Each is `''` when the family holds nothing open and `null` when
 * the walk cannot be sure ({@link hasNoAnswerLine} and the cases named in the two functions): the pass then does what it did before.
 */

/** The opener of a fence at the top level: up to three spaces, then a run of backticks with no backtick after it on the line, or a run of tildes. */
const MODEL_FENCE_OPENER = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
/** A thematic break of one character, with spaces between (`- - -`, `___`, `* * *`), up to three spaces in. */
const MODEL_BREAK_LINE = /^ {0,3}(?:(?:- *){3,}|(?:_ *){3,}|(?:\* *){3,})$/;
const MODEL_HEADING_LINE = /^ {0,3}#{1,6}(?= |$)/;
/** A list marker line: the marker with up to three spaces before it, then nothing or a space and the content. Group 2 is the content after the one space. */
const MODEL_MARKER_LINE = /^( {0,3}(?:[*+-]|\d{1,9}[.)]))(?: (.*))?$/;
/** A marker that may interrupt a paragraph: a bullet, or `1.` / `1)`, with content after it. */
const MODEL_MARKER_INTERRUPTS = /^ {0,3}(?:[*+-]|1[.)]) /;
/** A setext underline: a run of `=` or of `-` on a line of its own. */
const MODEL_UNDERLINE_LINE = /^ {0,3}(?:=+|-+) *$/;
/**
 * A line of an open tag (no attributes) with text after it (`<x>y`): no HTML block starts at it, in any reader, so it is a line of a paragraph. The names
 * that do start a block (CommonMark's types 1 and 6, and `meta`, which marked adds) are left out. Group 1 is what follows the tag: the text must hold a
 * non-blank character ({@link isTagWithTextLine}); it is matched by a pattern of its own so that a long line with a `<` at its end costs one pass, not one per split.
 */
const MODEL_TAG_LINE = new RegExp(`^ {0,3}<(?!(?:${BLOCK6}|meta|script|pre|style|textarea)\\b)[a-z][a-z0-9-]*>([^<>]*)$`, 'i');
const isTagWithTextLine = (line: string): boolean => {
  const m = MODEL_TAG_LINE.exec(line);
  return m !== null && m[1]!.trim() !== '';
};

/**
 * The lines of `body` as the models read them: a line ends at LF, at CRLF and at a bare CR, as it does in every reader (commonmark.js, markdown-it and marked
 * all take the three as one line end), so a body is read as its LF twin (#9526's twin rule, and hadron-internal#159's: the pass answers for a body as for the
 * twin whose CRs are LFs).
 */
const modelLines = (body: string): string[] => body.split(/\r\n|\r|\n/);

const columnOfFirstNonBlank = (line: string): number => line.search(/\S/);

/**
 * A line neither model reads, anywhere in the body, also inside a fence: a tab (it may follow a closing run, which marked reads as text and CommonMark
 * does not, and it changes the indent of a line).
 */
const hasTab = (line: string): boolean => line.includes('\t');

/**
 * A marker, one space and nothing else (`- `, `* `, `1. `): CommonMark and markdown-it start an empty item, marked reads paragraph text (marked 17: `<p>- </p>`; `-` alone and
 * `-  ` are lists). The two models part on it, so the walk answers `null` (LOCAL seat of #10085, P2-1).
 */
// U+2028 and U+2029 are no line end to CommonMark or marked, and the walks before the models (#9922) give no answer on them: neither do the models.
const isBareMarkerLine = (line: string): boolean => /^ {0,3}(?:[*+-]|\d{1,9}[.)]) $/.test(line);

/**
 * A line neither model reads outside a fence: a `|` (a table), a quote or a line that starts with `[` (a link reference), and a `<` anywhere but in
 * {@link isTagWithTextLine} (an HTML block). The walk answers `null` for the body.
 */
function hasNoAnswerLine(line: string): boolean {
  return isBareMarkerLine(line) || hasTab(line) || /[\u2028\u2029]/.test(line) || line.includes('|') || /^ *[>[]/.test(line) || (line.includes('<') && !isTagWithTextLine(line));
}

/** A line that holds only a run of fence characters (backticks and tildes, in any mix) and spaces, up to three spaces in: that run, else null. */
function closerRunOf(line: string): string | null {
  const m = /^ {0,3}([`~]+) *$/.exec(line);
  return m === null ? null : m[1]!;
}

/** Whether `line` closes the fence `run` opened at the top level, as marked reads it: the run itself, then any number of `~` and backticks, then spaces. */
const closesMarkedFence = (line: string, run: string): boolean => closerRunOf(line)?.startsWith(run) === true;

/** Whether `line` closes a fence of `run` as CommonMark does: a run of the same character, at least as long, then spaces (up to three spaces in). */
function closesCommonmarkFence(line: string, run: string): boolean {
  const closer = closerRunOf(line);
  return closer !== null && closer.length >= run.length && closer.split(run[0]!).length === closer.length + 1;
}

type ShallowLineTests = { fence: RegExp; heading: RegExp; block: RegExp[]; thematicBreak: RegExp };
const shallowLineTestsBySpaces: ShallowLineTests[] = [];
/**
 * The lines that end a marked list item by shape (rule 2 below), for an item whose content column is `column`: "shallow" is at most `min(3, column - 1)` spaces
 * in. Only four widths exist (0 to 3), so each set of patterns is built once.
 */
function shallowLineTests(column: number): ShallowLineTests {
  const spaces = Math.min(3, column - 1);
  const built = shallowLineTestsBySpaces[spaces];
  if (built !== undefined) return built;
  const shallow = (rest: string): RegExp => new RegExp(`^ {0,${spaces}}${rest}`, 'i');
  const thematicBreak = shallow('(?:(?:- *){3,}|(?:_ *){3,}|(?:\\* *){3,})$');
  return (shallowLineTestsBySpaces[spaces] = {
    fence: shallow('(?:```|~~~)'),
    heading: shallow('#'),
    block: [shallow('#'), shallow('(?:```|~~~)'), shallow('<(?:[a-z].*>|!--)'), shallow('(?:[*+-]|\\d{1,9}[.)])(?: .*)?$'), thematicBreak],
    thematicBreak,
  });
}

/** The item marked's walk is in (`column` 0: none): what {@link markedItemEndsAt} needs to judge the next line. */
interface MarkedItem {
  column: number;
  /** The marker line holds nothing after the marker. */
  emptyMarkerLine: boolean;
  /** The next line is the one right after the marker line. */
  firstLine: boolean;
  /** The line before was blank (for the marker line: empty). */
  blankAbove: boolean;
  /** The line before, with the `column` characters of the item cut off (the marker line: what follows the marker). */
  above: string;
  tests: ShallowLineTests;
}

/**
 * marked's list tokenizer decides where an item ends from the shape of its lines alone: it never asks whether a fence is open inside the item. So the
 * walk below follows no fence of an item. It finds where the item ends, and only a fence opened at the top level can be `F`.
 *
 * `column` is the item's content column (`f` in Victor's table); a line is "shallow" when it is indented at most `min(3, column - 1)` spaces. The
 * lines after the marker line end the item by these rules, checked in this order:
 *  1. a blank line right after an empty marker line;
 *  2. a shallow line that starts with a fence run, `#`, `<` and a letter ... `>`, `<!--`, `>`, a list marker, or is a thematic break: also while the
 *     item's fence is open. A closing tag (`</x>`) is not in this rule;
 *  3. a blank line, or a line indented to the content column or more: the item goes on;
 *  4. any other line (a lazy line) ends the item when the line before it was blank, was indented four or more past the column, or was itself a fence
 *     run, a heading or a thematic break. marked cuts `column` characters off the line before, also when that was a lazy line;
 *  5. any other lazy line: the item goes on.
 * The line that ends an item is read again at the top level.
 */
function markedItemEndsAt(line: string, item: MarkedItem): boolean {
  const blank = line.trim() === '';
  if (item.firstLine && item.emptyMarkerLine && blank) return true; // rule 1
  if (item.tests.block.some((re) => re.test(line))) return true; // rule 2
  if (blank || columnOfFirstNonBlank(line) >= item.column) return false; // rule 3
  // Rules 4 and 5: a lazy line.
  const above = item.above;
  return item.blankAbove || columnOfFirstNonBlank(above) >= 4 || item.tests.fence.test(above) || item.tests.heading.test(above) || item.tests.thematicBreak.test(above);
}

/**
 * `F`: the run marked holds open at the end of `body`, `''` when none, `null` for no answer. Besides the lines of {@link hasNoAnswerLine}, no answer for an
 * underline under a paragraph of more than one line and for a thematic break right under a paragraph (marked and the lines here may read them differently).
 */
export function markedFenceOpenAtEnd(body: string): string | null {
  let fence = ''; // the run of the top-level fence that is open
  let paragraph = false;
  let paragraphLines = 0;
  const item: MarkedItem = { column: 0, emptyMarkerLine: false, firstLine: false, blankAbove: false, above: '', tests: shallowLineTests(1) };
  for (const line of modelLines(body)) {
    if (fence !== '') {
      if (hasTab(line)) return null;
      if (closesMarkedFence(line, fence)) fence = '';
      continue;
    }
    if (hasNoAnswerLine(line)) return null;
    const blank = line.trim() === '';
    if (item.column > 0) {
      if (!markedItemEndsAt(line, item)) {
        item.firstLine = false;
        item.blankAbove = blank;
        item.above = line.slice(item.column);
        continue;
      }
      item.column = 0;
      paragraph = false;
    }
    if (blank) { paragraph = false; continue; }
    const opener = MODEL_FENCE_OPENER.exec(line);
    if (opener !== null) { fence = opener[1]!; paragraph = false; continue; }
    if (columnOfFirstNonBlank(line) >= 4) { if (paragraph) paragraphLines += 1; continue; } // indented code, or a lazy line of the paragraph
    if (MODEL_HEADING_LINE.test(line)) { paragraph = false; continue; }
    if (paragraph && MODEL_UNDERLINE_LINE.test(line)) {
      if (paragraphLines > 1) return null;
      paragraph = false;
      continue;
    }
    if (MODEL_BREAK_LINE.test(line)) {
      if (paragraph) return null;
      continue;
    }
    const marker = MODEL_MARKER_LINE.exec(line);
    if (marker !== null && (!paragraph || MODEL_MARKER_INTERRUPTS.test(line))) {
      // An item starts. Its content column is the marker and the spaces after it (one when five or more, or when the line holds nothing else).
      const rest = line.slice(marker[1]!.length);
      const spaces = columnOfFirstNonBlank(rest);
      item.emptyMarkerLine = rest.trim() === '';
      item.firstLine = true;
      item.blankAbove = item.emptyMarkerLine;
      item.above = rest;
      item.column = marker[1]!.length + (item.emptyMarkerLine || spaces > 4 ? 1 : spaces);
      item.tests = shallowLineTests(item.column);
      paragraph = false;
      continue;
    }
    paragraphLines = paragraph ? paragraphLines + 1 : 1;
    paragraph = true;
  }
  return fence;
}

/**
 * `G`: the run CommonMark and markdown-it hold open at the end of `body`, `''` when none, `null` for no answer. One level of items only (an item inside an
 * item is no answer), and a lazy line only in a paragraph (`<x>y` is such a line). A fence in an item ends with the item, so it is no `G` at the end.
 */
export function commonmarkFenceOpenAtEnd(body: string): string | null {
  let fence = '';
  let fenceColumn = 0; // the content column of the item the fence is in, 0 for a top-level fence
  let paragraph = false;
  let column = 0; // the content column of the item the walk is in, 0 for none
  let emptyMarkerLine = false;
  for (const line of modelLines(body)) {
    const blank = line.trim() === '';
    // The part of the line that belongs to the item: the whole line of a blank line or one indented to the column; else the item has ended or the line is lazy.
    const inItem = column > 0 && (blank || columnOfFirstNonBlank(line) >= column);
    if (fence !== '') {
      if (hasTab(line)) return null;
      if (fenceColumn === 0 || (inItem && column === fenceColumn)) {
        const content = blank ? '' : line.slice(fenceColumn === 0 ? 0 : column);
        if (closesCommonmarkFence(content, fence)) fence = '';
        continue;
      }
      // A line less indented than the item's fence ends the item, and the fence with it. The line is read again below.
      fence = '';
      fenceColumn = 0;
      column = 0;
      paragraph = false;
    }
    if (hasNoAnswerLine(line)) return null;
    if (blank) {
      paragraph = false;
      if (emptyMarkerLine) { column = 0; emptyMarkerLine = false; } // a blank line right after an empty marker line ends the item
      continue;
    }
    const content = inItem ? line.slice(column) : line;
    const itemIndent = inItem ? column : 0;
    const opener = MODEL_FENCE_OPENER.exec(content);
    const marker = MODEL_MARKER_LINE.exec(content);
    const isBreak = MODEL_BREAK_LINE.test(content);
    const underlinesParagraph = paragraph && itemIndent === column && MODEL_UNDERLINE_LINE.test(content);
    const startsBlock = opener !== null || MODEL_HEADING_LINE.test(content) || isBreak ||
      (marker !== null && (!paragraph || itemIndent !== column || (marker[2] !== undefined && marker[2].trim() !== '' && MODEL_MARKER_INTERRUPTS.test(content))));
    if (column > 0 && itemIndent === 0) {
      // Not indented into the item: a lazy line of its paragraph, or the item ends here.
      if (!startsBlock && paragraph) continue;
      column = 0;
      paragraph = false;
    }
    emptyMarkerLine = false;
    if (columnOfFirstNonBlank(content) >= 4) continue; // indented code, or a lazy line
    if (opener !== null) { fence = opener[1]!; fenceColumn = column; paragraph = false; continue; }
    if (underlinesParagraph || MODEL_HEADING_LINE.test(content) || isBreak) { paragraph = false; continue; }
    if (startsBlock && marker !== null) {
      if (column > 0) return null; // an item inside an item
      const rest = content.slice(marker[1]!.length);
      const spaces = columnOfFirstNonBlank(rest);
      if (spaces < 0) { column = marker[1]!.length + 1; emptyMarkerLine = true; paragraph = false; continue; }
      column = marker[1]!.length + (spaces > 4 ? 1 : spaces);
      if (spaces > 4) { paragraph = false; continue; } // the content is indented code
      const first = content.slice(column); // the item's first line of content
      if (MODEL_MARKER_LINE.test(first) || MODEL_BREAK_LINE.test(first) || MODEL_HEADING_LINE.test(first)) return null;
      const firstOpener = MODEL_FENCE_OPENER.exec(first);
      if (firstOpener !== null) { fence = firstOpener[1]!; fenceColumn = column; paragraph = false; } else paragraph = true;
      continue;
    }
    paragraph = true;
  }
  return fenceColumn === 0 ? fence : '';
}

/**
 * The lines that close both `F` and `G`, for a body both hold open (Victor's rule of #9679): the same character, the longer run (it closes the other too);
 * different characters, `G` (closes CommonMark's), then `Fx` (marked reads it as a line of its fence, CommonMark as a fence of its own with an info string),
 * then `F` (closes that one and marked's).
 */
export function closersForBoth(f: string, g: string): string[] {
  if (f[0] === g[0]) return [f.length >= g.length ? f : g];
  return [g, `${f}x`, f];
}

/** Appends the closers of {@link closersForBoth} to `text`, with the body's own line end, and closes a bare `<textarea` last as the passes before do. */
const withCloserForBoth = (text: string, f: string, g: string): string => {
  const eol = bodyLineEnding(text);
  return closeBareTextareaAtEnd(`${text}${/[\r\n]$/.test(text) ? '' : eol}${closersForBoth(f, g).join(eol)}`);
};

/**
 * #9975 — the closers for a body whose fence marked holds open (`F`) and whose fence CommonMark holds open (`G`) are both open, where the passes before
 * left one of them open. `pre` is the body before the closers, with both escape passes applied ({@link neutraliseBodyEnd}: `escapeUnterminatedHtml`, then
 * `escapeHashInterruptedListFence`); `today` is the output of the passes before.
 *  - No answer from either model: `today`, as before.
 *  - Nothing open in either: `pre`, the body as written (a closer the passes before wrote there closes nothing; only a bare `<textarea` is still closed).
 *  - Both open: `today` if the models then find nothing open in it; else `pre` with the closers of {@link closersForBoth}. The pass only appends to the
 *    author's lines, and its output is a body the models find nothing open in, so a second pass leaves it as it is.
 *  - Only one open: `today`, as before, unless the closer `today` wrote opened a fence in the other family (`today` then holds both open): the closers of
 *    {@link closersForBoth} go after it, as a second pass would write them (a second pass on the output must write nothing).
 */
function closeFencesBothFamiliesHold(pre: string, today: string): string {
  const f = markedFenceOpenAtEnd(pre);
  const g = commonmarkFenceOpenAtEnd(pre);
  if (f === null || g === null) return today;
  if (f === '' && g === '') return closeBareTextareaAtEnd(pre);
  if (f !== '' && g !== '') {
    if (markedFenceOpenAtEnd(today) === '' && commonmarkFenceOpenAtEnd(today) === '') return today;
    return withCloserForBoth(pre, f, g);
  }
  const fToday = markedFenceOpenAtEnd(today);
  const gToday = commonmarkFenceOpenAtEnd(today);
  return fToday !== null && gToday !== null && fToday !== '' && gToday !== '' ? withCloserForBoth(today, fToday, gToday) : today;
}
// ---- #9975 END ----

/**
 * #5523 — the part body as the document shows it: {@link escapeUnterminatedHtml}, then {@link escapeHashInterruptedListFence} (#6204, the one
 * fence a closer cannot serve, so it goes before the closer), then {@link closeFenceAtEnd}. The closing lines hold no `<`
 * and only end a fence, so what the first pass judged stays judged (nothing inside a fence is read, and the lines come after the whole body).
 * `onNoCloser` is called by {@link closeFenceAtEnd} alone, when it finds no closer for a fence it holds open; the marked closers behind it (#9529, #9530) can
 * still append a line on the same body, so the warning does not say that nothing was appended (#9568).
 * #9542 — applied once, to the text above the closing rule; it is not idempotent. A second pass on its own output can append another closing
 * line when the body holds a fence opened in a list item (13 of 300,000 generated bodies). Both callers in `render.ts` run it once and store
 * nothing it returns; a caller that stores or re-reads the output reopens #9542.
 */
export function neutraliseBodyEnd(text: string, onNoCloser?: () => void, meter?: LookupMeter): string {
  // #6473 comes last: a start the first pass escaped no longer matches it.
  // #9954 (QA, Colette): the escape stage reads every body as main does: a declaration or instruction line is no refused-paragraph line there. The
  // refused-paragraph reading of such a line belongs to the closer's question (which fence marked holds open); where the escape began to read a body by it,
  // `code` / `<?x?>` / `===` / `</textarea>` / item fence lost the anchor that main's escape had saved. (The first fix switched the whole `=` gate off here and
  // changed bodies that keep their anchor, QA's carry at f68e6fc2: only this reading is new, so only it is off.)
  declarationsOn = false;
  let escaped: string;
  try {
    escaped = escapeUnterminatedHtml(text, meter);
  } finally {
    declarationsOn = true;
  }
  const pre = escapeHashInterruptedListFence(escaped);
  const closed = closeFenceAtEnd(pre, onNoCloser);
  // #9529: the body as the passes above left it, whose last fence marked holds open and the other readers do not. Read on their output, so that a
  // second pass finds the closer there and writes nothing (a body an earlier stage changed is read by the same rule).
  // #9682: the fence only CommonMark and markdown-it hold open, left open by the closers above: `Gx`, then `G`.
  const today = closeBareTextareaAtEnd(closeCommonmarkOnlyFenceAtEnd(pre, closed, closeMarkedOnlyFenceAtEnd(closeMarkedHeldFenceAtEnd(closed))));
  // #9975: where the line-by-line models of the two families answer, they judge the body: both open, a closer for each; nothing open, as written.
  return closeFencesBothFamiliesHold(pre, today);
}
