/**
 * #5109 — spec content lint, the server half of hadron-cli#3127 (business rules live in the server, cor:api:240:01).
 *
 * Three checks, all pure functions of one node's stored text, so they are computed on read, never stored, and a
 * client that reads the node's findings is judged by the node's own read gate (the field hangs off `Node`):
 *
 *  1. STRUCTURAL (ERROR). A Rule spec needs a non-empty `## Why We Need This Rule` section
 *     (authority: specs-engineer-system:authoring:rule:template). A spec that is retired (tagged `superseded`, or
 *     carrying the retirement banner `retirementBanner` writes) is not law: this check and check 3 skip it.
 *  2. BODY END (ERROR, #7388; cor:spc:030:02 (a), Decided by Holger 2026-11-25). A spec body may not end inside an
 *     unterminated raw-HTML construct or an open code fence: it would swallow the next part of the assembled document.
 *     Judged by the assembly's own pass (`judgeBodyEnd`), over the same text: the part above the closing `---`. A retired spec is judged too
 *     (#7719): it is the shape of the text, not its authority, that this check is about.
 *     Known limitation (#8211, closed as a documented limitation on Petra's ruling, chat #207941; pinned in
 *     `unterminatedHtml8211.test.ts`, #8678). Item 9 of #6600 (a bare `- ` marker with one blank under a spaced break, then fences,
 *     the last fence line only marked) is KEPT by the pass and so NOT refused: marked loses the next anchor, CommonMark and
 *     markdown-it keep it. Escaping the last fence line would rescue it, but the walk's marked model over-reports: on 20,000
 *     random bodies of that shape it rewrote 666, of which 416 kept their anchor on main, so a live fence in a real body would
 *     turn into text for nothing. Item 11 (a fence under a block quote that holds a list) is escaped, and marked still loses
 *     the anchor; the quote family loses 0.6% (main keeps 99.4% of 2,000 bodies). If a real body is hit by either, reopen
 *     #8211 with the sample.
 *  3. SENTENCE (WARNING). In a spec body above the `---` divider, a sentence that restricts something and gives no
 *     reason in its paragraph or through a link to a ruling or a Why section is reported with the sentence (authority:
 *     the platform owner's rule of 2026-11-24, hrn:node:hadronmemory.com:hadron-dev-team-shared:decisions:
 *     2026-11-24-holger-ruling-limiting-rules-need-a-reason). It has false positives, so it never rises above a warning
 *     here; the word lists below are the whole of what "restricts" and "reason" mean.
 *
 * A node that is not a spec has no findings. A spec not written in the authoring frame (a legacy `cor:... — title`
 * heading) is still a spec: it is recognised by its role or its citation-shaped loc, not by its heading.
 */

import { RETIREMENT_BANNER_LINE } from './retireSpecText.js';
import { judgeBodyEnd, splitAtClosingRule } from './specDocument/render.js';

export type SpecLintRule = 'RULE_WHY_MISSING' | 'RULE_WHY_EMPTY' | 'BODY_END_UNTERMINATED' | 'BODY_END_NOT_CHECKED' | 'LIMIT_WITHOUT_REASON';
export type SpecLintSeverity = 'ERROR' | 'WARNING';

export interface SpecLintFinding {
  /** The spec's citation (its loc). */
  citation: string;
  rule: SpecLintRule;
  severity: SpecLintSeverity;
  message: string;
  /** The offending sentence for LIMIT_WITHOUT_REASON; null for a structural finding. */
  sentence: string | null;
  /** 1-based line of the sentence's paragraph, of the Why heading, or of the unterminated construct; null when there is none to point at. */
  line: number | null;
}

export interface SpecLintSubject {
  loc: string;
  name?: string | null;
  role?: string | null;
  tags?: readonly string[] | null;
  content: string | null;
}

export const SPEC_LINT_MAX_FINDINGS = 200;
const SENTENCE_MAX_CHARS = 300;
const CONSTRUCT_MAX_CHARS = 60;
/**
 * #7388 — the longest body (the part above the closing `---`) whose end is judged. A longer one gets a WARNING that says it was not checked,
 * never a silent pass. The largest spec of the platform corpus is 100,486 characters (2026-12-21). Measured at this length (2026-12-21, one dev
 * machine, best of five): about 14 ms for the slowest of ten hard shapes (nested fences, open comments and tags, links, character references),
 * 4 to 11 ms for the others. What the test enforces is not that figure but a bound: each of those shapes at this length is judged in less than the
 * whole request budget below (`BODY_END_REQUEST_BUDGET_MS`, about a hundred times the figure), so only a change in kind breaks it.
 */
export const BODY_END_MAX_CHARS = 128_000;
/**
 * #7388 — the time one request may spend judging body ends: it can read many specs, or one under many aliases. Once it is spent, the request's
 * remaining specs get the "not checked" WARNING; the first is always judged, so reading a spec alone gives its answer. A retired spec is judged too
 * and so spends the budget: many of them can push the live specs after them into that WARNING (#7780). The 200 largest specs of
 * the platform corpus take about a tenth of a second together.
 */
export const BODY_END_REQUEST_BUDGET_MS = 2_000;
export interface BodyEndBudget { spentMs: number; now: () => number }
/** The clocks tests have put in place, the last one reading; none means the real one. A stack, so two overlapping replacements restore in any order. */
const clockStack: { now: () => number }[] = [];
const currentClock = (): (() => number) => clockStack.at(-1)?.now ?? (() => performance.now());
/**
 * The clock a new budget reads, taken when the budget is made: a budget made before a replacement keeps the clock it started with. A test replaces
 * it for its own budgets only, never the process's `performance.now`; call the result to take that replacement away (in any order with others).
 */
export function useBodyEndClock(now: () => number): () => void {
  const entry = { now };
  clockStack.push(entry);
  return () => { const at = clockStack.indexOf(entry); if (at !== -1) clockStack.splice(at, 1); };
}
export const newBodyEndBudget = (now: () => number = currentClock()): BodyEndBudget => ({ spentMs: 0, now });
const SUPERSEDED_TAG = 'superseded';
const WHY_HEADING = /^##[ \t]+Why We Need This Rule[ \t]*#*[ \t]*$/i;
/** A retirement banner sits under the title; a spec that merely quotes one further down is not retired. */
const BANNER_WITHIN_LINES = 12;
const CITATION_LOC = /^[a-z]{3}:[a-z]{2,4}(?::\d+)+$/;

/** True for a node the spec lint applies to: a `spec.*` role, or a loc shaped like a corpus citation. */
export function isSpecSubject(s: SpecLintSubject): boolean {
  return (s.role ?? '').startsWith('spec.') || CITATION_LOC.test(s.loc);
}

function isRuleSpec(s: SpecLintSubject): boolean {
  return s.role === 'spec.rule' || /^Rule:\s/.test(s.name ?? '');
}

function isRetired(s: SpecLintSubject, lines: string[]): boolean {
  return (s.tags ?? []).includes(SUPERSEDED_TAG) || lines.slice(0, BANNER_WITHIN_LINES).some((l) => RETIREMENT_BANNER_LINE.test(l));
}

/** True for each line that is inside a fenced code block (the fence lines themselves included). One scan, shared. */
function fencedLines(lines: string[]): boolean[] {
  const out: boolean[] = new Array(lines.length).fill(false);
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) { out[i] = true; fenced = !fenced; } else out[i] = fenced;
  }
  return out;
}

/** Line index of the first `---` divider outside a fence, or -1. */
function dividerLine(lines: string[], fenced: boolean[]): number {
  for (let i = 0; i < lines.length; i++) if (!fenced[i] && /^---\s*$/.test(lines[i])) return i;
  return -1;
}

/**
 * The Why section: from its heading (outside a fence) to the next heading of level 1 or 2 or the divider, so a `###`
 * subheading is inside it. The section reader and the sentence reader share this one boundary.
 */
function isSectionEnd(line: string): boolean {
  return /^#{1,2}[ \t]/.test(line) || /^---\s*$/.test(line);
}

/** Remove `<!-- ... -->` spans in one pass; an unclosed opener ends the text there (a lazy regex would rescan per opener). */
function stripHtmlComments(text: string): string {
  let out = '';
  let from = 0;
  for (;;) {
    const open = text.indexOf('<!--', from);
    if (open < 0) return out + text.slice(from);
    out += text.slice(from, open);
    const close = text.indexOf('-->', open + 4);
    if (close < 0) return out;
    from = close + 3;
  }
}

function whySection(lines: string[], fenced: boolean[]): { found: boolean; headingLine: number; body: string } {
  const at = lines.findIndex((l, i) => !fenced[i] && WHY_HEADING.test(l));
  if (at < 0) return { found: false, headingLine: -1, body: '' };
  const out: string[] = [];
  for (let i = at + 1; i < lines.length; i++) {
    if (!fenced[i] && isSectionEnd(lines[i])) break;
    out.push(lines[i]);
  }
  return { found: true, headingLine: at, body: out.join('\n') };
}

// What "restricts something" means: the issue's list and its forms. Word-bounded and case-insensitive.
const RESTRICTS = new RegExp(
  '\\b(?:exclud(?:e|es|ed|ing)|never|refus(?:e|es|ed|al|als|ing)|only|must not|may not|not allowed|not permitted|'
  + 'hidden|hide|hides|forbid|forbids|forbidden|prohibit|prohibits|prohibited|cannot|can not|can’t|can\'t)\\b',
  'i',
);

// What counts as a reason in the same paragraph. A link to a ruling or a Why section marks the sentence justified
// elsewhere (see LINK_TARGET_REASON).
const REASON = new RegExp(
  '\\b(?:because|so that|since(?!\\s+(?:v?\\d|the\\s+\\d))|why|to keep|to prevent|to avoid|in order to|otherwise|which is why|as a result of)\\b',
  'i',
);
const LINK_TARGET_REASON = /ruling|decision|why/i;
const WHY_SECTION_MENTION = /Why We Need This Rule/i;

/**
 * Single pass over one paragraph: the text with every `[[wikilink]]`, `](markdown link)` and `inline code` span blanked
 * (so a dot inside one never ends a sentence), and the targets of the links. Linear: once a closer is not found
 * after some point it cannot be found after any later point, so an unclosed opener never rescans the rest.
 */
function scanSpans(text: string): { masked: string; linkTargets: string[] } {
  const linkTargets: string[] = [];
  const chars = text.split('');
  const closers = { wiki: true, paren: true, tick: true };
  const blank = (from: number, to: number) => { for (let k = from; k < to; k++) chars[k] = 'x'; };
  let i = 0;
  while (i < text.length) {
    if (closers.wiki && text.startsWith('[[', i)) {
      const end = text.indexOf(']]', i + 2);
      if (end < 0) closers.wiki = false;
      else { linkTargets.push(text.slice(i + 2, end)); blank(i, end + 2); i = end + 2; continue; }
    } else if (closers.paren && text.startsWith('](', i)) {
      const end = text.indexOf(')', i + 2);
      if (end < 0) closers.paren = false;
      else { linkTargets.push(text.slice(i + 2, end)); blank(i, end + 1); i = end + 1; continue; }
    } else if (closers.tick && text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end < 0) closers.tick = false;
      else { blank(i, end + 1); i = end + 1; continue; }
    }
    i++;
  }
  return { masked: chars.join(''), linkTargets };
}

interface Paragraph { line: number; text: string }

/** Paragraphs of the body above the divider: blank-line separated, one per list item, with code, headings,
 *  tables and the Why section left out (the Why section is the reason, not a restriction needing one). */
function paragraphs(lines: string[], fenced: boolean[], endExclusive: number): Paragraph[] {
  const out: Paragraph[] = [];
  let cur: Paragraph | null = null;
  let inWhy = false;
  const flush = () => { if (cur && cur.text.trim()) out.push(cur); cur = null; };
  for (let i = 0; i < endExclusive; i++) {
    const l = lines[i];
    if (fenced[i]) { flush(); continue; }
    if (/^#{1,6}[ \t]/.test(l)) {
      flush();
      // Only a level 1 or 2 heading ends the Why section (the same boundary whySection uses).
      if (isSectionEnd(l)) inWhy = WHY_HEADING.test(l);
      continue;
    }
    if (inWhy) continue;
    if (!l.trim()) { flush(); continue; }
    if (/^\s*\|/.test(l) || /^\s*<[^>]*>\s*$/.test(l)) { flush(); continue; }
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(l)) {
      flush();
      cur = { line: i + 1, text: l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '') };
    } else if (cur) {
      cur.text += ' ' + l.trim();
    } else {
      cur = { line: i + 1, text: l.trim() };
    }
  }
  flush();
  return out;
}

function sentencesOf(text: string, masked: string): string[] {
  const out: string[] = [];
  let from = 0;
  const re = /[.!?](?=\s|$)/g;
  for (let m = re.exec(masked); m; m = re.exec(masked)) {
    out.push(text.slice(from, m.index + 1).trim());
    from = m.index + 1;
  }
  if (text.slice(from).trim()) out.push(text.slice(from).trim());
  return out.filter(Boolean);
}

/** #7388 — the finding for a body whose end the assembled document would have to repair, or null. */
function bodyEndFinding(s: SpecLintSubject, content: string, budget: BodyEndBudget): SpecLintFinding | null {
  const notChecked = (why: string): SpecLintFinding => ({
    citation: s.loc, rule: 'BODY_END_NOT_CHECKED', severity: 'WARNING', sentence: null, line: null,
    message: `The end of the spec body was not checked for an unterminated raw-HTML construct or code fence: ${why}`,
  });
  // The stored text, not normalised lines: the pass reads a bare CR and a CRLF its own way.
  const { body } = splitAtClosingRule(content);
  if (body.length > BODY_END_MAX_CHARS) return notChecked(`the body is longer than ${BODY_END_MAX_CHARS} characters.`);
  if (budget.spentMs >= BODY_END_REQUEST_BUDGET_MS) return notChecked('this request had already spent its time on other specs. Read this spec on its own to check it.');
  const startedAt = budget.now();
  let judged: ReturnType<typeof judgeBodyEnd>;
  try { judged = judgeBodyEnd(content); } finally { budget.spentMs += budget.now() - startedAt; }
  const { unterminated, opensAt } = judged;
  if (!unterminated) return null;
  let where = '';
  let line: number | null = null;
  if (opensAt) {
    const shown = opensAt.line.replace(/\r$/, '');
    const construct = shown.slice(opensAt.column);
    where = ` It opens at "${construct.length > CONSTRUCT_MAX_CHARS ? `${construct.slice(0, CONSTRUCT_MAX_CHARS - 1)}…` : construct}".`;
    // The pass reads the body as the document shows it (its title and extra blank lines gone) and hands back the stored line it came from, counted
    // the way the other findings count (a CRLF and a bare CR each end a line; the pass itself ends a line at LF only); null when it cannot say.
    line = opensAt.storedLine;
  }
  return {
    citation: s.loc, rule: 'BODY_END_UNTERMINATED', severity: 'ERROR', sentence: null, line,
    message: `The spec body ends inside an unterminated raw-HTML construct or code fence, which would swallow the next part of the assembled document.${where} Close it, or write it as code.`,
  };
}

/** `budget` is shared by the specs of one request ({@link BODY_END_REQUEST_BUDGET_MS}); without one, the spec has its own. */
export function lintSpec(s: SpecLintSubject, budget: BodyEndBudget = newBodyEndBudget()): SpecLintFinding[] {
  if (!isSpecSubject(s)) return [];
  // A node with no text is an unwritten spec (a placeholder), not a malformed one: nothing to lint.
  if (s.content === null || s.content.trim() === '') return [];
  const lines = s.content.replace(/\r\n?/g, '\n').split('\n');
  // A retired spec is not law, so its Why section and its restricting sentences are not judged; the shape of its text still is, because the
  // assembled document shows a retired Feature's body first and an open end there swallows the next part (#7719, cor:spc:030:02).
  const bodyEnd = bodyEndFinding(s, s.content, budget);
  if (isRetired(s, lines)) return bodyEnd ? [bodyEnd] : [];
  const fenced = fencedLines(lines);
  const findings: SpecLintFinding[] = [];

  if (isRuleSpec(s)) {
    const why = whySection(lines, fenced);
    const stripped = stripHtmlComments(why.body).trim();
    if (!why.found) {
      findings.push({
        citation: s.loc, rule: 'RULE_WHY_MISSING', severity: 'ERROR', sentence: null, line: null,
        message: 'A Rule spec needs a "## Why We Need This Rule" section.',
      });
    } else if (stripped === '') {
      findings.push({
        citation: s.loc, rule: 'RULE_WHY_EMPTY', severity: 'ERROR', sentence: null, line: why.headingLine + 1,
        message: 'The "## Why We Need This Rule" section is empty.',
      });
    }
  }

  if (bodyEnd) findings.push(bodyEnd);

  const divider = dividerLine(lines, fenced);
  const end = divider < 0 ? lines.length : divider;
  for (const p of paragraphs(lines, fenced, end)) {
    const { masked, linkTargets } = scanSpans(p.text);
    if (REASON.test(p.text) || WHY_SECTION_MENTION.test(p.text) || linkTargets.some((t) => LINK_TARGET_REASON.test(t))) continue;
    for (const sentence of sentencesOf(p.text, masked)) {
      if (!RESTRICTS.test(sentence)) continue;
      if (findings.length >= SPEC_LINT_MAX_FINDINGS) return findings;
      findings.push({
        citation: s.loc, rule: 'LIMIT_WITHOUT_REASON', severity: 'WARNING', line: p.line,
        sentence: sentence.length > SENTENCE_MAX_CHARS ? sentence.slice(0, SENTENCE_MAX_CHARS - 1) + '…' : sentence,
        message: 'This sentence restricts something and gives no reason: no because/so that/since/why in its paragraph and no link to a ruling or a Why section.',
      });
    }
  }
  return findings;
}
