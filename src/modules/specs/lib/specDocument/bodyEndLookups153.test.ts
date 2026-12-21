/**
 * hadron-internal#153 — the body-end pass answers its forward lookups from {@link Lookups}: what the pass writes is unchanged, and what its
 * lookups read grows with the body. The first is a comparison with the pass as it was before (`bodyEndReference.ts`, test support only); the
 * second counts the characters read, not the time taken.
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
const read = (body: string): number => {
  resetCharsReadForTests();
  pass.neutraliseBodyEnd(body, quiet);
  return charsReadForTests();
};
/** `unit` repeated up to `size` characters, between a head and a tail. */
const filled = (unit: string, size: number, head = '', tail = ''): string => head + unit.repeat(Math.floor(size / unit.length)) + tail;

describe('what the lookups read grows with the body', () => {
  // Linear is 4 for the first three steps and 3.9 for the last; the margin is for the head and the tail. The small sizes come first, so a
  // count that grows faster fails there and the large ones are not tried.
  const SIZES = [8_000, 32_000, 128_000, 512_000, 2_000_000];
  it.each(SHAPES())('%s', (_label, unit, head, tail) => {
    const first = read(filled(unit, SIZES[0]!, head, tail));
    expect(first).toBeGreaterThan(0);
    for (const size of SIZES.slice(1)) expect(read(filled(unit, size, head, tail)) / first).toBeLessThan((size / SIZES[0]!) * 1.1);
  }, 60_000);

  it('quotes that deepen line by line', () => {
    // Every line is inside the quotes of all lines above it. Twice the lines are four times the characters.
    const deepening = (lines: number): string => Array.from({ length: lines }, (_, k) => `${'> '.repeat(k + 1)}<script></script>\n`).join('');
    const [small, large] = [deepening(100), deepening(400)];
    expect(read(large) / read(small)).toBeLessThan((large.length / small.length) * 1.1);
  });

  it('a long run that closes no fence', () => {
    // A pattern's steps cannot be counted, so this one is on the clock: a pattern that gives the run back takes over ten seconds here.
    const line = `${'~'.repeat(100_000)}x`;
    const start = performance.now();
    expect(stepFence(line, { ch: '~', len: 3 }, 'marked')).toEqual({ open: { ch: '~', len: 3 }, fenceLine: false });
    expect(performance.now() - start).toBeLessThan(2_000);
  }, 60_000);
});

/** [label, the repeated unit, head, tail]. The first is the shape the issue names; each other one makes another lookup of the walk repeat. */
function SHAPES(): Array<[string, string, string, string]> {
  return [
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
}

describe('the output is the one the pass gave before', () => {
  const same = (body: string): void => {
    const [before, after] = [reference, pass].map((m) => {
      let noCloser = 0;
      const escaped = m.escapeUnterminatedHtml(body);
      const scans = m.scansOfLastCallForTests();
      return { escaped, scans, whole: m.neutraliseBodyEnd(body, () => { noCloser += 1; }), closeScans: m.scansOfLastCloseForTests(), noCloser };
    });
    if (JSON.stringify(after) !== JSON.stringify(before)) expect({ body, ...after }).toEqual({ body, ...before });
  };

  const bodies = pinnedBodies();
  it('for every body the tests beside this one hold', () => {
    expect(bodies.length).toBeGreaterThan(2000);
    bodies.forEach(same);
  }, 60_000);

  it.each(['<a x=1\fy="a>b', '<a x=1\fy="a>b">', 'a <b x=1\fy=">" '])('for a value that ends at a form feed: %j', (body) => { same(body); });

  it.each([1, 2, 3, 4])('for a generated corpus, seed %i', (seed) => {
    const next = corpus(seed, bodies);
    for (let n = 0; n < 6000; n += 1) same(next());
  }, 60_000);
});

describe('Node.specLint keeps its own bound', () => {
  const lint = (content: string): string[] =>
    lintSpec({ loc: 'cor:api:120:03', name: 'Format: X [cor:api:120:03]', role: 'spec.format', content }).map((f) => f.rule);
  it('judges a body of the most characters it takes and says so about a longer one', () => {
    const longest = filled('> <pre>\n', BODY_END_MAX_CHARS);
    expect(longest).toHaveLength(BODY_END_MAX_CHARS);
    expect(lint(longest)).toEqual([]);
    expect(lint(`${longest}> x`)).toEqual(['BODY_END_NOT_CHECKED']);
  });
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
