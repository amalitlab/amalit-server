/**
 * #7519: what a composition source file imports, read with the TypeScript parser, for the pins that keep the
 * composition off a module's files (`specsThroughManifest6896`, `coreThroughManifest6896`).
 *
 * A specifier is resolved as the compiler resolves it (so a path alias in `tsconfig.json` is followed), and a
 * repository-root path (`src/…`) counts as well. Read: `import` and `export … from` (named, default, namespace, `*`),
 * `import x = require()`, `require()`, `import()` with a string or a template, and `import('…')` in a type.
 *
 * Each import carries the names it takes from the module, by their names there (`a as b` is `a`). A whole module taken
 * into a variable (`import * as x`, `const x = await import(…)`) carries the members used on it, and `*` when the
 * variable is used any other way, because nobody can tell what is then taken.
 */
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

export interface ImportOf {
  /** The path from the repository root, without extension (`src/modules/core/module`); a bare package as written. */
  readonly target: string;
  /** The target is only the fixed head of a template: the file it reaches is chosen at run time. */
  readonly partial: boolean;
  /** The names taken; `*` for "any of them". Empty for a side-effect import. */
  readonly names: readonly string[];
}

/** Whether an import reaches a file under `dir` (`src/modules/specs/`), or may, when its path is chosen at run time. */
export function reaches(i: ImportOf, dir: string): boolean {
  return i.target.startsWith(dir) || (i.partial && dir.startsWith(i.target));
}

let repoOptions: ts.CompilerOptions | undefined;
function compilerOptions(): ts.CompilerOptions {
  if (!repoOptions) {
    const { config } = ts.readConfigFile(resolve(REPO, 'tsconfig.json'), ts.sys.readFile);
    repoOptions = ts.parseJsonConfigFileContent(config, { ...ts.sys, readDirectory: () => [] }, REPO).options;
  }
  return repoOptions;
}

function targetOf(specifier: string, file: string, options: ts.CompilerOptions): string {
  const resolved = ts.resolveModuleName(specifier, file, options, ts.sys).resolvedModule;
  const path = resolved && !resolved.isExternalLibraryImport ? resolved.resolvedFileName
    : specifier.startsWith('.') ? resolve(dirname(file), specifier)
    : specifier.startsWith('src/') ? resolve(REPO, specifier)
    : null;
  if (path === null) return specifier;
  return relative(REPO, path).split(sep).join('/').replace(/\.(d\.ts|ts|js)$/, '');
}

/** The name a property access, element access or binding element takes; `*` when it cannot be read. */
function nameOf(node: ts.Node | undefined): string {
  return node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : '*';
}

/** The names a destructuring pattern takes from a module. */
function patternNames(pattern: ts.ObjectBindingPattern): string[] {
  return pattern.elements.map((el) => (el.dotDotDotToken ? '*' : nameOf(el.propertyName ?? el.name)));
}

/** What is taken from a module held in the variable `binding`, read from every use of it in the file. */
function membersUsed(source: ts.SourceFile, binding: ts.Identifier): string[] {
  const out = new Set<string>();
  const walk = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === binding.text && node !== binding) {
      const p = node.parent;
      if (ts.isPropertyAccessExpression(p) && p.expression === node) out.add(p.name.text);
      else if (ts.isElementAccessExpression(p) && p.expression === node) out.add(nameOf(p.argumentExpression));
      else if (ts.isQualifiedName(p) && p.left === node) out.add(p.right.text);
      else if (ts.isVariableDeclaration(p) && p.initializer === node && ts.isObjectBindingPattern(p.name)) patternNames(p.name).forEach((n) => out.add(n));
      // A property or member that only shares the name is not a use of the variable.
      else if (!((ts.isPropertyAccessExpression(p) || ts.isPropertyAssignment(p) || ts.isPropertySignature(p)) && p.name === node)) out.add('*');
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return [...out];
}

/** The names taken from the value of an `import()` or `require()` call, by what the code around it does with it. */
function namesOfCall(source: ts.SourceFile, call: ts.CallExpression): string[] {
  let node: ts.Node = call;
  while (ts.isAwaitExpression(node.parent) || ts.isParenthesizedExpression(node.parent)) node = node.parent;
  const p = node.parent;
  if (ts.isPropertyAccessExpression(p) && p.expression === node && p.name.text !== 'then') return [p.name.text];
  if (ts.isElementAccessExpression(p) && p.expression === node) return [nameOf(p.argumentExpression)];
  if (ts.isVariableDeclaration(p) && p.initializer === node) {
    if (ts.isObjectBindingPattern(p.name)) return patternNames(p.name);
    if (ts.isIdentifier(p.name)) return membersUsed(source, p.name);
  }
  return ['*'];
}

export function importsOf(file: string, text: string = readFileSync(file, 'utf8'), options: ts.CompilerOptions = compilerOptions()): ImportOf[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: ImportOf[] = [];
  const add = (specifier: string, names: readonly string[], partial = false) =>
    out.push({ target: targetOf(specifier, file, options), partial, names });
  const walk = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const names = clause?.name ? ['default'] : [];
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) names.push(...membersUsed(source, bindings.name));
      else if (bindings) names.push(...bindings.elements.map((el) => (el.propertyName ?? el.name).text));
      add(node.moduleSpecifier.text, names);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.exportClause;
      add(node.moduleSpecifier.text, clause && ts.isNamedExports(clause) ? clause.elements.map((el) => (el.propertyName ?? el.name).text) : ['*']);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteralLike(node.moduleReference.expression)) {
      add(node.moduleReference.expression.text, membersUsed(source, node.name));
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      add(node.argument.literal.text, [node.qualifier ? node.qualifier.getText(source).split('.')[0] : '*']);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) add(arg.text, namesOfCall(source, node));
      else if (arg && ts.isTemplateExpression(arg)) add(arg.head.text, namesOfCall(source, node), true);
      // A path held in a variable names no file here.
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return out;
}
