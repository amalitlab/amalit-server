/**
 * #6153 P0: the module boundary report. A fixture tree pins the counting rules; the real tree pins the text scanner
 * against the TypeScript parser, file by file, so a number in the report is never an artefact of a regular expression.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { countTree, tiesOf } from './check-boundaries.mjs';
import { ALLOWED, FOLDERS, HELPER_DIR_RE, MOCK_LOOKBACK, OWNER_BASES, READ_METHODS, WRITE_METHODS, buildReport, folderOf, importsOf, isTest, memoryOnlyClosureOf, modelsOf, renderMarkdown, resolveImport, tableAccessScanner, walk, withoutCommentLines } from './report-boundaries.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');
const SCRIPT = join(HERE, 'report-boundaries.mjs');
/** The limit of a whole case that starts node processes, not of each one: more than the default 5 s on a busy runner. */
const SPAWNING_CASE_TIMEOUT_MS = 30_000;
/** The limit of one child. `spawnSync` blocks the event loop, so the case's limit cannot interrupt a child that hangs (#7729). */
const CHILD_TIMEOUT_MS = 10_000;

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'boundaries-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const TREE = {
  'src/shared/lib/id.ts': 'export const id = 1;\n',
  'src/modules/auth/lib/user.ts': "import { id } from '../../../shared/lib/id.js';\nexport const user = id;\n",
  // core -> auth is allowed; core -> platform is not (one value import, one type-only import of another file)
  'src/modules/core/lib/node.ts':
    "import { user } from '../../auth/lib/user.js';\nimport { app } from '../../platform/lib/app.js';\nimport type { Run } from '../../platform/lib/run.js';\nexport const node = [user, app] as unknown as Run;\n",
  // the same file named twice, once as a type and once as a value: one edge, and it is a value edge
  'src/modules/platform/lib/app.ts':
    "import type { Node } from '../../core/lib/node.js';\nimport { node } from '../../core/lib/node.js';\nexport const app = node as Node;\n",
  'src/modules/platform/lib/run.ts': '// import { x } from "../../team/lib/host.js";\nexport type Run = { id: string };\n',
  'src/modules/team/lib/host.ts': "export const load = () => import('../../core/lib/node.js');\nexport * from '../../platform/lib/run.js';\n",
  // composition may import everything; nothing may import composition
  'src/composition/index.ts': "import '../modules/team/lib/host.js';\nimport { app } from '../modules/platform/lib/app.js';\nexport const main = app;\n",
  'src/modules/core/lib/bad.ts': "import { main } from '../../../composition/index.js';\nexport const bad = main;\n",
  // a test file is on neither end of an edge, but is counted as a test
  'src/modules/core/lib/node.test.ts': "import { main } from '../../../composition/index.js';\nexport const t = main;\n",
  'src/modules/core/lib/fixture.json': '{}\n',
  'src/generated/prisma/index.ts': "import { main } from '../../composition/index.js';\nexport const g = main;\n",
};

describe('#6153 module boundary report', () => {
  it('counts one edge per importing and imported file, and marks the ones that break the order', () => {
    const root = fixture(TREE);
    try {
      const r = buildReport(root);
      expect(r.matrix).toEqual({
        'auth|shared': { edges: 1, typeOnly: 0, allowed: true },
        'core|auth': { edges: 1, typeOnly: 0, allowed: true },
        'core|platform': { edges: 2, typeOnly: 1, allowed: false },
        'platform|core': { edges: 1, typeOnly: 0, allowed: true },
        'team|core': { edges: 1, typeOnly: 0, allowed: true },
        'team|platform': { edges: 1, typeOnly: 0, allowed: true },
        'composition|team': { edges: 1, typeOnly: 0, allowed: true },
        'composition|platform': { edges: 1, typeOnly: 0, allowed: true },
        'core|composition': { edges: 1, typeOnly: 0, allowed: false },
      });
      expect([r.crossFolder, r.notAllowed, r.notAllowedTypeOnly]).toEqual([10, 3, 1]);
      expect(r.perFolder.core).toEqual({ source: 2, tests: 1, other: 1 });
      expect(r.perFolder.composition).toEqual({ source: 1, tests: 0, other: 0 });
      expect(r.topTargets.map((x: { file: string; importingFolder: string; importingFiles: number }) => [x.file, x.importingFolder, x.importingFiles])).toEqual([
        ['src/composition/index.ts', 'core', 1],
        ['src/modules/platform/lib/app.ts', 'core', 1],
        ['src/modules/platform/lib/run.ts', 'core', 1],
      ]);
      // src/generated is not read at all
      expect(r.files).toBe(10);
      expect(r.unplaced).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #6914: a file's folder comes from its path alone, so the report compares the tree with no list of files
  it('lists a file outside every folder, from its path alone, and holds no list of files against the tree', () => {
    const root = fixture({ ...TREE, 'src/stray.ts': 'export const stray = 1;\n' });
    try {
      const r = buildReport(root);
      expect(r.unplaced).toEqual(['src/stray.ts']);
      expect(r).not.toHaveProperty('drift');
      const md = renderMarkdown(r);
      expect(md).toContain('**1 file(s) under `src/` sit outside every folder:**\n- `src/stray.ts`');
      expect(md).not.toContain('The map and the tree');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('exits 0 with imports that break the order, and 2 when there is no tree to read', () => {
    const root = fixture(TREE);
    const empty = mkdtempSync(join(tmpdir(), 'boundaries-empty-'));
    try {
      const ok = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL' });
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain('**3 break the allowed order** (1 of those are type-only)');
      expect(ok.stdout).not.toContain('sit outside every folder');
      const json = JSON.parse(execFileSync(process.execPath, [SCRIPT, '--json', '--root', root], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL' }));
      expect(json.notAllowed).toBe(3);
      const none = spawnSync(process.execPath, [SCRIPT, '--root', empty], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL' });
      expect(none.status).toBe(2);
      expect(none.stderr).toContain('no src directory');
      expect(none.stdout).toBe('');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(empty, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);

  it('places a path by its folder and nothing else', () => {
    expect(folderOf('src/modules/core/lib/urnAlias.ts')).toBe('core');
    expect(folderOf('src/shared/lib/id.ts')).toBe('shared');
    expect(folderOf('src/composition/index.ts')).toBe('composition');
    expect(folderOf('src/tools/gh/lib/gitSync.ts')).toBe('tools/gh');
    expect(folderOf('src/tools/other/x.ts')).toBeNull();
    expect(folderOf('src/lib/id.ts')).toBeNull();
    expect(folderOf('scripts/modules/report-boundaries.mjs')).toBeNull();
    expect(isTest('src/shared/lib/id.test.ts')).toBe(true);
    expect(isTest('src/shared/test/layout.ts')).toBe(false);
  });

  it('the allowed table names only known folders, and no folder may import composition', () => {
    expect(Object.keys(ALLOWED).sort()).toEqual([...FOLDERS].sort());
    for (const [folder, may] of Object.entries(ALLOWED) as Array<[string, string[]]>) {
      for (const other of may) expect(FOLDERS, `${folder} -> ${other}`).toContain(other);
      expect(may, folder).not.toContain(folder);
      expect(may, folder).not.toContain('composition');
    }
    // the order of #6153: auth <- core <- platform <- proj <- team
    expect(ALLOWED.auth).toEqual(['shared']);
    expect(ALLOWED.core).not.toContain('platform');
    expect(ALLOWED.platform).not.toContain('proj');
    expect(ALLOWED.proj).not.toContain('team');
  });

  it('reads import statements and skips look-alikes', () => {
    const text = [
      "import a from './a.js';",
      "import type { B } from './b.js';",
      "import { c,\n  d } from '../c.js';",
      "export * from './e.js';",
      "export type { F } from './f.js';",
      "import './side.js';",
      "const g = await import('./g.js');",
      "const h = require('./h.js');",
      "import pkg from 'some-package';",
      "let row: import('./row.js').Row;",
      "type M = typeof import('./mod.js');",
      "// import x from './commented.js';",
      " * import z from './jsdoc.js';",
      "/* import y from './block.js'; */",
      "const later = 1; // see import('./trailing.js')",
      " * {@link import('./linked.js').Linked}",
      "export const s = './not-an-import.js';",
      "const url = `https://example.test/${'./in-template.js'}`;",
      "vi.mock('./mocked.js');",
    ].join('\n');
    expect(importsOf(text)).toEqual([
      { spec: './a.js', typeOnly: false },
      { spec: './b.js', typeOnly: true },
      { spec: '../c.js', typeOnly: false },
      { spec: './e.js', typeOnly: false },
      { spec: './f.js', typeOnly: true },
      { spec: './side.js', typeOnly: false },
      { spec: './g.js', typeOnly: false },
      { spec: './h.js', typeOnly: false },
      { spec: './row.js', typeOnly: true },
      { spec: './mod.js', typeOnly: true },
    ]);
    const files = new Set(['src/x/a.ts', 'src/x/b/index.ts']);
    expect(resolveImport('src/x/y.ts', './a.js', files)).toBe('src/x/a.ts');
    expect(resolveImport('src/x/y.ts', './b', files)).toBe('src/x/b/index.ts');
    expect(resolveImport('src/x/y.ts', './missing.js', files)).toBeNull();
  });

  it('counts an import-looking line inside a multiline template as an import', () => {
    const text = "const example = `\nimport x from './example.js';\n`;";
    expect(importsOf(text)).toEqual([{ spec: './example.js', typeOnly: false }]);
  });

  it('the text scanner finds the same relative imports as the TypeScript parser in every source file of this repository', () => {
    const files: string[] = [];
    const walk = (rel: string): void => {
      for (const e of readdirSync(join(REPO_ROOT, rel), { withFileTypes: true })) {
        if (e.isDirectory()) {
          if (e.name !== 'generated' && e.name !== 'node_modules') walk(`${rel}/${e.name}`);
        } else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts') && !isTest(e.name)) files.push(`${rel}/${e.name}`);
      }
    };
    walk('src');
    expect(files.length).toBeGreaterThan(1000);

    const relative = (s: string): boolean => /^\.{1,2}\//.test(s);
    const viaCompiler = (path: string, text: string): string[] => {
      const found: string[] = [];
      const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false);
      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && relative(node.moduleSpecifier.text)) {
          found.push(`${node.moduleSpecifier.text}|${node.importClause?.isTypeOnly ? 'type' : 'value'}`);
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && relative(node.moduleSpecifier.text)) {
          found.push(`${node.moduleSpecifier.text}|${node.isTypeOnly ? 'type' : 'value'}`);
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal) && relative(node.argument.literal.text)) {
          found.push(`${node.argument.literal.text}|type`);
        } else if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
          node.arguments.length === 1 &&
          ts.isStringLiteral(node.arguments[0]!) &&
          relative((node.arguments[0] as ts.StringLiteral).text)
        ) {
          found.push(`${(node.arguments[0] as ts.StringLiteral).text}|value`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return found.sort();
    };

    const differing: string[] = [];
    let statements = 0;
    for (const path of files) {
      const text = readFileSync(join(REPO_ROOT, path), 'utf8');
      const mine = (importsOf(text) as Array<{ spec: string; typeOnly: boolean }>).map((i) => `${i.spec}|${i.typeOnly ? 'type' : 'value'}`).sort();
      const theirs = viaCompiler(path, text);
      statements += theirs.length;
      if (JSON.stringify(mine) !== JSON.stringify(theirs)) {
        const only = (a: string[], b: string[]): string[] => a.filter((x) => !b.includes(x));
        differing.push(`${path}: scanner only [${only(mine, theirs).join(', ')}], parser only [${only(theirs, mine).join(', ')}]`);
      }
    }
    expect(differing).toEqual([]);
    expect(statements).toBeGreaterThan(5000);
  }, 120_000);
});

describe('#6962 the text scanner reads test files and test helpers as the check does', () => {
  // The files a test or a helper imports are compared as resolved files, which is what the counts are made of. Two files
  // differ today, for a reason a line scanner cannot remove (the README's limits name it); a new difference fails, and so does one that
  // goes away (update the list). #7547: a third, whose import list held a comment, is read now.
  const KNOWN = [
    // the text of an import statement inside a string, which the line scanner counts and the parser does not
    'src/composition/test/startServerFixture.guard3066.test.ts',
    'src/modules/platform/lib/auth/instructedActImportGraph3332.test.ts',
  ];
  it('resolves the same imports as the check\'s parser in every test file and test helper of this repository, but for the named files', () => {
    const all: string[] = [];
    walk(REPO_ROOT, 'src', all);
    const files = all.filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts') && (isTest(f) || HELPER_DIR_RE.test(f)));
    expect(files.length).toBeGreaterThan(1500);
    const set = new Set(all);
    const resolved = (path: string, specs: string[]): string => [...new Set(specs.map((s) => resolveImport(path, s, set)).filter(Boolean))].sort().join(',');
    const differing: string[] = [];
    for (const path of files) {
      const text = readFileSync(join(REPO_ROOT, path), 'utf8');
      const mine = resolved(path, (importsOf(text) as Array<{ spec: string }>).map((i) => i.spec));
      const theirs = resolved(path, (tiesOf(text, path) as { imports: string[] }).imports);
      if (mine !== theirs) differing.push(path);
    }
    expect(differing.sort()).toEqual([...KNOWN].sort());
  }, 180_000);
});

// #7899: the README says no file under `src/` puts more than the scanner's lookback between `vi.mock(` and its `import(`. The check's parser
// finds each such mock; the scanner reads one as a mock only when `vi` starts within MOCK_LOOKBACK characters before `import`.
function mocksBeyondLookback(text: string, path: string): { seen: number; beyond: number } {
  let seen = 0, beyond = 0;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.expression.getText(source) === 'vi' &&
      (node.expression.name.text === 'mock' || node.expression.name.text === 'doMock')) {
      seen += 1;
      const argument = node.arguments[0];
      if (argument && ts.isCallExpression(argument) && argument.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (argument.getStart(source) - node.getStart(source) > MOCK_LOOKBACK) beyond += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { seen, beyond };
}

describe('#7899 the lookback claim of the README is pinned', () => {
  it.each(['mock', 'doMock'])('finds a planted comment past the lookback before the import of vi.%s', (call) => {
    const mocked = (n: number) => `vi.${call}(/*${'x'.repeat(n)}*/ import('./a.js'));`;
    expect(mocksBeyondLookback(mocked(1900), 'x.test.ts')).toEqual({ seen: 1, beyond: 0 });
    expect(mocksBeyondLookback(mocked(2000), 'x.test.ts')).toEqual({ seen: 1, beyond: 1 });
    expect(importsOf(mocked(2000))).toHaveLength(1);
  });

  it('no file under src/ writes one', () => {
    const all: string[] = [];
    walk(REPO_ROOT, 'src', all);
    const files = all.filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(1500);
    let seen = 0;
    const offenders: string[] = [];
    for (const path of files) {
      const text = readFileSync(join(REPO_ROOT, path), 'utf8');
      if (!/\bvi\b/.test(text) || !/\b(?:mock|doMock)\b/.test(text)) continue;
      const found = mocksBeyondLookback(text, path);
      seen += found.seen;
      if (found.beyond > 0) offenders.push(path);
    }
    expect(offenders).toEqual([]);
    // Not vacuous: the parser finds the repository's mocks. None wraps an `import()` today, so only a planted one can be too far.
    expect(seen).toBeGreaterThan(0);
  }, 180_000);
});

const SCHEMA = `
model User {
  id String @id
  @@map("users")
}

/// A node.
model Node {
  id String @id
  // @@map("not_this")
  @@map("nodes")
}

model AppRun {
  id String @id
  @@map("app_runs")
}

model Unmapped {
  id String @id
}
`;

const OWNERS_HEADER = 'model\ttable\towner\tbasis\tnote\n';
const OWNERS = `${OWNERS_HEADER}User\tusers\tauth\tlisted\t\nNode\tnodes\tcore\tlisted\t\nAppRun\tapp_runs\tplatform\topen\ta note\nUnmapped\tUnmapped\tcore\tfollows\t\n`;

const TABLE_TREE = {
  'prisma/schema.prisma': SCHEMA,
  // core reads and writes its own table, reads auth's, and writes platform's through SQL
  'src/modules/core/lib/node.ts':
    'export const a = (db: any) => db.node.findMany({});\nexport const b = (tx: any) => tx.node.update({});\nexport const c = (db: any) => db.user.findUnique({});\nexport const d = (db: any) => db.$executeRaw`UPDATE app_runs SET x = 1`;\n',
  // platform writes tables of two other owners in one file
  'src/modules/platform/lib/run.ts':
    'export const a = (tx: any) => tx.appRun.create({});\nexport const b = (tx: any) => tx.node.create({});\nexport const c = (tx: any) => tx.user.deleteMany({});\nexport const d = (db: any) => db.$queryRaw`SELECT 1 FROM users u JOIN "nodes" n ON true`;\n',
  // a second platform file writing the same core table: one more file, the same model
  'src/modules/platform/lib/other.ts': 'export const a = (tx: any) => tx.node.upsert({});\n',
  // left out: a test, a test helper, and a file outside every folder
  'src/modules/auth/lib/user.test.ts': 'export const a = (db: any) => db.node.deleteMany({});\n',
  'src/modules/auth/test/factory.ts': 'export const a = (db: any) => db.node.create({});\n',
  'src/modules/auth/lib/__fixtures__/seed.ts': 'export const a = (db: any) => db.appRun.create({});\n',
  'src/loose.ts': 'export const a = (db: any) => db.node.create({});\n',
};

describe('#6153 module boundary report: table access', () => {
  it('counts a client call look-alike inside a string as table access', () => {
    const scan = tableAccessScanner([{ model: 'User', table: 'users' }]);
    expect(scan('const help = "db.user.delete(";')).toEqual([{ model: 'User', kind: 'write' }]);
  });

  it('reads the models and their table names from the schema', () => {
    expect(modelsOf(SCHEMA)).toEqual([
      { model: 'User', table: 'users' },
      { model: 'Node', table: 'nodes' },
      { model: 'AppRun', table: 'app_runs' },
      { model: 'Unmapped', table: 'Unmapped' },
    ]);
  });

  it('finds client calls and SQL table names, and skips look-alikes', () => {
    const scan = tableAccessScanner(modelsOf(SCHEMA));
    const found = (text: string): string[] => (scan(text) as Array<{ model: string; kind: string }>).map((x) => `${x.model}:${x.kind}`);
    for (const method of WRITE_METHODS) expect(found(`await tx.appRun.${method}({})`)).toEqual(['AppRun:write']);
    for (const method of READ_METHODS) expect(found(`await db.appRun.${method}({})`)).toEqual(['AppRun:read']);
    // any receiver, optional whitespace and line breaks
    expect(found('await (client as PrismaClient)\n  .node\n  .findFirst ({})')).toEqual(['Node:read']);
    // one entry per model and kind, however often it is named
    expect(found('db.node.create({}); db.node.update({}); db.node.count()')).toEqual(['Node:read', 'Node:write']);
    // not a call, not a client method, not a model
    expect(found('const x = db.node.update;')).toEqual([]);
    expect(found('db.node.fields.id; db.node.findManyish(); db.nodes.findMany(); db.unknownModel.create({})')).toEqual([]);
    // SQL: a write keyword, a read keyword, quoted and schema-qualified names, ONLY
    expect(found('sql`INSERT INTO nodes (id) SELECT id FROM users`')).toEqual(['Node:write', 'User:read']);
    expect(found('sql`UPDATE ONLY public."app_runs" SET x = 1`')).toEqual(['AppRun:write']);
    expect(found('sql`SELECT 1 FROM "Unmapped" u LEFT JOIN public.nodes n ON true`')).toEqual(['Node:read', 'Unmapped:read']);
    // DELETE FROM is a write and not also a read
    expect(found('sql`DELETE FROM nodes WHERE id = 1`')).toEqual(['Node:write']);
    expect(found('sql`DELETE FROM nodes WHERE id IN (SELECT id FROM nodes)`')).toEqual(['Node:read', 'Node:write']);
    // an unknown table, a lower-case keyword (prose), a longer name that starts with a table name
    expect(found('sql`SELECT 1 FROM pg_class`; // gone from nodes')).toEqual([]);
    expect(found('const s = "update nodes later"; sql`SELECT 1 FROM nodes_archive`')).toEqual([]);
    // comment lines are not read; a statement that only follows code on its line is
    expect(found('// db.node.create({})\n/**\n * UPDATE nodes SET x\n * db.user.delete({})\n */\n  /* FROM users */\n')).toEqual([]);
    expect(found('const q = sql`SELECT a\n  * 2 FROM nodes`;\n')).toEqual(['Node:read']);
    expect(tableAccessScanner([])('db.node.create({})')).toEqual([]);
  });

  it('blanks comment lines and keeps every line break', () => {
    const text = 'a();\n  // b\n/* c\n d */ e();\nf(); // g\n';
    const out = withoutCommentLines(text);
    expect(out.length).toBe(text.length);
    expect(out.split('\n').length).toBe(text.split('\n').length);
    expect(out.replace(/ +/g, ' ')).toBe('a();\n \n \n e();\nf(); // g\n');
  });

  it('counts access by folder against the owner list', () => {
    const root = fixture({ ...TABLE_TREE, 'scripts/modules/table-owners.tsv': OWNERS });
    try {
      const t = buildReport(root).tables;
      expect(t.models).toBe(4);
      expect(t.byBasis).toEqual({ listed: 2, follows: 1, ruled: 0, open: 1 });
      expect(t.perOwner).toEqual({ auth: 1, core: 2, platform: 1 });
      expect(t.access).toEqual({
        'core|core': { own: true, write: { files: 1, models: 1 }, read: { files: 1, models: 1 } },
        'core|auth': { own: false, write: { files: 0, models: 0 }, read: { files: 1, models: 1 } },
        'core|platform': { own: false, write: { files: 1, models: 1 }, read: { files: 0, models: 0 } },
        'platform|platform': { own: true, write: { files: 1, models: 1 }, read: { files: 0, models: 0 } },
        'platform|core': { own: false, write: { files: 2, models: 1 }, read: { files: 1, models: 1 } },
        'platform|auth': { own: false, write: { files: 1, models: 1 }, read: { files: 1, models: 1 } },
      });
      // (file, model) pairs on a table another folder owns
      expect([t.crossWritePairs, t.crossReadPairs]).toEqual([4, 3]);
      // three files write; run.ts writes tables of three owners, node.ts of two, other.ts of one
      expect([t.writingFiles, t.filesWritingSeveralOwners]).toEqual([3, 2]);
      expect(t.widest).toEqual([
        { model: 'AppRun', owner: 'platform', writingFolders: ['core', 'platform'] },
        { model: 'Node', owner: 'core', writingFolders: ['core', 'platform'] },
      ]);
      expect([t.noOwnerRow, t.noModel, t.otherTable, t.unknownOwner, t.unknownBasis]).toEqual([[], [], [], [], []]);

      const md = renderMarkdown(buildReport(root));
      expect(md).toContain('4 models. 2 owners follow the module list of #6153, 1 follow the code that writes the table, 0 were ruled one by one, and **1 wait for a choice** (');
      // once the choice is made the row is `ruled`, and the report stops saying that one waits
      writeFileSync(join(root, 'scripts', 'modules', 'table-owners.tsv'), OWNERS.replace('\topen\t', '\truled\t'));
      const ruled = buildReport(root);
      expect(ruled.tables.byBasis).toEqual({ listed: 2, follows: 1, ruled: 1, open: 0 });
      expect(renderMarkdown(ruled)).toContain('1 follow the code that writes the table, 1 were ruled one by one (');
      expect(renderMarkdown(ruled)).not.toContain('wait for a choice');
      expect(md).toContain('3 source files write a table; **2 write tables of two or more owners**');
      expect(md).toContain('4 such pairs write, 3 read');
      expect(md).toContain('| `platform` | `core` | 2 | 1 |');
      expect(md).toContain('| `AppRun` | `platform` | `core`, `platform` |');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports where the owner list and the schema disagree, and counts nothing for a model with no owner', () => {
    const owners = `${OWNERS_HEADER}User\tusers\tauth\tlisted\t\nNode\tnode_rows\tnowhere\tlisted\t\nAppRun\tapp_runs\tplatform\tguessed\t\nGone\tgone\tcore\tlisted\t\n`;
    const root = fixture({ ...TABLE_TREE, 'scripts/modules/table-owners.tsv': owners });
    try {
      const t = buildReport(root).tables;
      expect(t.noOwnerRow).toEqual(['Unmapped']);
      expect(t.noModel).toEqual(['Gone']);
      expect(t.otherTable).toEqual([{ model: 'Node', list: 'node_rows', schema: 'nodes' }]);
      expect(t.unknownOwner).toEqual([{ model: 'Node', owner: 'nowhere' }]);
      expect(t.unknownBasis).toEqual([{ model: 'AppRun', basis: 'guessed' }]);
      // Node has no usable owner, so no cell names it; it is still listed as written from two folders
      expect(Object.keys(t.access).sort()).toEqual(['core|auth', 'core|platform', 'platform|auth', 'platform|platform']);
      expect(t.widest.find((x: { model: string }) => x.model === 'Node')).toEqual({ model: 'Node', owner: null, writingFolders: ['core', 'platform'] });
      const md = renderMarkdown(buildReport(root));
      expect(md).toContain('**1 model(s) have no row in the owner list:** `Unmapped`');
      expect(md).toContain('**1 owner row(s) name a model the schema does not have:** `Gone`');
      expect(md).toContain('**1 owner row(s) name another table than the schema:** `Node` (list: node_rows, schema: nodes)');
      expect(md).toContain('**1 owner row(s) name a folder that does not exist:** `Node` (nowhere)');
      expect(md).toContain('**1 owner row(s) have an unknown basis:** `AppRun` (guessed)');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('says so when the owner list is missing, and prints no table section for a tree with no schema', () => {
    const noOwners = fixture(TABLE_TREE);
    const noSchema = fixture(TREE);
    try {
      const t = buildReport(noOwners).tables;
      expect(t.ownersPresent).toBe(false);
      expect(t.access).toEqual({});
      expect(t.widest.map((x: { model: string }) => x.model)).toEqual(['AppRun', 'Node']);
      expect(renderMarkdown(buildReport(noOwners))).toContain('`scripts/modules/table-owners.tsv` is missing, so no table has an owner (4 models).');
      expect(buildReport(noSchema).tables).toBeNull();
      expect(renderMarkdown(buildReport(noSchema))).not.toContain('### Table access');
    } finally {
      rmSync(noOwners, { recursive: true, force: true });
      rmSync(noSchema, { recursive: true, force: true });
    }
  });

  it('every owner in the list of this repository is a known folder with a known basis', () => {
    const rows = readFileSync(join(REPO_ROOT, 'scripts', 'modules', 'table-owners.tsv'), 'utf8').split('\n').slice(1).filter((l) => l.trim());
    expect(rows.length).toBeGreaterThan(150);
    for (const row of rows) {
      const [model, table, owner, basis] = row.split('\t');
      expect(model && table, row).toBeTruthy();
      expect(FOLDERS, row).toContain(owner);
      expect(OWNER_BASES, row).toContain(basis);
      // a row that waits for a choice says what the choice is
      if (basis === 'open') expect(row.split('\t')[4]?.length ?? 0, row).toBeGreaterThan(20);
    }
    expect(new Set(rows.map((r) => r.split('\t')[0])).size).toBe(rows.length);
  });

  it('the text scanner finds the same table access as the TypeScript parser in every source file of this repository', () => {
    const models = modelsOf(readFileSync(join(REPO_ROOT, 'prisma', 'schema.prisma'), 'utf8')) as Array<{ model: string; table: string }>;
    expect(models.length).toBeGreaterThan(150);
    const scan = tableAccessScanner(models);
    const byClientName = new Map(models.map(({ model }) => [model[0]!.toLowerCase() + model.slice(1), model]));
    const methods = new Map<string, string>([...WRITE_METHODS.map((m: string) => [m, 'write'] as const), ...READ_METHODS.map((m: string) => [m, 'read'] as const)]);

    const files: string[] = [];
    const walk = (rel: string): void => {
      for (const e of readdirSync(join(REPO_ROOT, rel), { withFileTypes: true })) {
        if (e.isDirectory()) {
          if (e.name !== 'generated' && e.name !== 'node_modules') walk(`${rel}/${e.name}`);
        } else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts') && !isTest(e.name)) files.push(`${rel}/${e.name}`);
      }
    };
    walk('src');

    // The parser's reading: a call `<anything>.<model>.<method>(…)`, and SQL only inside a string or template literal.
    const viaCompiler = (path: string, text: string): string[] => {
      const found = new Set<string>();
      const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isPropertyAccessExpression(node.expression.expression)) {
          const model = byClientName.get(node.expression.expression.name.text);
          const kind = methods.get(node.expression.name.text);
          if (model && kind) found.add(`${model}:${kind}`);
        }
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
          for (const x of scan(node.getText(sf).replace(/\n/g, ' ')) as Array<{ model: string; kind: string }>) found.add(`${x.model}:${x.kind}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return [...found].sort();
    };

    const differing: string[] = [];
    let pairs = 0;
    for (const path of files) {
      const text = readFileSync(join(REPO_ROOT, path), 'utf8');
      const mine = (scan(text) as Array<{ model: string; kind: string }>).map((x) => `${x.model}:${x.kind}`).sort();
      const theirs = viaCompiler(path, text);
      pairs += theirs.length;
      if (JSON.stringify(mine) !== JSON.stringify(theirs)) {
        const only = (a: string[], b: string[]): string[] => a.filter((x) => !b.includes(x));
        differing.push(`${path}: scanner only [${only(mine, theirs).join(', ')}], parser only [${only(theirs, mine).join(', ')}]`);
      }
    }
    expect(differing).toEqual([]);
    expect(pairs).toBeGreaterThan(2000);
  }, 120_000);
});

// ── #6867: the tests of each folder that import the composition ──────────────────────────────────────────────────────

describe('#6867 module boundary report: tests that import the composition', () => {
  // every folder is counted here; the check holds auth and core only
  const COMPOSITION_TREE = {
    'src/shared/lib/id.ts': 'export const id = 1;\n',
    'src/modules/core/lib/node.ts': 'export const node = 1;\n',
    'src/composition/server.ts': "import { node } from '../modules/core/lib/node.js';\nexport const server = node;\n",
    'src/composition/test/startServerFixture.ts': "import { server } from '../server.js';\nexport const start = () => server;\n",
    'src/composition/test/names.ts': 'export const names = [];\n',
    'src/composition/server.test.ts': "import { server } from './server.js';\nexport const t = server;\n",
    // core: one direct, one through the fixture, one through a helper of its own that imports the fixture, two that do not
    'src/modules/core/lib/direct.test.ts': "import { server } from '../../../composition/server.js';\nexport const t = server;\n",
    'src/modules/core/lib/fixture.test.ts': "import { start } from '../../../composition/test/startServerFixture.js';\nexport const t = start;\n",
    'src/modules/core/test/boot.ts': "import { start } from '../../../composition/test/startServerFixture.js';\nexport const boot = start;\n",
    'src/modules/core/lib/chain.test.ts': "import { boot } from '../test/boot.js';\nexport const t = boot;\n",
    'src/modules/core/lib/own.test.ts': "import { node } from './node.js';\nexport const t = node;\n",
    'src/modules/core/lib/names.test.ts': "import { names } from '../../../composition/test/names.js';\n// import '../../../composition/server.js';\nexport const t = names;\n",
    // auth: one of one, type-only. platform: one of one; it is counted like the others and the check does not hold it
    'src/modules/auth/lib/user.test.ts': "import type { server } from '../../../composition/server.js';\nexport type T = typeof server;\n",
    'src/modules/platform/lib/app.test.ts': "import { start } from '../../../composition/test/startServerFixture.js';\nexport const t = start;\n",
    'src/shared/lib/id.test.ts': "import { id } from './id.js';\nexport const t = id;\n",
    // a mock written as vi.mock(import('…')) is a mock for the check and not an import: this core test has no count
    'src/modules/core/lib/mocked.test.ts': "import { vi } from 'vitest';\nvi.mock(import('../../../composition/server.js'));\nexport const t = 1;\n",
  };

  it('counts, per folder, the test files that import a source file of the composition, themselves or through a test helper', () => {
    const root = fixture(COMPOSITION_TREE);
    try {
      const r = buildReport(root);
      expect(r.testComposition).toEqual({
        total: 5,
        heldFolders: ['auth', 'core'],
        perFolder: { shared: 0, auth: 1, core: 3, specs: 0, platform: 1, proj: 0, team: 0, chatbot: 0, analytics: 0, fed: 0, billing: 0, 'tools/gh': 0 },
        // #9491: this tree has no memory-only server, so nothing is free
        memoryOnlyClosure: { compositionFiles: [], escapes: [] },
      });
      expect(r.perFolder.core.tests).toBe(6);
      expect(r.perFolder.composition.tests).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('prints the number of each folder beside its test files, which folders the check holds, and the sum', () => {
    const root = fixture(COMPOSITION_TREE);
    try {
      const text = renderMarkdown(buildReport(root));
      expect(text).toContain('### Tests that import the composition');
      expect(text).toContain('**5 of the 9 test files outside `src/composition` import a source file of it**');
      expect(text).toContain('import the composition (a type-only import counts)');
      expect(text).not.toContain('cannot run without the whole server');
      expect(text).toContain('The boundary check holds the number of `auth` and `core` per file');
      expect(text).toContain(
        '| Folder | Test files | Import the composition | Held by the check |\n|---|---|---|---|\n| `shared` | 1 | 0 | no |\n| `auth` | 1 | 1 | yes |\n| `core` | 6 | 3 | yes |\n| `specs` | 0 | 0 | no |\n| `platform` | 1 | 1 | no |\n',
      );
      expect(text).toContain('| **Total** | 9 | 5 | |');
      expect(text).not.toMatch(/\| `composition` \| 1 \| \d+ \|/);
      const run = spawnSync('node', [SCRIPT, '--root', root, '--json'], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL' });
      expect(run.status).toBe(0);
      const json = JSON.parse(run.stdout);
      expect(json.testComposition.total).toBe(5);
      expect(json.testComposition.heldFolders).toEqual(['auth', 'core']);
      expect(json.testComposition).not.toHaveProperty('held');
      expect(json.testComposition.perFolder.platform).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);

  it('reads a vi.mock(import(…)) as the check does: a mock, not an import', () => {
    expect(importsOf("vi.mock(import('./a.js'));\nvi.doMock( import('./b.js') );\nconst c = await import('./c.js');")).toEqual([{ spec: './c.js', typeOnly: false }]);
    // a wrapped call too, and an import on the next line that is not an argument of the mock
    expect(importsOf("vi.mock(\n  import('./a.js'),\n);\nvi.mock('./z.js');\nconst d = await import('./d.js');")).toEqual([{ spec: './d.js', typeOnly: false }]);
  });

  // #7547 item 1: how a mock's argument is written must not change what the scanner counts. Each text is read by the scanner and by the check's
  // parser, and both must give the same imports.
  it.each([
    ['a block comment between the paren and the import', "vi.mock(/* c */ import('./a.js'));", []],
    ['a line comment between them', "vi.mock(// c\n  import('./a.js'));", []],
    ['a long comment on its own lines between them', `vi.mock(\n  /* ${'x'.repeat(200)} */\n  import('./a.js'));`, []],
    ['several comments', "vi.doMock( /* a */ /* b */ // c\n import('./a.js'), );", []],
    ['an awaited import, which is an argument that is no mock target', "vi.mock(await import('./a.js'));", ['./a.js']],
    ['an import in the factory of a mock by name', "vi.mock('./z.js', () => import('./a.js'));", ['./a.js']],
    ['an import after a comment that merely follows a mock', "vi.mock('./z.js'); /* c */ const a = import('./a.js');", ['./a.js']],
    ['a plain mock by import', "vi.mock(import('./a.js'));", []],
  ])('the scanner reads %s as the check\'s parser does', (_name, text, expected) => {
    const mine = (importsOf(text) as Array<{ spec: string }>).map((i) => i.spec).sort();
    const theirs = [...(tiesOf(text, 'x.test.ts') as { imports: string[] }).imports].sort();
    expect(theirs).toEqual(expected);
    expect(mine).toEqual(theirs);
  });

  // The comment patterns are read in time linear in the text. The texts run in a child process that is killed at its time limit, so a pattern that
  // backtracks fails this test by its exit status and does not hang the worker; the child times each text itself, and the bound (a second for
  // texts that take milliseconds) is a hundred times what a linear scan needs, so only a change in kind fails it (#7849).
  const timeTexts = (texts: Record<string, string>): { status: number | null; ms: Record<string, number> } => {
    const program = `import { importsOf } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};
      const texts = JSON.parse(await new Promise((done) => { let d = ''; process.stdin.on('data', (c) => { d += c; }); process.stdin.on('end', () => done(d)); })); const ms = {};
      for (const [name, text] of Object.entries(texts)) { const t = performance.now(); importsOf(text); ms[name] = performance.now() - t; }
      console.log(JSON.stringify(ms));`;
    const run = spawnSync('node', ['--input-type=module', '-e', program], { input: JSON.stringify(texts), encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL' });
    return { status: run.status, ms: run.status === 0 ? JSON.parse(run.stdout) : {} };
  };
  it('reads long runs of comments in every place a comment may sit in time linear in their length', () => {
    const run = timeTexts({
      'line comments in an import list, no from': `import {\n${'a, // c\n'.repeat(6000)}}\n`,
      'unclosed block comments in an import list': `import {\n${'/* a '.repeat(8000)}\n} nofrom`,
      'unclosed block comments before an import call': `vi.mock(${'/* '.repeat(8000)}\nimport('./a.js')`,
      'slashes in an import list': `import { ${'//'.repeat(8000)}\n} from './x.js'`,
      'doc comments between enum members (the statement pattern)': `export enum E {\n${'  /** d */\n  M,\n'.repeat(5000)}  Z = 'z',\n}\n`,
      'adjacent doc comments before an import call (the trivia pattern)': `${'/** d */\n'.repeat(6000)}foo(import('./a.js'));\n`,
      'comments after the keyword, around from and before a bare string': `import${' /* c */'.repeat(4000)} a from${' /* c */'.repeat(4000)} './x.js';\nimport${' // c\n'.repeat(4000)} './y.js';\n`,
    });
    expect(run.status, 'the child was killed or failed').toBe(0);
    for (const [name, ms] of Object.entries(run.ms)) expect(ms, name).toBeLessThan(1000);
    expect(Object.keys(run.ms)).toHaveLength(7);
  }, SPAWNING_CASE_TIMEOUT_MS);

  it('scans every source file of this repository in time linear in its size', () => {
    const all: string[] = [];
    walk(REPO_ROOT, 'src', all);
    const files = all.filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'));
    expect(files.length).toBeGreaterThan(3000);
    const texts = files.map((f) => readFileSync(join(REPO_ROOT, f), 'utf8'));
    const started = performance.now();
    for (const text of texts) importsOf(text);
    // about 0.2 s here; a pattern that backtracks on ordinary comments took 3 s (#7832, Billie) and worse on the next comment
    expect(performance.now() - started).toBeLessThan(2000);
  }, 60_000);

  // #7849: a comment where the parser reads trivia, in a statement. Each text is read by the scanner and by the check's parser, and both give the one import.
  it.each([
    ['between from and the string', "import a from /* c */ './x.js';"],
    ['after from, as a line comment', "import { a } from // c\n  './x.js';"],
    ['before the string of a bare import', "import /* c */ './x.js';"],
    ['after export', "export /* c */ * from './x.js';"],
    ['around the list and from', "import /* c */ a /* d */ from /* e */ './x.js';"],
    ['between type and the list', "import type /* c */ { A } from './x.js';"],
    ['in an export list', "export {\n  a, // c\n} from './x.js';"],
    ['quoted after the statement', "import a from './x.js'; // from './no.js'"],
  ])('the scanner reads a comment %s as the check\'s parser does', (_name, text) => {
    const mine = (importsOf(text) as Array<{ spec: string }>).map((i) => i.spec);
    expect((tiesOf(text, 'x.test.ts') as { imports: string[] }).imports).toEqual(['./x.js']);
    expect(mine).toEqual(['./x.js']);
  });

  // #7849: how far back a mock's opening is looked for is a limit (README, MOCK_LOOKBACK): a comment under it is read through, one over it is not.
  it('reads a comment between vi.mock( and import( up to 2000 characters, and counts the mock as an import beyond that, as the README says', () => {
    const mocked = (n: number) => `vi.mock(/*${'x'.repeat(n)}*/ import('./a.js'));`;
    expect(importsOf(mocked(1900))).toEqual([]);
    expect((tiesOf(mocked(1900), 'x.test.ts') as { mocks: string[] }).mocks).toEqual(['./a.js']);
    expect(importsOf(mocked(2100))).toEqual([{ spec: './a.js', typeOnly: false }]);
    expect((tiesOf(mocked(2100), 'x.test.ts') as { mocks: string[] }).mocks).toEqual(['./a.js']);
  });

  // #7547 item 2: an import list with a comment in it is read by the scanner as by the parser (it was an undercount: the statement was missed).
  it('reads an import list that holds a line or a block comment', () => {
    expect(importsOf("import {\n  a, // c\n  b, /* d */ c,\n} from './x.js';\nconst s = 1; // import y from './no.js'\n")).toEqual([{ spec: './x.js', typeOnly: false }]);
  });

  it('the report counts the same test files per folder as the check on this repository', () => {
    const report = buildReport(REPO_ROOT).testComposition.perFolder as Record<string, number>;
    const { held, reported } = countTree(REPO_ROOT).testComposition as { held: Record<string, number>; reported: Record<string, number> };
    const checked = { ...held, ...reported };
    const fromReport = Object.fromEntries(Object.entries(report).filter(([, n]) => n > 0));
    const fromCheck = Object.fromEntries(Object.entries(checked).filter(([, n]) => n > 0));
    expect(fromReport).toEqual(fromCheck);
    expect(Object.keys(fromReport).length).toBeGreaterThan(0);
  }, 120_000);
});

// #7729: `spawnSync` and `execFileSync` block the event loop, so a case's own limit cannot interrupt a child that hangs: every
// call here carries its own `timeout` and SIGKILL, and the per-case limit is named as in check-boundaries.test.ts.
describe('#9491 (A1 of #9490) the memory-only composition is free for the tests of auth and core', () => {
  const TREE_9491 = {
    'src/shared/lib/db.ts': 'export const db = 1;\n',
    'src/modules/core/lib/node.ts': 'export const node = 1;\n',
    'src/composition/server.ts': "import { node } from '../modules/core/lib/node.js';\nexport const server = node;\n",
    'src/composition/lib/serve.ts': "import { db } from '../../shared/lib/db.js';\nexport const serve = db;\n",
    'src/composition/memoryOnly/server.ts': "import { node } from '../../modules/core/lib/node.js';\nimport { serve } from '../lib/serve.js';\nexport const memoryOnly = [node, serve];\n",
    'src/modules/core/lib/free.test.ts': "import { memoryOnly } from '../../../composition/memoryOnly/server.js';\nexport const t = memoryOnly;\n",
    'src/modules/core/lib/closure.test.ts': "import { serve } from '../../../composition/lib/serve.js';\nexport const t = serve;\n",
    'src/modules/core/lib/whole.test.ts': "import { server } from '../../../composition/server.js';\nexport const t = server;\n",
    // a test of a folder the check does not hold is counted as before: the free closure is for auth and core alone
    'src/modules/platform/lib/app.test.ts': "import { memoryOnly } from '../../../composition/memoryOnly/server.js';\nexport const t = memoryOnly;\n",
  };

  it('counts, as the check does, only the auth and core tests that reach a composition file outside the memory-only closure', () => {
    const root = fixture(TREE_9491);
    try {
      const r = buildReport(root);
      expect(r.testComposition.perFolder.core).toBe(1);
      expect(r.testComposition.perFolder.platform).toBe(1);
      expect(r.testComposition.memoryOnlyClosure).toEqual({ compositionFiles: ['src/composition/lib/serve.ts', 'src/composition/memoryOnly/server.ts'], escapes: [] });
      expect(countTree(root).testComposition.held.core).toBe(1);
      expect(renderMarkdown(r)).toContain("The memory-only server's closure (2 composition files) is free for the tests of `auth` and `core` (#9491).");
      expect(renderMarkdown(r)).not.toContain('The closure reaches');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('says in the markdown, naming each edge, when the closure escapes, as the check fails on it (#9507 blind F6)', () => {
    const root = fixture({ ...TREE_9491, 'src/modules/platform/lib/app.ts': 'export const app = 1;\n', 'src/composition/lib/serve.ts': "import { app } from '../../modules/platform/lib/app.js';\nexport const serve = app;\n" });
    try {
      const text = renderMarkdown(buildReport(root));
      expect(text).toContain('**The closure has 1 import edge(s) to a file outside `shared`, `auth`, `core` and the composition, so the boundary check fails');
      expect(text).toContain('- `src/composition/lib/serve.ts -> src/modules/platform/lib/app.ts`');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('on the real tree, the memory-only closure reaches no module above core', () => {
    const all: string[] = [];
    walk(REPO_ROOT, 'src', all);
    const files = new Set(all);
    const importedBy = (path: string) => importsOf(readFileSync(join(REPO_ROOT, path), 'utf8')).map(({ spec }) => resolveImport(path, spec, files)).filter((to): to is string => Boolean(to));
    const { compositionFiles, escapes } = memoryOnlyClosureOf(all, importedBy);
    expect(escapes).toEqual([]);
    expect(compositionFiles).toContain('src/composition/memoryOnly/server.ts');
    expect(compositionFiles).not.toContain('src/composition/server.ts');
    expect(compositionFiles).not.toContain('src/composition/api/graphql/schema/resolvers.ts');
  });
});

describe('this file bounds its children (#7729)', () => {
  const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  it('every child process carries its own timeout and SIGKILL', () => {
    const calls = source.split('\n').filter((l) => /\b(spawnSync|execFileSync)\(/.test(l) && !/^import /.test(l));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((l) => !/timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL'/.test(l))).toEqual([]);
  });
  it('names the per-case limit SPAWNING_CASE_TIMEOUT_MS, as the sibling file does', () => {
    expect(source).toContain('const SPAWNING_CASE_TIMEOUT_MS =');
    expect(source).not.toContain(['SPAWNS', 'TIMEOUT', 'MS'].join('_')); // joined, so this line does not match itself
  });
});
