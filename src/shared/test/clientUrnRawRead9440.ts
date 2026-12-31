/**
 * hadron-server#9440: a URN a client sent (a GraphQL argument, an MCP tool argument) reaches a lookup only through a
 * `src/shared/lib/urn.ts` parser. This guard reads the source and fails on a client value that is read RAW, that is:
 *
 *   1. a Prisma `where` keyed on `urn` or `legacyUrn` (at any depth: `AND`/`OR`/`NOT`, a relation filter, an operator
 *      such as `in`/`equals`) whose value is a client value, or
 *   2. a call of `normalizeUrnForLookup`, `parseFor` or `legacyMemoryUrnToCanonical` on a client value.
 *
 * Why: a ref that misses on a raw read can fall through to another lookup, so this is an authorization surface
 * (Riana, security seat, on #9440). The three readers are stored-value-only (`src/shared/lib/urn.ts`, `WRITES_NO_SCHEME`).
 *
 * The rule, how to add a door and the review checklist line: `docs/engineering/client-urn-reads.md`.
 *
 * CLEAN (the guard does not follow a value past these): the result of a parser (`parseUrnInput`, `splitNodeUrn`,
 * `splitWholeNodeUrn`), a stored value (a row's own `urn`), a server-minted value, and any call result that is not a
 * string pass-through. There is NO allowlist, and there is never an entry for a resolver: a resolver that reads raw is
 * fixed, not listed.
 *
 * FAILS CLOSED: a `where` object with a computed key or a spread, fed from a client value, is refused with a message
 * asking for a plain `urn`/`legacyUrn` key, because the guard cannot read which column it names.
 *
 * WHAT IS A CLIENT VALUE (syntactic, per function; the test pins each source below):
 *   - a GraphQL resolver: the second parameter (`args`, or its destructured names) of a function that is the value of a
 *     property or a method in a file under `api/graphql/`;
 *   - an MCP tool: the first parameter of the handler (last argument) of a `.tool(` / `.registerTool(` call;
 *   - a DOOR HELPER, a function that takes a client's ref from its caller: every parameter of `resolveAppIdentifier`
 *     and of each function in a `lib/entityRef/` file (the doors in `DOOR_HELPERS`).
 *   The taint flows through a variable, a destructuring, a property, a template, `??`/`||`/`?:`, a string method such as
 *   `trim`, `String(...)`, `inCurrentForm`, `stripUrnPrefix`, and an array callback (`map`, `filter`, ...).
 *
 * BLIND SPOTS (what this guard does not see; a reviewer must):
 *   - ANY CALL RESULT IS CLEAN except the string-preserving calls listed above (`String`, `inCurrentForm`, `stripUrnPrefix`, the string
 *     methods, `join`, an array callback): `anyHelper(args.urn)` is not followed. Following every call was tried on the real tree and
 *     flagged 35 files (a helper, a `scoped(...)` filter, a stored-value composer), almost all stored values; the real catch is the door
 *     the parsers' callers pass through, so the doors are listed (`DOOR_HELPERS`) rather than every call followed. Removing a name from
 *     `PARSERS` therefore does not turn the guard red by itself: the parser rows of the test pin the parsers by name;
 *   - an unreadable `where` is refused only where it is a PROPERTY of a client value (`where: args.where`) or an `AND`/`OR`/`NOT` fed by
 *     one; a `where` held in a parameter, a `let`, or returned by a call (`where: scoped({ id })`) is not (the tree has such wheres that
 *     are built from fixed keys: `resolvers.query.agent.ts`, the NodeWhere of `nodeFindTools.ts`, whose own grammar validates its keys);
 *   - a resolver that is a named `function` or `const`, referenced from a resolver map, and a handler passed to `.tool(` by name, are not
 *     sources (a wrapped inline resolver, `withAuth(async (p, args, ctx) => ...)`, is); a function imported under an alias, and a local
 *     with a parser's name, are matched by name only; the index of an element access is not checked; only `.ts` files are read;
 *   - a helper that is not a door helper and receives a client's URN as a plain parameter (e.g. `helper(args.urn)` with
 *     `where: { urn: param }` inside it): the guard follows a value inside one function and into the listed doors only;
 *   - a URN column under another name (a column not called `urn`/`legacyUrn`), and a lookup keyed on a PART of a URN
 *     after a parser split it (a handle, a slug);
 *   - a `where` built from a computed key whose value is not a client value, and raw SQL (`$queryRaw`);
 *   - a client value stored in a field first (`this.x = args.urn`), an `eval`-like indirection, or a callback passed to
 *     a helper that reads it;
 *   - a write of a client-supplied NEW URN (`data: { urn }`): that is a write, validated where it is made.
 *   - `hintInCurrentForm` (`composition/mcp/runTools.ts`) maps a run-task hint by hand: it is ranked as text against stored
 *     values, after `matchRunTaskMemoryUrn` has read the hint through `parseUrnInput`; it is not a lookup, so it is not read.
 * Nothing here touches `CURRENT_ORG_ROOT` or `inCurrentForm`'s root logic (epic #9654 is paused).
 */
import ts from 'typescript';



/** The readers that take a STORED value only. */
const READERS = new Set(['normalizeUrnForLookup', 'parseFor', 'legacyMemoryUrnToCanonical']);
/** The parsers whose result is clean: they map a client's spelling in one place (`src/shared/lib/urn.ts`). */
const PARSERS = new Set(['parseUrnInput', 'splitNodeUrn', 'splitWholeNodeUrn']);
/** The `where` keys that hold other filters: a value under one that the guard cannot read, fed by a client value, is refused. */
const LOGICAL_KEYS = new Set(['AND', 'OR', 'NOT']);
/** `args.where`, `args.filter.where`, `args.where as X`: a property of a client value, unwrapped of parens and casts. */
const isMemberOfClientValue = (e: ts.Expression): boolean => {
  let x: ts.Expression = e;
  while (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isNonNullExpression(x) || ts.isSatisfiesExpression(x)) x = x.expression;
  return ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x);
};
/** The `where` keys that hold a URN. */
const URN_KEYS = new Set(['urn', 'legacyUrn']);
/** Functions that return their argument's text, mapped or trimmed: the taint flows through. */
const PASS_THROUGH = new Set(['String', 'inCurrentForm', 'stripUrnPrefix', 'hintInCurrentForm', 'decodeURIComponent']);
/** String methods that return a piece or a copy of the receiver: the taint flows through. */
const STRING_METHODS = new Set([
  'trim', 'trimStart', 'trimEnd', 'toLowerCase', 'toUpperCase', 'normalize', 'slice', 'substring', 'substr', 'replace',
  'replaceAll', 'split', 'at', 'concat', 'padStart', 'padEnd', 'toString', 'valueOf',
]);
/** More string methods that keep the receiver's text (#9440 SECURITY F2). */
STRING_METHODS.add('toLocaleLowerCase');
STRING_METHODS.add('toLocaleUpperCase');
STRING_METHODS.add('join');
/** Array methods whose result holds the receiver's elements as they are. */
const ARRAY_KEEPS = new Set(['filter', 'slice', 'concat', 'flat', 'reverse', 'sort', 'toSorted', 'toReversed', 'at', 'find', 'findLast']);
/** Array methods that call back with the receiver's element (the callback's first parameter is the element). */
const ARRAY_CALLBACKS = new Set(['map', 'flatMap', 'forEach', 'filter', 'some', 'every', 'find', 'findLast', 'findIndex', 'reduce']);
/** The doors that take a client's ref from their caller: `<file suffix>` -> function names (`*` is every function). */
const DOOR_HELPERS: ReadonlyArray<{ file: RegExp; names: ReadonlySet<string> | '*'; params: RegExp }> = [
  { file: /(^|\/)auth\/auth\/user-app-resolution\.ts$/, names: new Set(['resolveAppIdentifier']), params: /^input$/ },
  // An entityRef resolver takes the client's ref as `ref` (or `input`); a composer of a stored URN names its own parameter.
  { file: /(^|\/)lib\/entityRef\/[^/]+\.ts$/, names: '*', params: /^(ref|input)$/ },
];

export type RawRead = { file: string; line: number; kind: 'where' | 'reader' | 'fail-closed'; text: string };

type FnLike = ts.FunctionLikeDeclaration;

const isFn = (n: ts.Node): n is FnLike =>
  ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n);

function calleeName(call: ts.CallExpression): string | undefined {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return undefined;
}

function bindingIds(name: ts.BindingName, out: Set<ts.Identifier>): void {
  if (ts.isIdentifier(name)) {
    out.add(name);
    return;
  }
  for (const el of name.elements) if (ts.isBindingElement(el)) bindingIds(el.name, out);
}

/** The names a scope node declares directly: parameters, `const`/`let`/`var` of its own statements, a loop's or a catch's variable. */
function declaredIn(scope: ts.Node): Map<string, ts.Identifier> {
  const out = new Map<string, ts.Identifier>();
  const add = (n: ts.BindingName) => {
    const ids = new Set<ts.Identifier>();
    bindingIds(n, ids);
    ids.forEach((i) => { if (!out.has(i.text)) out.set(i.text, i); });
  };
  const fromStatements = (stmts: readonly ts.Statement[]) => {
    for (const st of stmts) {
      if (ts.isVariableStatement(st)) st.declarationList.declarations.forEach((d) => add(d.name));
      if (ts.isFunctionDeclaration(st) && st.name) out.set(st.name.text, st.name);
    }
  };
  if (isFn(scope)) scope.parameters.forEach((p) => add(p.name));
  else if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isModuleBlock(scope) || ts.isCaseClause(scope) || ts.isDefaultClause(scope)) {
    fromStatements(ts.isCaseClause(scope) || ts.isDefaultClause(scope) ? scope.statements : scope.statements);
  } else if (ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) {
    const init = scope.initializer;
    if (init && ts.isVariableDeclarationList(init)) init.declarations.forEach((d) => add(d.name));
  } else if (ts.isCatchClause(scope) && scope.variableDeclaration) add(scope.variableDeclaration.name);
  return out;
}
const scopeCache = new WeakMap<ts.Node, Map<string, ts.Identifier>>();
/** The identifier that declares `id`'s name, the nearest enclosing declaration (a shadowing `const` is its own). */
function declOf(id: ts.Identifier): ts.Identifier | undefined {
  for (let n: ts.Node | undefined = id; n; n = n.parent) {
    let m = scopeCache.get(n);
    if (!m) {
      m = declaredIn(n);
      scopeCache.set(n, m);
    }
    const d = m.get(id.text);
    if (d) return d;
  }
  return undefined;
}

/** The client-fed parameters of `fn`, by the rules in the header. */
function clientParams(fn: FnLike, file: string): Set<ts.Identifier> {
  const out = new Set<ts.Identifier>();
  const add = (i: number, only?: RegExp) => {
    const p = fn.parameters[i];
    if (!p) return;
    const ids = new Set<ts.Identifier>();
    bindingIds(p.name, ids);
    ids.forEach((id) => { if (!only || only.test(id.text)) out.add(id); });
  };
  const parent = fn.parent;
  // GraphQL resolver: a function that is the value of a property or a method, with a second (args) parameter.
  if (/(^|\/)api\/graphql\//.test(file) && fn.parameters.length >= 2) {
    if (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(fn)) add(1);
    // A wrapped resolver (`withAuth(async (p, args, ctx) => ...)`): the function is an argument of a call.
    else if (ts.isCallExpression(parent) && parent.arguments.includes(fn as ts.Expression) && fn.parameters.length >= 3) add(1);
  }
  // MCP tool: the handler is the last argument of `<x>.tool(...)` or `<x>.registerTool(...)`.
  if (ts.isCallExpression(parent) && parent.arguments[parent.arguments.length - 1] === fn) {
    const name = calleeName(parent);
    if (name === 'tool' || name === 'registerTool') add(0);
  }
  // A door helper: every parameter.
  const fname = ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn) ? fn.name?.getText() : undefined;
  const varName = ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? parent.name.text : undefined;
  const name = fname ?? varName;
  for (const door of DOOR_HELPERS) {
    if (door.file.test(file) && (door.names === '*' ? name !== undefined : name !== undefined && door.names.has(name))) {
      fn.parameters.forEach((_, i) => add(i, door.params));
    }
  }
  return out;
}

/** Each raw read of a client value in `source`, as `file:line`. */
export function rawClientUrnReads(file: string, source: string): RawRead[] {
  if (!/(urn|Urn|\.tool\(|registerTool)/.test(source)) return [];
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const hits: RawRead[] = [];
  const at = (node: ts.Node, kind: RawRead['kind'], text: string) =>
    hits.push({ file, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, kind, text: text.slice(0, 100) });

  const analyseFn = (fn: FnLike): void => {
    const tainted = clientParams(fn, file);
    if (tainted.size === 0 && !fn.body) return;
    const body = fn.body;
    if (!body || tainted.size === 0) return;

    const isTainted = (e: ts.Node | undefined): boolean => {
      if (!e) return false;
      if (ts.isIdentifier(e)) { const d = declOf(e); return d !== undefined && tainted.has(d); }
      if (ts.isParenthesizedExpression(e) || ts.isAwaitExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e)
        || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)) return isTainted(e.expression);
      if (ts.isPropertyAccessExpression(e)) return isTainted(e.expression);
      if (ts.isElementAccessExpression(e)) return isTainted(e.expression);
      if (ts.isTemplateExpression(e)) return e.templateSpans.some((s) => isTainted(s.expression));
      if (ts.isBinaryExpression(e)) {
        const k = e.operatorToken.kind;
        if (k === ts.SyntaxKind.PlusToken || k === ts.SyntaxKind.QuestionQuestionToken || k === ts.SyntaxKind.BarBarToken
          || k === ts.SyntaxKind.AmpersandAmpersandToken) return isTainted(e.left) || isTainted(e.right);
        return false;
      }
      if (ts.isConditionalExpression(e)) return isTainted(e.whenTrue) || isTainted(e.whenFalse);
      if (ts.isSpreadElement(e)) return isTainted(e.expression);
      if (ts.isArrayLiteralExpression(e)) return e.elements.some(isTainted);
      if (ts.isObjectLiteralExpression(e)) {
        return e.properties.some((p) => {
          if (ts.isSpreadAssignment(p)) return isTainted(p.expression);
          if (ts.isShorthandPropertyAssignment(p)) return isTainted(p.name);
          if (ts.isPropertyAssignment(p)) return isTainted(p.initializer);
          return false;
        });
      }
      if (ts.isCallExpression(e)) {
        const name = calleeName(e);
        if (name && PARSERS.has(name)) return false;
        if (name && PASS_THROUGH.has(name) && ts.isIdentifier(e.expression)) return e.arguments.some(isTainted);
        // The receiver is judged once: a long method chain would otherwise be judged twice per link.
        const recv = ts.isPropertyAccessExpression(e.expression) ? e.expression.expression : undefined;
        const recvTainted = recv ? isTainted(recv) : false;
        if (ts.isPropertyAccessExpression(e.expression) && name) {
          if (STRING_METHODS.has(name) && recvTainted) return true;
          if (ARRAY_KEEPS.has(name) && recvTainted) return true;
          if ((name === 'map' || name === 'flatMap') && recvTainted) {
            const cb = e.arguments[0];
            if (cb && ts.isIdentifier(cb) && PARSERS.has(cb.text)) return false;
            if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) {
              const el = cb.parameters[0];
              const ids = new Set<ts.Identifier>();
              if (el) bindingIds(el.name, ids);
              const fresh = [...ids].filter((i) => !tainted.has(i));
              ids.forEach((i) => tainted.add(i));
              const r = ts.isBlock(cb.body) ? returnsTainted(cb.body) : isTainted(cb.body);
              fresh.forEach((i) => tainted.delete(i));
              return r;
            }
            return true;
          }
        }
        return false;
      }
      return false;
    };
    const returnsTainted = (block: ts.Block): boolean => {
      let r = false;
      const v = (n: ts.Node): void => {
        if (isFn(n) && n !== block.parent) return;
        if (ts.isReturnStatement(n) && isTainted(n.expression)) r = true;
        ts.forEachChild(n, v);
      };
      v(block);
      return r;
    };

    // Propagate through declarations, assignments, destructuring and loops until nothing changes.
    const flow = (): boolean => {
      let changed = false;
      const mark = (name: ts.BindingName) => {
        const ids = new Set<ts.Identifier>();
        bindingIds(name, ids);
        ids.forEach((i) => { if (!tainted.has(i)) { tainted.add(i); changed = true; } });
      };
      const v = (n: ts.Node): void => {
        if (ts.isVariableDeclaration(n) && n.initializer && isTainted(n.initializer)) mark(n.name);
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)
          && isTainted(n.right)) {
          const d = declOf(n.left);
          if (d && !tainted.has(d)) { tainted.add(d); changed = true; }
        }
        if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && isTainted(n.expression)
          && ts.isVariableDeclarationList(n.initializer)) n.initializer.declarations.forEach((d) => mark(d.name));
        // An array callback's element parameter: `args.urns.forEach((u) => ...)`.
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ARRAY_CALLBACKS.has(n.expression.name.text)
          && isTainted(n.expression.expression)) {
          const cb = n.arguments[0];
          if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters[0]) mark(cb.parameters[0].name);
        }
        ts.forEachChild(n, v);
      };
      v(body);
      return changed;
    };
    for (let i = 0; i < 8 && flow(); i++);

    /**
     * The object literals `e` may be: itself, both branches of a `?:`, or the initializer of the local `const` it names.
     * `undefined` when `e` is opaque (a call, a parameter, a property): the guard cannot read its keys.
     */
    const objectsOf = (e: ts.Expression, depth = 0): ts.ObjectLiteralExpression[] | undefined => {
      if (depth > 6) return undefined;
      if (ts.isObjectLiteralExpression(e)) return [e];
      if ((ts.isIdentifier(e) && e.text === 'undefined') || e.kind === ts.SyntaxKind.NullKeyword) return [];
      if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)) return objectsOf(e.expression, depth + 1);
      if (ts.isConditionalExpression(e)) {
        const l = objectsOf(e.whenTrue, depth + 1);
        const r = objectsOf(e.whenFalse, depth + 1);
        return l && r ? [...l, ...r] : undefined;
      }
      if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.BarBarToken || e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
        const l = objectsOf(e.left, depth + 1);
        const r = objectsOf(e.right, depth + 1);
        return l && r ? [...l, ...r] : undefined;
      }
      if (ts.isIdentifier(e)) {
        const d = declOf(e);
        const decl = d?.parent;
        if (decl && ts.isVariableDeclaration(decl) && decl.name === d && decl.initializer && ts.isVariableDeclarationList(decl.parent)
          && (decl.parent.flags & ts.NodeFlags.Const) !== 0) return objectsOf(decl.initializer, depth + 1);
      }
      return undefined;
    };

    /** A `where`-ish object: any key `urn`/`legacyUrn` at any depth with a client value; a computed key or an unreadable spread refuses. */
    const seenObjects = new Set<ts.Node>();
    const checkWhere = (obj: ts.ObjectLiteralExpression): void => {
      if (seenObjects.has(obj)) return;
      seenObjects.add(obj);
      for (const p of obj.properties) {
        if (ts.isSpreadAssignment(p)) {
          const objs = objectsOf(p.expression);
          if (objs) objs.forEach(checkWhere);
          else if (isTainted(p.expression)) at(p, 'fail-closed', `where spreads a client value: ${p.getText()}; use plain urn/legacyUrn keys`);
          continue;
        }
        if (ts.isShorthandPropertyAssignment(p)) {
          if (URN_KEYS.has(p.name.text) && isTainted(p.name)) at(p, 'where', `where { ${p.name.text} } is a client value read raw`);
          continue;
        }
        if (!ts.isPropertyAssignment(p)) continue;
        const key = p.name;
        if (ts.isComputedPropertyName(key)) {
          if (!(ts.isStringLiteral(key.expression) && !URN_KEYS.has(key.expression.text)) && isTainted(p.initializer)) {
            at(p, 'fail-closed', `where has a computed key fed by a client value: ${p.getText()}; use a plain urn/legacyUrn key`);
          }
          continue;
        }
        const keyText = ts.isIdentifier(key) || ts.isStringLiteral(key) ? key.text : undefined;
        if (keyText && URN_KEYS.has(keyText) && isTainted(p.initializer)) {
          at(p, 'where', `where { ${keyText}: ${p.initializer.getText()} } is a client value read raw`);
        }
        // Recurse into nested filters: AND/OR/NOT arrays, relation filters, operators.
        const nest = (x: ts.Expression, depth = 0): void => {
          if (depth > 6) return;
          if (ts.isArrayLiteralExpression(x)) { x.elements.forEach((el) => nest(el as ts.Expression, depth + 1)); return; }
          if (ts.isIdentifier(x)) {
            const d = declOf(x)?.parent;
            if (d && ts.isVariableDeclaration(d) && d.initializer && ts.isVariableDeclarationList(d.parent) && (d.parent.flags & ts.NodeFlags.Const) !== 0
              && ts.isArrayLiteralExpression(d.initializer)) { nest(d.initializer, depth + 1); return; }
          }
          const objs = objectsOf(x);
          if (objs) objs.forEach(checkWhere);
          else if (LOGICAL_KEYS.has(keyText ?? '') && isTainted(x)) at(p, 'fail-closed', `where has a filter the guard cannot read, fed by a client value: ${p.getText()}; use plain urn/legacyUrn keys`);
        };
        nest(p.initializer);
      }
    };

    const sinks = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const name = calleeName(n);
        if (name && READERS.has(name) && n.arguments.some(isTainted)) at(n, 'reader', `${name}(${n.arguments.map((a) => a.getText()).join(', ')}) reads a client value raw`);
      }
      const whereOf = (value: ts.Expression, at_: ts.Node): void => {
        const objs = objectsOf(value);
        if (objs) objs.forEach(checkWhere);
        else if (isMemberOfClientValue(value) && isTainted(value)) at(at_, 'fail-closed', `where is fed by a client value the guard cannot read: ${at_.getText()}; build it with plain urn/legacyUrn keys`);
      };
      if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && n.name.text === 'where') whereOf(n.initializer, n);
      if (ts.isShorthandPropertyAssignment(n) && n.name.text === 'where') whereOf(n.name, n);
      ts.forEachChild(n, sinks);
    };
    sinks(body);
  };

  const visit = (n: ts.Node): void => {
    if (isFn(n) && n.body) analyseFn(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  // A nested function is visited on its own and again inside its parent: report each place once.
  const seen = new Set<string>();
  return hits.filter((h) => {
    const k = `${h.line}:${h.kind}:${h.text}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

