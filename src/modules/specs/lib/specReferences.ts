/**
 * Draft spec corpora — references found by SCANNING the corpus text (#1449,
 * contract §3: https://github.com/amalitlab/hadron-server/issues/1447#issuecomment-5895948862).
 *
 * A reference is a node URN that points into the corpus, in any accepted
 * spelling and wherever it occurs, including inside a URL: a draft writes
 * `[Rule … [pas:010:01]](https://<portal>/app/u/hrn:node:<org>:<memory>:pas:010:01)`,
 * and the URN in the href is the reference. The portal host is
 * deployment-specific, so the match is on the URN, never the URL
 * (hrn:node:hadronmemory.com:hadron-cli:findings:spec-text-references-are-portal-urls).
 *
 * Only references INTO this corpus are recognized: the pattern is anchored on
 * the corpus's own memory URN (plus any URN it was published under before a
 * rename). That is exactly what backlinks, unresolved references and renumber
 * need, and it avoids guessing where a foreign URN's memory ends.
 *
 * A citation that appears only as TEXT (a link label `[pas:010:01]`, a node
 * name) is not a reference: it cannot be told apart from other prose that
 * contains the same characters. Renumber reports those copies with their
 * location instead of rewriting them.
 */

import { URN_ATOM as ATOM, URN_SEP as SEP } from '../../core/lib/nodeUrnTokens.js';
import MarkdownIt from 'markdown-it';
import { ANY_SCHEME, ANY_SCHEME_IN_ANY_CASE } from '../../../shared/lib/urnScheme.js';

const wikilinkMarkdown = new MarkdownIt();

// The mint's own scan of node URNs is `core`'s (#6153: minting is a feature of `core`); re-exported for the scans here.
export { SCANNED_FIELDS, findNodeUrnTokens, foreignNodeUrn, type ScannedField } from '../../core/lib/nodeUrnTokens.js';

/** A loc: atoms joined by single colons. */
const LOC = `${ATOM}(?::${ATOM})*`;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A reference found in a piece of text. `targetLoc` is the cited spec's loc. */
export interface TextReferenceMatch {
  start: number;
  end: number;
  /** The whole matched URN, as written. */
  urn: string;
  targetLoc: string;
  /** Offset of `targetLoc` within the text (the only part a renumber rewrites). */
  locStart: number;
  /**
   * The memory URN the reference was written with, normalized to `<org>:<name>`
   * (the corpus's current URN or one of its former ones). A former URN that
   * another live memory now holds is resolved with live-address precedence by
   * the caller, exactly as `resolveNodeRef` does.
   */
  memoryUrn: string;
}

/**
 * The pattern matching a node URN into a memory published under any of
 * `memoryUrns` (each `<org>:<name>`, unprefixed). Accepts `hrn:node:` or
 * `urn:node:` prefixes (any case) or none, `:` or `::` between org, memory and
 * loc, and requires at least one loc atom. The left boundary keeps a longer
 * org name (`xmicromentor.org`) from matching; the loc grammar itself stops a
 * trailing `.`, `)` or `]` from being swallowed.
 */
export function corpusReferencePattern(memoryUrns: readonly string[]): RegExp {
  const memories = [...new Set(memoryUrns)]
    .map((urn) => {
      const i = urn.indexOf(':');
      if (i < 0) throw new Error(`corpusReferencePattern: memory URN "${urn}" is not <org>:<name>`);
      return `${escapeRe(urn.slice(0, i))}${SEP}${escapeRe(urn.slice(i + 1).replace(/^:/, ''))}`;
    })
    // Longest first, so a memory whose name extends another's is tried first.
    .sort((a, b) => b.length - a.length);
  return new RegExp(
    // (@codex P2, #1453) Nor followed by a `:` that continues the address: in
    // the canonical grammar the loc is the FINAL `::` leaf (resolveNodeRef), so
    // `<corpus>::pas:010::x` names loc `x` in a deeper memory, not `pas:010`
    // here. Rejecting only `::` is not enough, since the loc would backtrack to
    // `pas`; a real loc already consumes every `:<atom>` greedily.
    `(?<![A-Za-z0-9._:-])(${ANY_SCHEME_IN_ANY_CASE}:[Nn][Oo][Dd][Ee]:)?(${memories.join('|')})${SEP}(${LOC})(?![A-Za-z0-9_-]|:[A-Za-z0-9:]|\\.[._-]*[A-Za-z0-9])`,
    'g',
  );
}

/** A node URN's scheme and type, any scheme and any case. */
export const NODE_URN_PREFIX = new RegExp(`^${ANY_SCHEME}:node:`, 'i');

/** Every reference into the corpus that `text` contains, in order. */
export function findCorpusReferences(text: string | null | undefined, pattern: RegExp): TextReferenceMatch[] {
  if (!text) return [];
  const out: TextReferenceMatch[] = [];
  for (const m of text.matchAll(new RegExp(pattern.source, pattern.flags))) {
    const urn = m[0];
    const targetLoc = m[3];
    // (@codex P2, #1453) One separator style throughout: all legacy `:` or all
    // canonical `::`. resolveNodeRef rejects a mix (`org::memory:loc`,
    // `org:memory::loc`), so it is not a reference. The org has no `:`, so the
    // character after the org's first `:` tells the org/memory separator.
    const memory = m[2];
    const orgEnd = memory.indexOf(':');
    const memorySep = memory[orgEnd + 1] === ':' ? '::' : ':';
    const locSep = urn.slice((m[1] ?? '').length + memory.length, urn.length - targetLoc.length);
    if (memorySep !== locSep) continue;
    out.push({
      start: m.index!,
      end: m.index! + urn.length,
      urn,
      targetLoc,
      locStart: m.index! + urn.length - targetLoc.length,
      memoryUrn: m[2].replace('::', ':'),
    });
  }
  return out;
}

/**
 * Map a cited loc through a renumber of `fromLoc` → `toLoc`: the spec itself
 * and every descendant move, anything else is untouched (null).
 */
export function renumberedLoc(loc: string, fromLoc: string, toLoc: string): string | null {
  if (loc === fromLoc) return toLoc;
  if (loc.startsWith(`${fromLoc}:`)) return `${toLoc}${loc.slice(fromLoc.length)}`;
  return null;
}

/**
 * Rewrite every reference into the renumbered subtree, keeping its prefix,
 * separator style and surrounding URL. When supplied, canonicalMemoryUrn
 * replaces a former memory name: a reused published name could resolve the
 * new loc to a different memory after the move.
 */
export function rewriteCorpusReferences(
  text: string,
  pattern: RegExp,
  fromLoc: string,
  toLoc: string,
  /** False for a foreign reference; a loc for an alias into the corpus at a different address. */
  accept: (ref: TextReferenceMatch) => boolean | string | null = () => true,
  canonicalMemoryUrn?: string,
): { text: string; count: number } {
  let count = 0;
  let out = '';
  let last = 0;
  for (const ref of findCorpusReferences(text, pattern)) {
    const resolved = accept(ref);
    if (resolved === false || resolved === null) continue;
    const next = renumberedLoc(typeof resolved === 'string' ? resolved : ref.targetLoc, fromLoc, toLoc);
    if (next === null) continue;
    if (canonicalMemoryUrn && ref.memoryUrn !== canonicalMemoryUrn) {
      const prefix = ref.urn.match(NODE_URN_PREFIX)?.[0] ?? '';
      const separator = ref.urn.slice(0, -ref.targetLoc.length).endsWith('::') ? '::' : ':';
      out += text.slice(last, ref.start) + prefix
        + canonicalMemoryUrn.replace(/::/g, ':').replace(/:/g, separator) + separator + next;
    } else {
      out += text.slice(last, ref.locStart) + next;
    }
    last = ref.end;
    count++;
  }
  return { text: count === 0 ? text : out + text.slice(last), count };
}

/** A wikilink's target whose bare loc is `fromLoc` or inside its subtree, with its offsets in the source text. */
function bareWikilinkTargets(text: string, fromLoc: string): Array<{ targetStart: number; targetEnd: number; target: string }> {
  const out: Array<{ targetStart: number; targetEnd: number; target: string }> = [];
  for (const link of findWikilinks(text)) {
    if (link.target !== fromLoc && !link.target.startsWith(`${fromLoc}:`)) continue;
    // `target` is trimmed; find it after the opening brackets.
    const targetStart = link.start + 2 + link.text.slice(2).indexOf(link.target);
    out.push({ targetStart, targetEnd: targetStart + link.target.length, target: link.target });
  }
  return out;
}

/**
 * #1618 slice 2 (cor:spc:020:05): rewrite the TARGET of every bare wikilink (`[[loc]]`, `[[loc|label]]`) that names the
 * renumbered spec or one of its descendants. A bare target names a node of the containing corpus (cor:urn:020:01), so it
 * needs no memory check. The bare form is kept (no qualification is added) and the label is never touched. Wikilinks in
 * code spans and fences are not links and are left alone (`findWikilinks`). A qualified target is a URN and is rewritten
 * by `rewriteCorpusReferences`, so it never matches here (its text does not start with a loc of the moved subtree).
 */
export function rewriteWikilinkTargets(text: string, fromLoc: string, toLoc: string): { text: string; count: number } {
  let out = '';
  let last = 0;
  let count = 0;
  for (const link of bareWikilinkTargets(text, fromLoc)) {
    const next = renumberedLoc(link.target, fromLoc, toLoc);
    if (next === null) continue;
    out += text.slice(last, link.targetStart) + next;
    last = link.targetEnd;
    count++;
  }
  return { text: count === 0 ? text : out + text.slice(last), count };
}

/** Where a citation appears as bare text, outside any URN reference. */
export interface TextCitationMatch {
  start: number;
  citation: string;
  /** A short window around the match, for a human to find it. */
  excerpt: string;
}

/**
 * Bare-text occurrences of any citation in the renumbered subtree (`fromLoc`
 * and its descendants): link labels, names, prose. Occurrences inside a
 * recognized URN are excluded, since the rewrite handles those. Bounded on both
 * sides by non-loc characters, so `pas:010` does not match inside `pas:0101`,
 * but DOES match `pas:010:01`'s prefix only as part of that longer citation.
 */
export function findTextCitations(
  text: string | null | undefined,
  pattern: RegExp,
  fromLoc: string,
): TextCitationMatch[] {
  if (!text) return [];
  const urnSpans: Array<readonly [number, number]> = findCorpusReferences(text, pattern).map((r) => [r.start, r.end] as const);
  // #1618 slice 2: a bare wikilink target into the moved subtree is rewritten by `rewriteWikilinkTargets`, so it is not a
  // bare-text citation; its label still is.
  for (const link of bareWikilinkTargets(text, fromLoc)) urnSpans.push([link.targetStart, link.targetEnd]);
  const insideUrn = (i: number) => urnSpans.some(([s, e]) => i >= s && i < e);
  // (@codex P2, #1453) A dot followed by an atom character continues the loc
  // (`pas:010.v2` is a different citation), while a dot ending a sentence
  // does not. Interior dots, underscores and dashes continue the atom only
  // when an alphanumeric end follows (`pas:010..v2`, not `pas:010...`).
  const re = new RegExp(`(?<![A-Za-z0-9._:-])${escapeRe(fromLoc)}(?::${ATOM})*(?![A-Za-z0-9_:-]|\\.[._-]*[A-Za-z0-9])`, 'g');
  const out: TextCitationMatch[] = [];
  for (const m of text.matchAll(re)) {
    if (insideUrn(m.index!)) continue;
    const from = Math.max(0, m.index! - 30);
    const to = Math.min(text.length, m.index! + m[0].length + 30);
    out.push({ start: m.index!, citation: m[0], excerpt: text.slice(from, to).replace(/\s+/g, ' ') });
  }
  return out;
}

/** A wikilink as written, with its target and offsets in the source field. */
export interface WikilinkMatch { start: number; end: number; text: string; target: string }

/**
 * Wikilinks outside fenced blocks and paired inline-code spans. Offsets are
 * retained so the read-side scan can suppress a duplicate URN in a link target.
 * This finder is deliberately separate from findCorpusReferences: renumber's
 * rewrite and bare-text report must keep their existing behavior in slice 1.
 */
export function findWikilinks(text: string | null | undefined): WikilinkMatch[] {
  if (!text || !text.includes('[[')) return [];
  const masked = text.split('');
  const segments: Array<[number, number]> = [];
  // Token line maps are computed after Markdown normalizes CRLF and CR to LF.
  // Keep the original offsets while using the same logical line boundaries.
  const lines = [...text.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)]
    .filter((match) => match[0].length > 0);
  const fencedLines = new Set<number>();
  const boundaries = new Set<number>([0, lines.length]);
  const tableLines = new Set<number>();
  for (const token of wikilinkMarkdown.parse(text, {})) {
    if (!token.map) continue;
    if (token.type === 'fence') {
      for (let line = token.map[0]; line < token.map[1]; line++) fencedLines.add(line);
    }
    if (token.type === 'inline' || token.type === 'tr_open') {
      boundaries.add(token.map[0]);
      boundaries.add(token.map[1]);
    }
    if (token.type === 'tr_open') {
      for (let line = token.map[0]; line < token.map[1]; line++) tableLines.add(line);
    }
  }
  let start = 0;
  for (let lineNumber = 0; lineNumber < lines.length; lineNumber++) {
    const line = lines[lineNumber];
    const offset = line.index!;
    const end = offset + line[0].length;
    if (boundaries.has(lineNumber) && start < offset) {
      segments.push([start, offset]);
      start = offset;
    }
    if (fencedLines.has(lineNumber)) {
      if (start < offset) segments.push([start, offset]);
      for (let i = offset; i < end; i++) if (masked[i] !== '\n' && masked[i] !== '\r') masked[i] = ' ';
      start = end;
    } else if (tableLines.has(lineNumber)) {
      // Each table cell is its own inline block. An unescaped pipe is a
      // delimiter even when it occurs between backticks in a table cell.
      for (let i = offset; i < end; i++) if (text[i] === '|') {
        let slashes = 0;
        for (let j = i - 1; j >= offset && text[j] === '\\'; j--) slashes++;
        if (slashes % 2 === 0) {
          if (start < i) segments.push([start, i]);
          start = i + 1;
        }
      }
    }
  }
  if (start < text.length) segments.push([start, text.length]);
  // Code spans may cross a line but never an inline block boundary. Pair
  // complete backtick runs of equal length; an unmatched run is literal.
  for (const [from, to] of segments) {
    const ticks = [...text.slice(from, to).matchAll(/`+/g)];
    const next = new Array<number>(ticks.length).fill(-1);
    const nextByLength = new Map<number, number>();
    for (let i = ticks.length - 1; i >= 0; i--) {
      const length = ticks[i][0].length;
      next[i] = nextByLength.get(length) ?? -1;
      nextByLength.set(length, i);
    }
    for (let i = 0; i < ticks.length; i++) {
      // A backslash escapes an opening delimiter in Markdown; inside a code
      // span, however, backslashes are literal and do not escape its closer.
      let backslashes = 0;
      for (let k = ticks[i].index! - 1; k >= 0 && text[from + k] === '\\'; k--) backslashes++;
      if (backslashes % 2) continue;
      const close = next[i];
      if (close < 0) continue;
      const end = from + ticks[close].index! + ticks[close][0].length;
      for (let k = from + ticks[i].index!; k < end; k++) if (masked[k] !== '\n') masked[k] = ' ';
      i = close;
    }
  }
  const result: WikilinkMatch[] = [];
  const pattern = /\[\[([^\[\]|\n]+?)(?:\|([^\[\]\n]*))?\]\]/g;
  for (const match of masked.join('').matchAll(pattern)) {
    const start = match.index!;
    result.push({ start, end: start + match[0].length, text: text.slice(start, start + match[0].length), target: match[1].trim() });
  }
  return result;
}
