/**
 * SCRATCH #10180 round 2 (measurement only, never for main as written) — D, CommonMark's block structure for the lines the end-of-body pass
 * asks about: containers (quotes, list items read by content column, CommonMark 5.1 to 5.3), fences, indented code, HTML blocks, paragraphs
 * and their lazy lines. It answers, per line, what commonmark.js and markdown-it make of it: live HTML, code, paragraph text or another block.
 * The regular expressions are commonmark.js 0.31's (`blocks.js`).
 */

export type DClass = 'html' | 'code' | 'text' | 'blank' | 'other';
export interface DLine { cls: DClass; start: boolean; cutCol?: number; outerCol?: number }

const TAGNAME = '[A-Za-z][A-Za-z0-9-]*';
const ATTRIBUTE = `(?:\\s+[a-zA-Z_:][a-zA-Z0-9:._-]*(?:\\s*=\\s*(?:[^"'=<>\`\\x00-\\x20]+|'[^']*'|"[^"]*"))?)`;
const HTML_OPEN: RegExp[] = [
  /./,
  /^<(?:script|pre|textarea|style)(?:\s|>|$)/i,
  /^<!--/,
  /^<[?]/,
  /^<![A-Za-z]/,
  /^<!\[CDATA\[/,
  /^<[/]?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[123456]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|section|search|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|[/]?[>]|$)/i,
  new RegExp(`^(?:<${TAGNAME}${ATTRIBUTE}*\\s*/?>|</${TAGNAME}\\s*[>])\\s*$`, 'i'),
];
const HTML_CLOSE: RegExp[] = [/./, /<\/(?:script|pre|textarea|style)>/i, /-->/, /\?>/, />/, /\]\]>/];
const THEMATIC = /^(?:\*[ \t]*){3,}$|^(?:_[ \t]*){3,}$|^(?:-[ \t]*){3,}$/;
const ATX = /^#{1,6}(?:[ \t]+|$)/;
const FENCE = /^`{3,}(?!.*`)|^~{3,}/;
const CLOSING_FENCE = /^(?:`{3,}|~{3,})(?=[ \t]*$)/;
const SETEXT = /^(?:=+|-+)[ \t]*$/;

type Container = { kind: 'quote' } | { kind: 'item'; col: number; hasChild: boolean };
type Leaf = null | { kind: 'para' } | { kind: 'fence'; ch: string; len: number; indent: number } | { kind: 'html'; type: number } | { kind: 'icode' };

/** Tabs expanded to stops of 4 from the line's start, as the readers count columns. */
function expandTabs(line: string): string {
  let out = '';
  for (const c of line) out += c === '\t' ? ' '.repeat(4 - (out.length % 4)) : c;
  return out;
}

/** D's reading of every line of `text`. */
export function depthReading(text: string): DLine[] {
  const out: DLine[] = [];
  const stack: Container[] = [];
  let leaf: Leaf = null; // the leaf open in the innermost container of `stack`
  for (const raw of text.split('\n')) {
    const line = expandTabs(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
    let pos = 0;
    const indentAt = (p: number): number => { let q = p; while (line[q] === ' ') q += 1; return q - p; };
    const blank = line.trim() === '';
    // 1. Which open containers the line continues.
    let matched = 0;
    for (const c of stack) {
      if (c.kind === 'quote') {
        const ind = indentAt(pos);
        if (ind <= 3 && line[pos + ind] === '>') { pos += ind + 1; if (line[pos] === ' ') pos += 1; matched += 1; continue; }
        break;
      }
      if (blank) { if (!c.hasChild) break; matched += 1; continue; }
      if (indentAt(pos) >= c.col - pos) { pos = c.col; matched += 1; continue; }
      break;
    }
    const allMatched = matched === stack.length;
    const top = stack[stack.length - 1];
    const cutCol = !allMatched && !blank && leaf?.kind === 'fence' && top?.kind === 'item' ? top.col : undefined;
    const outerCol = (stack.find((x) => x.kind === 'item') as { col: number } | undefined)?.col;
    // 2. A fence, HTML block or indented code the line continues.
    if (allMatched && leaf?.kind === 'fence') {
      const ind = indentAt(pos);
      if (ind <= 3 && CLOSING_FENCE.test(line.slice(pos + ind)) && line[pos + ind] === leaf.ch && (CLOSING_FENCE.exec(line.slice(pos + ind))![0].length >= leaf.len)) leaf = null;
      out.push({ cls: 'code', start: false });
      continue;
    }
    if (allMatched && leaf?.kind === 'html') {
      if (blank && leaf.type >= 6) { leaf = null; out.push({ cls: 'blank', start: false }); continue; }
      const t = leaf.type;
      if (t <= 5 && HTML_CLOSE[t]!.test(line.slice(pos))) leaf = null;
      out.push({ cls: 'html', start: false });
      continue;
    }
    if (allMatched && leaf?.kind === 'icode' && (blank || indentAt(pos) >= 4)) { out.push({ cls: blank ? 'blank' : 'code', start: false }); continue; }
    // 3. Block starts, from the innermost container the line continues.
    const tipPara = leaf?.kind === 'para';
    let depth = matched; // containers kept open for this line
    let opened = false; // a new container opened on this line
    let result: DLine | null = null;
    const closeTo = (d: number): void => { stack.length = d; leaf = null; };
    for (;;) {
      const ind = indentAt(pos);
      const rest = line.slice(pos + ind);
      // the paragraph a start would interrupt: open in the container the line reached (all matched) or a lazy one
      const paraOpen = tipPara && !opened;
      if (ind >= 4) {
        if (paraOpen) break; // paragraph text (continued, or lazy)
        if (rest === '') break;
        closeTo(depth);
        leaf = { kind: 'icode' };
        result = { cls: 'code', start: false };
        break;
      }
      if (rest[0] === '>') {
        closeTo(depth); stack.push({ kind: 'quote' }); depth += 1; opened = true;
        pos += ind + 1; if (line[pos] === ' ') pos += 1;
        continue;
      }
      if (ATX.test(rest)) { closeTo(depth); result = { cls: 'other', start: false }; break; }
      const f = FENCE.exec(rest);
      if (f) { closeTo(depth); leaf = { kind: 'fence', ch: f[0][0]!, len: f[0].length, indent: ind }; result = { cls: 'code', start: true }; break; }
      let html = 0;
      for (let t = 1; t <= 7; t += 1) if (HTML_OPEN[t]!.test(rest) && (t < 7 || !paraOpen)) { html = t; break; }
      if (html > 0) {
        closeTo(depth);
        leaf = html <= 5 && HTML_CLOSE[html]!.test(rest) ? null : { kind: 'html', type: html };
        result = { cls: 'html', start: true };
        break;
      }
      if (paraOpen && allMatched && depth === stack.length && SETEXT.test(rest)) { leaf = null; result = { cls: 'other', start: false }; break; }
      if (THEMATIC.test(rest)) { closeTo(depth); result = { cls: 'other', start: false }; break; }
      const m = /^(?:[*+-]|(\d{1,9})[.)])(?=[ \t]|$)/.exec(rest);
      if (m) {
        const after = rest.slice(m[0].length);
        const emptyItem = after.trim() === '';
        // a list item that interrupts a paragraph (the line would continue it) starts with 1 and is not empty
        const interrupts = paraOpen && allMatched && depth === stack.length;
        if (!(interrupts && (emptyItem || (m[1] !== undefined && m[1] !== '1')))) {
          const markerCol = pos + ind;
          const sp = indentAt(markerCol + m[0].length);
          const pad = emptyItem || sp >= 5 ? 1 : sp;
          closeTo(depth);
          const parent = stack[stack.length - 1];
          if (parent?.kind === 'item') parent.hasChild = true;
          stack.push({ kind: 'item', col: markerCol + m[0].length + pad, hasChild: !emptyItem });
          depth += 1; opened = true;
          pos = markerCol + m[0].length + pad;
          if (emptyItem) { result = { cls: 'other', start: false }; break; }
          continue;
        }
      }
      break;
    }
    if (result === null) {
      if (blank) {
        closeTo(depth);
        if (leaf?.kind === 'para') leaf = null;
        result = { cls: 'blank', start: false };
      } else if (tipPara && !opened) {
        // paragraph continuation: in its own container, or lazy (no container closes)
        result = { cls: 'text', start: false };
      } else {
        closeTo(depth);
        leaf = { kind: 'para' };
        result = { cls: 'text', start: false };
      }
    }
    const inner = stack[stack.length - 1];
    if (inner?.kind === 'item' && !blank) inner.hasChild = true;
    if (cutCol !== undefined) { result.cutCol = cutCol; result.outerCol = outerCol; }
    out.push(result);
  }
  return out;
}

/** Whether D holds a fence (or an HTML block of types 1 to 5) open at the end of `text`: the next part's anchor would be swallowed. */
export function depthOpenAtEnd(text: string): boolean {
  const probe = depthReading(`${text}\n\n<div>`);
  const last = probe[probe.length - 1]!;
  return !(last.cls === 'html' && last.start);
}

/** marked 17's item breaks (`MARKED_ITEM_BREAK` in unterminatedHtml.ts at indent 3): a line marked ends an item at rather than take it in lazily. */
const MARKED_BREAK = /^ {0,3}(?:```|~~~|#|>|<(?:[a-z].*>|!--)|(?:[*+-]|\d{1,9}[.)])(?:[ \t]|$)|(?:(?:- *){3,}|(?:_ *){3,}|(?:\* *){3,})$)/i;

/**
 * M1 — `text` as marked reads an item fence cut by a plain line (D3 against M1), written so that D reads it that way: each such line that marked
 * takes in lazily (`lazy`: the walk's `markedLazyInItem`, measured from the outermost item's content column) is indented to the content column of
 * the item that holds the fence. The same text where no line is cut so. At most eight rewrites.
 */
export function markedCutReading(text: string, lazy?: (text: string, at: number, line: string, f: number) => boolean): string {
  let cur = text;
  for (let k = 0; k < 8; k += 1) {
    const d = depthReading(cur);
    const lines = cur.split('\n');
    const at = (j: number): number => lines.slice(0, j).reduce((n, l) => n + l.length + 1, 0);
    const i = d.findIndex((x, j) => x.cutCol !== undefined && !MARKED_BREAK.test(lines[j]!.replace(/\r$/, ''))
      && (lazy === undefined || lazy(cur, at(j), lines[j]!, x.outerCol ?? x.cutCol!)));
    if (i === -1) return cur;
    lines[i] = ' '.repeat(d[i]!.cutCol!) + lines[i]!.replace(/^[ \t]*/, '');
    cur = lines.join('\n');
  }
  return cur;
}
