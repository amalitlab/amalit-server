/**
 * hadron-server#8229 (cor:urn:030:01): the organization URN roots, former and current, are named in one place,
 * `src/shared/lib/urnScheme.ts`. This guard reads the source and fails on a former root spelled in code elsewhere: a
 * literal with no whitespace (a value: a URN, a root, a key), a literal handed to a text-matching method or to `RegExp`,
 * and a regex literal. Such code would compare with, build or look up the old root and miss what the move rewrote.
 *
 * Prose is allowed, because a person reads it and no code depends on it: comments, and strings with whitespace such as
 * descriptions and messages that show an example URN. The ~3,100 citations of the old root in comments and SDL
 * descriptions move in a generated follow-up; they are read through the parser rule meanwhile.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..', '..');
const ROOT_FILE = 'shared/lib/urnScheme.ts';
/** The former root, as text and as a pattern source (`hadronmemory\.com`), in any case. */
const FORMER_ROOT = /hadronmemory(?:\\*\.|\[\.\])com/i;
const MATCHING_METHODS = new Set(['startsWith', 'endsWith', 'includes', 'indexOf', 'lastIndexOf', 'replace', 'replaceAll', 'split', 'match', 'matchAll', 'search']);

const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .map((f) => f.split(sep).join('/'))
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith('generated/') && !/(^|\/)test\//.test(f));

function isMatched(node: ts.Node): boolean {
  const call = node.parent;
  if (!call || !(ts.isCallExpression(call) || ts.isNewExpression(call)) || !call.arguments?.some((a) => a === node)) return false;
  const callee = call.expression;
  return ts.isPropertyAccessExpression(callee) ? MATCHING_METHODS.has(callee.name.text) : callee.getText() === 'RegExp';
}

/** Each place in `source` where a former root is spelled in code, as `file:line text`. */
export function formerRootsInCode(file: string, source: string): string[] {
  if (!FORMER_ROOT.test(source)) return [];
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const at = (node: ts.Node, text: string) => `${file}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${text.slice(0, 80)}`;
  const visit = (node: ts.Node): void => {
    if (ts.isRegularExpressionLiteral(node) && FORMER_ROOT.test(node.text)) hits.push(at(node, node.text));
    const pieces: string[] = [];
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) pieces.push(node.text);
    if (ts.isTemplateExpression(node)) pieces.push(node.head.text, ...node.templateSpans.map((s) => s.literal.text));
    const text = pieces.join('\0');
    if (pieces.length > 0 && FORMER_ROOT.test(text) && (!/\s/.test(text) || isMatched(node))) hits.push(at(node, text));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe('#8229 the former organization root is spelled only in urnScheme.ts', () => {
  it('no code outside urnScheme.ts spells it', () => {
    const hits = files.filter((f) => f !== ROOT_FILE).flatMap((f) => formerRootsInCode(f, readFileSync(join(SRC, f), 'utf8')));
    expect(hits).toEqual([]);
  });

  it('urnScheme.ts does (the guard reads the right tree)', () => {
    expect(formerRootsInCode(ROOT_FILE, readFileSync(join(SRC, ROOT_FILE), 'utf8'))).not.toEqual([]);
  });

  it.each([
    ["const r = 'hadronmemory.com';", 1],
    ["const u = `hrn:org:hadronmemory.com:${slug}`;", 1],
    ["if (x.startsWith('hadronmemory.com is old')) {}", 1],
    ['const p = /^hadronmemory\\.com:/;', 1],
    ["const p = new RegExp('HadronMemory\\\\.com');", 1],
    ["// hadronmemory.com in a comment\nconst d = 'Pass hrn:mem:hadronmemory.com:dev or a name';", 0],
    ["const other = 'hadronmemory.community-x';", 1],
    ["const fine = 'us.amalit.ai:dev';", 0],
  ])('reads %s as %i hit(s)', (source, count) => {
    expect(formerRootsInCode('x.ts', source as string)).toHaveLength(count as number);
  });
});
