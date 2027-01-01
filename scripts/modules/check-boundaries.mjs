#!/usr/bin/env node
// Module boundary check (#6153): the counts may only fall.
//
// `report-boundaries.mjs` prints how many imports break the module order and never fails. This script holds the same
// counts PER FILE against `scripts/modules/boundary-baseline.tsv` and fails when one rises. It also fails when one has
// FALLEN and the stored number was not lowered, so that every improvement becomes the new limit. A file with no row
// has the limit 0. Nothing has to be fixed for its own sake: an old tie stays allowed for as long as its file keeps it.
//
// Six kinds of count, each per file:
//   import       a source file: the files it imports from a folder its own folder may not import (`ALLOWED` in
//                `report-boundaries.mjs`; one per importing and imported file, type-only imports included). It is the
//                report's "break the allowed order" rule, and today the sum is the report's number; the two
//                can differ, because the report reads lines and this check parses.
//   test-import  a test file (`*.test.ts`, `*.test.mjs`): the source files it imports from a folder its own folder may
//                not import. `composition` (the assembled server) and test helpers (a `test`, `testdata`, `fixtures` or
//                `__fixtures__` directory) are free, and so are other test files.
//   test-mock    a test file: the source files of ANOTHER MODULE it replaces with `vi.mock` or `vi.doMock`. `shared` and
//                `composition` are not modules and are not counted.
//   table-read-up  a source file: the Prisma models it READS whose owner (`scripts/modules/table-owners.tsv`) is a
//                folder its own folder may not import, by the same `ALLOWED` table. A read of a table a module
//                below owns is free (#6866; decision D4 of #6153).
//   table-write  a source file: the Prisma models it WRITES whose owner is another folder, above or below (decision
//                D5: only the owner writes its table).
//   test-composition  a test file of `auth` or `core`: 1 when it imports a source file of `src/composition`, itself
//                or through a test helper, however many such files it reaches (#6867). Decision D9: one CI lane runs
//                `auth` and `core` alone, and the number of their tests that cannot run there may only fall. A test
//                of any other folder may import the composition: it has no count and no row, and its folder's number
//                is printed, here and in the report, and never fails (`TEST_COMPOSITION_HELD` in
//                `report-boundaries.mjs`). The rule is `compositionReachOf` there, which the report applies too: only
//                test helpers are followed (a `test`, `testdata`, `fixtures` or `__fixtures__` directory, the
//                composition's own included), a type-only import counts, and a file under such a directory of
//                `src/composition` is not the server. NOT seen: the composition reached through a module's own
//                source file (that file's tie is its `import` count) or through another test file, and the setup
//                file `vitest.config.ts` names for every test (`src/composition/test/registerHooks.ts`), which no
//                test file imports, and a test that starts the server in a child process: it imports nothing of
//                `src/composition`, has no row, and still cannot run in a lane that holds `auth` and `core` alone
//                (today `src/modules/auth/lib/ownerLimits/boot5009.test.ts`,
//                `src/modules/auth/test/integration/rateLimitProductionProxy1793.test.ts`,
//                `src/modules/core/lib/nodeContentLimitBoot5019.test.ts` and
//                `src/modules/core/test/migrations/embeddingWorkTokenInternal4.test.ts`). Whether to count that case
//                belongs to the lane's design (#6153 D9). Also not read: `vi.importActual('…')`, and a `.mjs` test
//                helper (a test helper must be a `.ts` file).
//
// Table access is a Prisma client call, `<anything>.<model>.<method>(`, read with the parser like an import: the
// methods are the report's `READ_METHODS` and `WRITE_METHODS`. Test files and test helpers are left out, as in the
// report. NOT seen: raw SQL (`$queryRaw`, `$executeRaw`, their `Unsafe` forms and `$queryRawTyped`; the output says how many source
// files call it), a client kept in a variable (`const nodes = db.node`), a model named by a string (`db['node']`), a
// related table reached inside one call (`include`, `select`, a nested write), and access through a helper another
// folder exports. Any receiver counts, so an object that is not the client but has a property named like a model
// and a method named like a client method is counted too. A tree with no `prisma/schema.prisma` has no table kinds.
// With a schema, a model with no row in the owners list, with an owner that is no folder, or listed twice, stops the check (exit
// 2): its access could not be judged.
//
// An import count is of imported FILES, not of import statements, and a table count is of distinct MODELS, not of
// calls; neither says which ones: a file that drops one tie and gains another keeps its count. That is a known limit
// of a count.
//
// Usage: node scripts/modules/check-boundaries.mjs [--lower | --rebuild] [--json] [--root <dir>] [--baseline <file>]
//   (none)     check: exit 0 when every count equals its stored number, 1 when one rose or fell
//   --lower    rewrite the rows whose count FELL (a row that reaches 0, or whose file is gone, is removed), then check.
//              It never raises a number and never adds a row, so it cannot hide a rise
//   --rebuild  write every row from the tree as it is. This ACCEPTS RISES: it is for the first baseline and for a reset
//              that reviewers have agreed to. A rise that is right is otherwise a hand edit of the row, seen in the diff
//   --json     print `{ ok, totals, rawSqlFileCount, testComposition: { held, reported }, rises, falls }` instead of text
// Exit codes: 0 = holds, 1 = a count rose or a stored number is stale, 2 = the tree or the baseline could not be read,
// or `src/` holds a file it does not read (see below).
//
// A file that MOVES takes its ties to a new path: move its row with it (a rise at the new path and a fall at the old
// one, with the same number, is that case).
//
// It needs the `typescript` package (`pnpm install`): files are read with the compiler's parser, not as text. Without
// it the script exits 2 and says so. The report beside it reads lines and needs no install.
//
// A source file it would not read adds a tie with no count, so its presence under `src/` FAILS the check, in every
// mode (nothing is written), naming each one (#6195): a `.ts` file outside every module folder, any file under a
// directory named `generated` (data files too: nothing belongs there but the Prisma output), a `.tsx`, `.mts` or
// `.cts` file, and a symlink. Skipped as build output: `src/generated/prisma` and `node_modules`. Elsewhere a data file
// is not source and is not refused. A path that is not a plain string (a template,
// a variable) names no file and is not counted.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED, FOLDERS, HELPER_DIR_RE, READ_METHODS, TEST_COMPOSITION_HELD, WRITE_METHODS, compositionReachOf, folderOf, isSourceTs, isTest, memoryOnlyClosureOf, modelsOf, resolveImport, walk } from './report-boundaries.mjs';

export const KINDS = ['import', 'test-import', 'test-mock', 'table-read-up', 'table-write', 'test-composition'];
/** The kinds of the totals line every tree has; the table kinds have a line of their own, on a tree with a schema. */
const IMPORT_KINDS = ['import', 'test-import', 'test-mock'];
const TABLE_KINDS = ['table-read-up', 'table-write'];
/** Folders that are not modules: replacing one of their files in a test is not replacing another module. */
const NOT_A_MODULE = new Set(['shared', 'composition']);
const HEADER = 'kind\tfile\tcount';

// ── Reading a file ───────────────────────────────────────────────────────────────────────────────────────────────────
// A file is read with the compiler's own parser, so a tie is counted exactly where it is code: an import or a `vi.mock`
// written in a comment, a string, a template or a regular expression is not one, and a statement counts wherever on
// its line it starts. (A first version read text with a lexer of its own; telling a division from a regular expression
// and an object from a block cannot be done reliably without parsing.)

let ts = null;
try {
  ({ default: ts } = await import('typescript'));
} catch {
  // reported by `tiesOf`: the check must not pass because it could not read
}

const RELATIVE_RE = /^\.{1,2}\//;

/**
 * `{ imports, mocks }`: the relative specifiers a text imports, and those it replaces with `vi.mock` or `vi.doMock`,
 * each in source order. Imports: `import … from`, `export … from`, a bare `import`, `import x = require()`, the type
 * `import('…')`, and the calls `import('…')` and `require('…')` with one plain string. Mocks: `vi.mock` and
 * `vi.doMock` whose first argument is a plain string or `import('…')`; that inner `import` names a module to replace
 * and is not an import of it.
 */
export function tiesOf(text, path = 'file.ts') {
  if (!ts) throw new Error('the `typescript` package is not installed (run `pnpm install`): the check reads files with its parser');
  const imports = [];
  const mocks = [];
  const mockArgument = new Set();
  const literal = (node) => (node && ts.isStringLiteral(node) && RELATIVE_RE.test(node.text) ? node.text : null);
  const isLoad = (node) =>
    ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'));
  const visit = (node) => {
    let spec = null;
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'vi') {
      const method = node.expression.name.text;
      const first = node.arguments[0];
      if ((method === 'mock' || method === 'doMock') && first) {
        let mocked = literal(first);
        if (mocked === null && isLoad(first) && first.expression.kind === ts.SyntaxKind.ImportKeyword) {
          mockArgument.add(first);
          mocked = literal(first.arguments[0]);
        }
        if (mocked !== null) mocks.push(mocked);
      }
    }
    if (ts.isImportDeclaration(node)) spec = literal(node.moduleSpecifier);
    else if (ts.isExportDeclaration(node)) spec = literal(node.moduleSpecifier);
    else if (ts.isExternalModuleReference(node)) spec = literal(node.expression);
    else if (ts.isImportTypeNode(node)) spec = ts.isLiteralTypeNode(node.argument) ? literal(node.argument.literal) : null;
    else if (isLoad(node) && !mockArgument.has(node) && node.arguments.length === 1) spec = literal(node.arguments[0]);
    if (spec !== null) imports.push(spec);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, path.endsWith('.mjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS));
  return { imports, mocks };
}

/** The relative specifiers a test text replaces with `vi.mock` or `vi.doMock`. */
export const mocksOf = (text) => tiesOf(text).mocks;

// ── Table access ─────────────────────────────────────────────────────────────────────────────────────────────────────

const READS = new Set(READ_METHODS);
const WRITES = new Set(WRITE_METHODS);
const RAW_SQL = new Set(['$queryRaw', '$queryRawUnsafe', '$queryRawTyped', '$executeRaw', '$executeRawUnsafe']);
/** `(db.node)`, `db.node!`, `db.node as T`, `db.node satisfies T` and `<T>db.node` name the same model access as `db.node`; the same holds for a method (`db.node.update!`) and for a callee. */
const unwrapped = (node) =>
  ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node) ? unwrapped(node.expression) : node;

/**
 * `{ reads, writes, rawSql }` for a source text: the models it reads and the models it writes through a Prisma
 * client call, each sorted and named once, and whether it calls raw SQL at all (#6866).
 *
 * `clientNames` maps a model's name on the client (`agentTask`) to the model (`AgentTask`). A call is
 * `<anything>.<client name>.<method>(…)` with one of the report's read or write methods; raw SQL is a call or a
 * tagged template of `<anything>.$queryRaw`, `$executeRaw`, their `Unsafe` forms or `$queryRawTyped`. Both are read where they are
 * code, never in a comment, a string or a template's text.
 */
export function tableAccessOf(text, path, clientNames) {
  if (!ts) throw new Error('the `typescript` package is not installed (run `pnpm install`): the check reads files with its parser');
  const reads = new Set();
  const writes = new Set();
  let rawSql = false;
  const visit = (node) => {
    // `db.node.update!()`, `(db.node.update)()` and `(db.node.update as T)()` call the same method as `db.node.update()` (#7565).
    const callee = ts.isCallExpression(node) ? unwrapped(node.expression) : ts.isTaggedTemplateExpression(node) ? unwrapped(node.tag) : null;
    if (callee && ts.isPropertyAccessExpression(callee)) {
      const method = callee.name.text;
      if (RAW_SQL.has(method)) rawSql = true;
      else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(unwrapped(callee.expression))) {
        const model = clientNames.get(unwrapped(callee.expression).name.text);
        if (model !== undefined && READS.has(method)) reads.add(model);
        else if (model !== undefined && WRITES.has(method)) writes.add(model);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS));
  return { reads: [...reads].sort(), writes: [...writes].sort(), rawSql };
}

const OWNERS_PATH = 'scripts/modules/table-owners.tsv';

/**
 * `{ clientNames, ownerOf }` for the tree's models, or null when the tree has no Prisma schema (then it has no table
 * to count). Throws when the owners list is missing, when a model of the schema has no row in it, or when a row
 * names an owner that is no folder: access to such a model could not be judged, and it must not read as none.
 */
export function modelOwnersOf(root) {
  const schemaPath = join(root, 'prisma', 'schema.prisma');
  if (!existsSync(schemaPath)) return null;
  const ownersPath = join(root, OWNERS_PATH);
  if (!existsSync(ownersPath)) throw new Error(`${OWNERS_PATH} is missing: the tree has a Prisma schema, and no table has an owner to count access against`);
  const listed = new Map();
  const problems = [];
  for (const line of readFileSync(ownersPath, 'utf8').split('\n').slice(1)) {
    if (!line.trim()) continue;
    const [model, , owner] = line.split('\t');
    if (listed.has(model)) problems.push(`  ${model}: more than one row in ${OWNERS_PATH}`);
    listed.set(model, owner ?? '');
  }
  const clientNames = new Map();
  const ownerOf = new Map();
  for (const { model } of modelsOf(readFileSync(schemaPath, 'utf8'))) {
    const owner = listed.get(model);
    if (owner === undefined) problems.push(`  ${model}: no row in ${OWNERS_PATH}`);
    else if (!FOLDERS.includes(owner)) problems.push(`  ${model}: its owner "${owner}" in ${OWNERS_PATH} is not a folder`);
    else {
      clientNames.set(model[0].toLowerCase() + model.slice(1), model);
      ownerOf.set(model, owner);
    }
  }
  if (problems.length) {
    throw new Error(`these models have no single owner the check can count table access against. Add, correct or remove the row (scripts/modules/README.md, "The table owners"):\n${problems.join('\n')}\n`);
  }
  return { clientNames, ownerOf };
}

/** The one `generated` directory that is skipped: the Prisma client's output, git-ignored. */
const PRISMA_OUTPUT = 'src/generated/prisma';

/**
 * The repo-relative paths under `src/` that `countTree` would silently not read (#6195), sorted. It walks the tree
 * itself: the report's `walk` prunes every `generated` directory and drops symlinks without a word.
 */
export function unreadOf(root, rel = 'src', generated = false, out = []) {
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const path = `${rel}/${e.name}`;
    if (path === PRISMA_OUTPUT || e.name === 'node_modules') continue;
    if (e.isSymbolicLink()) out.push(path);
    else if (e.isDirectory()) unreadOf(root, path, generated || e.name === 'generated', out);
    else if (generated || /\.(?:tsx|mts|cts)$/.test(e.name) || (e.name.endsWith('.ts') && !folderOf(path))) out.push(path);
  }
  return out.sort();
}

/**
 * `{ counts: Map<'kind\tfile', number>, why: Map<'kind\tfile', string[]>, rawSqlFiles }` for the tree under `root`.
 * `rawSqlFiles` is the sorted list of source files that call raw SQL, which is not counted, or null when the tree has
 * no Prisma schema. A `test-composition` count is 1, for a test of a held folder; its `why` names every composition
 * file the test reaches, and the helpers that lead there. `testComposition` is `{ held, reported }`: per folder, the
 * number of test files that import the composition, `held` for the folders with rows (each named, also at 0) and
 * `reported` for the others (those with any), which have no row and never fail.
 */
export function countTree(root) {
  if (!existsSync(join(root, 'src')) || !statSync(join(root, 'src')).isDirectory()) throw new Error('no src directory');
  const unread = unreadOf(root);
  if (unread.length) {
    throw new Error(`src/ holds files this check does not read, so their ties would not be counted. Move or remove:\n${unread.map((f) => `  ${f}\n`).join('')}`);
  }
  const all = [];
  walk(root, 'src', all);
  const files = new Set(all);
  const models = modelOwnersOf(root);
  const rawSqlFiles = models ? [] : null;
  const targets = new Map(); // 'kind\tfile' -> Set of what it reaches: files, or for a table kind 'Model (owner)'
  const importedBy = new Map(); // file -> the files it imports, resolved: what `compositionReachOf` walks
  const add = (kind, file, to) => {
    const key = `${kind}\t${file}`;
    if (!targets.has(key)) targets.set(key, new Set());
    targets.get(key).add(to);
  };
  for (const from of all) {
    const a = folderOf(from);
    if (!a) continue;
    const source = isSourceTs(from);
    const test = isTest(from);
    if (!source && !test) continue;
    const text = readFileSync(join(root, from), 'utf8');
    if (models && source && !HELPER_DIR_RE.test(from)) {
      const { reads, writes, rawSql } = tableAccessOf(text, from, models.clientNames);
      const mayImport = ALLOWED[a] ?? [];
      for (const model of reads) {
        const owner = models.ownerOf.get(model);
        if (owner !== a && !mayImport.includes(owner)) add('table-read-up', from, `${model} (${owner})`);
      }
      for (const model of writes) {
        const owner = models.ownerOf.get(model);
        if (owner !== a) add('table-write', from, `${model} (${owner})`);
      }
      if (rawSql) rawSqlFiles.push(from);
    }
    const { imports, mocks } = tiesOf(text, from);
    const resolved = new Set();
    importedBy.set(from, resolved);
    for (const spec of imports) {
      const to = resolveImport(from, spec, files);
      if (to) resolved.add(to);
      if (!to || !isSourceTs(to)) continue;
      const b = folderOf(to);
      if (!b || b === a || (ALLOWED[a] ?? []).includes(b)) continue;
      if (source) add('import', from, to);
      else if (b !== 'composition' && !HELPER_DIR_RE.test(to)) add('test-import', from, to);
    }
    if (!test) continue;
    for (const spec of mocks) {
      const to = resolveImport(from, spec, files);
      if (!to || !isSourceTs(to)) continue;
      const b = folderOf(to);
      if (!b || b === a || NOT_A_MODULE.has(b)) continue;
      add('test-mock', from, to);
    }
  }
  const counts = new Map();
  const why = new Map();
  for (const [key, set] of targets) {
    counts.set(key, set.size);
    why.set(key, [...set].sort());
  }
  // #6867: every file's imports are known now, so a test helper can be followed to what it imports.
  const perFolder = new Map();
  // #9491 (A1 of #9490): a test of auth or core may reach the memory-only server and what it is made of; that closure
  // must reach no module above core, or the free set would let the whole server in.
  const memoryOnly = memoryOnlyClosureOf(all, (path) => [...(importedBy.get(path) ?? [])]);
  if (memoryOnly.escapes.length) {
    throw new Error(`the memory-only server's import closure reaches a module above core, so its files cannot be free for the tests of auth and core (#9491):\n${memoryOnly.escapes.map((e) => `  ${e}\n`).join('')}`);
  }
  const memoryOnlyFree = new Set(memoryOnly.compositionFiles);
  for (const from of all) {
    const a = folderOf(from);
    if (!isTest(from) || !a || a === 'composition') continue;
    const held = TEST_COMPOSITION_HELD.includes(a);
    const reached = compositionReachOf(from, (path) => importedBy.get(path) ?? [], held ? memoryOnlyFree : undefined);
    if (!reached.length) continue;
    perFolder.set(a, (perFolder.get(a) ?? 0) + 1);
    if (!TEST_COMPOSITION_HELD.includes(a)) continue;
    counts.set(`test-composition\t${from}`, 1);
    why.set(`test-composition\t${from}`, reached.map(({ file, through }) => (through.length ? `${file}, through ${through.join(' > ')}` : file)));
  }
  const testComposition = {
    held: Object.fromEntries(TEST_COMPOSITION_HELD.map((f) => [f, perFolder.get(f) ?? 0])),
    reported: Object.fromEntries(FOLDERS.filter((f) => perFolder.has(f) && !TEST_COMPOSITION_HELD.includes(f)).map((f) => [f, perFolder.get(f)])),
  };
  return { counts, why, rawSqlFiles: rawSqlFiles ? rawSqlFiles.sort() : null, testComposition };
}

/** Parse the baseline text into `Map<'kind\tfile', number>`. Throws on a row it cannot read: a typo must not read as 0. */
export function parseBaseline(text) {
  const rows = new Map();
  const lines = text.split('\n');
  if (lines[0] !== HEADER) throw new Error(`the baseline's first line must be "${HEADER.replace(/\t/g, '<tab>')}"`);
  lines.slice(1).forEach((line, i) => {
    if (line === '') return;
    const [kind, file, count, ...rest] = line.split('\t');
    const n = Number(count);
    if (rest.length || !KINDS.includes(kind) || !file || !/^[1-9]\d*$/.test(count ?? '')) throw new Error(`baseline line ${i + 2} is not "kind<tab>file<tab>count" with a count of 1 or more`);
    const key = `${kind}\t${file}`;
    if (rows.has(key)) throw new Error(`baseline line ${i + 2} repeats ${kind} ${file}`);
    rows.set(key, n);
  });
  return rows;
}

const byKindThenFile = (x, y) => {
  const [xk, xf] = x.split('\t');
  const [yk, yf] = y.split('\t');
  return KINDS.indexOf(xk) - KINDS.indexOf(yk) || (xf < yf ? -1 : xf > yf ? 1 : 0);
};

export function renderBaseline(rows) {
  const keys = [...rows.keys()].filter((k) => rows.get(k) > 0).sort(byKindThenFile);
  return [HEADER, ...keys.map((k) => `${k}\t${rows.get(k)}`)].join('\n') + '\n';
}

/** Compare the tree's counts with the stored ones. A missing row is 0 on either side. */
export function compare(counts, baseline) {
  const rises = [];
  const falls = [];
  for (const key of new Set([...counts.keys(), ...baseline.keys()])) {
    const now = counts.get(key) ?? 0;
    const stored = baseline.get(key) ?? 0;
    const [kind, file] = key.split('\t');
    if (now > stored) rises.push({ kind, file, stored, now });
    else if (now < stored) falls.push({ kind, file, stored, now });
  }
  const order = (x, y) => byKindThenFile(`${x.kind}\t${x.file}`, `${y.kind}\t${y.file}`);
  return { rises: rises.sort(order), falls: falls.sort(order) };
}

const totalsOf = (rows) => Object.fromEntries(KINDS.map((k) => [k, [...rows].filter(([key]) => key.startsWith(`${k}\t`)).reduce((n, [, c]) => n + c, 0)]));

const WHAT = {
  import: 'imports of a folder its own folder may not import',
  'test-import': 'imports, in a test, of a folder its own folder may not import',
  'test-mock': 'files of another module replaced with vi.mock',
  'table-read-up': 'tables read that a module above owns',
  'table-write': 'tables written that another module owns',
  'test-composition': `a test of ${TEST_COMPOSITION_HELD.join(' or ')} that imports the composition (1 however many of its files)`,
};

function renderText({ rises, falls }, why, totals, rawSqlFiles, testComposition) {
  const out = [];
  if (rises.length) {
    out.push(`Module boundaries: ${rises.length} count${rises.length === 1 ? '' : 's'} ROSE. A count may only fall (#6153).`, '');
    for (const r of rises) {
      out.push(`  ${r.file}`, `    ${WHAT[r.kind]}: ${r.stored} stored, ${r.now} now. It reaches:`);
      for (const to of why.get(`${r.kind}\t${r.file}`) ?? []) out.push(`      ${to}`);
    }
    out.push(
      '',
      'What to do instead of the new tie (scripts/modules/README.md, "The boundary check"): move the code to the module its',
      'idea belongs to; call a module BELOW through an ordinary import; let a module ABOVE take part through a hook the',
      'lower module declares (src/composition/hooks.ts) or announce with an event, never through an import. In a test: put',
      'the file in the folder of the highest module it needs, and do not replace another module with vi.mock. A test',
      `of ${TEST_COMPOSITION_HELD.join(' or ')} that imports the composition, itself or through a test helper, cannot run in the lane that runs those`,
      'modules alone (#6867): call the module\'s own functions, or put a test that needs the assembled server in',
      'src/composition/test/. A test of another module may import the composition.',
      'A table of another module (scripts/modules/README.md, "The table owners"): reach it through the owner\'s functions,',
      'not with a Prisma call of your own; a module above takes part through a slot or a hook, as for an import.',
      'If the file was moved or split, move its row in scripts/modules/boundary-baseline.tsv with it. If the rise is',
      'right, raise the number in that file by hand: the reviewers then see it in the diff.',
      '',
    );
  }
  if (falls.length) {
    out.push(`Module boundaries: ${falls.length} stored number${falls.length === 1 ? ' is' : 's are'} higher than the tree. Lower ${falls.length === 1 ? 'it' : 'them'} so the gain is kept:`, '');
    for (const f of falls.slice(0, 40)) out.push(`  ${f.kind}\t${f.file}\t${f.stored} -> ${f.now}`);
    if (falls.length > 40) out.push(`  ... and ${falls.length - 40} more`);
    out.push('', '  node scripts/modules/check-boundaries.mjs --lower', '');
  }
  if (!rises.length && !falls.length) out.push('Module boundaries hold: no count rose and no stored number is stale.');
  out.push(`Totals: ${IMPORT_KINDS.map((k) => `${k} ${totals[k]}`).join(', ')}.`);
  if (rawSqlFiles) {
    const n = rawSqlFiles.length;
    out.push(
      `Table access: ${TABLE_KINDS.map((k) => `${k} ${totals[k]}`).join(', ')}. Raw SQL ($queryRaw, $executeRaw, their Unsafe forms and $queryRawTyped) is not parsed and not counted: ${n} source file${n === 1 ? ' calls' : 's call'} it.`,
    );
  }
  const split = (per) => Object.entries(per).map(([f, c]) => `${f} ${c}`).join(', ');
  const reported = Object.values(testComposition.reported).reduce((sum, c) => sum + c, 0);
  out.push(
    `Tests that import the composition: test-composition ${totals['test-composition']} (${split(testComposition.held)}), held per file. Other folders, reported and not held: ${reported}${reported ? ` (${split(testComposition.reported)})` : ''}.`,
  );
  return out.join('\n') + '\n';
}

/**
 * A tree with no `prisma/schema.prisma` has no table kinds. If it still holds the owners list or a stored `table-*` row,
 * the schema is missing and not meant to be: counting nothing would read every stored row as stale, and `--lower`
 * would delete them. Exit 2 instead (#6946).
 */
function refuseTableStateWithoutSchema(root, baselinePath) {
  const left = [];
  if (existsSync(join(root, OWNERS_PATH))) left.push(OWNERS_PATH);
  if (existsSync(baselinePath) && readFileSync(baselinePath, 'utf8').split('\n').some((line) => line.startsWith('table-'))) left.push('a table-* row in the baseline');
  if (left.length) throw new Error(`prisma/schema.prisma is missing, but the tree still has ${left.join(' and ')}: the table kinds cannot be counted. Restore the schema, or remove these.`);
}

function main(argv) {
  const flag = (name) => argv.includes(name);
  const value = (name) => (argv.indexOf(name) >= 0 ? argv[argv.indexOf(name) + 1] : undefined);
  const root = resolve(value('--root') ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..'));
  const baselinePath = resolve(value('--baseline') ?? join(root, 'scripts', 'modules', 'boundary-baseline.tsv'));
  let counts, why, rawSqlFiles, testComposition, baseline;
  try {
    ({ counts, why, rawSqlFiles, testComposition } = countTree(root));
    if (rawSqlFiles === null) refuseTableStateWithoutSchema(root, baselinePath);
    if (flag('--rebuild')) {
      writeFileSync(baselinePath, renderBaseline(counts));
      console.error(`check-boundaries: wrote ${counts.size} rows from the tree as it is. This accepts every rise; review the diff.`);
    }
    if (!existsSync(baselinePath)) throw new Error(`no baseline at ${baselinePath}`);
    baseline = parseBaseline(readFileSync(baselinePath, 'utf8'));
    if (flag('--lower')) {
      let lowered = 0;
      for (const [key, stored] of [...baseline]) {
        const now = counts.get(key) ?? 0;
        if (now >= stored) continue;
        lowered++;
        if (now === 0) baseline.delete(key);
        else baseline.set(key, now);
      }
      writeFileSync(baselinePath, renderBaseline(baseline));
      console.error(`check-boundaries: lowered ${lowered} row${lowered === 1 ? '' : 's'}; no number was raised and no row added.`);
    }
  } catch (err) {
    console.error(`check-boundaries: ${err.message}`);
    process.exit(2);
  }
  const result = compare(counts, baseline);
  const totals = totalsOf(counts);
  const ok = result.rises.length === 0 && result.falls.length === 0;
  process.stdout.write(
    flag('--json') ? JSON.stringify({ ok, totals, rawSqlFileCount: rawSqlFiles ? rawSqlFiles.length : null, testComposition, ...result }, null, 2) + '\n' : renderText(result, why, totals, rawSqlFiles, testComposition),
  );
  process.exit(ok ? 0 : 1);
}

// Run as a script, also when it was started through a symlink: compare the real paths, or a symlinked start would
// load the module, run nothing and exit 0.
const realOf = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) main(process.argv.slice(2));
