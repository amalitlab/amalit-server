/**
 * hadron-server#8028 gate conditions 2 and 3: the suite stays runnable by the merge train's role (not a superuser, no
 * CREATEROLE, admitted by pg_hba only to its base test database and the databases named under it).
 * - Every database a test creates is named by `scratchDbName` (dbWorkers.ts), under the base. A file that runs
 *   `CREATE DATABASE` without it is refused here, unless it is one of the harness or tool files listed with its reason.
 * - Every skip on the role's capabilities is listed in ROLE_SKIPS (roleCapabilities.ts), one skip site per file.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { scratchDbName, baseDbName, isTestDatabaseName } from './dbWorkers.js';
import { ROLE_SKIPS, suiteRoleCapabilities } from './roleCapabilities.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** Files that create databases under names of their own, and why that is right for them. */
const OWN_NAMES: Record<string, string> = {
  'src/shared/test/dbWorkers.ts': 'the harness: worker clones and run templates, named under the base by workerDbName and runTemplateDbName',
  'src/shared/test/schemaTemplate.ts': 'the harness: per-schema templates, named under the base by schemaTemplateDbName',
  'src/shared/test/perWorkerDb.ts': 'the harness: a worker clone through createDatabaseFromTemplate, named by workerDbName',
  'src/shared/test/globalSetup.ts': 'the harness: provisions through dbWorkers.ts and schemaTemplate.ts',
  'src/shared/test/pruneLegacyTestDbs.ts': 'the harness: drops legacy clones, creates none',
  'src/shared/test/schemaTemplate8028.test.ts': 'reads the CREATE DATABASE text a fake admin connection is given; creates no database',
  'scripts/db/migration-replay.ts': 'a tool run by the Migration Replay workflow with its own admin URL (MIGRATION_REPLAY_ADMIN_URL), not by the suite',
  'scripts/db/children-parent-plan3315.ts': 'a hand-run script, not run by the suite',
  'scripts/ops/restore-with-rebase.ts': 'an operations tool; its test runs it on private clusters it starts itself',
  'scripts/ops/restoreFixture.ts': 'the private-cluster fixture of restore-with-rebase.test.ts',
  'scripts/ops/restore-with-rebase.test.ts': 'runs on private clusters it starts itself (scripts/ops/privateCluster.ts), never the test cluster',
  'scripts/ops/restore-with-rebase8419.test.ts': 'runs on a private cluster it starts itself (scripts/ops/privateCluster.ts), never the test cluster',
  'scripts/restore-db-from-remote.sh': 'a hand-run script that restores a dump into a local database of its own',
  'scripts/dev-from-prod-snapshot.sh': 'a hand-run script that builds a dev database from a snapshot',
  'scripts/db/serve-role-lane.sh': 'the serve-role-smoke CI lane, on the CI cluster with its own admin URL, not run by the suite',
  'scripts/ci/local-postgres.sh': "a CI step on a private repository's runner: creates the empty database a job's Postgres service would have (POSTGRES_DB), before the suite runs; not run by the suite",
};

/** Every source file the suite or the repository's scripts can run (BLIND F3 on #8218: .cjs/.cts/.js and shell too). */
const sources = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.(ts|mts|cts|js|mjs|cjs|sh)$/.test(f) && !f.includes('node_modules') && !f.startsWith('generated/'))
    .map((f) => join(dir, f));

const SELF = 'src/shared/test/scratchDatabases8028.test.ts';

/**
 * What a `CREATE DATABASE` may name, read from the syntax tree (#8238: a line-by-line text scan let a block comment, a
 * shadowing parameter, a reassignment, a split string, `createdb` and an alias through). In code (any case, split over
 * lines or over a `+`) each `CREATE DATABASE` must name `${V}`, `"${V}"` or `${quoteDbIdent(V)}`, V a `const` (or a `let`
 * nothing assigns) in scope at the site, declared before it, as `scratchDbName(...)`, or as a template literal that starts
 * with `${W}` or `${schemaTemplateDbName(_, W)}`, or as `schemaTemplateDbName(_, W)`, W such a name in turn. A harness
 * create `createDatabaseFromTemplate(<any>, name, template)`, under its own name or an alias of it, has the same rule for
 * its second argument. `createdb` (the command) is a create that names nothing here, so it is refused. Comments are not
 * code. A shell file (`kind: 'sh'`) has no syntax tree: any create in a line that is not a `#` comment is refused.
 * What this does not see: a create built from a variable's text or an array join. The pg_hba rule on the train cluster
 * is the runtime backstop for those: a database outside the base cannot be connected to.
 * Returns the offending sites as `line: text`.
 */
function unnamedCreates(text: string, kind: 'js' | 'sh' = 'js'): string[] {
  const lines = text.split('\n');
  if (kind === 'sh') {
    return lines.flatMap((l, i) => (!/^\s*#/.test(l) && (/create\s+database/i.test(l) || /\bcreatedb\b/.test(l)) ? [`${i + 1}: ${l.trim()}`] : []));
  }
  const sf = ts.createSourceFile('scan.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  // A file the parser cannot read in full is not scanned in full: refuse it rather than pass what a partial tree hides.
  const parseErrors = (sf as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics ?? [];
  if (parseErrors.length) return [`1: the file does not parse (${parseErrors.length} syntax errors), so the scan cannot read it`];
  const out: string[] = [];
  const report = (node: ts.Node) => {
    const at = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    out.push(`${at}: ${lines[at - 1].trim()}`);
  };
  const unwrap = (e: ts.Expression): ts.Expression =>
    ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)
      ? unwrap(e.expression) : e;

  // The binding a name means at a place: the innermost scope that declares it. Unresolved names are refused.
  const bindingIn = (scope: ts.Node, name: string): ts.Node | undefined => {
    const named = (n: ts.BindingName): boolean =>
      ts.isIdentifier(n) ? n.text === name : n.elements.some((e) => !ts.isOmittedExpression(e) && named(e.name));
    const inStatements = (statements: readonly ts.Statement[]): ts.Node | undefined => {
      for (const st of statements) {
        if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (named(d.name)) return d;
        if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name?.text === name) return st;
        if (ts.isImportDeclaration(st) && st.importClause) {
          const c = st.importClause;
          if (c.name?.text === name) return c;
          if (c.namedBindings && ts.isNamespaceImport(c.namedBindings) && c.namedBindings.name.text === name) return c.namedBindings;
          if (c.namedBindings && ts.isNamedImports(c.namedBindings)) for (const e of c.namedBindings.elements) if (e.name.text === name) return e;
        }
      }
      return undefined;
    };
    if (ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope)) return inStatements(scope.statements);
    if (ts.isCaseBlock(scope)) return inStatements(scope.clauses.flatMap((c) => [...c.statements]));
    if (ts.isFunctionLike(scope) && 'parameters' in scope) return scope.parameters.find((p) => named(p.name));
    if (ts.isCatchClause(scope) && scope.variableDeclaration && named(scope.variableDeclaration.name)) return scope.variableDeclaration;
    if ((ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope)) && scope.initializer && ts.isVariableDeclarationList(scope.initializer)) {
      return scope.initializer.declarations.find((d) => named(d.name));
    }
    return undefined;
  };
  const declarationOf = (use: ts.Node, name: string): ts.Node | undefined => {
    for (let n: ts.Node | undefined = use.parent; n; n = n.parent) {
      const found = bindingIn(n, name);
      if (found) return found;
    }
    return undefined;
  };

  // Every binding some assignment (`=`, `+=`, `++`, a destructuring target, a for-in/of variable) writes to.
  const assigned = new Set<ts.Node>();
  const writeTargets = (e: ts.Node) => {
    const t = ts.isExpression(e) ? unwrap(e) : e;
    if (ts.isIdentifier(t)) { const d = declarationOf(t, t.text); if (d) assigned.add(d); }
    else if (ts.isArrayLiteralExpression(t)) t.elements.forEach(writeTargets);
    else if (ts.isObjectLiteralExpression(t)) for (const p of t.properties) {
      if (ts.isShorthandPropertyAssignment(p)) writeTargets(p.name);
      else if (ts.isPropertyAssignment(p)) writeTargets(p.initializer);
      else if (ts.isSpreadAssignment(p)) writeTargets(p.expression);
    }
    else if (ts.isSpreadElement(t)) writeTargets(t.expression);
  };
  const collectWrites = (n: ts.Node) => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) writeTargets(n.left);
    else if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)) writeTargets(n.operand);
    else if ((ts.isForInStatement(n) || ts.isForOfStatement(n)) && !ts.isVariableDeclarationList(n.initializer)) writeTargets(n.initializer);
    ts.forEachChild(n, collectWrites);
  };
  collectWrites(sf);

  const calleeName = (call: ts.CallExpression): string | undefined => {
    const c = unwrap(call.expression);
    return ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) ? c.name.text : undefined;
  };
  /** `scratchDbName(...)`-derived: a name the helper gave, or one built on such a name. */
  const isScratch = (id: ts.Identifier, seen = new Set<ts.Node>()): boolean => {
    const d = declarationOf(id, id.text);
    if (!d || !ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || !d.initializer || seen.has(d)) return false;
    seen.add(d);
    if (d.getEnd() > id.getStart(sf) || assigned.has(d)) return false;
    const init = unwrap(d.initializer);
    const under = (e: ts.Expression): boolean => {
      const x = unwrap(e);
      if (ts.isIdentifier(x)) return isScratch(x, seen);
      return ts.isCallExpression(x) && calleeName(x) === 'schemaTemplateDbName' && x.arguments.length === 2 && ts.isIdentifier(unwrap(x.arguments[1])) && isScratch(unwrap(x.arguments[1]) as ts.Identifier, seen);
    };
    if (ts.isCallExpression(init)) return calleeName(init) === 'scratchDbName' || under(init);
    if (ts.isTemplateExpression(init)) return init.head.text === '' && under(init.templateSpans[0].expression);
    return false;
  };
  const scratchName = (e: ts.Expression): boolean => {
    const x = unwrap(e);
    return ts.isIdentifier(x) && isScratch(x);
  };

  // The harness create and its aliases: `import { createDatabaseFromTemplate as mk }`, `const mk = createDatabaseFromTemplate`.
  const HARNESS = 'createDatabaseFromTemplate';
  const harnessNames = new Set([HARNESS]);
  const findAliases = (n: ts.Node) => {
    if (ts.isImportSpecifier(n) && (n.propertyName ?? n.name).text === HARNESS) harnessNames.add(n.name.text);
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const i = unwrap(n.initializer);
      if ((ts.isIdentifier(i) && harnessNames.has(i.text)) || (ts.isPropertyAccessExpression(i) && i.name.text === HARNESS)) harnessNames.add(n.name.text);
    }
    ts.forEachChild(n, findAliases);
  };
  // To a fixed point: an alias of an alias, in any order of declaration, is followed too (#8238 BLIND, 069bc97b).
  for (let size = -1; size !== harnessNames.size; ) { size = harnessNames.size; findAliases(sf); }

  // The text of a string, a template, or a `+` of them, with each non-string piece as a placeholder, so `'CREATE ' + 'DATABASE x'` reads as one.
  type Part = string | ts.Expression;
  const partsOf = (n: ts.Node): Part[] | undefined => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return [n.text];
    if (ts.isTemplateExpression(n)) return [n.head.text, ...n.templateSpans.flatMap((sp): Part[] => [sp.expression, sp.literal.text])];
    if (ts.isParenthesizedExpression(n)) return partsOf(n.expression);
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const l = partsOf(n.left), r = partsOf(n.right);
      if (l && r) return [...l, ...r];
      if (l) return [...l, n.right];
      if (r) return [n.left, ...r];
    }
    return undefined;
  };
  const checkCreates = (parts: Part[], at: ts.Node) => {
    const exprs: ts.Expression[] = [];
    const joined = parts.map((p) => (typeof p === 'string' ? p : `\u0000${exprs.push(p) - 1}\u0000`)).join('');
    if (/\bcreatedb\b/.test(joined)) report(at);
    for (const m of joined.matchAll(/create\s+database\s+(\S*)/gi)) {
      const t = m[1].match(/^"?\u0000(\d+)\u0000/);
      let e = t && unwrap(exprs[Number(t[1])]);
      if (e && ts.isCallExpression(e) && calleeName(e) === 'quoteDbIdent' && e.arguments.length === 1) e = unwrap(e.arguments[0]);
      if (!e || !ts.isIdentifier(e) || !isScratch(e)) report(at);
    }
  };

  const consumed = new Set<ts.Node>();
  const consume = (n: ts.Node) => {
    if (ts.isParenthesizedExpression(n)) { consumed.add(n.expression); consume(n.expression); }
    else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) { consumed.add(n.left); consumed.add(n.right); consume(n.left); consume(n.right); }
  };
  const visit = (n: ts.Node) => {
    if (!consumed.has(n)) {
      const parts = partsOf(n);
      if (parts) { checkCreates(parts, n); consume(n); }
    }
    if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression);
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
      if (name && harnessNames.has(name)) {
        const arg = n.arguments[1];
        if (!arg || ts.isSpreadElement(arg) || !scratchName(arg)) report(n);
      }
    } else if (ts.isIdentifier(n) && harnessNames.has(n.text)) {
      // A reference that is not a call (passed on, stored, defaulted, a shorthand property): the name it creates under cannot
      // be followed. Not references: a declaration's own name, an import or export specifier, a key or method of that name,
      // the alias's initializer (the alias is followed), and a callee, plain or as a member of another object.
      const p = n.parent;
      const isCallee = (ts.isCallExpression(p) && p.expression === n)
        || (ts.isPropertyAccessExpression(p) && p.name === n && ts.isCallExpression(p.parent) && p.parent.expression === p);
      const isName = ((ts.isFunctionDeclaration(p) || ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isMethodDeclaration(p)
        || ts.isPropertyDeclaration(p) || ts.isMethodSignature(p) || ts.isPropertySignature(p) || ts.isPropertyAssignment(p)) && p.name === n)
        || ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || (ts.isVariableDeclaration(p) && p.initializer === n);
      if (!isCallee && !isName) report(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...new Set(out)];
}

/**
 * The skip sites on the role's capabilities in one file (BLIND F4 on #8218), read from the syntax tree (#8238):
 * `<it|test|describe|suite>[.x].skipIf(!caps.X)` or `.runIf(caps.X)`, and `if (!caps.X) ctx.skip()`. The one other use of
 * `caps` that is allowed is `if (!caps.X) return;` as the whole guard of a `beforeAll`/`afterAll`/`beforeEach`/`afterEach`
 * hook: in a test body it is a skip that reports a pass. Everything else, an alias or a destructuring among them, is
 * returned as `other`.
 */
function skipSites(text: string): { sites: string[]; other: string[] } {
  const sf = ts.createSourceFile('skips.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const sites: string[] = [], other: string[] = [];
  const HOOKS = new Set(['beforeAll', 'afterAll', 'beforeEach', 'afterEach']);
  const SUITES = new Set(['it', 'test', 'describe', 'suite']);
  const rootName = (e: ts.Expression): string | undefined => (ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? rootName(e.expression) : undefined);
  const capKey = (e: ts.Node): string | undefined => (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'caps' ? e.name.text : undefined);
  const notCaps = (e: ts.Expression): string | undefined => (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken ? capKey(e.operand) : undefined);
  /** `!caps.X`, as the whole condition or as one conjunct of an `&&` chain (`if (name.includes(...) && !caps.X) ctx.skip()`). */
  const notCapsConjunct = (e: ts.Expression): ts.PrefixUnaryExpression | undefined => {
    const x = ts.isParenthesizedExpression(e) ? notCapsConjunct(e.expression) : undefined;
    if (x) return x;
    if (ts.isPrefixUnaryExpression(e) && notCaps(e)) return e;
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return notCapsConjunct(e.left) ?? notCapsConjunct(e.right);
    return undefined;
  };
  const stripParens = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) ? stripParens(e.expression) : e);
  const isReturn = (st: ts.Statement): boolean =>
    (ts.isReturnStatement(st) && !st.expression) || (ts.isBlock(st) && st.statements.length === 1 && isReturn(st.statements[0]));
  const isCtxSkip = (st: ts.Statement): boolean => {
    const x = ts.isBlock(st) && st.statements.length === 1 ? st.statements[0] : st;
    return ts.isExpressionStatement(x) && ts.isCallExpression(x.expression) && x.expression.expression.getText(sf) === 'ctx.skip' && x.expression.arguments.length === 0;
  };
  const inHookGuard = (ifs: ts.IfStatement): boolean => {
    const body = ifs.parent;
    if (!ts.isBlock(body) || body.statements[0] !== ifs) return false;
    const fn = body.parent;
    return (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && ts.isCallExpression(fn.parent) && ts.isIdentifier(fn.parent.expression) && HOOKS.has(fn.parent.expression.text) && fn.parent.arguments.includes(fn);
  };
  const handled = new Set<ts.Node>();
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ['skipIf', 'runIf'].includes(n.expression.name.text)
      && SUITES.has(rootName(n.expression.expression) ?? '') && n.arguments.length === 1) {
      const arg = stripParens(n.arguments[0]);
      const key = n.expression.name.text === 'skipIf' ? notCaps(arg) : capKey(arg);
      if (key) { sites.push(`caps.${key}`); handled.add(ts.isPrefixUnaryExpression(arg) ? arg.operand : arg); }
    } else if (ts.isIfStatement(n) && !n.elseStatement) {
      const neg = notCapsConjunct(n.expression);
      const key = neg && notCaps(neg);
      if (neg && key && isCtxSkip(n.thenStatement)) { sites.push(`caps.${key}`); handled.add(neg.operand); }
      else if (neg && key && stripParens(n.expression) === neg && isReturn(n.thenStatement) && inHookGuard(n)) handled.add(neg.operand);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const rest = (n: ts.Node) => {
    if (ts.isIdentifier(n) && n.text === 'caps') {
      const p = n.parent;
      const declaresIt = ts.isVariableDeclaration(p) && p.name === n;
      const handledAccess = ts.isPropertyAccessExpression(p) && p.expression === n && handled.has(p);
      if (!declaresIt && !handledAccess && !(ts.isPropertyAccessExpression(p) && p.name === n)) {
        const at = n.getStart(sf);
        other.push(text.slice(Math.max(0, at - 30), at + 30).replace(/\s+/g, ' '));
      }
    }
    ts.forEachChild(n, rest);
  };
  rest(sf);
  return { sites, other };
}

/** Whether a source spells its own test-database name pattern (#8028 8.F2: the one place is `isTestDatabaseName`). */
function spellsOwnTestDbPattern(text: string): boolean {
  // An anchored pattern in any spelling (a regex literal, a RegExp string, a wildcard or a group in it), or a prefix test.
  return /\^hadron_[\w\\*+?()|:[\]{}-]*test/.test(text) || /startsWith\(\s*['"`]hadron_(?:train_)?test/.test(text);
}

describe('#8028: the inventory checks catch what BLIND F3 and F4 named (AT0.17444.1.2)', () => {
  const ok = "const n = scratchDbName('a');\nawait c.query(`CREATE DATABASE ${quoteDbIdent(n)}`);\n";
  it.each([
    ['lower case', "const n = scratchDbName('a');\nawait c.query(`create database ${quoteDbIdent(n)}`);\nawait c.query(`create database hand_named`);"],
    ['split over lines', "await c.query(`CREATE\n  DATABASE hand_named`);"],
    ['a second, hand-named site', ok + "await c.query(`CREATE DATABASE \"hand_named\"`);"],
    ['a name that is not from the helper', "const n = 'hand_named';\nawait c.query(`CREATE DATABASE \"${n}\"`);"],
    ['a name derived from a hand name', "const n = 'x';\nconst m = `${n}_y`;\nawait c.query(`CREATE DATABASE \"${m}\"`);"],
    ['a name declared after the site', "await c.query(`CREATE DATABASE \"${n}\"`);\nconst n = scratchDbName('a');"],
    ['a hand name through the harness create', "const name = `em6720_${generateId()}`;\nawait createDatabaseFromTemplate(admin, name, template);"],
    ['an expression through the harness create', "await createDatabaseFromTemplate(admin!, `x_${id}`, template);"],
    // #8238 item 1: a block comment that ends before the code on the same line is not a comment line.
    ['code after a block comment', "/* c */ await q(\"create database hand\");"],
    ['a harness create after a block comment', "/* c */ await createDatabaseFromTemplate(admin, 'hand', template);"],
    // item 2: the name is bound by scope, once.
    ['a parameter that shadows a helper name', "const n = scratchDbName('a');\nasync function f(n) { await q(`CREATE DATABASE ${quoteDbIdent(n)}`); }"],
    ['a reassigned helper name', "let n = scratchDbName('a');\nn = 'hand';\nawait q(`CREATE DATABASE ${quoteDbIdent(n)}`);"],
    ['a helper name reassigned after the site', "let n = scratchDbName('a');\nawait q(`CREATE DATABASE ${quoteDbIdent(n)}`);\nn = 'hand';"],
    ['a name declared in another block', "{ const n = scratchDbName('a'); }\nawait q(`CREATE DATABASE ${quoteDbIdent(n)}`);"],
    // item 3: creates that do not spell CREATE DATABASE in one piece.
    ['createdb through execFileSync', "execFileSync('createdb', [name]);"],
    ['a split string', "await q('CREATE ' + 'DATABASE hand_named');"],
    ['a split template', "await q(`CREATE ` + `DATABASE ${hand}`);"],
    ['a name joined with +', "const n = 'hand';\nawait q('CREATE DATABASE ' + n);"],
    // item 7 F1: the first argument of the harness create is any expression.
    ['a call as the first argument', "const n = 'hand';\nawait createDatabaseFromTemplate(pool.admin(), n, template);"],
    ['a cast as the first argument', "await createDatabaseFromTemplate(admin as Client, `x_${id}`, template);"],
    // item 7 F2: a function line is not a skipped line.
    ['a one-line function body', "function make() { return createDatabaseFromTemplate(admin, 'hand', template); }"],
    // item 7 F3: an alias, and a parameter that shadows a helper name.
    ['an import alias', "import { createDatabaseFromTemplate as mk } from './dbWorkers.js';\nawait mk(admin, 'hand', template);"],
    ['a const alias', "const mk = createDatabaseFromTemplate;\nawait mk(admin, 'hand', template);"],
    // #8238 BLIND F1: a reference that is stored or passed on is refused, not only a call that names badly.
    ['a property that stores it', "const h = { f: createDatabaseFromTemplate };\nawait h.f(admin, 'hand', template);"],
    ['a shorthand property', "const h = { createDatabaseFromTemplate };"],
    ['a default parameter', "async function make(create = createDatabaseFromTemplate) { await create(admin, 'hand', template); }"],
    ['a member passed on', "run(dbWorkers.createDatabaseFromTemplate);"],
    ['a callback', "names.map(createDatabaseFromTemplate);"],
    ['a parameter that shadows a helper name in a harness create', "const name = scratchDbName('a');\nasync function make(name) { await createDatabaseFromTemplate(admin, name, template); }"],
  ])('refuses %s', (_what, text) => {
    expect(unnamedCreates(text)).not.toEqual([]);
  });

  // No pre-filter stands between a file and the scan (#8238 BLIND, LOCAL), so a create split any way the parser folds is seen.
  it.each([
    ['indented deep', `await c.query('CREATE ' +\n${' '.repeat(80)}'DATABASE x');`],
    ['a comment between the words', "await c.query('CREATE ' /* x */ + 'DATABASE ' + n);"],
    ['parentheses between the words', "await c.query(('CREATE ') + ('DATABASE ') + n);"],
    ['a split in the middle of a word', "await c.query('CRE' + 'ATE DATABASE ' + n);"],
    ['an escape in a word', "await c.query('CRE\\x41TE DATABASE ' + n);"],
  ])('refuses a create with %s', (_what, text) => {
    expect(unnamedCreates(text)).not.toEqual([]);
  });

  // Alias of an alias, either order of declaration (#8238 BLIND F2, 069bc97b).
  it.each([
    ['a const alias of a const alias', "const mk = createDatabaseFromTemplate;\nconst mk2 = mk;\nawait mk2(admin, 'hand', t);"],
    ['an import alias, then a const alias', "import { createDatabaseFromTemplate as a } from './dbWorkers.js';\nconst b = a;\nawait b(admin, 'hand', t);"],
    ['the aliases declared in reverse order', "const mk2 = mk;\nconst mk = createDatabaseFromTemplate;\nawait mk2(admin, 'hand', t);"],
  ])('refuses %s', (_what, text) => {
    expect(unnamedCreates(text)).not.toEqual([]);
  });

  it('refuses a file that does not parse, rather than reading half of it', () => {
    expect(unnamedCreates("const a = ;\nawait q(`CREATE DATABASE ${n}`")).toEqual([expect.stringMatching(/does not parse/)]);
  });

  it('a shell file: any create or createdb outside a comment line is refused', () => {
    expect(unnamedCreates('createdb hand_named', 'sh')).toEqual(['1: createdb hand_named']);
    expect(unnamedCreates('psql -c "CREATE DATABASE hand"', 'sh')).not.toEqual([]);
    expect(unnamedCreates('# createdb is a comment in a shell file\necho ok', 'sh')).toEqual([]);
  });

  it('admits what is not a create: comments, the definition of the harness create, shared names and inner uses', () => {
    for (const text of [
      '/* CREATE DATABASE hand */ const x = 1;',
      '/*\n * createdb hand\n */\nconst x = 1;',
      "export async function createDatabaseFromTemplate(admin: Client, name: string, template: string) { await admin.query('x'); }",
      "const a = scratchDbName('a');\nit('1', async () => { const n = scratchDbName('b'); await q(`CREATE DATABASE ${n}`); });\nit('2', async () => { const n = scratchDbName('c'); await q(`CREATE DATABASE ${n}`); });",
      "const n = scratchDbName('a');\nfunction f() { return q(`CREATE DATABASE ${quoteDbIdent(n)}`); }",
      // A name joined to the statement with `+` is the same create as one in a template.
      "const n = scratchDbName('a');\nawait q('CREATE DATABASE ' + n);",
      "const n = scratchDbName('a');\nawait q(('CREATE ' + 'DATABASE ') + quoteDbIdent(n));",
      "import { createDatabaseFromTemplate as mk } from './dbWorkers.js';\nconst name = scratchDbName('a');\nawait mk(pool.admin(), name, template);",
      // A key or a method of that name is not a reference to the harness create.
      "const h = { createDatabaseFromTemplate: 1 };\ninterface H { createDatabaseFromTemplate(a: string): void }",
      "const name = scratchDbName('a');\nawait dbWorkers.createDatabaseFromTemplate(pool.admin(), name, template);",
    ]) expect(unnamedCreates(text), text).toEqual([]);
  });

  it('admits a helper name through the harness create', () => {
    expect(unnamedCreates("const name = scratchDbName('em6720');\nawait createDatabaseFromTemplate(admin!, name, template);")).toEqual([]);
  });

  it('admits a helper name, a name under one, a schema template under one, and comments', () => {
    expect(unnamedCreates(ok + "const b = `${n}_bad`;\nawait c.query(`CREATE DATABASE ${b}`);\nconst t = `${schemaTemplateDbName(fp, n)}_build`;\nawait c.query(`CREATE DATABASE ${quoteDbIdent(t)}`);\n// CREATE DATABASE anything\n/*\n * CREATE DATABASE anything\n */")).toEqual([]);
  });

  it.each([
    ['describe.skipIf', "it.skipIf(!caps.createRole)('a', f);\ndescribe.skipIf(!caps.createRole)('b', f);", 2],
    ['an alias', "const cr = caps.createRole;\nit.skipIf(!cr)('a', f);", 0],
    ['runIf and ctx.skip together', "it.runIf(caps.superuser)('a', f);\nbeforeEach((ctx) => { if (!caps.createRole) ctx.skip(); });", 2],
    // #8238 item 1: a block comment that ends before the code is not a comment line.
    ['a skip after a block comment', "/* c */ it.skipIf(!caps.createRole)('a', f);", 1],
  ])('counts every skip site and refuses other uses of caps: %s', (_what, text, n) => {
    const { sites, other } = skipSites(text);
    expect(sites).toHaveLength(n);
    if (n === 0) expect(other).not.toEqual([]);
  });

  // #8238 item 4: `if (!caps.X) return;` in a test body is a skip that reports a pass.
  it.each([
    ['a test body', "it('a', async () => {\n  if (!caps.createRole) return;\n  await f();\n});"],
    ['a test body, braced', "test('a', async () => { if (!caps.createRole) { return; } await f(); });"],
    ['a helper', "async function arrange() { if (!caps.createRole) return; }"],
    ['an alias after a block comment', "/* c */ const cr = caps.createRole;"],
    ['a destructuring', "const { createRole } = caps;"],
  ])('refuses a silent skip in %s', (_what, text) => {
    expect(skipSites(text).other).not.toEqual([]);
  });

  // The guard is the first statement: after other statements it is a skip that follows work, not a guard on the hook.
  it.each(['beforeAll', 'afterEach'])('refuses the guard in %s when another statement comes first', (hook) => {
    expect(skipSites(`${hook}(async () => { await f(); if (!caps.createRole) return; });`).other).not.toEqual([]);
  });

  it.each(['beforeAll', 'afterAll', 'beforeEach', 'afterEach'])('admits the guard in %s', (hook) => {
    expect(skipSites(`${hook}(async () => { if (!caps.createRole) return; await f(); });`)).toEqual({ sites: [], other: [] });
  });

  it('a whole-file skip is one site with guarded hooks', () => {
    expect(skipSites("const caps = await suiteRoleCapabilities();\nbeforeEach((ctx) => { if (!caps.createRole) ctx.skip(); });\nbeforeAll(async () => { if (!caps.createRole) return; });")).toEqual({ sites: ['caps.createRole'], other: [] });
  });
});

describe('#8238 item 8.F2: a source that spells its own test-database name pattern is found in any spelling', () => {
  it.each([
    ['a regex literal', "const r = /^hadron_(?:train_)?test/;"],
    ['a group without the non-capturing mark', "const r = /^hadron_(train_)?test/;"],
    ['a wildcard in the middle', "const r = /^hadron_\\w*test/;"],
    ['startsWith', "if (name.startsWith('hadron_test')) return true;"],
    ['startsWith of the train base', "name.startsWith(\"hadron_train_test\")"],
    ['a RegExp built from a string', "new RegExp('^hadron_test(?:_|$)').test(name)"],
    ['a template RegExp', "new RegExp(`^hadron_(?:train_)?test`)"],
  ])('finds %s', (_what, text) => {
    expect(spellsOwnTestDbPattern(text)).toBe(true);
  });

  it.each([
    ['a database URL', "const url = 'postgresql://holger@localhost:5432/hadron_test';"],
    ['a name with the base in it', "const base = 'hadron_train_test';"],
    ['the helper itself', "if (isTestDatabaseName(name)) return;"],
  ])('does not mistake %s for a pattern', (_what, text) => {
    expect(spellsOwnTestDbPattern(text)).toBe(false);
  });
});

describe('#8028: databases a test creates are named under the base', () => {
  it('names a scratch database under the base, outside the worker-clone and template shapes, within 63 bytes', () => {
    const name = scratchDbName('probe', 'hadron_train_test');
    expect(name).toMatch(/^hadron_train_test_xprobe_[0-9a-f]{8}$/);
    expect(scratchDbName('probe')).toMatch(new RegExp(`^${baseDbName()}_xprobe_`));
    // A schema template built on a scratch base (schemaTemplate.test.ts) still fits: <name>_s<16 hex>_build.
    expect(Buffer.byteLength(`${scratchDbName('t1922', 'hadron_train_test')}_s${'0'.repeat(16)}_build`)).toBeLessThanOrEqual(63);
    for (const bad of ['', 'Upper', 'a_b', 'x'.repeat(13)]) expect(() => scratchDbName(bad), bad).toThrow(/tag/);
  });

  it('every CREATE DATABASE outside the listed harness and tool files names a database scratchDbName gave', { timeout: 120_000 }, () => {
    const files = [...sources('src'), ...sources('scripts')].filter((f) => f !== SELF);
    // Every source is parsed (about 16 s for 5167 files, inside the test's own timeout against a loaded host): no text filter
    // stands in front of the scan, since one that reads the text can be split by a string trick the parser folds.
    const creating = files;
    expect(creating.filter((f) => /create\s+database/i.test(readFileSync(join(ROOT, f), 'utf8'))).length).toBeGreaterThan(15);
    const unnamed = creating.filter((f) => !(f in OWN_NAMES))
      .flatMap((f) => unnamedCreates(readFileSync(join(ROOT, f), 'utf8'), f.endsWith('.sh') ? 'sh' : 'js').map((site) => `${f}:${site}`));
    expect(unnamed).toEqual([]);
    // The exemptions stay true: each still exists and still creates (or drops) databases.
    expect(Object.keys(OWN_NAMES).filter((f) => !/(create|drop)\s+database|\bcreatedb\b|\bcreateDatabaseFromTemplate\b/i.test(readFileSync(join(ROOT, f), 'utf8')))).toEqual([]);
  });
});

describe('#8028: every skip on the role\'s capabilities is listed, one skip site per file', () => {
  const callers = [...sources('src'), ...sources('scripts')]
    .filter((f) => !['src/shared/test/roleCapabilities.ts', SELF].includes(f))
    .filter((f) => readFileSync(join(ROOT, f), 'utf8').includes('suiteRoleCapabilities('));

  // Gate condition 3: in hosted CI none of the listed skips fires, because its role may do everything they need. A CI
  // whose role loses superuser or CREATEROLE turns this red instead of skipping those tests quietly.
  it('in hosted CI the suite role is a superuser, so every listed test runs there', async () => {
    const caps = await suiteRoleCapabilities();
    if (process.env.GITHUB_ACTIONS === 'true') expect(caps).toEqual({ superuser: true, createRole: true });
    expect(ROLE_SKIPS).toHaveLength(16); // #8569 added the per-database horizon serve-role pin
  });

  // #8238 item 9: a file in the list skips under the train's role, so it must run unskipped somewhere. The lane is hosted
  // CI's test-shard job (every file of the suite, split in shards, as a superuser). A file the config leaves out, or one
  // that is not a test file, would skip under the train and run nowhere.
  const excludes = (() => {
    const config = readFileSync(join(ROOT, 'vitest.config.ts'), 'utf8');
    const list = /\bexclude:\s*\[([^\]]*)\]/.exec(config)?.[1] ?? '';
    return [...list.replace(/\/\/[^\n]*/g, '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
  })();
  const globToRegExp = (g: string) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/|\*\*|\*/g, (m) => (m === '**/' ? '(?:.*/)?' : m === '**' ? '.*' : '[^/]*'))}$`);
  const collectedByVitest = (file: string, globs: readonly string[]) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) && !globs.some((g) => globToRegExp(g).test(file));

  it('the config\'s exclude list is read, and the check sees an excluded or non-test file', () => {
    expect(excludes.length).toBeGreaterThan(4);
    expect(excludes).toContain('scripts/e2e/**');
    for (const bad of ['scripts/e2e/x.test.ts', 'a/b/node_modules/c.test.ts', 'src/x.dbops.test.ts', 'scripts/db/helper.ts', 'scripts/passkey-spike/a.test.ts']) {
      expect(collectedByVitest(bad, excludes), bad).toBe(false);
    }
    expect(collectedByVitest('scripts/db/serve-role-smoke.test.ts', excludes)).toBe(true);
  });

  it.each(ROLE_SKIPS.map((r) => r.file))('%s is collected by vitest, so hosted CI runs it', (file) => {
    expect(collectedByVitest(file, excludes)).toBe(true);
  });

  it('hosted CI\'s test-shard lane runs every file as a superuser, slow tests included', () => {
    const workflow = readFileSync(join(ROOT, '.github/workflows/test.yml'), 'utf8');
    const from = workflow.indexOf('\n  test-shard:');
    expect(from).toBeGreaterThan(0);
    const after = workflow.slice(from + 15);
    const shard = workflow.slice(from, from + 15 + (after.search(/\n {2}[a-z][a-z-]*:\n/) >= 0 ? after.search(/\n {2}[a-z][a-z-]*:\n/) : after.length));
    // The job runs the suite split in shards (`pnpm test --shard=i/N`), with the slow tests on, against a service cluster whose
    // only role is the image's default superuser, and runs on a queue entry as well as on a pull request.
    expect(shard).toMatch(/AMALIT_TEST_SLOW: '1'/);
    expect(shard).toMatch(/pnpm test --shard=/);
    expect(shard).toMatch(/DATABASE_URL: postgresql:\/\/postgres:postgres@localhost:5432\/hadron_test/);
    expect(shard).not.toMatch(/POSTGRES_USER:/);
    expect(workflow).toMatch(/\n {2}merge_group:/);
  });

  it('the files that ask are exactly the listed ones', () => {
    expect(callers.sort()).toEqual(ROLE_SKIPS.map((s) => s.file).sort());
  });

  it.each(ROLE_SKIPS.map((s) => [s.file, s.needs] as const))('%s has one skip site, on %s', (file, needs) => {
    const text = readFileSync(join(ROOT, file), 'utf8');
    const { sites, other } = skipSites(text);
    expect(other).toEqual([]);
    expect(sites).toEqual([`caps.${needs}`]);
    expect(text).toMatch(/#8028/);
  });
});

// Colette's QA FAIL at ffd9c5aa (AT0.17444.1.12): two guards that refuse to touch anything but a test database named
// only `hadron_test`, so they refused the train's `hadron_train_test_<fp>`. A guard asks the one helper instead.
describe('#8028: a guard knows the train\'s test databases as test databases', () => {
  it('both bases and the databases named under them are test databases; nothing else is', () => {
    for (const name of ['hadron_test', 'hadron_test_s0123456789abcdef', 'hadron_test_rabc_p1_2', 'hadron_train_test',
      'hadron_train_test_s0123456789abcdef', 'hadron_train_test_xprobe_0a1b2c3d']) expect(isTestDatabaseName(name), name).toBe(true);
    for (const name of ['hadron', 'hadron_dev', 'hadron_train', 'hadron_train_empty', 'hadron_testing', 'hadron_train_tests',
      'xhadron_test', 'postgres', '']) expect(isTestDatabaseName(name), name).toBe(false);
  });

  // #8238 item 8.F1: the tail after `<base>_` is a plain name too, so a guard that puts the name in a statement never
  // meets a quote, a space, a semicolon, a newline or an upper-case letter in it.
  it.each(['hadron_test_x"; DROP DATABASE y; --', 'hadron_test_a b', 'hadron_test_a;b', 'hadron_test_\nx', 'hadron_test_Upper',
    'hadron_train_test_a-b', 'hadron_test_a.b', "hadron_test_'x"])('a tail that is not a plain name is not a test database: %j', (name) => {
    expect(isTestDatabaseName(name)).toBe(false);
  });

  it('no source spells its own test-database name pattern', () => {
    const own = [...sources('src'), ...sources('scripts')]
      .filter((f) => !['src/shared/test/dbWorkers.ts', SELF].includes(f))
      .filter((f) => spellsOwnTestDbPattern(readFileSync(join(ROOT, f), 'utf8')));
    expect(own).toEqual([]);
  });
});
