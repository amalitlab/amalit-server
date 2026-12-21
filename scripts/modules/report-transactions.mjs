#!/usr/bin/env node
// Transaction inventory (#6153, phase P0). REPORTING ONLY: it prints numbers and exits 0 whatever it finds.
//
// Lists the database transactions that write tables of two or more owners, by `scripts/modules/table-owners.tsv`. These
// are the writes that today rely on one transaction across modules: each one needs an in-transaction hook, or a design
// of its own, before the modules on both sides can run apart.
//
// Reads every source file under `src/` (no test files, no test helpers) with the TypeScript PARSER (no type checker) and
// follows each transaction from where it opens:
//   - a root is `<client>.$transaction(<callback>)` or `<client>.$transaction([<operations>])`;
//   - in a batch (`[<operations>]`), an operation counts when its receiver is the batch's `<client>` or a name bound by a
//     direct `const alias = <client>` (by lexical binding; #6663); an operation on any other receiver is not counted;
//   - inside a callback, a write counts when its receiver IS the transaction client. Where the client sits is tracked
//     as a property path: `tx` itself, `txCtx.db` after `const txCtx = { ...ctx, db: tx }`, `opts.transaction.tx` after
//     `{ transaction: { tx, pooledDb } }` (and so `opts.transaction.pooledDb` is not the client), through local names,
//     destructuring, parameters, rest parameters and what a called function returns;
//   - a call that passes the client on is followed into the called function when its name resolves through the file's
//     own declarations or its imports (re-exports and `await import()` followed);
//   - a callback handed to a function that calls it with the client (as an argument or as a property of an option
//     object) is followed where it is written;
//   - a function that opens a transaction and calls a callback PARAMETER with the client is a wrapper: each of its call
//     sites is a root of its own, with the wrapper's own writes added (wrappers of wrappers too).
//   - a call through a slot of a module's register is followed into what the composition fills the slot with (#7128):
//     `<register>.use('<slot>')(…)` into the function that fills it; a member of the record `<register>.use('<slot>')()`
//     answers with (also through a local function that reads the slot) into that member of the filler's record; a
//     function taken from `<register>.each('<slot>')` by a `for … of` into every filler. The fillers are the
//     `<register>.provide('<slot>', <provider>, <function>)` calls under `src/`; a slot with none the script can
//     resolve stays a call that could not be followed.
// One root per place in the source: two paths that reach the same call site are merged. Each written model keeps the
// first call chain that reached it (`why`), so a number can be checked against the source.
//
// Not seen: the in-transaction hooks that are handlers kept in a map (`auth`'s `ownerRoot` hooks), a write through a
// method of an object or class, a function kept in a variable or returned by another
// function, SQL built as a fragment elsewhere, a related table written inside one client call (a nested write), and
// tables a database trigger writes. Calls that pass the client on and could not be followed are counted and named.
//
// Unlike `report-boundaries.mjs` this needs the `typescript` package, so it is run by hand after an install and is not
// part of the `Module Boundaries` workflow.
//
// Usage: node scripts/modules/report-transactions.mjs [--json] [--root <dir>]
//   --json   print every transaction (tables, owners, the witness per written table, unfollowed calls) as one JSON object
//   --root   the repository root to read (default: the root this script sits in); tests point it at a fixture tree
// Exit codes: 0 = report printed, 2 = the tree, the schema or the owner list could not be read.

import ts from 'typescript';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, posix, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { READ_METHODS, WRITE_METHODS, folderOf, isTest, modelsOf } from './report-boundaries.mjs';

function read(root, rel) {
  try {
    return readFileSync(join(root, rel), 'utf8');
  } catch (err) {
    throw new Error(`cannot read ${rel}: ${err.code ?? err.message}`);
  }
}

/**
 * Every transaction of the tree under `root`, with the tables it writes and reads and their owners:
 * `{ summary, unresolvedRoots, roots }`, plus `truncatedPaths` when binding paths hit a bound: one entry
 * `{ file, line, column, binding, path, reason }` per binding declaration and reason (`path depth` or `paths per binding`),
 * with one path it left out, sorted by code unit (#6831).
 * Throws when the schema, the owner list or `src/` cannot be read.
 */
export function buildTransactionInventory(root) {
  // ---------- models and owners
  const models = modelsOf(read(root, 'prisma/schema.prisma'));
  const byClientName = new Map(models.map(({ model }) => [model[0].toLowerCase() + model.slice(1), model]));
  const byTable = new Map(models.map(({ model, table }) => [table, model]));
  const WRITE = new Set(WRITE_METHODS);
  const READ = new Set(READ_METHODS);
  const ownerOf = new Map();
  const basisOf = new Map();
  for (const line of read(root, 'scripts/modules/table-owners.tsv').split('\n').slice(1)) {
    if (!line.trim()) continue;
    const [model, , owner, basis] = line.split('\t');
    ownerOf.set(model, owner);
    basisOf.set(model, basis);
  }
  const SQL_WRITE = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:ONLY\s+)?(?:public\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?/g;
  const SQL_READ = /\b(?:FROM|JOIN)\s+(?:ONLY\s+)?(?:public\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?/g;
  function sqlAccess(text, acc) {
    const writeAt = new Set();
    for (const m of text.matchAll(SQL_WRITE)) {
      if (!byTable.has(m[1])) continue;
      acc.writes.add(byTable.get(m[1]));
      writeAt.add(m.index + m[0].length);
    }
    for (const m of text.matchAll(SQL_READ)) if (byTable.has(m[1]) && !writeAt.has(m.index + m[0].length)) acc.reads.add(byTable.get(m[1]));
  }

  // ---------- files
  const paths = [];
  (function walk(rel) {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const child = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (!['generated', 'node_modules', 'test', 'testdata', 'fixtures', '__fixtures__'].includes(e.name)) walk(child);
      } else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts') && !isTest(child) && folderOf(child)) paths.push(child);
    }
  })('src');
  const pathSet = new Set(paths);
  const resolveImport = (from, spec) => {
    if (!/^\.{1,2}\//.test(spec)) return null;
    const base = posix.normalize(posix.join(posix.dirname(from), spec));
    for (const c of [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}/index.ts`]) if (pathSet.has(c)) return c;
    return null;
  };

  const isFn = (n) => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
  const unwrap = (n) => {
    while (n && (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isAwaitExpression(n) || ts.isTypeAssertionExpression?.(n) || ts.isSatisfiesExpression?.(n))) n = n.expression;
    return n;
  };
  /** The root identifier of `a.b.c`, `(a as X).b`, `a!.b`, `a?.b`; null for anything else (a call, `this`, …). */
  const rootName = (n) => {
    n = unwrap(n);
    while (n && (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n))) n = unwrap(n.expression);
    return n && ts.isIdentifier(n) ? n.text : null;
  };

  /** The function a variable is set to: the initializer itself, or the fallback of `given ?? ((fn) => …)`. */
  function fnOperand(expr) {
    expr = unwrap(expr);
    if (!expr) return null;
    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return expr;
    if (ts.isBinaryExpression(expr) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(expr.operatorToken.kind)) return fnOperand(expr.right) ?? fnOperand(expr.left);
    return null;
  }
  /** The file an `import('./x.js')` expression (awaited or not) names, or null. */
  function dynamicImportFile(from, expr) {
    expr = unwrap(expr);
    if (expr && ts.isCallExpression(expr) && expr.expression.kind === ts.SyntaxKind.ImportKeyword && expr.arguments.length === 1 && ts.isStringLiteral(expr.arguments[0])) return resolveImport(from, expr.arguments[0].text);
    return null;
  }
  const files = new Map(); // path -> { sf, imports, exports, stars, decls }
  for (const path of paths) {
    const sf = ts.createSourceFile(path, read(root, path), ts.ScriptTarget.Latest, true);
    const info = { path, sf, imports: new Map(), exports: new Map(), stars: [], decls: [], consts: new Map() };
    for (const st of sf.statements) {
      // `const name = <initializer>` at the top of the file: the record a slot's filler answers with is one of these
      if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer) info.consts.set(d.name.text, d.initializer);
      if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
        const target = resolveImport(path, st.moduleSpecifier.text);
        const clause = st.importClause;
        if (!target || !clause) continue;
        if (clause.name) info.imports.set(clause.name.text, { file: target, name: 'default' });
        const nb = clause.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) info.imports.set(nb.name.text, { file: target, namespace: true });
        else if (nb) for (const el of nb.elements) info.imports.set(el.name.text, { file: target, name: (el.propertyName ?? el.name).text });
      } else if (ts.isExportDeclaration(st)) {
        const target = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? resolveImport(path, st.moduleSpecifier.text) : null;
        if (st.moduleSpecifier && !target) continue;
        if (!st.exportClause) info.stars.push(target);
        else if (ts.isNamedExports(st.exportClause)) for (const el of st.exportClause.elements) info.exports.set(el.name.text, target ? { file: target, name: (el.propertyName ?? el.name).text } : { local: (el.propertyName ?? el.name).text });
      }
    }
    (function collect(node) {
      // `const { a, b: c } = await import('./x.js')`: names a function may call, like a static import
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
        const target = dynamicImportFile(path, node.initializer);
        if (target) for (const el of node.name.elements) if (ts.isIdentifier(el.name) && !info.imports.has(el.name.text)) info.imports.set(el.name.text, { file: target, name: el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text });
      }
      if (ts.isFunctionDeclaration(node) && node.name && node.body) info.decls.push({ name: node.name.text, fn: node, scope: node.parent });
      else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const init = fnOperand(node.initializer);
        if (init) {
          let scope = node.parent;
          while (scope && !ts.isBlock(scope) && !ts.isSourceFile(scope) && !ts.isModuleBlock(scope) && !ts.isCaseClause(scope) && !ts.isDefaultClause(scope)) scope = scope.parent;
          info.decls.push({ name: node.name.text, fn: init, scope });
        }
      }
      ts.forEachChild(node, collect);
    })(sf);
    files.set(path, info);
  }

  /** A function declared under the name `name`, visible from `at` in its own file: the innermost enclosing declaration. */
  function localFn(info, name, at) {
    let best = null;
    for (const d of info.decls) {
      if (d.name !== name) continue;
      let a = at;
      let depth = 0;
      while (a && a !== d.scope) {
        a = a.parent;
        depth++;
      }
      if (a === d.scope && (!best || depth < best.depth)) best = { fn: d.fn, depth };
    }
    return best ? { info, fn: best.fn } : null;
  }
  function exported(file, name, seen = new Set()) {
    const key = `${file}\t${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const info = files.get(file);
    if (!info) return null;
    const e = info.exports.get(name);
    if (e?.file) return exported(e.file, e.name, seen);
    const local = e?.local ?? name;
    const top = info.decls.find((d) => d.name === local && d.scope === info.sf);
    if (top) return { info, fn: top.fn };
    const imp = info.imports.get(local);
    if (imp && !imp.namespace) return exported(imp.file, imp.name, seen);
    for (const star of info.stars) {
      const r = star && exported(star, name, seen);
      if (r) return r;
    }
    return null;
  }
  /** The enclosing function whose parameter list declares `name`, with the parameter's index; null when none does. */
  function paramOwner(at, name) {
    for (let a = at.parent; a; a = a.parent) {
      if (!isFn(a)) continue;
      const i = a.parameters.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === name);
      if (i >= 0) return { fn: a, index: i };
      // `({ afterLock }) => …`: a name taken out of an object parameter
      for (let k = 0; k < a.parameters.length; k++) {
        const pn = a.parameters[k].name;
        if (!ts.isObjectBindingPattern(pn)) continue;
        for (const el of pn.elements) if (ts.isIdentifier(el.name) && el.name.text === name) return { fn: a, index: k, prop: el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : name };
      }
    }
    return null;
  }
  /** What a callee expression names: `{ info, fn }`, `{ param }` (a parameter of an enclosing function), or null. */
  function resolveCallee(info, expr, at) {
    expr = unwrap(expr);
    if (ts.isIdentifier(expr)) {
      const p = paramOwner(at, expr.text);
      const local = localFn(info, expr.text, at);
      if (local) return local;
      if (p) return { param: p };
      const imp = info.imports.get(expr.text);
      if (imp && !imp.namespace) return exported(imp.file, imp.name);
      return null;
    }
    if (ts.isPropertyAccessExpression(expr)) {
      const target = dynamicImportFile(info.path, expr.expression);
      if (target) return exported(target, expr.name.text);
    }
    if (ts.isPropertyAccessExpression(expr)) {
      // `(await events()).append(…)` where `const events = () => import('./events.js')`: a member of a lazily imported module
      const inner = unwrap(expr.expression);
      if (ts.isCallExpression(inner) && ts.isIdentifier(unwrap(inner.expression))) {
        const t = resolveCallee(info, inner.expression, inner);
        if (t?.fn) for (const e of returnedExprs(t.fn)) {
          const target = dynamicImportFile(t.info.path, e);
          if (target) return exported(target, expr.name.text);
        }
      }
    }
    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(unwrap(expr.expression))) {
      const obj = unwrap(expr.expression).text;
      const p = paramOwner(at, obj);
      if (p && p.prop === undefined && !localFn(info, obj, at)) return { param: { ...p, prop: expr.name.text } };
      const imp = info.imports.get(obj);
      if (imp?.namespace) return exported(imp.file, expr.name.text);
    }
    return null;
  }

  // Give each lexical binding its own identity, including shadows of a callback parameter. Build scopes before the
  // dataflow pass so a declaration shadows throughout its block, even when it appears after a reference.
  //
  // The scope forms that are modelled: parameters, `var` (the function), `let`/`const`/`using` (the block, a `for`,
  // `for…in`/`for…of` head or a `switch` case block), `catch` variables, function, class and enum declarations (the
  // block they sit in) and the names of function and class expressions (their own body). Not modelled, each checked
  // against a probe (#6582):
  //   - a namespace body: its `let`/`const` land in the scope of the file, not of the namespace. A name there is never
  //     the client of a callback, which has its own parameter, so no count changes;
  //   - an `import` binding: not declared, so a reference to it keeps the name (see `bindingOf`). An import never holds
  //     the client, so no count changes;
  //   - a type parameter or a type alias: types are not values, so they shadow nothing, which is right;
  //   - a default value (`{ a = tx } = x`, `(t = tx) => …`): the default is not followed, so a client reached only
  //     through a default is missed (an undercount; the script only reports).
  const scopeBindings = new WeakMap();
  const declaredNames = new WeakMap();
  function declare(scope, name) {
    if (ts.isIdentifier(name)) {
      let names = scopeBindings.get(scope);
      if (!names) scopeBindings.set(scope, names = new Map());
      if (!names.has(name.text)) names.set(name.text, name);
      declaredNames.set(name, names.get(name.text));
    } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) if (ts.isBindingElement(el)) declare(scope, el.name);
    }
  }
  function variableScope(decl) {
    const list = decl.parent;
    const blockScoped = ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.BlockScoped) !== 0;
    for (let p = list.parent; p; p = p.parent) {
      if (blockScoped && (ts.isBlock(p) || ts.isSourceFile(p) || ts.isForStatement(p) || ts.isForInStatement(p) || ts.isForOfStatement(p) || ts.isCaseBlock(p))) return p;
      if (!blockScoped && (isFn(p) || ts.isSourceFile(p))) return p;
    }
    return decl.getSourceFile();
  }
  for (const info of files.values()) {
    (function indexBindings(node) {
      if (isFn(node)) for (const p of node.parameters) declare(node, p.name);
      if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) && node.name) declare(node.parent, node.name);
      if ((ts.isFunctionExpression(node) || ts.isClassExpression(node)) && node.name) declare(node, node.name);
      if (ts.isVariableDeclaration(node) && !ts.isCatchClause(node.parent)) declare(variableScope(node), node.name);
      if (ts.isCatchClause(node) && node.variableDeclaration) declare(node, node.variableDeclaration.name);
      ts.forEachChild(node, indexBindings);
    })(info.sf);
  }
  function bindingOf(id) {
    if (declaredNames.has(id)) return declaredNames.get(id);
    for (let p = id.parent; p; p = p.parent) {
      const binding = scopeBindings.get(p)?.get(id.text);
      if (binding) return binding;
    }
    // A name no scope declares (a global, an import) keeps its text as its identity. A resolved binding is its declaring
    // identifier node, so the two kinds of key never meet in an environment.
    return id.text;
  }


  // ---------- slots of a module's register (#7128)
  // A call through a slot, `<register>.use('<slot>')(…)` or a member of the record it answers with, runs the function the
  // composition filled the slot with, `<register>.provide('<slot>', <provider>, <function>)`. The script finds the
  // fillers in the source (any file under `src/` that calls `provide` with a string literal first and two more arguments; the provider name may be a constant) and follows the
  // call into them, so what a filler writes is counted for the transaction that calls through the slot.
  const fillersOf = new Map(); // `<register>.<slot>` -> [{ info, expr, at }]
  for (const info of files.values()) {
    (function find(node) {
      if (ts.isCallExpression(node) && node.arguments.length === 3 && ts.isStringLiteral(node.arguments[0])) {
        const c = unwrap(node.expression);
        if (ts.isPropertyAccessExpression(c) && c.name.text === 'provide' && ts.isIdentifier(unwrap(c.expression))) {
          const key = `${unwrap(c.expression).text}.${node.arguments[0].text}`;
          (fillersOf.get(key) ?? fillersOf.set(key, []).get(key)).push({ info, expr: node.arguments[2], at: node });
        }
      }
      ts.forEachChild(node, find);
    })(info.sf);
  }
  const slotKey = (call) => {
    const c = unwrap(call.expression);
    return ts.isPropertyAccessExpression(c) && ts.isIdentifier(unwrap(c.expression)) && call.arguments.length === 1 && ts.isStringLiteral(call.arguments[0]) ? { method: c.name.text, key: `${unwrap(c.expression).text}.${call.arguments[0].text}` } : null;
  };
  /** The expressions a function returns: its expression body, or each `return` of its own block. */
  function returnedExprs(fn) {
    if (fn.body && !ts.isBlock(fn.body)) return [fn.body];
    const out = [];
    (function scan(node) {
      if (isFn(node) && node !== fn) return;
      if (ts.isReturnStatement(node) && node.expression) out.push(node.expression);
      ts.forEachChild(node, scan);
    })(fn.body ?? fn);
    return out;
  }
  /**
   * What an expression is when it comes out of a slot: `{ key, kind: 'slot' }` for `<register>.use('<slot>')`, and
   * `{ key, kind: 'answer' }` for what that answers when called, also through a local function that returns it
   * (`const stopSignals = () => platformNeeds.use('stopSignals')()`).
   */
  function slotValue(info, expr, depth = 0) {
    expr = unwrap(expr);
    if (!expr || depth > 4 || !ts.isCallExpression(expr)) return null;
    const direct = slotKey(expr);
    if (direct?.method === 'use') return { key: direct.key, kind: 'slot' };
    const callee = unwrap(expr.expression);
    const inner = ts.isCallExpression(callee) ? slotValue(info, callee, depth + 1) : null;
    if (inner?.kind === 'slot') return { key: inner.key, kind: 'answer' };
    const t = ts.isIdentifier(callee) ? resolveCallee(info, callee, expr) : null;
    if (t?.fn) for (const e of returnedExprs(t.fn)) {
      const v = slotValue(t.info, e, depth + 1);
      if (v) return v;
    }
    return null;
  }
  /** The function an expression names: itself, or the function a name resolves to. */
  function fnOfExpr(info, expr, at) {
    expr = unwrap(expr);
    if (!expr) return null;
    if (isFn(expr)) return { info, fn: expr };
    const t = ts.isIdentifier(expr) ? resolveCallee(info, expr, at) : null;
    return t?.fn ? t : null;
  }
  /** The top-level `const name = …` a name resolves to, in its file or through imports and re-exports. */
  function constOf(info, name, seen = new Set()) {
    const key = `${info.path}\t${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    if (info.consts.has(name)) return { info, init: info.consts.get(name) };
    const imp = info.imports.get(name);
    if (imp && !imp.namespace && files.has(imp.file)) return constOf(files.get(imp.file), imp.name, seen);
    const e = info.exports.get(name);
    if (e?.file && files.has(e.file)) return constOf(files.get(e.file), e.name, seen);
    for (const star of info.stars) {
      const r = star && files.has(star) ? constOf(files.get(star), name, seen) : null;
      if (r) return r;
    }
    return null;
  }
  /** The object literal an expression is: itself, `Object.freeze(…)` of one, or a `const` holding one. */
  function objectOf(info, expr, depth = 0) {
    expr = unwrap(expr);
    if (!expr || depth > 4) return null;
    if (ts.isObjectLiteralExpression(expr)) return { info, obj: expr };
    if (ts.isCallExpression(expr)) {
      const c = unwrap(expr.expression);
      return ts.isPropertyAccessExpression(c) && c.name.text === 'freeze' && ts.isIdentifier(unwrap(c.expression)) && unwrap(c.expression).text === 'Object' && expr.arguments.length === 1 ? objectOf(info, expr.arguments[0], depth + 1) : null;
    }
    if (ts.isIdentifier(expr)) {
      const c = constOf(info, expr.text);
      return c ? objectOf(c.info, c.init, depth + 1) : null;
    }
    return null;
  }
  /** The function an object literal holds under `name`. */
  function memberFn(info, obj, name) {
    for (const p of obj.properties) {
      if (ts.isMethodDeclaration(p) && keyText(p.name) === name) return { info, fn: p };
      if (ts.isPropertyAssignment(p) && keyText(p.name) === name) return fnOfExpr(info, p.initializer, p);
      if (ts.isShorthandPropertyAssignment(p) && p.name.text === name) return fnOfExpr(info, p.name, p);
    }
    return null;
  }
  /**
   * The functions a call goes to through a slot, or `[]` when the callee is not one or cannot be resolved: a call of
   * `<register>.use('<slot>')` (a function slot); a member of what `<register>.use('<slot>')()` answers (a slot that
   * answers with a record); a name taken from `<register>.each('<slot>')` by a `for … of` (a slot of several fillers).
   * Every filler of the slot is followed. `missed` counts the fillers (or members) that could not be resolved, so a slot
   * that is only partly followed is still named as a call that could not be followed.
   * A register is told by the name it is imported under, so an aliased import, or one name for two registers, can miss
   * or mix its fillers: a known limit.
   */
  function slotTargets(info, calleeExpr) {
    const callee = unwrap(calleeExpr);
    const out = [];
    let missed = 0;
    const add = (t) => (t ? !out.some((o) => o.fn === t.fn) && out.push(t) : missed++);
    if (ts.isCallExpression(callee)) {
      const v = slotValue(info, callee);
      if (v?.kind === 'slot') for (const f of fillersOf.get(v.key) ?? []) add(fnOfExpr(f.info, f.expr, f.at));
    } else if (ts.isPropertyAccessExpression(callee)) {
      const v = slotValue(info, callee.expression);
      if (v?.kind === 'answer') {
        for (const f of fillersOf.get(v.key) ?? []) {
          const fill = fnOfExpr(f.info, f.expr, f.at);
          let found = false;
          for (const e of fill ? returnedExprs(fill.fn) : []) {
            const rec = objectOf(fill.info, e);
            const member = rec && memberFn(rec.info, rec.obj, callee.name.text);
            if (member) (found = true, add(member));
          }
          if (!found) add(null);
        }
      }
    } else if (ts.isIdentifier(callee)) {
      const decl = bindingOf(callee);
      const loop = typeof decl === 'object' && ts.isVariableDeclaration(decl.parent) && ts.isVariableDeclarationList(decl.parent.parent) ? decl.parent.parent.parent : null;
      if (loop && ts.isForOfStatement(loop)) {
        let src = unwrap(loop.expression);
        if (ts.isIdentifier(src)) src = constOf(info, src.text)?.init;
        const k = src && ts.isCallExpression(unwrap(src)) ? slotKey(unwrap(src)) : null;
        if (k?.method === 'each') for (const f of fillersOf.get(k.key) ?? []) add(fnOfExpr(f.info, f.expr, f.at));
      }
    }
    return { found: out, missed };
  }

  // ---------- where the client sits
  // An environment maps a lexical binding to the property paths at which that binding holds the transaction client.
  // The key is what `bindingOf` answers: the declaring identifier node for a resolved binding, the name for an unresolved
  // one. A path is '' when the name IS the client, 'db' when `name.db` is, 'transaction.tx' when `name.transaction.tx` is.
  // A path that ends in '!' marks a property that is known to be there and NOT to be the client (`pooledDb!` after
  // `{ tx, pooledDb: ctx.db }`), so that `opts.pooledDb ?? ctx.db` is read as the pooled client and not as the
  // transaction.
  const EMPTY = new Set();
  const isReal = (q) => !q.endsWith('!');
  const anyReal = (paths) => [...paths].some(isReal);
  const joinPath = (key, rest) => (rest === '' ? key : `${key}.${rest}`);
  // A path is its segments joined by '.', so a property key that holds a '.' (`{ 'a.b': tx }`, read as `o['a.b']`) would
  // read as two segments. Inside a path such a dot is KEY_DOT, so the key stays one segment and costs depth 1 (#6831).
  const KEY_DOT = '\u0001';
  const keyText = (n) => (n && (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n)) ? n.text.replaceAll('.', KEY_DOT) : null);
  const segmentsOf = (q) => (q === '' ? 0 : q.split('.').length);
  // A path as the report shows it: the dot of a key written as the dot it is. A key that holds a dot is shown as
  // `["a.b"]`, so the disclosure tells it from the two segments `a.b` (#7556); the key is JSON-quoted, so a double quote
  // or backslash in it is escaped (#7725). A key that holds a literal U+0001 is also shown with a dot; that collision is
  // accepted, as no real property key holds one.
  const showPath = (q) => q.split('.').map((seg, i) => (seg.includes(KEY_DOT) ? `[${JSON.stringify(seg.replaceAll(KEY_DOT, '.'))}]` : i === 0 ? seg : `.${seg}`)).join('');
  /** The paths left after stepping into property `key`. */
  function step(paths, key) {
    const out = new Set();
    for (const q of paths) {
      if (q === key) out.add('');
      else if (q === `${key}!`) out.add('!');
      else if (q.startsWith(`${key}.`)) out.add(q.slice(key.length + 1));
    }
    return out;
  }
  function pathsOf(info, expr, env) {
    expr = unwrap(expr);
    if (!expr) return EMPTY;
    if (ts.isIdentifier(expr)) return env.get(bindingOf(expr)) ?? EMPTY;
    if (ts.isPropertyAccessExpression(expr)) {
      const base = pathsOf(info, expr.expression, env);
      return base.size ? step(base, expr.name.text) : EMPTY;
    }
    if (ts.isElementAccessExpression(expr)) {
      const key = keyText(unwrap(expr.argumentExpression));
      const base = key === null ? EMPTY : pathsOf(info, expr.expression, env);
      return base.size ? step(base, key) : EMPTY;
    }
    if (ts.isObjectLiteralExpression(expr)) {
      const out = new Set();
      const put = (key, paths) => {
        // a later property replaces what a spread put under the same key
        for (const q of [...out]) if (q === key || q === `${key}!` || q.startsWith(`${key}.`)) out.delete(q);
        for (const q of paths) if (q !== '!') out.add(joinPath(key, q));
        if (!anyReal(paths)) out.add(`${key}!`);
      };
      for (const p of expr.properties) {
        if (ts.isPropertyAssignment(p) && keyText(p.name) !== null) put(keyText(p.name), pathsOf(info, p.initializer, env));
        else if (ts.isShorthandPropertyAssignment(p)) put(p.name.text, env.get(bindingOf(p.name)) ?? EMPTY);
        else if (ts.isSpreadAssignment(p)) for (const q of pathsOf(info, p.expression, env)) if (q !== '' && q !== '!') out.add(q);
      }
      return out;
    }
    if (ts.isArrayLiteralExpression(expr)) {
      const out = new Set();
      expr.elements.forEach((el, i) => {
        if (!ts.isSpreadElement(el)) for (const q of pathsOf(info, el, env)) if (q !== '!') out.add(joinPath(String(i), q));
      });
      return out;
    }
    if (ts.isConditionalExpression(expr)) return new Set([...pathsOf(info, expr.whenTrue, env), ...pathsOf(info, expr.whenFalse, env)]);
    if (ts.isBinaryExpression(expr) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(expr.operatorToken.kind)) {
      // `a ?? b`: a left side known to be there (the client, or marked as not the client) wins; else the right side
      const left = pathsOf(info, expr.left, env);
      return left.size ? left : pathsOf(info, expr.right, env);
    }
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return pathsOf(info, expr.right, env);
    if (ts.isCallExpression(expr)) {
      // `liveTxContext(ctx, tx)`: a call that is handed the client and returns something that holds it
      const args = argPaths(info, expr, env);
      if (!args.size) return EMPTY;
      const target = resolveCallee(info, expr.expression, expr);
      return target?.fn ? new Set([...returnPaths(target.info, target.fn, args)].filter(isReal)) : EMPTY;
    }
    return EMPTY;
  }
  /** Which arguments of a call hold the client, and where: Map(argument index -> paths). */
  function argPaths(info, call, env) {
    const out = new Map();
    const add = (i, q) => (out.get(i) ?? out.set(i, new Set()).get(i)).add(q);
    call.arguments.forEach((a, i) => {
      if (ts.isSpreadElement(a)) {
        // `f(...args)`: position k of the array lands at argument i + k
        for (const q of pathsOf(info, a.expression, env)) {
          const m = /^(\d+)(?:\.(.*))?$/.exec(q);
          if (m) add(i + Number(m[1]), m[2] ?? '');
        }
      } else for (const q of pathsOf(info, a, env)) if (q !== '!') add(i, q);
    });
    // only an argument that holds the client somewhere is handed on; its markers travel with it
    for (const [i, paths] of out) if (!anyReal(paths)) out.delete(i);
    return out;
  }
  // Cyclic object initializers can generate infinitely many client paths. Bound
  // both depth and breadth; the inventory reports each affected binding.
  const MAX_BINDING_PATH_DEPTH = 12;
  const MAX_BINDING_PATHS = 128;
  const truncatedPaths = new Map();
  function bindPattern(name, paths, env, onTruncate) {
    let grew = false;
    if (ts.isIdentifier(name)) {
      const key = bindingOf(name);
      const have = env.get(key) ?? env.set(key, new Set()).get(key);
      for (const q of paths) if (!have.has(q)) {
        if (segmentsOf(q) > MAX_BINDING_PATH_DEPTH) { onTruncate(name, q, 'path depth'); continue; }
        if (have.size >= MAX_BINDING_PATHS) {
          // At the breadth bound a path with fewer segments takes the place of the one with the most, so a shorter path
          // is never given up for a longer one, whatever order they were found in. Two tie rules: among the paths held,
          // of equal length the one found FIRST is evicted; between a held path and the incoming one of equal length, the
          // incoming one is not admitted. A marker (`x!`, #7560) is not a client: it never takes the place of a real path,
          // and a real path takes the place of a marker before it takes the place of another real path, whatever their lengths.
          const longestOf = (set) => { let m = null; for (const h of set) if (m === null || segmentsOf(h) > segmentsOf(m)) m = h; return m; };
          const markers = [...have].filter((h) => !isReal(h));
          let longest;
          if (isReal(q) && markers.length) longest = longestOf(markers);
          else {
            longest = longestOf(isReal(q) ? have : markers);
            if (longest === null || segmentsOf(longest) <= segmentsOf(q)) { onTruncate(name, q, 'paths per binding'); continue; }
          }
          have.delete(longest);
          onTruncate(name, longest, 'paths per binding');
        }
        have.add(q);
        grew = true;
      }
    } else if (ts.isObjectBindingPattern(name)) {
      for (const el of name.elements) {
        if (el.dotDotDotToken) grew = bindPattern(el.name, paths, env, onTruncate) || grew;
        else {
          const key = keyText(el.propertyName) ?? keyText(el.name);
          const sub = key === null ? EMPTY : step(paths, key);
          if (sub.size) grew = bindPattern(el.name, sub, env, onTruncate) || grew;
        }
      }
    } else if (ts.isArrayBindingPattern(name)) {
      name.elements.forEach((el, i) => {
        if (ts.isOmittedExpression(el)) return;
        const sub = step(paths, String(i));
        if (sub.size) grew = bindPattern(el.name, sub, env, onTruncate) || grew;
      });
    }
    return grew;
  }
  const argsKey = (args) => [...args].sort((x, y) => x[0] - y[0]).map(([i, ps]) => `${i}:${[...ps].sort().join(',')}`).join(';');
  const envMemo = new Map();
  /** The environment inside `fn` when its arguments hold the client as `args` says. */
  function envFor(info, fn, args) {
    const key = `${fnKey(fn)}|${argsKey(args)}`;
    if (envMemo.has(key)) return envMemo.get(key);
    const env = new Map();
    const onTruncate = (name, path, reason) => {
      // One entry per binding declaration (file, line and column of its name) and reason, keeping the first path omitted.
      const line = lineOf(info, name);
      const column = columnOf(info, name);
      const entry = { file: info.path, line, column, binding: name.text, path: showPath(path), reason };
      const noteKey = `${info.path}:${line}:${column}:${reason}`;
      if (!truncatedPaths.has(noteKey)) truncatedPaths.set(noteKey, entry);
    };
    envMemo.set(key, env);
    const lastAt = fn.parameters.length - 1;
    const last = fn.parameters[lastAt];
    for (const [i, paths] of args) {
      // an argument at or past a rest parameter (`...args`) lands inside it, at a known position
      if (last?.dotDotDotToken && i >= lastAt) bindPattern(last.name, new Set([...paths].map((q) => joinPath(String(i - lastAt), q))), env, onTruncate);
      else if (fn.parameters[i]) bindPattern(fn.parameters[i].name, paths, env, onTruncate);
    }
    for (let grew = true; grew; ) {
      grew = false;
      (function scan(node) {
        if (ts.isVariableDeclaration(node) && node.initializer) {
          const paths = pathsOf(info, node.initializer, env);
          if (paths.size && bindPattern(node.name, paths, env, onTruncate)) grew = true;
        }
        ts.forEachChild(node, scan);
      })(fn.body ?? fn);
    }
    return env;
  }
  const returnsMemo = new Map();
  /** Where the client sits in what `fn` returns. */
  function returnPaths(info, fn, args) {
    const key = `${fnKey(fn)}|${argsKey(args)}`;
    if (returnsMemo.has(key)) return returnsMemo.get(key);
    returnsMemo.set(key, EMPTY);
    const env = envFor(info, fn, args);
    const out = new Set();
    const take = (e) => {
      if (e) for (const q of pathsOf(info, e, env)) out.add(q);
    };
    if (fn.body && !ts.isBlock(fn.body)) take(fn.body);
    else
      (function scan(node) {
        if (isFn(node) && node !== fn) return;
        if (ts.isReturnStatement(node)) take(node.expression);
        ts.forEachChild(node, scan);
      })(fn.body ?? fn);
    returnsMemo.set(key, out);
    return out;
  }

  const lineOf = (info, node) => info.sf.getLineAndCharacterOfPosition(node.getStart(info.sf)).line + 1;
  const columnOf = (info, node) => info.sf.getLineAndCharacterOfPosition(node.getStart(info.sf)).character + 1;
  function nameOf(node) {
    for (let a = node; a; a = a.parent) {
      if ((ts.isFunctionDeclaration(a) || ts.isMethodDeclaration(a)) && a.name) return a.name.getText();
      if (ts.isVariableDeclaration(a) && ts.isIdentifier(a.name) && a.initializer && isFn(unwrap(a.initializer))) return a.name.text;
      if (ts.isPropertyAssignment(a) && (ts.isIdentifier(a.name) || ts.isStringLiteral(a.name)) && a.initializer && isFn(unwrap(a.initializer))) return a.name.text;
    }
    return '(module)';
  }
  function fnKey(fn) {
    return `${fn.getSourceFile().fileName}:${fn.pos}`;
  }
  const infoOf = (fn) => files.get(fn.getSourceFile().fileName);
  const encloses = (fn, node) => {
    for (let a = node; a; a = a.parent) if (a === fn) return true;
    return false;
  };
  const newAcc = () => ({ writes: new Set(), reads: new Set(), unresolved: new Set(), paramCalls: [], why: new Map() });
  /** Take over what `sub` found; `through` names the call that led there, kept as the first witness of each written model. */
  function absorb(acc, sub, through) {
    for (const m of sub.writes) if (!acc.why.has(m) && sub.why?.has(m)) acc.why.set(m, through ? `${through} > ${sub.why.get(m)}` : sub.why.get(m));
    for (const m of sub.writes) acc.writes.add(m);
    for (const m of sub.reads) acc.reads.add(m);
    for (const u of sub.unresolved) acc.unresolved.add(u);
  }
  const BUILTIN = new Set(['get', 'set', 'has', 'push', 'add', 'delete', 'test', 'entries', 'keys', 'values', 'isArray', 'all', 'allSettled', 'resolve', 'stringify', 'map', 'filter', 'includes', 'assign', 'freeze', 'fromEntries', 'log', 'warn', 'error', 'info', 'debug', 'max', 'min', 'join']);
  /** A call nobody needs to follow: a method of a built-in, or a client call on another client. */
  function isBuiltinCall(callee) {
    if (ts.isIdentifier(callee)) return ['Boolean', 'String', 'Number', 'Array', 'Object', 'Promise', 'Symbol'].includes(callee.text);
    if (!ts.isPropertyAccessExpression(callee)) return false;
    if (BUILTIN.has(callee.name.text)) return true;
    const inner = unwrap(callee.expression);
    return ts.isPropertyAccessExpression(inner) && byClientName.has(inner.name.text) && (WRITE.has(callee.name.text) || READ.has(callee.name.text));
  }

  /**
   * The argument a parameter call names at a call site: `{ expr }`, `{ pass }` (the call site hands on a parameter of the
   * function around it), `'absent'` (an optional callback not passed) or null (cannot tell).
   */
  function callbackArg(call, p) {
    const arg = unwrap(call.arguments[p.index]);
    if (!arg || arg.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(arg) && arg.text === 'undefined')) return 'absent';
    if (p.prop === undefined) return { expr: arg };
    if (ts.isIdentifier(arg)) {
      // the whole option object is handed on
      const owner = paramOwner(call, arg.text);
      return owner && owner.prop === undefined ? { pass: { fn: owner.fn, index: owner.index, prop: p.prop } } : null;
    }
    if (!ts.isObjectLiteralExpression(arg)) return null;
    let spread = null;
    for (const prop of arg.properties) {
      if (ts.isSpreadAssignment(prop)) spread = prop;
      else if (prop.name && keyText(prop.name) === p.prop) {
        if (ts.isPropertyAssignment(prop)) return { expr: prop.initializer };
        if (ts.isMethodDeclaration(prop)) return { expr: prop };
        if (ts.isShorthandPropertyAssignment(prop)) return { expr: prop.name };
      }
    }
    if (!spread) return 'absent';
    const s = unwrap(spread.expression);
    const owner = ts.isIdentifier(s) ? paramOwner(call, s.text) : null;
    return owner && owner.prop === undefined ? { pass: { fn: owner.fn, index: owner.index, prop: p.prop } } : null;
  }
  /** Follow what `callbackArg` found, its parameters holding the client as `args` says: `{ acc }`, `{ pass }`, `'absent'` or null. */
  function follow(info, spec, at, args) {
    if (spec === 'absent' || spec === null) return spec;
    if (spec.pass) return spec;
    const a = ts.isMethodDeclaration(spec.expr) ? spec.expr : unwrap(spec.expr);
    if (!a) return null;
    if (a.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(a) && a.text === 'undefined')) return 'absent';
    if (ts.isArrowFunction(a) || ts.isFunctionExpression(a) || ts.isMethodDeclaration(a)) return { acc: analyze(info, a, args) };
    if (ts.isPropertyAccessExpression(a) && ts.isIdentifier(unwrap(a.expression))) {
      // `options.afterLock` handed on as a plain argument
      const owner = paramOwner(at, unwrap(a.expression).text);
      if (owner && owner.prop === undefined) return { pass: { fn: owner.fn, index: owner.index, prop: a.name.text } };
    }
    const t = resolveCallee(info, a, at);
    if (t?.fn) return { acc: analyze(t.info, t.fn, args) };
    if (t?.param) return { pass: t.param };
    return null;
  }

  const short = (path) => path.replace(/^src\/(?:modules\/)?/, '');
  function witness(acc, modelsWritten, info, node) {
    for (const m of modelsWritten) if (!acc.why.has(m)) acc.why.set(m, `${short(info.path)}:${lineOf(info, node)}`);
  }
  const callSites = new Map(); // fn key -> [{ info, node }], filled before the first root is followed
  const memo = new Map();
  const active = new Set();
  /** Writes and reads made with the client inside `fn`, when its arguments hold the client as `args` says. */
  function analyze(info, fn, args) {
    const key = `${fnKey(fn)}|${argsKey(args)}`;
    if (memo.has(key)) return memo.get(key);
    const acc = newAcc();
    if (active.has(key)) return acc;
    active.add(key);
    const env = envFor(info, fn, args);
    const isClient = (expr) => pathsOf(info, expr, env).has('');
    (function visit(node) {
      if (ts.isCallExpression(node)) {
        const callee = unwrap(node.expression);
        let onClient = false;
        // <client>.<model>.<method>(…)
        if (ts.isPropertyAccessExpression(callee) && ts.isPropertyAccessExpression(unwrap(callee.expression))) {
          const inner = unwrap(callee.expression);
          const model = byClientName.get(inner.name.text);
          if (model && isClient(inner.expression)) {
            onClient = true;
            if (WRITE.has(callee.name.text)) (acc.writes.add(model), witness(acc, [model], info, node));
            else if (READ.has(callee.name.text)) acc.reads.add(model);
          }
        }
        // <client>.$executeRawUnsafe('…') and friends
        if (ts.isPropertyAccessExpression(callee) && isClient(callee.expression)) {
          onClient = true;
          if (/^\$(?:executeRaw|queryRaw)(?:Unsafe)?$/.test(callee.name.text)) for (const a of node.arguments) (sqlAccess(a.getText(info.sf), acc), witness(acc, acc.writes, info, node));
        }
        // a call that hands the client on
        const handed = onClient ? new Map() : argPaths(info, node, env);
        if (handed.size) {
          const target = resolveCallee(info, node.expression, node);
          const slotted = target?.fn || target?.param ? { found: [], missed: 0 } : slotTargets(info, node.expression);
          if (slotted.found.length) {
            // a call through a slot of a register: every function the composition fills it with (#7128)
            if (slotted.missed) acc.unresolved.add(`${node.expression.getText(info.sf).replace(/\s+/g, ' ').slice(0, 60)} (${slotted.missed} filler of the slot not followed)`);
            for (const t of slotted.found) {
              const sub = analyze(t.info, t.fn, handed);
              absorb(acc, sub, nameOf(t.fn));
              for (const p of sub.paramCalls) if (p.fn !== t.fn) acc.paramCalls.push(p);
              else acc.unresolved.add(label(p));
            }
          } else if (target?.fn) {
            const sub = analyze(target.info, target.fn, handed);
            absorb(acc, sub, nameOf(target.fn));
            for (const p of sub.paramCalls) {
              // a parameter of a function further out: not ours to follow
              if (p.fn !== target.fn) {
                acc.paramCalls.push(p);
                continue;
              }
              // the called function calls one of ITS parameters with the client: that callback is written at this call
              const f = follow(info, callbackArg(node, p), node, p.args);
              if (f === 'absent') continue;
              if (f?.acc) (absorb(acc, f.acc, `${nameOf(target.fn)}(callback)`), acc.paramCalls.push(...f.acc.paramCalls));
              else if (f?.pass) acc.paramCalls.push({ ...f.pass, args: p.args });
              else acc.unresolved.add(`callback ${p.prop ?? '#' + p.index} of ${nameOf(target.fn)}`);
            }
          } else if (target?.param) {
            acc.paramCalls.push({ ...target.param, args: handed });
          } else if (!isBuiltinCall(callee)) {
            acc.unresolved.add(node.expression.getText(info.sf).replace(/\s+/g, ' ').slice(0, 60));
          }
        }
      }
      // <client>.$executeRaw`…` / $queryRaw`…`
      if (ts.isTaggedTemplateExpression(node)) {
        const tag = unwrap(node.tag);
        if (ts.isPropertyAccessExpression(tag) && /^\$(?:executeRaw|queryRaw)$/.test(tag.name.text) && isClient(tag.expression)) {
          sqlAccess(node.template.getText(info.sf), acc);
          witness(acc, acc.writes, info, node);
        }
      }
      ts.forEachChild(node, visit);
    })(fn.body ?? fn);
    // A local helper declared inside `fn` that calls ITS callback parameter with the client it captured
    // (`const inTx = (work) => work(opts.transaction.tx)`): its callbacks are written at its calls inside `fn`.
    for (let i = 0, rounds = 0; i < acc.paramCalls.length && rounds < 200; rounds++) {
      const p = acc.paramCalls[i];
      if (p.fn === fn || !encloses(fn, p.fn)) {
        i++;
        continue;
      }
      acc.paramCalls.splice(i, 1);
      for (const site of callSites.get(fnKey(p.fn)) ?? []) {
        if (!encloses(fn, site.node)) continue;
        const f = follow(info, callbackArg(site.node, p), site.node, p.args);
        if (f === 'absent') continue;
        if (f?.acc) (absorb(acc, f.acc, `${nameOf(p.fn)}(callback)`), acc.paramCalls.push(...f.acc.paramCalls.filter((q) => q.fn !== p.fn)));
        else if (f?.pass) acc.paramCalls.push({ ...f.pass, args: p.args });
        else acc.unresolved.add(`callback ${p.prop ?? '#' + p.index} of ${nameOf(p.fn)}`);
      }
    }
    active.delete(key);
    memo.set(key, acc);
    return acc;
  }

  // ---------- roots
  const rootAt = new Map(); // source node identity -> root
  const unresolvedRoots = [];
  for (const info of files.values()) {
    (function index(node) {
      if (ts.isCallExpression(node)) {
        const t = resolveCallee(info, node.expression, node);
        if (t?.fn) (callSites.get(fnKey(t.fn)) ?? callSites.set(fnKey(t.fn), []).get(fnKey(t.fn))).push({ info, node });
      }
      ts.forEachChild(node, index);
    })(info.sf);
  }
  function addRoot(info, node, kind, acc, via) {
    const key = `${info.path}:${node.getStart(info.sf)}`;
    const r = rootAt.get(key) ?? rootAt.set(key, { file: info.path, line: lineOf(info, node), folder: folderOf(info.path), in: nameOf(node), kind, via, writes: new Set(), reads: new Set(), unresolved: new Set(), why: new Map() }).get(key);
    absorb(r, acc);
  }
  const clone = (a) => ({ writes: new Set(a.writes), reads: new Set(a.reads), unresolved: new Set(a.unresolved), paramCalls: [], why: new Map(a.why) });
  const label = (p) => `callback ${p.prop ?? '#' + p.index} of ${nameOf(p.fn)}`;

  const wrappers = new Map(); // wrapper name -> call sites that became roots
  function expandGroups(paramCalls, base, via, depth) {
    const groups = new Map();
    for (const p of paramCalls) (groups.get(p.fn) ?? groups.set(p.fn, []).get(p.fn)).push(p);
    for (const [fn, calls] of groups) expandWrapper(fn, calls, base, via, depth);
  }
  /** `fn` opens a transaction and calls its parameters `calls` with the client: every call site of `fn` is a root. */
  function expandWrapper(fn, calls, base, via, depth) {
    const name = nameOf(fn);
    const chain = via ? `${name} < ${via}` : name;
    const sites = callSites.get(fnKey(fn)) ?? [];
    if (!sites.length || depth > 8) {
      // nobody calls the wrapper by a name this script can follow: keep what the wrapper writes itself, as a root at the wrapper
      unresolvedRoots.push({ file: infoOf(fn).path, line: lineOf(infoOf(fn), fn), why: depth > 8 ? `wrapper chain too deep at ${name}` : `no call of ${name} could be followed, so its callbacks are not counted` });
      const total = clone(base);
      for (const c of calls) total.unresolved.add(label(c));
      addRoot(infoOf(fn), fn, 'wrapper, callers unknown', total, via);
      return;
    }
    for (const site of sites) {
      const total = clone(base);
      const next = [];
      for (const c of calls) {
        const f = follow(site.info, callbackArg(site.node, c), site.node, c.args);
        if (f === 'absent') continue;
        if (f?.acc) {
          absorb(total, f.acc);
          for (const p of f.acc.paramCalls) (encloses(p.fn, site.node) ? next.push(p) : total.unresolved.add(label(p)));
        } else if (f?.pass) next.push({ ...f.pass, args: c.args });
        else total.unresolved.add(label(c));
      }
      if (next.length) expandGroups(next, total, chain, depth + 1);
      else {
        addRoot(site.info, site.node, 'wrapped', total, chain);
        wrappers.set(chain, (wrappers.get(chain) ?? 0) + 1);
      }
    }
  }

  /**
   * Whether two expressions name the same thing: the same lexical binding (`bindingOf`), stepped through the same
   * property names, with the parenthesized and TypeScript wrappers `unwrap` strips ignored. `this` matches `this` only
   * when both bind the same `this` (`thisContainerOf`): an ordinary function has its own, an arrow inherits it.
   */
  function sameRef(a, b) {
    a = unwrap(a);
    b = unwrap(b);
    if (!a || !b) return false;
    if (ts.isIdentifier(a) && ts.isIdentifier(b)) return bindingOf(a) === bindingOf(b);
    if (a.kind === ts.SyntaxKind.ThisKeyword && b.kind === ts.SyntaxKind.ThisKeyword) return thisContainerOf(a) === thisContainerOf(b);
    if (ts.isPropertyAccessExpression(a) && ts.isPropertyAccessExpression(b)) return a.name.text === b.name.text && sameRef(a.expression, b.expression);
    if (ts.isElementAccessExpression(a) && ts.isElementAccessExpression(b)) {
      const k = keyText(unwrap(a.argumentExpression));
      return k !== null && k === keyText(unwrap(b.argumentExpression)) && sameRef(a.expression, b.expression);
    }
    return false;
  }
  /**
   * The node that binds a `this`: the nearest enclosing function, method, accessor, constructor, class member
   * initializer, static block, class, namespace or file, stepping through arrow functions (they inherit `this`). Two
   * `this` with different containers are treated as different receivers, even where a call could make them equal.
   */
  function thisContainerOf(node) {
    for (let n = node.parent; n; n = n.parent) {
      if (ts.isArrowFunction(n)) continue;
      if (ts.isFunctionLike(n) || ts.isPropertyDeclaration(n) || ts.isClassStaticBlockDeclaration(n) || ts.isClassLike(n) || ts.isModuleDeclaration(n) || ts.isSourceFile(n)) return n;
    }
    return null;
  }
  const constDecls = new Map(); // file path -> every `const <name> = <initializer>` in it
  /**
   * The test for "this receiver is the batch client" of `<receiver>.$transaction([...])` (#6663): the receiver itself
   * (`sameRef`), or a name bound by a direct `const alias = <receiver>`, resolved by its lexical binding, so a parameter,
   * a nested declaration or a same-named name elsewhere that shadows or merely spells `alias` is not the client.
   * Only one direct immutable alias step: no `let`/`var` (it can be reassigned), no `const b = alias` chain, no alias
   * the receiver itself was taken from. Anything else is not the client and is not attributed to the batch.
   */
  function batchClientOf(info, receiver) {
    if (!constDecls.has(info.path)) {
      const list = [];
      (function scan(n) {
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isVariableDeclarationList(n.parent) && (n.parent.flags & ts.NodeFlags.Const) !== 0) list.push(n);
        ts.forEachChild(n, scan);
      })(info.sf);
      constDecls.set(info.path, list);
    }
    const aliases = new Set(constDecls.get(info.path).filter((d) => sameRef(d.initializer, receiver)).map((d) => bindingOf(d.name)));
    return (expr) => {
      if (sameRef(expr, receiver)) return true;
      const e = unwrap(expr);
      return !!e && ts.isIdentifier(e) && aliases.has(bindingOf(e));
    };
  }

  let sites = 0;
  let wrapperSites = 0;
  const CLIENT_FIRST = new Map([[0, new Set([''])]]);
  for (const info of files.values()) {
    (function find(node) {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(unwrap(node.expression)) && unwrap(node.expression).name.text === '$transaction') {
        sites++;
        const arg = unwrap(node.arguments[0]);
        if (arg && ts.isArrayLiteralExpression(arg)) {
          const acc = newAcc();
          const isBatchClient = batchClientOf(info, unwrap(node.expression).expression);
          (function ops(n) {
            if (ts.isCallExpression(n)) {
              const c = unwrap(n.expression);
              if (ts.isPropertyAccessExpression(c) && ts.isPropertyAccessExpression(unwrap(c.expression)) && isBatchClient(unwrap(c.expression).expression)) {
                const model = byClientName.get(unwrap(c.expression).name.text);
                if (model && WRITE.has(c.name.text)) (acc.writes.add(model), witness(acc, [model], info, n));
                else if (model && READ.has(c.name.text)) acc.reads.add(model);
              }
              if (ts.isPropertyAccessExpression(c) && /^\$(?:executeRaw|queryRaw)(?:Unsafe)?$/.test(c.name.text) && isBatchClient(c.expression)) {
                for (const a of n.arguments) (sqlAccess(a.getText(info.sf), acc), witness(acc, acc.writes, info, n));
              }
            }
            if (ts.isTaggedTemplateExpression(n)) {
              const tag = unwrap(n.tag);
              if (ts.isPropertyAccessExpression(tag) && /^\$(?:executeRaw|queryRaw)$/.test(tag.name.text) && isBatchClient(tag.expression)) {
                sqlAccess(n.template.getText(info.sf), acc);
                witness(acc, acc.writes, info, n);
              }
            }
            ts.forEachChild(n, ops);
          })(arg);
          addRoot(info, node, 'batch', acc, '');
        } else {
          const f = arg ? follow(info, { expr: arg }, node, CLIENT_FIRST) : null;
          if (f?.acc) {
            const total = clone(f.acc);
            const outer = [];
            for (const p of f.acc.paramCalls) (encloses(p.fn, node) ? outer.push(p) : total.unresolved.add(label(p)));
            if (outer.length) (wrapperSites++, expandGroups(outer, total, '', 0));
            else addRoot(info, node, 'callback', total, '');
          } else if (f?.pass) {
            // `(fn) => db.$transaction(fn)`: the callback is the wrapper's own parameter and receives the client first
            wrapperSites++;
            expandGroups([{ ...f.pass, args: CLIENT_FIRST }], newAcc(), '', 0);
          } else unresolvedRoots.push({ file: info.path, line: lineOf(info, node), why: 'the argument is not a function, a name of one, or an array' });
        }
      }
      ts.forEachChild(node, find);
    })(info.sf);
  }

  // ---------- summary
  const roots = [...rootAt.values()].map((r) => ({ ...r, writes: [...r.writes].sort(), reads: [...r.reads].sort(), unresolved: [...r.unresolved].sort(), why: Object.fromEntries([...r.why].sort()) })).sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  const ownersOf = (ms) => [...new Set(ms.map((m) => ownerOf.get(m) ?? '?'))].sort();
  const unresolvedNames = new Map();
  for (const r of roots) {
    r.writeOwners = ownersOf(r.writes);
    r.ownerOfWrite = Object.fromEntries(r.writes.map((m) => [m, ownerOf.get(m) ?? '?']));
    r.readOwners = ownersOf(r.reads);
    for (const u of r.unresolved) unresolvedNames.set(u, (unresolvedNames.get(u) ?? 0) + 1);
  }
  const writing = roots.filter((r) => r.writes.length);
  const cross = writing.filter((r) => r.writeOwners.length > 1);
  const count = (items, f) => {
    const c = new Map();
    for (const x of items) for (const k of [].concat(f(x))) c.set(k, (c.get(k) ?? 0) + 1);
    return Object.fromEntries([...c].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)));
  };
  const pairsOf = (owners) => owners.flatMap((a, i) => owners.slice(i + 1).map((b) => `${a}+${b}`));
  // a transaction that writes one owner's tables and reads another's: where a refusal on the other side's state can sit
  const readsAcross = writing.filter((r) => r.writeOwners.length === 1 && r.readOwners.some((o) => o !== r.writeOwners[0]));
  const summary = {
    files: paths.length,
    transactionSites: sites,
    sitesThatAreWrappers: wrapperSites,
    wrapperCallSites: Object.fromEntries([...wrappers].sort((a, b) => b[1] - a[1])),
    roots: roots.length,
    rootsByKind: count(roots, (r) => r.kind),
    rootsThatWrite: writing.length,
    rootsWritingSeveralOwners: cross.length,
    crossByNumberOfOwners: count(cross, (r) => String(r.writeOwners.length)),
    crossByOwnerSet: count(cross, (r) => r.writeOwners.join('+')),
    crossByOwnerPair: count(cross, (r) => pairsOf(r.writeOwners)),
    crossByFolder: count(cross, (r) => r.folder),
    crossOnlyBecauseOfOpenModels: cross.filter((r) => ownersOf(r.writes.filter((m) => basisOf.get(m) !== 'open')).length < 2).length,
    modelsWithNoOwner: models.map((m) => m.model).filter((m) => !ownerOf.has(m)),
    oneOwnerWritesButReadsAnother: readsAcross.length,
    rootsWithUnfollowedCalls: roots.filter((r) => r.unresolved.length).length,
    writingRootsWithUnfollowedCalls: writing.filter((r) => r.unresolved.length).length,
    unresolvedRoots: unresolvedRoots.length,
    topUnfollowed: Object.fromEntries([...unresolvedNames].sort((a, b) => b[1] - a[1]).slice(0, 40)),
    modelsInCross: count(cross, (r) => r.writes),
  };
  // By code unit, not by locale: the order must not depend on the machine's language (#6831).
  const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const truncations = [...truncatedPaths.values()].sort((a, b) => byCodeUnit(a.file, b.file) || a.line - b.line || a.column - b.column || byCodeUnit(a.binding, b.binding) || byCodeUnit(a.reason, b.reason));
  return { summary, unresolvedRoots, roots, ...(truncations.length ? { truncatedPaths: truncations } : {}) };
}

const code = (s) => `\`${s}\``;
const shortPath = (path) => path.replace(/^src\/(?:modules\/)?/, '').replace('api/graphql/schema/', 'gql/');

/** The inventory as Markdown: the numbers, the limits, and every cross-owner transaction under its owner combination. */
export function renderMarkdown(inv) {
  const S = inv.summary;
  const cross = inv.roots.filter((r) => r.writeOwners.length > 1);
  const out = ['## Transactions that write across table owners', ''];
  const table = (head, obj, cell = (k) => k) => {
    out.push(`| ${head} | Transactions |`, '|---|---|');
    for (const [k, v] of Object.entries(obj)) out.push(`| ${cell(k)} | ${v} |`);
    out.push('');
  };
  out.push(
    `- ${S.transactionSites} places open a transaction (\`$transaction\`) in ${S.files} source files; ${S.sitesThatAreWrappers} of them sit in a helper that runs a caller's callback, so each call of the helper is counted as a transaction of its own.`,
    `- **${S.roots} transactions followed**; ${S.rootsThatWrite} write at least one table.`,
    `- **${S.rootsWritingSeveralOwners} write tables of two or more owners** (${Object.entries(S.crossByNumberOfOwners).map(([k, v]) => `${v} of ${k} owners`).join(', ') || 'none'}).`,
    `- ${S.oneOwnerWritesButReadsAnother} more write one owner's tables and read another owner's in the same transaction.`,
  );
  if (S.crossOnlyBecauseOfOpenModels) out.push(`- ${S.crossOnlyBecauseOfOpenModels} of the ${cross.length} cross only because of a table whose owner is still \`open\`.`);
  if (S.modelsWithNoOwner.length) out.push(`- **${S.modelsWithNoOwner.length} model(s) have no row in \`scripts/modules/table-owners.tsv\`** and count as owner \`?\`: ${S.modelsWithNoOwner.map(code).join(', ')}.`);
  out.push('');
  if (cross.length) {
    table('Owners written together', S.crossByOwnerSet, (k) => k.split('+').join(' + '));
    table('Pair of owners (a transaction of three owners counts for three pairs)', S.crossByOwnerPair, (k) => k.split('+').join(' + '));
    table('Folder the transaction opens in', S.crossByFolder, code);
  }
  out.push(
    '### Limits',
    '',
    'Read with the TypeScript parser, without types. A write counts when its receiver is the transaction client, followed through local names, option objects, parameters, returned contexts, callbacks and `await import()`. A call through a slot of a module\'s register (`<register>.use(\'<slot>\')(…)`, a member of the record a slot answers with, a function of `<register>.each(\'<slot>\')`) is followed into every function `src/composition/hooks.ts` fills the slot with; a slot it cannot resolve is a call that could not be followed. Not seen: a write through a method of an object or a class, a function kept in a variable or returned by another function, SQL built as a fragment elsewhere, a related table written inside one client call, and anything a database trigger writes. An in-transaction hook between modules (a handler `auth`\'s `ownerRoot` hooks keep in a map) is such a kept function: the handlers are registered at startup, so what they write is not counted for the transaction that runs the hook, and a transaction moved behind one leaves this list while it still writes several owners\' tables. One transaction is one place in the source.',
    '',
    `${S.writingRootsWithUnfollowedCalls} of the writing transactions hand the client to at least one call that could not be followed${Object.keys(S.topUnfollowed).length ? `; the most common: ${Object.entries(S.topUnfollowed).slice(0, 5).map(([k, v]) => `${code(k)} (${v})`).join(', ')}` : ''}.`,
    '',
  );
  if (inv.truncatedPaths?.length) {
    const declarations = new Set(inv.truncatedPaths.map((t) => `${t.file}:${t.line}:${t.column}`));
    out.push(`Client paths were truncated at ${declarations.size} binding(s); additional paths and their accesses may be absent:`, '');
    for (const t of inv.truncatedPaths) out.push(`- ${code(`${shortPath(t.file)}:${t.line}:${t.column}`)} ${code(t.binding)}: ${t.reason}; omitted path ${code(t.path)} (and possibly others).`);
    out.push('');
  }
  if (inv.unresolvedRoots.length) {
    out.push(`${inv.unresolvedRoots.length} place(s) could not be followed from where the transaction opens:`, '');
    for (const u of inv.unresolvedRoots) out.push(`- ${code(`${shortPath(u.file)}:${u.line}`)}: ${u.why}`);
    out.push('');
  }
  if (cross.length) out.push('### The transactions', '');
  const groups = new Map();
  for (const r of cross) (groups.get(r.writeOwners.join('+')) ?? groups.set(r.writeOwners.join('+'), []).get(r.writeOwners.join('+'))).push(r);
  for (const [k, rs] of [...groups].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))) {
    out.push(`#### ${k.split('+').join(' + ')} (${rs.length})`, '', '| Where | In | Tables written, by owner |', '|---|---|---|');
    for (const r of rs) {
      const by = new Map();
      for (const m of r.writes) (by.get(r.ownerOfWrite[m]) ?? by.set(r.ownerOfWrite[m], []).get(r.ownerOfWrite[m])).push(m);
      out.push(`| ${code(`${shortPath(r.file)}:${r.line}`)} | ${code(r.in)} | ${[...by].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([o, ms]) => `**${o}**: ${ms.join(', ')}`).join('; ')} |`);
    }
    out.push('');
  }
  return out.join('\n') + (out[out.length - 1] === '' ? '' : '\n');
}

const FWD = (p) => p.split(sep).join('/');

function main(argv) {
  const json = argv.includes('--json');
  const rootAt = argv.indexOf('--root');
  const root = resolve(rootAt >= 0 && argv[rootAt + 1] ? argv[rootAt + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', '..'));
  let inventory;
  try {
    inventory = buildTransactionInventory(root);
  } catch (err) {
    console.error(`report-transactions: ${err.message}`);
    process.exit(2);
  }
  process.stdout.write(json ? JSON.stringify(inventory, null, 1) + '\n' : renderMarkdown(inventory));
}

if (process.argv[1] && FWD(resolve(process.argv[1])) === FWD(fileURLToPath(import.meta.url))) main(process.argv.slice(2));
