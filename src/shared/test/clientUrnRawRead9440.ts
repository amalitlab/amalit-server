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
 * CLEAN: the result of a parser (`parseUrnInput`, `splitNodeUrn`, `splitWholeNodeUrn`) or of a wrapper of one (`PARSER_WRAPPERS`: its own
 * body is read, and a `return` of a client-derived value is a hit). A parser is the function its IMPORT names (#10042 F6): the name
 * imported, by a named import (an alias included) or a namespace import, from the module `PARSERS` gives for it; a local of a parser's
 * name, or the name imported from another module, is a helper. Also clean: a stored value (a row's own `urn`, the result of a database call),
 * a server-minted value, and a call that has no client value in its receiver or arguments. A call that HAS one is TAINTED unless its
 * callee is a parser, a wrapper, or a database call or a test that answers a fact (`CLEAN_RESULT`), so `anyHelper(args.urn)` is not
 * clean and removing a name from `PARSERS` turns the guard red (Riana's ruling on #9775, F2). There is no allowlist of resolvers or
 * doors; the only entries are `COMPOSED`: a new URN or a prefix the server composes from a stored root and a client's slug, each with its
 * reason. A resolver that reads raw is fixed, not listed.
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
 *   The taint flows through a variable, a destructuring, a property, a template, `??`/`||`/`?:`, an array callback (`map`,
 *   `filter`, ...), a value pushed or added into a local array or `Set`, and EVERY call or `new` with a client value in its
 *   receiver or arguments (`trim`, `String(...)`, `new String(...)`, `inCurrentForm`, `stripUrnPrefix`, any helper), unless the
 *   callee is a parser, a wrapper of one, or a `CLEAN_RESULT` name. No list of pass-through functions is kept: none is needed.
 *
 * BLIND SPOTS (what this guard does not see; a reviewer must):
 *   - a helper that is not a door helper and receives a client's URN as a plain parameter (e.g. `helper(args.urn)` with
 *     `where: { urn: param }` inside it): the guard follows a value inside one function and into the listed doors only;
 *   - the FAIL-CLOSED channels (an unreadable spread, an `AND`/`OR`/`NOT`, an unreadable `where`) fire only on the client's OWN object
 *     (`args.where`, `...args`, a name destructured from it, or a const alias of one), not on a local or a helper's result built from
 *     one: the tree has many filters built from fixed keys. The spread and `AND`/`OR`/`NOT` channels follow a const alias or a
 *     destructured name for EVERY caller, not only a delegate call's `where` (#10042 N1: documented and pinned; it refuses more, the
 *     safe side). A `where` that is the client's own object, whole (`where: args`), by a const alias or by a destructured name
 *     (`const w = args.where`, `const { where } = args`; under a cast, `!`, `satisfies` or parens too, #10131), IS refused (#9971, #10042 N2) where it is the filter of a Prisma delegate call
 *     (`PRISMA_WHERE_OPS`: `db.x.findMany({ where: w })`), because there it is a URN-keyed Prisma read; it stays clean anywhere else,
 *     where it is a NodeWhere predicate (`firstUndeclaredField(schema, t, { match, where, sort })`, `resolvers.object.ts`). The delegate
 *     call is found (#10042 N3) through an `as`/`satisfies`/`!` on its argument, a `const q = { where: w }` passed as its argument, and a
 *     relation's `where` nested under `include`/`select`; NOT through an argument a helper builds, a `let` or a reassigned argument, or
 *     a delegate called by a computed name (`db.memory[op](...)`). These tainted shapes stay green, by design (Rico, SECURITY N1):
 *     `args.where ?? {}`, `cond ? args.where : undefined`, and a relation filter fed by a client value (`{ memory: args.rel }`: a KNOWN
 *     hole, #10042: the value may be an object with a URN key, and the guard reads syntax only, so it cannot tell it from a scalar such
 *     as `{ id: args.id }`; refusing it would refuse every plain key). So `where: w` with `w` assigned from a call, a `let` reassigned
 *     later, and a relation or operator filter fed by a client object are not refused. A `let` is read by its initializer; a
 *     `w.urn = <client value>` is read;
 *   - a resolver that is a named `function` or `const`, referenced from a resolver map, and a handler passed to `.tool(` by name, are not
 *     sources (an inline wrapped resolver, `withAuth(async (p, args) => ...)`, is: the second parameter is `args`, `input` or `params`
 *     and the callee is not an array method); the index of an element access is not checked; only `.ts` files are read;
 *   - a name other than a parser's is matched by its text, in the whole file: a `CLEAN_RESULT` name (`count`, `has`, ...) on any object,
 *     a `PARSER_WRAPPERS` name and a `COMPOSED` name anywhere in its file read as clean. (A parser re-exported by a third module is not
 *     followed: a call through it is refused, which fails closed, it is not a blind spot);
 *   - a collector that is not a bare local (`acc.urns.push(args.urn)`, `this.list.push(...)`, `splice`, `Object.assign`) and a filter
 *     built by a named callback (`args.urns.map(toFilter)`), `Array.from(args.urns, cb)` or `reduce`: only an inline `map`/`flatMap` is read;
 *   - a client value put into a local by an index (`us[0] = args.urn`) or by `Map.set`, a `RegExp` or `JSON` round trip, and a
 *     value kept by a closure that a later call runs;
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
/**
 * The parsers whose result is clean: they map a client's spelling in one place. Each name is trusted only as imported from the module
 * that defines it (a path under `src/`, without its extension), never by its text alone (#10042 F6).
 */
const PARSERS: ReadonlyMap<string, string> = new Map([
  ['parseUrnInput', 'shared/lib/urn'],
  ['splitNodeUrn', 'shared/lib/urn'],
  ['splitWholeNodeUrn', 'modules/core/lib/splitNodeUrnTolerant'],
]);
/** `file`'s import of `spec`, as a path under `src/` without its extension; undefined for a package import. */
function importedModule(file: string, spec: string): string | undefined {
  if (!spec.startsWith('.')) return undefined;
  const parts = file.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg !== '.') parts.push(seg);
  }
  return parts.join('/').replace(/\.(js|ts|mjs|cjs)$/, '');
}
/** The `where` keys that hold other filters: a value under one that the guard cannot read, fed by a client value, is refused. */
const LOGICAL_KEYS = new Set(['AND', 'OR', 'NOT']);
/** `args.where`, `args.filter.where`, `args.where as X`: a property of a client value, unwrapped of parens and casts. */
const isPropertyOf = (e: ts.Expression): boolean => {
  let x: ts.Expression = e;
  while (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isNonNullExpression(x) || ts.isSatisfiesExpression(x)) x = x.expression;
  return ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x);
};
/**
 * Calls whose result is a stored value or a plain fact, not a copy of a client's text, even with a client value among the arguments: a
 * database access (its row is stored) and a test that answers a boolean or a number. Every OTHER call with a tainted argument or receiver
 * returns a tainted result unless the callee is a parser (SECURITY F2, Riana's ruling on #9775): `anyHelper(args.urn)` is not clean.
 */
const CLEAN_RESULT = new Set([
  'findFirst', 'findFirstOrThrow', 'findUnique', 'findUniqueOrThrow', 'findMany', 'create', 'createMany', 'update', 'updateMany', 'upsert',
  'delete', 'deleteMany', 'count', 'aggregate', 'groupBy', '$queryRaw', '$executeRaw', '$transaction',
  'includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf', 'test', 'has', 'localeCompare', 'isArray', 'Boolean', 'Number',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'some', 'every', 'findIndex',
]);
/**
 * A function that wraps a parser: its result is clean only because its body returns a parser's output. Calls of it are clean, and its
 * own body is read with the parameters as client values: a `return` of anything client-derived is a hit (`wrapper`), so a mutant that
 * strips by hand inside the wrapper turns the guard red.
 */
const PARSER_WRAPPERS: ReadonlyArray<{ file: RegExp; name: string }> = [
  { file: /(^|\/)auth\/auth\/user-app-resolution\.ts$/, name: 'appUrnFromInput' },
];
/**
 * The ONLY entries the guard has (Riana's ruling on #9775, F2): a local that is a NEW URN or a prefix the server composes from a stored
 * root and a client's slug or location. Each is a lookup of a name the caller proposes (is it taken?), or a prefix under a stored memory,
 * not a read of a client's URN. Named by file and variable, one reason each; never a resolver, never a door.
 */
const COMPOSED: ReadonlyArray<{ file: RegExp; names: ReadonlySet<string>; reason: string }> = [
  {
    file: /(^|\/)core\/api\/graphql\/schema\/resolvers\.mutation\.memory\.ts$/,
    names: new Set(['suppliedUrn', 'newUrn']),
    reason: '`<stored org or user root>:<slug>`, the name a create or rename proposes; looked up only to refuse a taken name',
  },
  {
    file: /(^|\/)specs\/api\/graphql\/schema\/resolvers\.specCorpus\.ts$/,
    names: new Set(['aliasPrefix']),
    reason: 'a node-URN prefix under a STORED memory URN (or one of its aliases), from the client\'s parent loc; a LIKE over `urn_aliases` of one entity type',
  },
];
/** The `where` keys that hold a URN. */
const URN_KEYS = new Set(['urn', 'legacyUrn']);
/** Array methods whose result holds the receiver's elements as they are. */
const ARRAY_KEEPS = new Set(['filter', 'slice', 'concat', 'flat', 'reverse', 'sort', 'toSorted', 'toReversed', 'at', 'find', 'findLast']);
/** The Prisma delegate calls whose first argument has a `where`. */
const PRISMA_WHERE_OPS = new Set([
  'findFirst', 'findFirstOrThrow', 'findUnique', 'findUniqueOrThrow', 'findMany', 'update', 'updateMany', 'updateManyAndReturn', 'upsert', 'delete',
  'deleteMany', 'count', 'aggregate', 'groupBy',
]);
/** The argument keys under which a relation's own arguments (with its own `where`) nest. */
const NESTED_ARGS = new Set(['include', 'select']);
/** `e`'s outermost wrapper of parens, `as`, `satisfies` and `!`: the node that stands in its parent for it. */
const wrappedUp = (e: ts.Node): ts.Node => {
  let x = e;
  while (x.parent && (ts.isParenthesizedExpression(x.parent) || ts.isAsExpression(x.parent) || ts.isSatisfiesExpression(x.parent) || ts.isNonNullExpression(x.parent))) x = x.parent;
  return x;
};
/** Methods that put their arguments into the receiver: a local array or `Set` they are called on holds the client value from then on. */
const COLLECTORS = new Set(['push', 'unshift', 'add']);
/** Array methods that call back with the receiver's element (the callback's first parameter is the element). */
const ARRAY_CALLBACKS = new Set(['map', 'flatMap', 'forEach', 'filter', 'some', 'every', 'find', 'findLast', 'findIndex', 'reduce']);
/** The doors that take a client's ref from their caller: `<file suffix>` -> function names (`*` is every function). */
const DOOR_HELPERS: ReadonlyArray<{ file: RegExp; names: ReadonlySet<string> | '*'; params: RegExp }> = [
  { file: /(^|\/)auth\/auth\/user-app-resolution\.ts$/, names: new Set(['resolveAppIdentifier']), params: /^input$/ },
  // An entityRef resolver takes the client's ref as `ref` (or `input`); a composer of a stored URN names its own parameter.
  { file: /(^|\/)lib\/entityRef\/[^/]+\.ts$/, names: '*', params: /^(ref|input)$/ },
];

export type RawRead = { file: string; line: number; kind: 'where' | 'reader' | 'fail-closed' | 'wrapper'; text: string };

type FnLike = ts.FunctionLikeDeclaration;

const isFn = (n: ts.Node): n is FnLike =>
  ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n);

function calleeName(call: ts.CallExpression): string | undefined {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return undefined;
}

/**
 * #10042 F6: which parser `callee` is, by following its import. A named import (`parseUrnInput`, `parseUrnInput as p`) or a namespace
 * import (`U.parseUrnInput`) from the parser's own module is the parser; a local that declares the name (or shadows the import), and the
 * name imported from any other module, are not.
 */
function parserOf(callee: ts.Expression, file: string): string | undefined {
  const sf = callee.getSourceFile();
  const imports = importsOf(sf, file);
  if (ts.isIdentifier(callee)) {
    if (declOf(callee) !== undefined) return undefined; // a local of that name, a parameter or a shadowing const
    const imported = imports.named.get(callee.text);
    return imported && PARSERS.get(imported.name) === imported.from ? imported.name : undefined;
  }
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && declOf(callee.expression) === undefined) {
    const from = imports.namespaces.get(callee.expression.text);
    const name = callee.name.text;
    return from !== undefined && PARSERS.get(name) === from ? name : undefined;
  }
  return undefined;
}
const importCache = new WeakMap<ts.SourceFile, { named: Map<string, { name: string; from: string }>; namespaces: Map<string, string> }>();
function importsOf(sf: ts.SourceFile, file: string) {
  let out = importCache.get(sf);
  if (out) return out;
  out = { named: new Map(), namespaces: new Map() };
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !st.importClause || st.importClause.isTypeOnly) continue;
    const from = importedModule(file, st.moduleSpecifier.text);
    const bindings = st.importClause.namedBindings;
    if (from === undefined || !bindings) continue;
    if (ts.isNamespaceImport(bindings)) out.namespaces.set(bindings.name.text, from);
    else for (const el of bindings.elements) if (!el.isTypeOnly) out.named.set(el.name.text, { name: (el.propertyName ?? el.name).text, from });
  }
  importCache.set(sf, out);
  return out;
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
    fromStatements(scope.statements);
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
    else if (ts.isCallExpression(parent) && parent.arguments.includes(fn as ts.Expression) && !ARRAY_CALLBACKS.has(calleeName(parent) ?? '')
      && (ts.isObjectBindingPattern(fn.parameters[1]!.name)
        || /^(args|input|params)$/.test(ts.isIdentifier(fn.parameters[1]!.name) ? fn.parameters[1]!.name.text : ''))) add(1);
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
  if (name !== undefined && PARSER_WRAPPERS.some((w) => w.name === name && w.file.test(file))) fn.parameters.forEach((_, i) => add(i));
  for (const door of DOOR_HELPERS) {
    if (door.file.test(file) && (door.names === '*' ? name !== undefined : name !== undefined && door.names.has(name))) {
      fn.parameters.forEach((_, i) => add(i, door.params));
    }
  }
  return out;
}

/** Each raw read of a client value in `source`, as `file:line`. */
export function rawClientUrnReads(file: string, source: string): RawRead[] {
  // A file the rules can fire in names a URN, a `where` (the fail-closed rule reads `where: args.where` with no URN text) or a tool.
  if (!/(urn|Urn|where|\.tool\(|registerTool)/.test(source)) return [];
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const hits: RawRead[] = [];
  const at = (node: ts.Node, kind: RawRead['kind'], text: string) =>
    hits.push({ file, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, kind, text: text.slice(0, 100) });

  const analyseFn = (fn: FnLike): void => {
    const tainted = clientParams(fn, file);
    const body = fn.body;
    if (!body || tainted.size === 0) return;

    // The fail-closed channels (a spread, an `AND`, an unreadable `where`) ask whether a value is the client's OWN object (`args.where`,
    // `...args`, a name destructured from it), not whether a helper's result or a local built from one took a client value in: those
    // build filters from fixed keys (`...ownerWhere(owner)`, `AND: [where, boundary]`).
    const sources = new Set(tainted);
    const seenAlias = new Set<ts.Node>();
    const isOwnTainted = (e: ts.Node | undefined): boolean => {
      let x = e;
      while (x && (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isNonNullExpression(x) || ts.isSatisfiesExpression(x) || ts.isAwaitExpression(x))) x = x.expression;
      if (!x) return false;
      if (ts.isIdentifier(x)) {
        const d = declOf(x);
        if (d === undefined) return false;
        if (sources.has(d)) return true;
        const vd = d.parent;
        if (ts.isVariableDeclaration(vd) && vd.name === d && vd.initializer && !seenAlias.has(vd)) { seenAlias.add(vd); const r = isOwnTainted(vd.initializer); seenAlias.delete(vd); return r; }
        // #10042 N5: the enclosing declaration of a destructured name goes through `seenAlias` too (`const { a } = b; const { b } = a;`).
        if (ts.isBindingElement(vd)) {
          let p: ts.Node | undefined = vd;
          while (p && !ts.isVariableDeclaration(p)) p = p.parent;
          if (p && ts.isVariableDeclaration(p) && p.initializer && !seenAlias.has(p)) { seenAlias.add(p); const r = isOwnTainted(p.initializer); seenAlias.delete(p); return r; }
        }
        return false;
      }
      if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) return isOwnTainted(x.expression);
      if (ts.isArrayLiteralExpression(x)) return x.elements.some(isOwnTainted);
      if (ts.isSpreadElement(x)) return isOwnTainted(x.expression);
      return false;
    };
    const isTainted = (e: ts.Node | undefined): boolean => {
      if (!e) return false;
      if (ts.isIdentifier(e)) {
        const d = declOf(e);
        if (d && COMPOSED.some((c) => c.file.test(file) && c.names.has(d.text))) return false;
        return d !== undefined && tainted.has(d);
      }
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
      // `new String(args.urn)`, `new Set(args.urns)`: a constructor keeps the text it is given, as a call does.
      if (ts.isNewExpression(e)) return (e.arguments ?? []).some(isTainted);
      if (ts.isCallExpression(e)) {
        const name = calleeName(e);
        if (parserOf(e.expression, file)) return false;
        // The receiver is judged once: a long method chain would otherwise be judged twice per link.
        const recv = ts.isPropertyAccessExpression(e.expression) ? e.expression.expression : undefined;
        const recvTainted = recv ? isTainted(recv) : false;
        if (ts.isPropertyAccessExpression(e.expression) && name) {
          if (ARRAY_KEEPS.has(name) && recvTainted) return true;
          if ((name === 'map' || name === 'flatMap') && recvTainted) {
            const cb = e.arguments[0];
            if (cb && ts.isIdentifier(cb) && parserOf(cb, file)) return false;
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
        // Any other call: tainted when a client value goes in (argument or receiver), unless the callee is a parser, a wrapper of one, or
        // answers with a stored value or a plain fact.
        if (name && (CLEAN_RESULT.has(name) || PARSER_WRAPPERS.some((w) => w.name === name))) return false;
        return e.arguments.some(isTainted) || recvTainted;
      }
      return false;
    };
    /** The expressions a function body returns (not those of a function nested in it). */
    const returnedOf = (block: ts.Block): ts.Expression[] => {
      const out: ts.Expression[] = [];
      const v = (n: ts.Node): void => {
        if (isFn(n) && n !== block.parent) return;
        if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
        ts.forEachChild(n, v);
      };
      v(block);
      return out;
    };
    const returnsTainted = (block: ts.Block): boolean => returnedOf(block).some(isTainted);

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
        // A client value pushed or added into a local array or `Set`: `const us = []; us.push(args.urn); ... { in: us }`.
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && COLLECTORS.has(n.expression.name.text)
          && ts.isIdentifier(n.expression.expression) && n.arguments.some(isTainted)) {
          const d = declOf(n.expression.expression);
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

    // `const w = {}; w.urn = args.urn; ... where: w`: the declarations of locals that get a URN key from a client value afterwards.
    const urnAssigned = new Set<ts.Identifier>();
    const findAssigned = (n: ts.Node): void => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && isTainted(n.right)) {
        const l = n.left;
        const key = ts.isPropertyAccessExpression(l) ? l.name.text : ts.isElementAccessExpression(l) && ts.isStringLiteralLike(l.argumentExpression) ? l.argumentExpression.text : undefined;
        const root = ts.isPropertyAccessExpression(l) || ts.isElementAccessExpression(l) ? l.expression : undefined;
        if (key && URN_KEYS.has(key) && root && ts.isIdentifier(root)) { const d = declOf(root); if (d) urnAssigned.add(d); }
      }
      ts.forEachChild(n, findAssigned);
    };
    findAssigned(body);

    // A parser wrapper's own body: a `return` of a client-derived value means the wrapper no longer parses.
    const fname = ts.isFunctionDeclaration(fn) && fn.name ? fn.name.text : undefined;
    if (fname && PARSER_WRAPPERS.some((w) => w.name === fname && w.file.test(file))) {
      const scan = (n: ts.Node): void => {
        if (isFn(n) && n !== fn) return;
        if (ts.isReturnStatement(n) && n.expression && isTainted(n.expression)) at(n, 'wrapper', `${fname} returns a client-derived value without a parser: ${n.expression.getText()}`);
        ts.forEachChild(n, scan);
      };
      scan(body);
    }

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
        // A `let` is read by its initializer only (a later reassignment is not followed: a named blind spot).
        if (decl && ts.isVariableDeclaration(decl) && decl.name === d && decl.initializer) return objectsOf(decl.initializer, depth + 1);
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
          else if (isOwnTainted(p.expression)) at(p, 'fail-closed', `where spreads a client value: ${p.getText()}; use plain urn/legacyUrn keys`);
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
          // `OR: args.urns.map((u) => ({ urn: u }))`: the filters are what the callback returns.
          if (ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && (x.expression.name.text === 'map' || x.expression.name.text === 'flatMap')) {
            const cb = x.arguments[0];
            if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) {
              if (ts.isBlock(cb.body)) returnedOf(cb.body).forEach((r) => nest(r, depth + 1));
              else nest(cb.body, depth + 1);
              return;
            }
          }
          if (ts.isArrayLiteralExpression(x)) { x.elements.forEach((el) => nest(el as ts.Expression, depth + 1)); return; }
          if (ts.isIdentifier(x)) {
            const d = declOf(x)?.parent;
            if (d && ts.isVariableDeclaration(d) && d.initializer && ts.isVariableDeclarationList(d.parent) && (d.parent.flags & ts.NodeFlags.Const) !== 0
              && ts.isArrayLiteralExpression(d.initializer)) { nest(d.initializer, depth + 1); return; }
          }
          const objs = objectsOf(x);
          if (objs) objs.forEach(checkWhere);
          else if (LOGICAL_KEYS.has(keyText ?? '') && isOwnTainted(x)) at(p, 'fail-closed', `where has a filter the guard cannot read, fed by a client value: ${p.getText()}; use plain urn/legacyUrn keys`);
        };
        nest(p.initializer);
      }
    };

    const sinks = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const name = calleeName(n);
        if (name && READERS.has(name) && n.arguments.some(isTainted)) at(n, 'reader', `${name}(${n.arguments.map((a) => a.getText()).join(', ')}) reads a client value raw`);
      }
      const whereOf = (value: ts.Expression, at_: ts.Node, strict: boolean): void => {
        // #10131 (#10111 seat F3): a name under a cast, `!`, `satisfies` or parens (`where: w as any`) is the name.
        let bare: ts.Expression = value;
        while (ts.isParenthesizedExpression(bare) || ts.isAsExpression(bare) || ts.isSatisfiesExpression(bare) || ts.isNonNullExpression(bare)) bare = bare.expression;
        if (ts.isIdentifier(bare)) {
          const d = declOf(bare);
          if (d && urnAssigned.has(d)) at(at_, 'where', `where ${bare.text} gets a urn key from a client value after it is built`);
        }
        const objs = objectsOf(value);
        if (objs) objs.forEach(checkWhere);
        else if ((isPropertyOf(value) || (strict && ts.isIdentifier(bare))) && isOwnTainted(value)) at(at_, 'fail-closed', `where is fed by a client value the guard cannot read: ${at_.getText()}; build it with plain urn/legacyUrn keys`);
      };
      // A `where` that is the client's own object by a const alias or a destructured name (`const w = args.where`, `const { where } = args`)
      // is refused where it is the filter of a Prisma delegate call (`db.x.findMany({ where })`): there it is a URN-keyed Prisma read. Elsewhere
      // (`firstUndeclaredField(schema, t, { match, where })`, a NodeWhere predicate) it is not, and stays clean.
      // #10042 N3: the object is the delegate's argument through a cast or `satisfies`, as a `const` passed as the argument, or as a
      // relation's arguments nested under `include`/`select` of one.
      const isDelegateArg = (obj: ts.ObjectLiteralExpression, depth = 0): boolean => {
        if (depth > 8) return false;
        const top = wrappedUp(obj);
        const p = top.parent;
        if (!p) return false;
        if (ts.isCallExpression(p)) return p.arguments[0] === top && PRISMA_WHERE_OPS.has(calleeName(p) ?? '');
        if (ts.isVariableDeclaration(p) && p.initializer === top && ts.isIdentifier(p.name) && ts.isVariableDeclarationList(p.parent)
          && (p.parent.flags & ts.NodeFlags.Const) !== 0) {
          const decl = p.name;
          let found = false;
          const v = (x: ts.Node): void => {
            if (found) return;
            if (ts.isCallExpression(x) && PRISMA_WHERE_OPS.has(calleeName(x) ?? '') && x.arguments[0]) {
              let a: ts.Expression = x.arguments[0];
              while (ts.isParenthesizedExpression(a) || ts.isAsExpression(a) || ts.isSatisfiesExpression(a) || ts.isNonNullExpression(a)) a = a.expression;
              if (ts.isIdentifier(a) && declOf(a) === decl) { found = true; return; }
            }
            ts.forEachChild(x, v);
          };
          v(body);
          return found;
        }
        // `{ include: { rel: <obj> } }`: `obj` is a relation's arguments when its holder is the value of an include/select key.
        if (ts.isPropertyAssignment(p) && p.initializer === top && ts.isObjectLiteralExpression(p.parent)) {
          const holder = wrappedUp(p.parent).parent;
          if (holder && ts.isPropertyAssignment(holder) && ts.isIdentifier(holder.name) && NESTED_ARGS.has(holder.name.text)
            && ts.isObjectLiteralExpression(holder.parent)) return isDelegateArg(holder.parent, depth + 1);
        }
        return false;
      };
      const prismaWhere = (): boolean => {
        const obj = n.parent;
        return !!obj && ts.isObjectLiteralExpression(obj) && isDelegateArg(obj);
      };
      if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && n.name.text === 'where') whereOf(n.initializer, n, prismaWhere());
      if (ts.isShorthandPropertyAssignment(n) && n.name.text === 'where') whereOf(n.name, n, prismaWhere());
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


/** How many client-fed parameters (sources) `source` has, for a floor on the real tree (a test pins that the guard sees sources). */
export function clientSourceCount(file: string, source: string): number {
  if (!/(urn|Urn|where|\.tool\(|registerTool)/.test(source)) return 0;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  let n = 0;
  const visit = (node: ts.Node): void => {
    if (isFn(node) && node.body) n += clientParams(node, file).size > 0 ? 1 : 0;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return n;
}
