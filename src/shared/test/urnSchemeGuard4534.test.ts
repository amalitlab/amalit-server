/**
 * hadron-server#4534: the URN scheme is named in one place, `src/shared/lib/urnScheme.ts`. This guard reads the source
 * and fails on a scheme spelled in code: in a pattern, in a prefix that is joined, cut or compared, or in SQL.
 *
 * Prose is allowed, because a person reads it and no code depends on it: comments, tool and field descriptions, and
 * messages that show an example URN. A string counts as prose when it has whitespace, unless the scheme in it is glued
 * to an interpolated value, or the string is handed to a text-matching method, to `RegExp` or to a SQL tag.
 *
 * It reads one literal at a time, and a chain of literals joined with `+` as one (`'hr' + 'n:'`). A scheme put together
 * any other way (`['hrn', 'node'].join(':')`, a character code) is not seen.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { emitEntityUrnV2, emitNodeUrnV2 } from '../lib/urnEmit.js';
import {
  ANY_SCHEME_PATTERN, ANY_SCHEME_PATTERN_IN_ANY_CASE, CURRENT_SCHEME_PATTERN, NODE_URN_PREFIX, anyUrnPrefixes, anyUrnTypePrefixPattern, currentUrnPrefixes,
  currentUrnTypePrefixPattern, hasAnyScheme, hasCurrentScheme, hasCurrentUrnPrefix, urnPrefix,
} from '../lib/urnScheme.js';

const SRC = join(__dirname, '..', '..');
const SCHEME_FILE = 'shared/lib/urnScheme.ts';

const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .map((f) => f.split(sep).join('/'))
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith('generated/') && !/(^|\/)test\//.test(f));

/** A scheme with its colon, not the tail of a longer word (`memoryUrn:`). */
const SCHEME = /(?<![A-Za-z0-9_])(?:ama|hrn|urn):/i;
/** The same, followed (after an optional type) by an interpolated value: `hrn:${type}`, `hrn:user:${handle}`. */
const SCHEME_GLUED_TO_VALUE = /(?<![A-Za-z0-9_])(?:ama|hrn|urn):(?:[a-z]+:+)?\0/i;
/** `[Hh][Rr][Nn]`, `[Uu][Rr][Nn]` and `[Aa][Mm][Aa]`, however the two cases are ordered. */
const SCHEME_AS_CLASSES = /\[[HhUu]{2}\]\[[Rr]{2}\]\[[Nn]{2}\]|\[[Aa]{2}\]\[[Mm]{2}\]\[[Aa]{2}\]/;
/** In a pattern the colon may stand outside a group: `(?:hrn|urn):`. */
const SCHEME_IN_PATTERN = /hrn|(?<![A-Za-z0-9_])(?:ama|urn)\)*:/i;
/** Regex syntax around a scheme: an anchor, a group or an alternation. */
const LOOKS_LIKE_PATTERN = /[\^|]|\(\?:|\)\??:/;
/**
 * What every check below needs somewhere in the file. Only such a file is parsed; a bare `urn` would match each `return`.
 * The last arm is two literals joined with `+`, whose pieces may split the scheme.
 */
const MAY_SPELL_SCHEME = /hrn|(?:ama|urn)\)*:|['"`]ama['"`]|\[[RrMm]{2}\]|['"`]\s*\+\s*['"`]/i;
const MATCHING_METHODS = new Set(['startsWith', 'endsWith', 'includes', 'indexOf', 'lastIndexOf', 'replace', 'replaceAll', 'split', 'match', 'matchAll', 'search']);

/** Whether the literal is an argument of a text-matching method or of `RegExp`. */
function isMatched(node: ts.Node): boolean {
  const call = node.parent;
  if (!call || !(ts.isCallExpression(call) || ts.isNewExpression(call)) || !call.arguments?.some((a) => a === node)) return false;
  const callee = call.expression;
  return ts.isPropertyAccessExpression(callee) ? MATCHING_METHODS.has(callee.name.text) : callee.getText() === 'RegExp';
}

/** The text of a `+` chain of string literals; any operand that is not a literal is one NUL. Always a string. */
function joinedLiterals(node: ts.Expression): string {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return joinedLiterals(node.left) + joinedLiterals(node.right);
  if (ts.isParenthesizedExpression(node)) return joinedLiterals(node.expression);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return '\0';
}

function spellsScheme(node: ts.Node): boolean {
  if (ts.isRegularExpressionLiteral(node)) return SCHEME_IN_PATTERN.test(node.text) || SCHEME_AS_CLASSES.test(node.text);
  let text: string;
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    // Only the outermost `+` of a chain: the chain joins into one text, each non-literal operand one NUL.
    if (node.parent && ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken) return false;
    text = joinedLiterals(node);
  } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text;
  // Each interpolated value becomes one NUL, which no source literal holds.
  else if (ts.isTemplateExpression(node)) text = node.head.text + node.templateSpans.map((s) => `\0${s.literal.text}`).join('');
  else return false;
  if (/^(?:ama|hrn)$/i.test(text) || SCHEME_AS_CLASSES.test(text) || SCHEME_GLUED_TO_VALUE.test(text)) return true;
  if (isMatched(node)) return SCHEME_IN_PATTERN.test(text);
  // A pattern kept in a value first, then handed to a SQL tag or a matcher elsewhere (#7865 SECURITY F2).
  if (LOOKS_LIKE_PATTERN.test(text) && !/\s/.test(text) && SCHEME_IN_PATTERN.test(text)) return true;
  if (!SCHEME.test(text)) return false;
  return !/\s/.test(text) || (node.parent && ts.isTaggedTemplateExpression(node.parent));
}

/** `line: source line` of every literal in `source` that spells a scheme in code. */
function offenders(source: string): string[] {
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (spellsScheme(node)) {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart());
      out.push(`${line + 1}: ${source.split('\n')[line]!.trim()}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

describe('#4534: the URN scheme is spelled in one place', () => {
  it('no code outside urnScheme.ts spells a scheme (use its helpers, or the library\'s composers and parsers)', () => {
    expect(files).toContain(SCHEME_FILE);
    // The walk must reach every module and the shared code, whatever the file count: a count floor goes stale, a missing
    // directory is a walk that stopped early.
    // A module that holds only test or generated files has no source to read, so only a module with source must show a file read.
    const modules = readdirSync(join(SRC, 'modules'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    expect(modules.length).toBeGreaterThan(0);
    const holdsSource = (m: string) => readdirSync(join(SRC, 'modules', m), { recursive: true, encoding: 'utf8' })
      .some((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !/(^|[\\/])(test|generated)[\\/]/.test(f));
    for (const m of modules.filter(holdsSource)) expect(files.some((f) => f.startsWith(`modules/${m}/`)), `no file of modules/${m} was read`).toBe(true);
    for (const dir of ['shared/', 'composition/']) expect(files.some((f) => f.startsWith(dir)), `no file of ${dir} was read`).toBe(true);
    const found = files.filter((f) => f !== SCHEME_FILE).flatMap((f) => {
      const source = readFileSync(join(SRC, f), 'utf8');
      return MAY_SPELL_SCHEME.test(source) ? offenders(source).map((o) => `src/${f}:${o}`) : [];
    });
    expect(found).toEqual([]);
  }, 60_000);

  it.each([
    ['a prefix test', "x.startsWith('hrn:node:')"],
    ['a legacy prefix test', "x.startsWith('urn:')"],
    ['a joined template', 'const u = `hrn:node:${m}:${l}`;'],
    ['a scheme before an interpolated type', 'const u = `hrn:${type}:x`;'],
    ['a joined string', "const u = 'hrn:node:' + m;"],
    ['a scheme joined from pieces', "const u = 'hr' + 'n:node:' + m;"],
    ['a bare scheme joined from pieces', "const s = 'h' + 'rn';"],
    ['a legacy scheme joined from pieces', "x.startsWith('ur' + 'n:')"],
    ['a URN composed inside a message', 'const m = `held by @${h} (hrn:user:${h})`;'],
    ['a pattern', 'const r = /^hrn:app:/;'],
    ['a pattern of both schemes', 'const r = /^(?:hrn|urn):mem:/i;'],
    ['a pattern of the legacy scheme', 'const r = /^urn:mem:/;'],
    ['a pattern built from text', 'const r = new RegExp(`^(?:hrn|urn):x ${y}`);'],
    ['a pattern spelled in character classes', "const r = '(?:[Hh][Rr][Nn]|[Uu][Rr][Nn]):x';"],
    ['a replace of library text', "m.replace('got hrn:memory:', 'got it')"],
    ['the bare scheme word', "const s = 'hrn';"],
    ['the new scheme in a prefix test', "x.startsWith('ama:node:')"],
    ['the new scheme in a pattern', 'const r = /^(?:ama|hrn|urn):mem:/i;'],
    ['the new scheme joined', 'const u = `ama:${type}:x`;'],
    ['the new bare scheme word', "const s = 'ama';"],
    ['SQL', "db.$queryRaw`SELECT 1 FROM t WHERE urn LIKE 'hrn:mem:%'`"],
    ['a pattern kept in a value for SQL', 'const pattern = `^((hrn|urn):node:)?${x}:`;'],
    ['the new scheme in a pattern kept in a value', "const p = '^(ama|hrn):mem:';"],
  ])('refuses %s', (_name, source) => {
    expect(MAY_SPELL_SCHEME.test(source)).toBe(true);
    expect(offenders(source).length).toBeGreaterThan(0);
  });

  it.each([
    ['a comment', '// hrn:node:<root>:<memory>:<loc>\nconst a = 1;'],
    ['a description', "z.string().describe('A node URN (hrn:node:<root>:<memory>:<loc>).')"],
    ['a printed label', 'const l = `urn: ${u}`;'],
    ['the field name', "const f = ['urn', 'name'];"],
    ['two words joined', "const l = 'the urn' + ' field';"],
    ['a list of argument names', 'const r = /^(?:urn|urns|ref)$|(?:Urn|Ref)$/;'],
  ])('allows %s', (_name, source) => {
    expect(offenders(source)).toEqual([]);
  });
});

describe('#4534: urnScheme.ts', () => {
  it('the emitted prefix is the one the library\'s composers write', () => {
    expect(emitEntityUrnV2('app', 'acme.com:ops').startsWith(urnPrefix('app'))).toBe(true);
    expect(emitNodeUrnV2('acme.com:notes', 'a:b')).toBe(`${urnPrefix('node')}acme.com:notes:a:b`);
  });

  it('the two reader sets differ by the legacy scheme alone', () => {
    // PR 2 of #4534: `ama:` joins both sets; `urn:` is still the only difference between them.
    expect(anyUrnPrefixes('app')).toEqual(['ama:app:', 'hrn:app:', 'urn:app:']);
    expect(currentUrnPrefixes('app')).toEqual(['ama:app:', 'hrn:app:']);
    const any = new RegExp(`^${ANY_SCHEME_PATTERN}:`), current = new RegExp(`^${CURRENT_SCHEME_PATTERN}:`), anyCase = new RegExp(`^${ANY_SCHEME_PATTERN_IN_ANY_CASE}:`);
    expect(['hrn:a', 'urn:a', 'HRN:a', 'arn:a', 'hrna', 'a', 'ama:a', 'AMA:a', 'amaa'].map((s) => [any.test(s), current.test(s), anyCase.test(s), hasCurrentScheme(s)])).toEqual([
      [true, true, true, true], [true, false, true, false], [false, false, true, false],
      [false, false, false, false], [false, false, false, false], [false, false, false, false],
      [true, true, true, true], [false, false, true, false], [false, false, false, false],
    ]);
  });

  it('hasCurrentUrnPrefix checks scheme and type, not the rest', () => {
    expect(['hrn:node:', 'hrn:node:a:b:c', 'urn:node:a:b:c', 'hrn:nodes:a', 'hrn:app:a:b', ' hrn:node:a', 'HRN:node:a'].map((s) => hasCurrentUrnPrefix(s, 'node')))
      .toEqual([true, true, false, false, false, false, false]);
  });

  it('the pattern builders: any scheme or the current ones, the type as given, the flags as asked', () => {
    expect(['hrn:node:a', 'urn:node:a', 'HRN:NODE:a', 'hrn:app:a'].map((s) => NODE_URN_PREFIX.test(s))).toEqual([true, true, true, false]);
    expect(['hrn:node:a', 'urn:node:a', 'HRN:node:a'].map((s) => anyUrnTypePrefixPattern('node', '').test(s))).toEqual([true, true, false]);
    expect(['hrn:node:a', 'urn:node:a', 'HRN:NODE:a'].map((s) => currentUrnTypePrefixPattern('node').test(s))).toEqual([true, false, true]);
  });

  // #7914 item 4: the builders' patterns are hoisted and shared, so a `g` or `y` flag would make `lastIndex` state.
  it.each(['g', 'y', 'gi', 'iy'])('the pattern builders refuse the stateful flag %s (#7914)', (flags) => {
    expect(() => anyUrnTypePrefixPattern('node', flags)).toThrow(/stateful/);
    expect(() => currentUrnTypePrefixPattern('node', flags)).toThrow(/stateful/);
  });

  it('a pattern from a builder gives the same answer on every call (no lastIndex state)', () => {
    const p = anyUrnTypePrefixPattern('node');
    expect([1, 2, 3].map(() => p.test('hrn:node:a'))).toEqual([true, true, true]);
    expect(p.lastIndex).toBe(0);
  });

  // #7914 item 3: the one "starts with any scheme" test, in place of three private copies (userRef, aiConfigRef,
  // identifierQuery). Each row is an input all three copies answered the same way.
  it.each([
    ['hrn:node:a', true], ['urn:node:a', true], ['ama:node:a', true], ['HRN:NODE:A', true], ['Urn:x', true],
    ['hrn:', true], ['hrn', false], ['', false], [' hrn:node:a', false], ['a@b.co', false], ['xhrn:node:a', false], ['hrn-node:a', false],
  ])('hasAnyScheme(%j) is %s', (value, expected) => {
    expect(hasAnyScheme(value)).toBe(expected);
  });
});
