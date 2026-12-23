/**
 * hadron-internal#153 — forward lookups over one text, for the body-end pass (`unterminatedHtml.ts`).
 *
 * A walk that moves forward asks the same question again and again: where is the next `>`, the next end tag, the next blank line? Between the
 * position a search started from and the place it found, the answer cannot change, so it is kept and given again. Each question keeps its last
 * answer under its own key: two places that look from positions far apart use two keys, so neither drops the other's answer.
 * The answers are the ones a fresh search gives. A caller that needs a match inside a bound compares the offsets itself.
 */

/**
 * Test seam: a count of the characters the searches of one {@link Lookups} read, handed in by a pin that bounds the work and not the wall clock.
 * Only the escape pass (`escapeUnterminatedHtml`) takes one; the `Lookups` of the fence-close path are built without, so what they read is in the
 * native count and on the clock, not in this one.
 */
export interface LookupMeter { chars: number }

/** What a search from `from` found: where (-1 for none). */
interface Kept { from: number; at: number }
/** What a pattern found: where it starts and the offset just past it. */
interface Found extends Kept { end: number }
/** Whether a search from `from` finds what `f` found. */
const holds = (f: Kept, from: number): boolean => from >= f.from && (f.at === -1 || from <= f.at);

export class Lookups {
  private readonly strings = new Map<string, Kept>();
  private readonly patterns = new Map<string, Found>();
  /** {@link tagEnd}: which walk read each offset between two attributes first, and where each walk's tag ended. */
  private walkAt: Int32Array | null = null;
  private readonly walkEnds: number[] = [0];
  /** {@link lineBreakBefore}: every line feed, in order. */
  private lineBreaks: number[] | null = null;
  /** {@link lineEndFrom}: each line end (LF, CRLF, a bare CR), and where each line starts. */
  private ends: { at: number[]; starts: number[] } | null = null;
  /** {@link shortestRunBefore}, per fence character: where each run of three or more starts, and the shortest run up to and including it. */
  private readonly runs = new Map<string, { at: number[]; min: number[] }>();

  /** {@link fenceClosedAfter}, per fence character: each line that is a run marked takes for a closer, and the longest such run from it on. */
  private readonly closers = new Map<string, { at: number[]; longest: number[] }>();

  /** {@link next}, per key: every match, in order. */
  private readonly lists = new Map<string, { at: number[]; end: number[] }>();
  /** {@link rawTagEnd}: as {@link walkAt} and {@link walkEnds}. */
  private rawWalkAt: Int32Array | null = null;
  private readonly rawWalkEnds: number[] = [0];

  /** {@link blankLineAfterBareCr}'s last answer. */
  private bareCrBlank: Kept | null = null;

  /** `meter`, when a pin hands one in, counts the characters every search of this object reads. */
  constructor(readonly text: string, private readonly meter?: LookupMeter) {}

  /** Test seam: a walk over the text that keeps its own answer says here how many characters it read. */
  walked(characters: number): void { this.read(characters); }

  private read(characters: number): void { if (this.meter !== undefined) this.meter.chars += characters; }

  /** `text.indexOf(needle, from)`. `caller` keeps callers that look from positions far apart from dropping each other's answer. */
  index(needle: string, from: number, caller = ''): number {
    const key = caller + needle;
    const known = this.strings.get(key);
    if (known !== undefined && holds(known, from)) return known.at;
    const at = this.text.indexOf(needle, from);
    this.read((at === -1 ? this.text.length : at) - from + 1);
    if (known === undefined) this.strings.set(key, { from, at });
    else { known.from = from; known.at = at; }
    return at;
  }

  /**
   * The first match of `re` (global, with no lookbehind) that starts at or after `from`: its offset (-1 for none) and the offset just past it.
   * `key` names the pattern. A pattern that is not global is refused: its `lastIndex` would be ignored and every search would start at 0.
   */
  match(key: string, re: RegExp, from: number): Readonly<Found> {
    assertGlobal(re);
    const known = this.patterns.get(key);
    if (known !== undefined && holds(known, from)) return known;
    re.lastIndex = from;
    const m = re.exec(this.text);
    re.lastIndex = 0;
    const found = { from, at: m === null ? -1 : m.index, end: m === null ? -1 : m.index + m[0].length };
    this.read((m === null ? this.text.length : found.end) - from + 1);
    this.patterns.set(key, found);
    return found;
  }

  /**
   * As {@link match}, for a caller whose positions go back and forth: every match of `re` is found once, so no order of questions costs a rescan.
   * `re` is global, and no match hides another that starts inside it. The list is kept under the pattern's own source and flags as well as `key`,
   * so two patterns under one key never share an answer. The first call reads the whole text once, and that is accepted: every later call is a
   * search of the list. A key whose pattern is one character has no use for the end of a match, and keeps none.
   */
  next(key: string, re: RegExp, from: number): { at: number; end: number } {
    assertGlobal(re);
    const listKey = `${key}\u0000${re.flags}\u0000${re.source}`;
    let list = this.lists.get(listKey);
    if (list === undefined) {
      list = { at: [], end: [] };
      const single = /^[^\\^$.*+?()[\]{}|]$/.test(re.source);
      for (const m of this.text.matchAll(re)) { list.at.push(m.index); if (!single) list.end.push(m.index + m[0].length); }
      this.read(this.text.length);
      this.lists.set(listKey, list);
    }
    let lo = 0;
    let hi = list.at.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list.at[mid]! < from) lo = mid + 1; else hi = mid; }
    if (lo === list.at.length) return NOT_FOUND;
    return { at: list.at[lo]!, end: list.end.length === 0 ? list.at[lo]! + 1 : list.end[lo]! };
  }

  /**
   * The first bare CR (no line feed right after it) at or after `from` that only spaces, tabs and CRs part from a line feed: where
   * `/\r(?!\n)[ \t\r]*\n/g` matches first, or -1. Each run of blanks and CRs is read once, not once per CR in it.
   */
  blankLineAfterBareCr(from: number): number {
    const known = this.bareCrBlank;
    if (known !== null && holds(known, from)) return known.at;
    let at = -1;
    for (let p = this.next('bare-cr', BARE_CR, from).at; p !== -1;) {
      const past = this.match('first-non-blank-or-cr', FIRST_NON_BLANK_OR_CR, p).at;
      if (past === -1) break;
      if (this.text[past] === '\n') { at = p; break; }
      p = this.next('bare-cr', BARE_CR, past).at;
    }
    this.bareCrBlank = { from, at };
    return at;
  }

  /**
   * The index just past the `>` that ends the tag whose name starts at `nameFrom`, as the raw reader of the pass reads one, or -1: the first `>`
   * outside a quoted value, where a quote opens a value when a `=` stands before it, at most seven blanks between, not before `nameFrom`. Two tags
   * that reach one offset outside a value end at the same place once both have {@link RAW_LOOKBACK} characters behind them, so the second stops there.
   */
  rawTagEnd(nameFrom: number): number {
    const { text } = this;
    const n = text.length;
    const seen = (this.rawWalkAt ??= new Int32Array(n + 1));
    const self = this.rawWalkEnds.length;
    this.rawWalkEnds.push(-1);
    let end = -1;
    for (let j = nameFrom; j < n; j += 1) {
      if (j - nameFrom >= RAW_LOOKBACK) {
        const walk = seen[j]!;
        if (walk !== 0) { end = this.rawWalkEnds[walk]!; break; }
        seen[j] = self;
      }
      this.read(1);
      const c = text[j];
      if (c === '>') { end = j + 1; break; }
      if ((c === '"' || c === "'") && /=[ \t\n\f\r]*$/.test(text.slice(Math.max(nameFrom, j - RAW_LOOKBACK), j))) {
        const { at } = this.next(c, c === '"' ? DOUBLE_QUOTE : SINGLE_QUOTE, j + 1);
        if (at === -1) break;
        j = at;
      }
    }
    this.rawWalkEnds[self] = end;
    return end;
  }

  /**
   * The index just past the `>` that ends the start or end tag whose name starts at `nameFrom`, or -1 when the tag never ends: a quote opens a
   * value only right after `=`, an unquoted value ends at a blank or `>`, and an unclosed value takes the rest of the text. Two tags that reach
   * one offset between attributes end at the same place, so the second stops there.
   */
  tagEnd(nameFrom: number): number {
    const { text } = this;
    const n = text.length;
    const seen = (this.walkAt ??= new Int32Array(n + 1));
    const self = this.walkEnds.length;
    this.walkEnds.push(-1);
    let end = -1;
    let p = nameFrom;
    while (p < n && !isBlank(text[p]!) && text[p] !== '/' && text[p] !== '>') p += 1;
    let steps = p - nameFrom;
    while (p < n) {
      const walk = seen[p]!;
      if (walk !== 0) { end = this.walkEnds[walk]!; break; }
      seen[p] = self;
      steps += 1;
      const ch = text[p];
      if (ch === '>') { end = p + 1; break; }
      p += 1;
      if (ch !== '=') continue;
      while (p < n && isBlank(text[p]!)) { p += 1; steps += 1; }
      const q = text[p];
      if (q === '"' || q === "'") {
        // An unclosed value takes the rest of the text, so no `>` ends the tag.
        const close = this.index(q, p + 1, 'value');
        p = close === -1 ? n : close + 1;
      } else {
        const to = this.match('value-end', VALUE_END, p).at;
        p = to === -1 ? n : to;
      }
    }
    this.read(steps);
    this.walkEnds[self] = end;
    return end;
  }

  /** The last line feed before `k`, or -1 for none. */
  lineBreakBefore(k: number): number {
    if (this.lineBreaks === null) {
      this.lineBreaks = [];
      for (let at = this.text.indexOf('\n'); at !== -1; at = this.text.indexOf('\n', at + 1)) this.lineBreaks.push(at);
    }
    let lo = 0;
    let hi = this.lineBreaks.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.lineBreaks[mid]! < k) lo = mid + 1; else hi = mid; }
    return lo === 0 ? -1 : this.lineBreaks[lo - 1]!;
  }

  /** Where each line starts; lines end at LF, CRLF and a bare CR, as in the readers. */
  lineStarts(): readonly number[] { return this.lineEnds().starts; }

  /** The next line end at or after `k` (the text's length for none), and the offset just past it (-1 for none). */
  lineEndFrom(k: number): { end: number; next: number } {
    const { at, starts } = this.lineEnds();
    let lo = 0;
    let hi = at.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (at[mid]! < k) lo = mid + 1; else hi = mid; }
    return lo === at.length ? { end: this.text.length, next: -1 } : { end: at[lo]!, next: starts[lo + 1]! };
  }

  private lineEnds(): { at: number[]; starts: number[] } {
    if (this.ends === null) {
      this.ends = { at: [], starts: [0] };
      for (const m of this.text.matchAll(LINE_END)) { this.ends.at.push(m.index); this.ends.starts.push(m.index + m[0].length); }
    }
    return this.ends;
  }

  /** The length of the shortest run of three or more of the fence character `c` that starts before `before` (a line's start); Infinity for none. */
  shortestRunBefore(c: string, before: number): number {
    let runs = this.runs.get(c);
    if (runs === undefined) {
      runs = { at: [], min: [] };
      let min = Infinity;
      for (const m of this.text.matchAll(c === '~' ? /~{3,}/g : /`{3,}/g)) { min = Math.min(min, m[0].length); runs.at.push(m.index); runs.min.push(min); }
      this.runs.set(c, runs);
    }
    let lo = 0;
    let hi = runs.at.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (runs.at[mid]! < before) lo = mid + 1; else hi = mid; }
    return lo === 0 ? Infinity : runs.min[lo - 1]!;
  }

  /**
   * Whether a line that starts after `lineStart` closes a fence that opened with `run`, as marked closes one: up to three spaces, the run or a
   * longer one, any backticks and tildes, spaces. A line that closes a run closes every shorter one, so the longest run ahead decides.
   */
  fenceClosedAfter(lineStart: number, run: string): boolean {
    const c = run[0]!;
    let closers = this.closers.get(c);
    if (closers === undefined) {
      closers = { at: [], longest: [] };
      const line = c === '~' ? /(?<=\n) {0,3}(?=(~{3,}))\1[~`]* *(?=\r?(?:\n|$))/g : /(?<=\n) {0,3}(?=(`{3,}))\1[~`]* *(?=\r?(?:\n|$))/g;
      for (const m of this.text.matchAll(line)) { closers.at.push(m.index); closers.longest.push(m[1]!.length); }
      for (let k = closers.longest.length - 2; k >= 0; k -= 1) closers.longest[k] = Math.max(closers.longest[k]!, closers.longest[k + 1]!);
      this.closers.set(c, closers);
    }
    let lo = 0;
    let hi = closers.at.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (closers.at[mid]! <= lineStart) lo = mid + 1; else hi = mid; }
    return lo < closers.at.length && closers.longest[lo]! >= run.length;
  }
}

const assertGlobal = (re: RegExp): void => { if (!re.global) throw new TypeError(`Lookups needs a global pattern, got ${re}`); };
const isBlank = (c: string): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
const LINE_END = /\r\n|\r|\n/g;
/** Where an unquoted attribute value ends. */
const VALUE_END = /[ \t\n\r\f>]/g;
const NOT_FOUND = { at: -1, end: -1 } as const;
/** {@link Lookups.blankLineAfterBareCr}: a CR with no line feed right after it, and the first character that is no space, tab or CR. */
const BARE_CR = /\r(?!\n)/g;
const FIRST_NON_BLANK_OR_CR = /[^ \t\r]/g;
/** How far back from a quote {@link Lookups.rawTagEnd} looks for the `=` that makes it open a value. */
const RAW_LOOKBACK = 8;
const DOUBLE_QUOTE = /"/g;
const SINGLE_QUOTE = /'/g;
