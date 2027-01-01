/** #2301/#1246: reproducible review population, not a truth checker or the lost historical "114" scan.
 * Run: node scripts/audit-sdl-claims2301.mjs [git-ref] > claims.json
 * Reads the frozen source with git, resolves the static template (its parts and constants, from the same ref), then
 * parses the GraphQL descriptions. Each row names the file and line the description was written at.
 * Includes absolute/dated words and standalone numbers or word quantities followed by a noun-like word;
 * excludes digits immediately following #, :, or an identifier (issue/citation atoms).
 * False positives remain review candidates, never findings. No DB access or source mutation.
 */
import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { parse, visit } from 'graphql';

export const CLAIM_PATTERN = /\b(?:only|always|never|today|currently)\b|(?<![#:\w])\b\d+\b(?![:\w])|\b(?:one|two|three|four|five|six|seven|eight|nine|ten)\s+[A-Za-z][A-Za-z-]*/i;
const REFUSED = 'Expected a static typeDefs template';
/** One step through a literal as written: an escape (a line continuation included), a line end, or a plain run. */
const SOURCE_UNIT = /\\(?:\r\n|u\{[^}]*\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[^])|\r\n|[\r\n\u2028\u2029]|[^\\\r\n\u2028\u2029]+/g;
/** How many characters of the literal's text a unit stands for: a continuation none, a plain run all of them. */
const textLength = (unit) => {
  if (unit[0] !== '\\') return unit === '\r\n' ? 1 : unit.length;
  if (/^\\[\r\n\u2028\u2029]/.test(unit)) return 0;
  return unit.startsWith('\\u{') && parseInt(unit.slice(3, -1), 16) > 0xffff ? 2 : 1;
};
/**
 * The source line of each character of a string or template literal's text. The text alone cannot tell: an escaped
 * newline is a line of the SDL but not of the file, and a line continuation the reverse.
 */
function linesOf(node, file, path) {
  const start = node.getStart(file) + 1;
  const end = node.end - (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) ? 2 : 1);
  const lines = [];
  for (const { 0: unit, index } of file.text.slice(start, end).matchAll(SOURCE_UNIT)) {
    const line = file.getLineAndCharacterOfPosition(start + index).line + 1;
    for (let n = textLength(unit); n > 0; n--) lines.push(line);
  }
  if (lines.length !== node.text.length) throw new Error(`${REFUSED}: cannot map the text of ${node.getText(file).slice(0, 80)} in ${path} to its lines.`);
  return lines;
}
/**
 * The SDL `typeDefs` holds, as segments that each know their file and line (#6160). Resolves only what is static:
 * literals, templates, `+`, `[…].join('…')`, and a `const` of the same file or of a relative import, which `read(path)`
 * supplies from the same ref. Anything else is refused, so an incomplete SDL is never audited.
 */
export function staticTypeDefs(source, path = TYPEDEFS_PATHS[0], read = (p) => { throw new Error(`${REFUSED}: ${p} is not readable here.`); }) {
  const files = new Map();
  const load = (p) => {
    if (!files.has(p)) files.set(p, ts.createSourceFile(p, p === path ? source : read(p), ts.ScriptTarget.Latest, true));
    return files.get(p);
  };
  const constant = (p, name, seen) => {
    const key = `${p}#${name}`;
    if (seen.includes(key)) throw new Error(`${REFUSED}: ${name} is defined by itself.`);
    const file = load(p);
    for (const statement of file.statements) {
      if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
        for (const d of statement.declarationList.declarations) {
          if (d.initializer && d.name.getText(file) === name) return resolve(p, d.initializer, [...seen, key]);
        }
      }
      if (!ts.isImportDeclaration(statement) || !statement.moduleSpecifier.text.startsWith('.')) continue;
      const named = statement.importClause?.namedBindings;
      const hit = named && ts.isNamedImports(named) && named.elements.find((e) => e.name.text === name);
      if (hit) return constant(posix.join(posix.dirname(p), statement.moduleSpecifier.text.replace(/\.js$/, '.ts')), (hit.propertyName ?? hit.name).text, [...seen, key]);
    }
    throw new Error(`${REFUSED}: ${name} is not a constant of ${p}.`);
  };
  const resolve = (p, node, seen) => {
    const file = load(p);
    const at = (n) => [{ text: n.text, path: p, lines: linesOf(n, file, p) }];
    if (ts.isStringLiteralLike(node)) return at(node);
    if (ts.isNumericLiteral(node)) {
      return [{ text: node.text, path: p, lines: Array(node.text.length).fill(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1) }];
    }
    if (ts.isIdentifier(node)) return constant(p, node.text, seen);
    if (ts.isTemplateExpression(node)) {
      return [...at(node.head), ...node.templateSpans.flatMap((s) => [...resolve(p, s.expression, seen), ...at(s.literal)])];
    }
    // `+` joins text only when a side is text: two numbers would add.
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && [node.left, node.right].some((n) => ts.isStringLiteralLike(n) || ts.isTemplateExpression(n))) {
      return [...resolve(p, node.left, seen), ...resolve(p, node.right, seen)];
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'join'
      && ts.isArrayLiteralExpression(node.expression.expression) && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0])) {
      return node.expression.expression.elements.flatMap((e, i) => [...(i ? at(node.arguments[0]) : []), ...resolve(p, e, seen)]);
    }
    throw new Error(`${REFUSED}: cannot resolve ${node.getText(file).slice(0, 80)} in ${p}.`);
  };
  return constant(path, 'typeDefs', []);
}
export function scanClaims(source, path = TYPEDEFS_PATHS[0], read = undefined) {
  const segments = staticTypeDefs(source, path, read);
  const sdl = segments.map((s) => s.text).join('');
  /** The file and line a character of the joined SDL was written at. */
  const locate = (offset) => {
    let start = 0;
    for (const s of segments) {
      if (offset < start + s.text.length) return { path: s.path, line: s.lines[offset - start] };
      start += s.text.length;
    }
    throw new Error(`offset ${offset} is past the end of the SDL`);
  };
  const rows = [];
  visit(parse(sdl), {
    enter(node, _key, _parent, _path, ancestors) {
      if (!node.description || !CLAIM_PATTERN.test(node.description.value)) return;
      const enclosing = [...ancestors].reverse().find(value => value && !Array.isArray(value) && value.name && /Type(?:Definition|Extension)$/.test(value.kind ?? ''));
      const field = [...ancestors].reverse().find(value => value && !Array.isArray(value) && value.kind === 'FieldDefinition');
      const coord = enclosing
        ? node.kind === 'InputValueDefinition' && field
          ? `${enclosing.name.value}.${field.name.value}(${node.name.value}:)`
          : `${enclosing.name.value}.${node.name.value}`
        : node.name?.value ?? '<schema>';
      rows.push({ ...locate(node.description.loc.start), coord, text: node.description.value });
    },
  });
  return rows;
}
/**
 * Where typeDefs.ts lives, newest layout first (#6160): after the folder move (#6156), then before it. A ref is read
 * from whichever path it has, so the default pre-move ref and a current head both run.
 */
export const TYPEDEFS_PATHS = ['src/composition/api/graphql/schema/typeDefs.ts', 'src/api/graphql/schema/typeDefs.ts'];
/** The SDL is well over 1 MiB, execFileSync's default buffer, so a current head needs a larger one. */
const GIT_BUFFER = 256 * 1024 * 1024;
const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: GIT_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] });
const showAt = (sha) => (path) => git(['show', `${sha}:${path}`]);
export function typeDefsPathAt(sha) {
  const path = TYPEDEFS_PATHS.find((p) => { try { git(['cat-file', '-e', `${sha}:${p}`]); return true; } catch { return false; } });
  if (!path) throw new Error(`no typeDefs.ts at ${sha} (looked in ${TYPEDEFS_PATHS.join(', ')})`);
  return path;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ref = process.argv[2] ?? 'cef136bb';
  const sha = git(['rev-parse', '--verify', `${ref}^{commit}`]).trim();
  const path = typeDefsPathAt(sha);
  const rows = scanClaims(showAt(sha)(path), path, showAt(sha));
  console.log(JSON.stringify({ instrument: 'sdl-claims-v1-2301', sha, pattern: CLAIM_PATTERN.source, count: rows.length, rows }, null, 2));
}
