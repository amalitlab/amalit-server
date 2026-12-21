/**
 * hadron-internal#153 — the body-end pass answers its forward lookups from {@link Lookups}: what the pass writes is unchanged, and what it
 * reads grows with the body. The first is a comparison with the pass as it was before (`bodyEndReference.ts`, test support only). The second
 * counts characters in two ways: what the lookups say they read, up to 2 MB, and what the counted string searches and regular expressions
 * of the pass read, whoever calls them, over more shapes and up to 64 KB. What a count cannot see (the steps inside one search) is on the clock.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as reference from '../../test/bodyEndReference.js';
import { BODY_END_MAX_CHARS, lintSpec } from '../specLint.js';
import { stepFence } from './fences.js';
import { charsReadForTests, resetCharsReadForTests } from './lookups.js';
import * as pass from './unterminatedHtml.js';

const quiet = (): void => undefined;
const lookupReads = (body: string): number => {
  resetCharsReadForTests();
  pass.neutraliseBodyEnd(body, quiet);
  return charsReadForTests();
};
/**
 * What the built-in string searches and regular expressions read while `run` runs. A search counts from where it starts to the end of what it
 * finds, or to the end of the text. An anchored or sticky pattern that does not match counts as one: how far it got cannot be seen from here.
 */
function nativeReads(run: () => unknown): number {
  let chars = 0;
  const strings = String.prototype as unknown as Record<string, unknown>;
  const { indexOf, lastIndexOf, includes, trim, trimEnd, split } = String.prototype;
  const { exec } = RegExp.prototype;
  const whole = (native: (...args: never[]) => unknown) => function (this: string, ...args: never[]): unknown { chars += this.length; return native.apply(this, args); };
  const forward = (text: string, needle: string, from: number): number => {
    const at = indexOf.call(text, needle, from);
    chars += (at === -1 ? text.length : at) - Math.min(from, text.length) + 1;
    return at;
  };
  try {
    strings.indexOf = function (this: string, needle: string, from = 0): number { return forward(this, needle, from); };
    strings.includes = function (this: string, needle: string, from = 0): boolean { return forward(this, needle, from) !== -1; };
    strings.lastIndexOf = function (this: string, needle: string, from = Infinity): number {
      const at = lastIndexOf.call(this, needle, from);
      chars += Math.max(0, Math.min(from, this.length)) - Math.max(at, 0) + 1;
      return at;
    };
    strings.trim = whole(trim);
    strings.trimEnd = whole(trimEnd);
    strings.split = whole(split as (...args: never[]) => unknown);
    RegExp.prototype.exec = function (this: RegExp, text: string): RegExpExecArray | null {
      const from = this.global || this.sticky ? this.lastIndex : 0;
      const found = exec.call(this, text);
      if (found !== null) chars += found.index + found[0].length - from + 1;
      else chars += this.sticky || (this.source.startsWith('^') && !this.multiline) ? 1 : text.length - from + 1;
      return found;
    };
    run();
  } finally {
    Object.assign(strings, { indexOf, lastIndexOf, includes, trim, trimEnd, split });
    RegExp.prototype.exec = exec;
  }
  return chars;
}
/** `unit` repeated up to `size` characters, between a head and a tail. */
const filled = (unit: string, size: number, head = '', tail = ''): string => head + unit.repeat(Math.floor(size / unit.length)) + tail;

/** [label, the repeated unit, head, tail]. The first is the shape the issue names; each other one makes another lookup of the walk repeat. */
type Shape = [label: string, unit: string, head: string, tail: string];
const LOOKUP_SHAPES: Shape[] = [
  ['quoted pre lines', '> <pre>\n', '', ''],
  ['quoted pre lines, CRLF', '> <pre>\r\n', '', ''],
  ['pre lines closed at the end', '> <pre>\n', '', '> </pre>\n'],
  ['script lines whose literal end tag is at the end', '> <script></script >\n', '', '> </script>\n'],
  ['tags that end at one bracket', '<a ', '', '>'],
  ['tags that share one value', '<a/=', '', '>'],
  ['bare declarations before one bracket', '<!\n', '', '\n<!x>'],
  ['bare declarations before one hidden start', '<!\n', '', '\n<!x<script>'],
  ['bare declarations inside a pre block', '<! ', '<pre>\n', '\n\n<!x></pre>'],
  ['declarations on one line', '<!a ><b>', '', ''],
  ['block names with a slash', '<div/e<b\n', '', '>'],
];
/** Shapes whose work is not all in the lookups: hidden starts and their tails, code spans, fences, list items, definitions. */
const MORE_SHAPES: Shape[] = [
  ['a hidden start two lines down', '<!\n\n<textarea\nx>\n', '', ''],
  ['a hidden start with a tail in its paragraph', '<!\n\n<textarea x>a</textarea>\n\n', '', ''],
  ['a hidden start inside its line', 'a <!x y\n<title x> b\n\n', '', ''],
  ['a hidden start over two lines, balanced tail', '<!\n<title\nx> b <b>c</b>\n', '', ''],
  ['a hidden start behind an escaped one', '<!\n\n<textarea>\n', '<!&lt;style>\n', ''],
  ['backticks before one hidden start', '<! ` ', '<!&lt;style>\n', '<title x>'],
  ['bogus end tags that hide a start', '</ \n<title a>\n', '', ''],
  ['bogus comments on one line', 'a <!<b x ', '', ''],
  ['bare brackets before one start', '<![ ', '', '<title x>'],
  ['a type 1 end tag that ends a bogus comment', '<!\n\n</textarea>\n~~~x\n', '', ''],
  ['CDATA sections', '<![CDATA[ x ]]> ', '', ''],
  ['processing instructions', '<?x ?> ', '', ''],
  ['processing instructions that close at once', '<?>\n', '', ''],
  ['comments', '<!-- x --> ', '', ''],
  ['backtick runs with no closer', '` `` ``` ```` ', '', ''],
  ['backtick runs, one closer', '``a` ', '', '```'],
  ['code spans over a bare CR', '`a\r` <b>', '', ''],
  ['a code span over one run of bare CRs', '\r', '`', 'x` <b>'],
  ['a code span over one run of bare CRs that a line feed ends', '\r', '`', '\nx` <b>'],
  ['a code span over one run of bare CRs and blanks', '\r \t', '`', 'x` <b>'],
  ['code spans over runs of bare CRs', '`\r\r\r\r x` <b> ', '', ''],
  ['backtick fences', '```\na\n```\n<b>\n', '', ''],
  ['tilde fences', '~~~\na\n~~~\n<b>\n', '', ''],
  ['fences that open in list items', '- ~~~x\n', '', ''],
  ['fences in list items under a type 1 end tag', '- ~~~x\n  ~~~\n', '</pre>\n', ''],
  ['fences under type 1 end tags', '</pre>\n~~~\nx\n', '', ''],
  ['fences behind declarations', '<!x y>~~~\n~~~\n', '', ''],
  ['fences in quotes', '> ```\n> a\n', '', ''],
  ['tags in list items', '- <pre>\n  x\n', '', ''],
  ['tags on one line inside many quotes', '<b> ', '> '.repeat(500), ''],
  ['tags on one line inside many list items', '<b> ', '- '.repeat(500), ''],
  ['declarations under a definition', '[a]: /u\n<!x>\n', '', ''],
  ['declarations on one line under many definitions', '[a]: /u\n', '', '<!x>'.repeat(300)],
  ['declarations under a lone equals sign', 'a\n=\n<!x y>\n', '', ''],
  ['block names that hide a start', '<div/x="<xmp>">\n', '', ''],
  // Each hidden start is read on by a raw reader of its own, from inside what the one before took for one token.
  ['hidden starts, a comment that never ends', 'a <!<script></script>`<!--`\n', '', ''],
  ['hidden starts, a comment that ends far off', 'a <!<script></script>`<!--`\n', '', '-->'],
  ['hidden starts, a comment that ends before a long text', 'a <!<script></script>`<!--`\n', '', `-->${'x '.repeat(2000)}`],
  ['hidden starts, a raw element that never ends', 'a <!<script></script>`<style>`\n', '', ''],
  ['hidden starts, a raw element that ends far off', 'a <!<script></script>`<style>`\n', '', '</style>'],
  ['hidden starts, a quoted value that never ends', "a <!<script></script>`<b x='`\n", '', ''],
  ['hidden starts, a tag that runs through every line', 'a <!<script></script>`<b x="" y="`\n', '', ''],
  ['bogus end tags, a comment that never ends', 'a </<script></script>`<!--`\n', '', ''],
  // Several openers end at one `>`, and what is asked about it reads far.
  ['openers of one start, a long plain tail', '<! ', '<!&lt;style>\n', `\n<title\nx>\n<b>${'x '.repeat(2000)}</b>`],
  ['openers of one start, long blanks before it', '<! ', '<!&lt;style>\n', `\n${' '.repeat(4000)}<title x>\n<b>`],
  ['openers above one comment line', 'a <! ', '', '\n<!-->'],
  ['a bare declaration above many fences', '\n~~~\n', '<!\n', '<textarea>'],
];

/** A shape whose two halves grow together, so a search from the first half that reads on through the second shows. */
const twoParts = (size: number): string => `${filled('<title\n|</script>', size / 2)}\`\`\`${filled('<![CDATA[</ \n\n', size / 2)}`;

/** The work grows with the body: no faster (a tenth is left for the head and the tail), and not so much slower that part of the body went unread. */
function expectGrowth(work: number, first: number, times: number): void {
  expect(work / first).toBeLessThan(times * 1.1);
  expect(work / first).toBeGreaterThan(times * 0.5);
}

describe('what the pass reads grows with the body', () => {
  // Each size is compared with the first. The small ones come first, so a count that grows faster fails there and the large ones are not tried.
  const LOOKUP_SIZES = [8_000, 32_000, 128_000, 512_000, 2_000_000];
  it.each(LOOKUP_SHAPES)('the lookups: %s', (_label, unit, head, tail) => {
    const first = lookupReads(filled(unit, LOOKUP_SIZES[0]!, head, tail));
    expect(first).toBeGreaterThan(0);
    for (const size of LOOKUP_SIZES.slice(1)) expectGrowth(lookupReads(filled(unit, size, head, tail)), first, size / LOOKUP_SIZES[0]!);
  }, 60_000);

  const NATIVE_SIZES = [4_000, 16_000, 64_000];
  it.each([...LOOKUP_SHAPES, ...MORE_SHAPES])('every search and pattern: %s', (_label, unit, head, tail) => {
    const work = NATIVE_SIZES.map((size) => { const body = filled(unit, size, head, tail); return nativeReads(() => pass.neutraliseBodyEnd(body, quiet)); });
    NATIVE_SIZES.forEach((size, k) => { expectGrowth(work[k]!, work[0]!, size / NATIVE_SIZES[0]!); });
  }, 60_000);

  it('title lines, then a fence and CDATA lines: two parts that grow together', () => {
    const work = NATIVE_SIZES.map((size) => { const body = twoParts(size); return nativeReads(() => pass.neutraliseBodyEnd(body, quiet)); });
    NATIVE_SIZES.forEach((size, k) => { expectGrowth(work[k]!, work[0]!, size / NATIVE_SIZES[0]!); });
  }, 60_000);

  it('the count sees a search that is repeated', () => {
    const work = [2_000, 8_000].map((size) => nativeReads(() => reference.neutraliseBodyEnd(filled('> <pre>\n', size), quiet)));
    expect(work[1]! / work[0]!).toBeGreaterThan(8);
  }, 60_000);

  it('quotes that deepen line by line', () => {
    // Every line is inside the quotes of all lines above it. Twice the lines are four times the characters.
    const deepening = (lines: number): string => Array.from({ length: lines }, (_, k) => `${'> '.repeat(k + 1)}<script></script>\n`).join('');
    const [small, large] = [deepening(100), deepening(800)];
    // The lookups read less than the body here (they grow with the lines), so only the upper bound applies.
    expect(lookupReads(large) / lookupReads(small)).toBeLessThan((large.length / small.length) * 1.1);
  }, 60_000);

  it.each(['~', '`'])('a long run of %s that closes no fence', (ch) => {
    // A pattern's steps cannot be counted, so this one is on the clock: a pattern that gives the run back takes over ten seconds here.
    const line = `${ch.repeat(100_000)}x`;
    const start = performance.now();
    expect(stepFence(line, { ch, len: 3 }, 'marked')).toEqual({ open: { ch, len: 3 }, fenceLine: false });
    expect(performance.now() - start).toBeLessThan(2_000);
  }, 60_000);

  // What a pattern does inside one search is no count either: every shape is on the clock as well, at twice the largest counted size. The
  // slowest took under 0.7 s here; one that reads its body once per character of it takes over twenty.
  it.each([...LOOKUP_SHAPES, ...MORE_SHAPES])('on the clock: %s', (_label, unit, head, tail) => {
    const body = filled(unit, 128_000, head, tail);
    const start = performance.now();
    pass.neutraliseBodyEnd(body, quiet);
    expect(performance.now() - start).toBeLessThan(5_000);
  }, 60_000);

  it('a bare declaration above very many fences', () => {
    // On the clock too: comparing two texts reads both and is no search, so the count does not see it. It took over ten seconds here.
    const start = performance.now();
    pass.neutraliseBodyEnd(filled('\n~~~\n', 512_000, '<!\n', '<textarea>'), quiet);
    expect(performance.now() - start).toBeLessThan(5_000);
  }, 60_000);
});

describe('the output is the one the pass gave before', () => {
  const expectSame = (body: string): void => {
    const [before, after] = [reference, pass].map((m) => {
      let noCloser = 0;
      // Both passes throw on a few bodies (hadron-internal#159): that is an outcome to compare, too.
      try {
        const escaped = m.escapeUnterminatedHtml(body);
        const scans = m.scansOfLastCallForTests();
        return { escaped, scans, whole: m.neutraliseBodyEnd(body, () => { noCloser += 1; }), closeScans: m.scansOfLastCloseForTests(), noCloser };
      } catch (error) { return { threw: String(error) }; }
    });
    if (JSON.stringify(after) !== JSON.stringify(before)) expect({ body, ...after }).toEqual({ body, ...before });
  };

  it.each([...LOOKUP_SHAPES, ...MORE_SHAPES])('for a long body: %s', (_label, unit, head, tail) => {
    for (const size of [8_000, 32_000]) expectSame(filled(unit, size, head, tail));
  }, 60_000);
  it('for a long body: title lines, then a fence and CDATA lines', () => {
    for (const size of [8_000, 32_000]) expectSame(twoParts(size));
  }, 60_000);
  it('escapes what stands at the end of a body of 1 MB', () => {
    const long = filled('> <pre>\n', 1_000_000);
    expect(pass.escapeUnterminatedHtml(`${long}\nx <a`)).toBe(`${long}\nx &lt;a`);
  }, 60_000);

  const bodies = pinnedBodies();
  it('for every body the tests beside this one hold', () => {
    expect(bodies.length).toBeGreaterThan(2000);
    bodies.forEach(expectSame);
  }, 60_000);

  it.each(['<a x=1\fy="a>b', '<a x=1\fy="a>b">', 'a <b x=1\fy=">" '])('for a value that ends at a form feed: %j', (body) => { expectSame(body); });

  // Each kept answer is asked for twice here, and the second question has another answer than the first. Generated bodies hardly ever do that.
  it.each([
    ['the opener`s kind', '<!\n\n[a]: u "<!x, </ q<style x<title>"\n'],
    ['the first start after the opener', '<!\n\nq <!x,`<title x` <! <title>\n'],
    ['the paragraph before a start', '<!\n\nq <!x,q <!\np\nq <title>\n'],
    ['the paired run before a start', '<!\n\nq <!x, ` <! <title>\n\n`\n'],
    ['the definition above', '[a]: /u\n<!x>\n\n[b]: /u x y\n<!x<title>\n'],
    ['the definition above, the other way round', '[b]: /u x y\n<!x>\n\n[a]: /u\n<!x<title>\n'],
    ['the equals sign above', '<!x y>\n\n=\n<!x y>~~~\n'],
    ['the equals sign above, the other way round', '=\n<!x y>\n\n<!x y>~~~\n'],
    ['the fence behind a bogus comment', '<!\n\n</pre>\n\n<!\n\n</pre>\n~~~x\n'],
    ['the start a bare bracket hides', '<![ x>\n\n<![ <!x \n<title>\n'],
    ['the list item in a paragraph', '> e\n> <?x?>\n\n> - a\n> > <?x?><!<title>\n'],
    ['the list item in a paragraph, the other way round', '> - a\n> > <?x?>\n\n> > e\n> > <?x?><!<title>\n'],
    ['the end of a container', '<pre>\n- \n1. <?>\n1. <!<title>>\n'],
    ['a blank line after a bare CR', '`\r \nx <a`'],
    ['the blank line after a bare CR', '`\r \nb` c <a` d'],
  ])('for a second question about %s', (_label, body) => { expectSame(body); });

  it.each([1, 2, 3, 4])('for a generated corpus, seed %i', (seed) => {
    const next = corpus(seed, bodies);
    for (let n = 0; n < 6000; n += 1) expectSame(next());
  }, 60_000);
});

describe('Node.specLint keeps its own bound', () => {
  const lint = (content: string): string[] =>
    lintSpec({ loc: 'cor:api:120:03', name: 'Format: X [cor:api:120:03]', role: 'spec.format', content }).map((f) => f.rule);
  it('judges a body of the most characters it takes and says so about a longer one', () => {
    const longest = filled('> <pre>\n', BODY_END_MAX_CHARS);
    expect(longest).toHaveLength(BODY_END_MAX_CHARS);
    expect(lint(longest)).toEqual([]);
    // It reads the body and does not only pass it: the same length with an open tag at its end is a finding.
    expect(lint(`${longest.slice(0, -6)}\n\nx <a`)).toEqual(['BODY_END_UNTERMINATED']);
    expect(lint(`${longest}> x`)).toEqual(['BODY_END_NOT_CHECKED']);
  }, 60_000);
});

/** The string literals of the body-end tests in this folder that hold markup. */
function pinnedBodies(): string[] {
  const folder = dirname(fileURLToPath(import.meta.url));
  const found = new Set<string>();
  for (const file of readdirSync(folder).filter((f) => f.endsWith('.test.ts'))) {
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) return;
      if (ts.isStringLiteralLike(node) && node.text.length < 6000 && /[<`~]/.test(node.text)) found.add(node.text);
      node.forEachChild(visit);
    };
    visit(ts.createSourceFile(file, readFileSync(join(folder, file), 'utf8'), ts.ScriptTarget.Latest, false));
  }
  return [...found];
}

/** Bodies from a seed: runs of fragments, a few fragments repeated, and the pinned bodies with small edits. */
function corpus(seed: number, pins: readonly string[]): () => string {
  let state = seed;
  const rnd = (): number => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return ((state >>> 8) & 0xffffff) / 0x1000000; };
  const pick = <T>(from: readonly T[]): T => from[Math.floor(rnd() * from.length)]!;
  const some = (most: number): string => { let out = ''; for (let k = 1 + Math.floor(rnd() * most); k > 0; k -= 1) out += pick(FRAGMENTS); return out; };
  return () => {
    const kind = rnd();
    if (kind < 0.35) {
      let body = pick(pins);
      for (let k = 1 + Math.floor(rnd() * 3); k > 0; k -= 1) {
        const at = Math.floor(rnd() * (body.length + 1));
        const edit = rnd();
        body = edit < 0.5 ? body.slice(0, at) + pick(FRAGMENTS) + body.slice(at)
          : edit < 0.75 ? body.slice(0, at) + body.slice(at + 1 + Math.floor(rnd() * 4))
            : body + pick(['', '\n', '\n\n']) + pick(pins);
      }
      return body;
    }
    return kind < 0.65 ? some(3) + some(4).repeat(2 + Math.floor(rnd() * 6)) + some(4) : some(rnd() < 0.2 ? 60 : 14);
  };
}
const FRAGMENTS = [
  '<a', '<b>', '</b>', '</', '<!--', '-->', '<![CDATA[', ']]>', '<?', '?>', '<?>', '<!x', '<!x ', '<!x>', '<!-->', '<!>', '<!', '<![', '>', "'", '"',
  '=', '="', "='", ' ', '  ', '    ', '\t', '\f', 'x', 'a b', '<script>', '</script>', '</script ', '</script >', '<textarea>', '</textarea>', '</textarea',
  '<pre>', '</pre>', '<pre', '</pre >', '<title>', '</title>', '<style>', '</style>', '<style ', '<style\n', '<xmp>', '</xmp>', '<template>',
  '</template>', '<plaintext>', '<div>', '</div>', '<div/', '<div/x', '<div\t', '<div ', '<p>', '<span x>', '\n', '\n', '\n', '\n\n', '\r\n',
  '\r\n\r\n', '\r', '\n> ', '\n> > ', '\n>', '\n- ', '\n1. ', '\n2) ', '\n-', '\n  ', '\n   ', '\n    ', '\n# h', '\n===\n', '\n---\n', '\n***\n', '`',
  '``', '```', '\n```\n', '\n```a\n', '\n~~~\n', '\n~~~', '\n~~~~\n', '\n  ```\n', '\n  ~~~x\n', '~', '\\', '\\\\', '[a]: /u', '[a]:', '[', '](', ']',
  '&lt;', '<!&lt;style>', '</&lt;xmp>', '|', '|-|-|', 'é', '<!DOCTYPE html>', '<x@y.z>', '<ht:a>', '`', '> <pre>\n', '> <!<style>\n', '<!\n',
  '<!<style>', '<div/e<b ', '<a ', '`a` ', '- a\n', '  ~~~x\n', '</pre>\n',
];
