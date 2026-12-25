/**
 * #5015: the inventory the node write-door guard (`src/modules/auth/lib/ownerLimits/writeDoorsGuard5016.test.ts`) compares with its
 * table. Every node insert (`.node.create|createMany|createManyAndReturn|upsert(`) and every `writeNodeCore(` call under
 * `src`, keyed by file and ENCLOSING FUNCTION (never by line, so drift does not fail the guard), parsed with the
 * TypeScript compiler so a comment or a string that names a writer is not a site. Fixtures are excluded by place:
 * `*.test.ts`, `src/test/**`, `src/lib/grants/*Fixtures*.ts`. Not seen: a raw SQL insert, a destructured `node` delegate.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

/** Run from the repository root (vitest's and pnpm's working directory). */
const REPO_ROOT = process.cwd();
export const SRC_ROOT = join(REPO_ROOT, 'src');

export interface WriteSite {
  /** `src/...` path, `/`-separated. */
  file: string;
  /** The two nearest named enclosing functions, methods or properties, outer first (`<module>` at top level). */
  fn: string;
  kind: 'insert' | 'writeNodeCore';
  /** For `writeNodeCore`: the literal `ownerLimit` it states, or `?` when not a string literal. */
  ownerLimit?: string;
  /** #5019: the literal `sizeCeiling` it states, or `?`. */
  sizeCeiling?: string;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'generated' || entry === 'node_modules') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

export const isFixturePath = (rel: string): boolean =>
  /^src\/(?:modules\/[^/]+|shared|composition|tools\/gh)\/test\//.test(rel) || /^src\/modules\/platform\/lib\/grants\/[^/]*Fixtures[^/]*\.ts$/.test(rel);

function nameOf(node: ts.Node): string | null {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) return node.name.getText();
  // `export const amalitCreateNode: RunToolDef = { execute: async … }`: the object names its methods.
  if (ts.isObjectLiteralExpression(node) && ts.isVariableDeclaration(node.parent)) return node.parent.name.getText();
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    if (ts.isFunctionExpression(node) && node.name) return node.name.getText();
    const p = node.parent;
    if (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) return p.name.getText();
    // #6360: `createNode: claimingDoor(claimOf, async (…) => …)` is still the door its property names.
    if (ts.isCallExpression(p) && p.expression.getText() === 'claimingDoor' && ts.isPropertyAssignment(p.parent)) return p.parent.name.getText();
    // A handler passed to a registration call whose first argument names it: `server.tool('amalit_create_node', …, async () => …)`.
    if (ts.isCallExpression(p) && p.arguments[0] && ts.isStringLiteral(p.arguments[0])) {
      const callee = ts.isPropertyAccessExpression(p.expression) ? p.expression.name.text : p.expression.getText();
      return `${callee}(${p.arguments[0].text})`;
    }
  }
  return null;
}

/** The two nearest named enclosing functions, outer first (`amalitCreateNode.execute`), so a generic name is qualified. */
function enclosingFn(node: ts.Node): string {
  const names: string[] = [];
  for (let n: ts.Node | undefined = node.parent; n && names.length < 2; n = n.parent) {
    const name = nameOf(n);
    if (name) names.push(name);
  }
  return names.length ? names.reverse().join('.') : '<module>';
}

/** `x.node.create(` and friends, whatever `x` is (`db`, `tx`, `ctx.db`, `client`). */
const INSERT_METHODS = new Set(['create', 'createMany', 'createManyAndReturn', 'upsert']);
function isNodeInsert(call: ts.CallExpression): boolean {
  const e = call.expression;
  if (!ts.isPropertyAccessExpression(e) || !INSERT_METHODS.has(e.name.text)) return false;
  const target = e.expression;
  return ts.isPropertyAccessExpression(target) && target.name.text === 'node';
}

function optionOf(call: ts.CallExpression, option: string): string {
  for (const arg of call.arguments) {
    if (!ts.isObjectLiteralExpression(arg)) continue;
    for (const p of arg.properties) {
      if (ts.isPropertyAssignment(p) && p.name.getText() === option) {
        return ts.isStringLiteral(p.initializer) ? p.initializer.text : '?';
      }
    }
  }
  return '?';
}

export function scanWriteSites(): WriteSite[] {
  const out: WriteSite[] = [];
  for (const full of walk(SRC_ROOT)) {
    const file = relative(REPO_ROOT, full).replace(/\\/g, '/');
    if (isFixturePath(file)) continue;
    const text = readFileSync(full, 'utf8');
    if (!/\.node\.(create|createMany|createManyAndReturn|upsert)\s*\(|writeNodeCore\s*\(/.test(text)) continue;
    const sf = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        if (isNodeInsert(n)) out.push({ file, fn: enclosingFn(n), kind: 'insert' });
        else if (ts.isIdentifier(n.expression) && n.expression.text === 'writeNodeCore') {
          out.push({ file, fn: enclosingFn(n), kind: 'writeNodeCore', ownerLimit: optionOf(n, 'ownerLimit'), sizeCeiling: optionOf(n, 'sizeCeiling') });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

/** Function-like nodes: what "the enclosing function" of a write means below. */
const isFunctionLike = (n: ts.Node): n is ts.SignatureDeclaration =>
  ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n);

/** Is `n` a call of one of `callees`, by name? */
function callsOne(n: ts.Node, callees: ReadonlySet<string>): boolean {
  if (!ts.isCallExpression(n)) return false;
  const e = n.expression;
  const name = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : null;
  return name !== null && callees.has(name);
}

/**
 * Does `scope` contain a call of one of `callees` (by name), or a property assignment named one of `props`? Callbacks are
 * searched. A NAMED function nested in it counts only when the scope calls it: defining a function that checks is not
 * checking.
 */
function containsCall(scope: ts.Node, callees: ReadonlySet<string>, props: ReadonlySet<string> = new Set()): boolean {
  let hit = false;
  const local = new Map<string, ts.Node[]>();
  const called = new Set<string>();
  const visit = (n: ts.Node) => {
    if (hit) return;
    if (n !== scope && isFunctionLike(n)) {
      const name = nameOf(n);
      if (name !== null) { local.set(name, [...(local.get(name) ?? []), n]); return; }
    }
    if (callsOne(n, callees)) { hit = true; return; }
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) called.add(n.expression.text);
    if (ts.isPropertyAssignment(n) && props.has(n.name.getText())) { hit = true; return; }
    ts.forEachChild(n, visit);
  };
  visit(scope);
  // The bodies of the local functions that are called, and of those they call in turn (a Set grows while it is walked).
  for (const name of called) for (const fn of local.get(name) ?? []) ts.forEachChild(fn, visit);
  return hit;
}

/**
 * #6160 (p07f3): is the write at `node` covered: does its enclosing function make the call? Walks out from the write
 * through anonymous functions (callbacks, transaction bodies) to the first NAMED one (a declaration, a method, a
 * `const x = () =>`, a `server.tool('hadron_x', …)` handler: {@link nameOf}) and stops there. A call in a sibling
 * function, or anywhere else in the file, no longer covers it, as the file-level count did; nor does a file-wide
 * wrapper such as the MCP server's one factory function.
 */
function coveredByEnclosing(node: ts.Node, callees: ReadonlySet<string>, props?: ReadonlySet<string>): boolean {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (!isFunctionLike(n)) continue;
    if (containsCall(n, callees, props)) return true;
    if (nameOf(n) !== null) return false;
  }
  return false;
}

/** `x.<model>.<method>(`, whatever `x` is; the model name when it matches. */
function delegateCall(call: ts.CallExpression, models: ReadonlySet<string>, methods: ReadonlySet<string>): string | null {
  const e = call.expression;
  if (!ts.isPropertyAccessExpression(e) || !methods.has(e.name.text)) return null;
  const target = e.expression;
  return ts.isPropertyAccessExpression(target) && models.has(target.name.text) ? target.name.text : null;
}

export interface CreationSite { file: string; fn: string; model: 'memory' | 'agent' | 'app'; asks: boolean }
const CREATION_MODELS = new Set(['memory', 'agent', 'app']);
const HEADROOM_CALLS = new Set(['requireOwnerHeadroom', 'requireOwnerHeadroomMany']);
const HEADROOM_PROPS = new Set(['extraOwnerChecks']);

/**
 * #6160 (p07f2, p07f3): every memory, Agent and App creation in one source text, parsed (so a comment or a string that
 * names `.memory.create(` is not a site, and `db.memory.create (` with a space is one), each with whether an enclosing
 * function asks the owner-limit helper.
 */
export function creationSitesIn(file: string, text: string): CreationSite[] {
  const out: CreationSite[] = [];
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const model = delegateCall(n, CREATION_MODELS, INSERT_METHODS);
      if (model) out.push({ file, fn: enclosingFn(n), model: model as CreationSite['model'], asks: coveredByEnclosing(n, HEADROOM_CALLS, HEADROOM_PROPS) });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

export interface DirectNodeWrite { file: string; fn: string; checked: boolean }
const NODE_MODEL = new Set(['node']);
const DIRECT_NODE_METHODS = new Set(['update', 'updateMany', 'updateManyAndReturn', 'upsert', 'create', 'createMany', 'createManyAndReturn']);
const SIZE_CALLS = new Set(['assertNodeContentSize', 'assertSizeCeiling', 'exceedsNodeContentLimit']);

/** #6160 (p07f3, the #5019 table): every direct node write in one source text, with whether an enclosing function checks the size. */
export function directNodeWritesIn(file: string, text: string): DirectNodeWrite[] {
  const out: DirectNodeWrite[] = [];
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && delegateCall(n, NODE_MODEL, DIRECT_NODE_METHODS)) {
      out.push({ file, fn: enclosingFn(n), checked: coveredByEnclosing(n, SIZE_CALLS) });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/**
 * #6160: how many size-check calls one source text makes. `checked` above answers per function, so it cannot see one of
 * two branches lose its check; this count falls when any call is removed.
 */
export function sizeCallsIn(file: string, text: string): number {
  let count = 0;
  const visit = (n: ts.Node) => { if (callsOne(n, SIZE_CALLS)) count += 1; ts.forEachChild(n, visit); };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return count;
}

/** Every production source file under src, repo-relative, fixtures excluded by place. */
export function productionSourceFiles(): string[] {
  const files = walk(SRC_ROOT).map((full) => relative(REPO_ROOT, full).replace(/\\/g, '/')).filter((file) => !isFixturePath(file));
  if (files.length === 0) throw new Error('src/modules/auth/test/ownerLimitWriteSites5015.ts: no source files under src');
  return files;
}
