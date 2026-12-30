/**
 * #6153: the module boundary check. The counts per file may only fall. A fixture tree pins the counting rules and the
 * three verdicts (holds, rose, stale), and fixture texts pin what is a tie and what is not.
 *
 * NO TEST HERE READS THE REAL TREE'S COUNTS. The real tree is judged by its own required check, `module-boundaries`
 * (#6868), and this suite runs in the required `test` job, so it must not compare the tree with the stored numbers
 * (that is the workflow step's work): one outcome, one check. The check reads files with the compiler's parser, so
 * there is no reading of its own to hold against one either. The tests of `report-boundaries.test.ts` that read the
 * real tree compare the report with the check's parser, never with the stored numbers.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KINDS, compare, countTree, mocksOf, parseBaseline, renderBaseline, tableAccessOf, tiesOf, unreadOf } from './check-boundaries.mjs';
import { buildReport, folderOf, isSourceTs, isTest, walk } from './report-boundaries.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');
const SCRIPT = join(HERE, 'check-boundaries.mjs');

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'boundary-check-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** The limit of a whole case that starts several node processes, not of each one: more than the default 5 s on a busy runner. */
const SPAWNING_CASE_TIMEOUT_MS = 30_000;
/** The limit of one child. `spawnSync` blocks the event loop, so the case's limit cannot interrupt a child that hangs (#7690). */
const CHILD_TIMEOUT_MS = 10_000;

const run = (root: string, ...args: string[]) => spawnSync('node', [SCRIPT, '--root', root, ...args], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL' });
const baselineOf = (root: string) => readFileSync(join(root, 'scripts/modules/boundary-baseline.tsv'), 'utf8');
const rows = (counts: Map<string, number>) => Object.fromEntries([...counts].sort());

const TREE: Record<string, string> = {
  'src/shared/lib/db.ts': 'export const db = 1;\n',
  'src/modules/auth/lib/user.ts': "import { db } from '../../../shared/lib/db.js';\nexport const user = db;\n",
  // core -> auth is allowed. core -> platform is not: two files, one of them type-only, and one named twice.
  'src/modules/core/lib/node.ts':
    "import { user } from '../../auth/lib/user.js';\nimport { app } from '../../platform/lib/app.js';\nimport { app as again } from '../../platform/lib/app.js';\n" +
    "import type { Run } from '../../platform/lib/run.js';\nexport const node = [user, app, again] as unknown as Run;\n",
  'src/modules/platform/lib/app.ts': "import { node } from '../../core/lib/node.js';\nexport const app = node;\n",
  'src/modules/platform/lib/run.ts': 'export type Run = { id: string };\n',
  'src/modules/platform/test/factory.ts': 'export const makeApp = () => 1;\n',
  'src/modules/team/lib/host.ts': "export const load = () => import('../../core/lib/node.js');\n",
  'src/composition/server.ts': "import { app } from '../modules/platform/lib/app.js';\nexport const server = app;\n",
  // A core test: platform's source file counts as test-import; composition, a test helper and another test file do not.
  // Importing the composition makes it one test-composition (#6867).
  'src/modules/core/lib/node.test.ts':
    "import { server } from '../../../composition/server.js';\nimport { makeApp } from '../../platform/test/factory.js';\n" +
    "import { app } from '../../platform/lib/app.js';\nimport { user } from '../../auth/lib/user.js';\nimport './other.test.js';\n" +
    "vi.mock('../../platform/lib/run.js', () => ({}));\nvi.doMock(\"../../auth/lib/user.js\");\nvi.mock(import('../../team/lib/host.js'));\n" +
    "vi.mock('../../../shared/lib/db.js');\nvi.mock('../../../composition/server.js');\nvi.mock('./node.js');\n" +
    "// vi.mock('../../platform/lib/app.js');\nexport const t = [server, makeApp, app, user];\n",
  'src/modules/core/lib/other.test.ts': 'export const o = 1;\n',
  // A platform test may import core (below it) and mocks it: the import is free, the mock of another module counts.
  'src/modules/platform/lib/app.test.ts': "import { node } from '../../core/lib/node.js';\nvi.mock('../../core/lib/node.js');\nexport const t = node;\n",
};

describe('#6153 module boundary check', () => {
  it('counts imported files per file, by the three rules', () => {
    const root = fixture(TREE);
    try {
      expect(rows(countTree(root).counts)).toEqual({
        'import\tsrc/modules/core/lib/node.ts': 2,
        'test-composition\tsrc/modules/core/lib/node.test.ts': 1,
        'test-import\tsrc/modules/core/lib/node.test.ts': 1,
        'test-mock\tsrc/modules/core/lib/node.test.ts': 3,
        'test-mock\tsrc/modules/platform/lib/app.test.ts': 1,
      });
      expect(countTree(root).why.get('test-mock\tsrc/modules/core/lib/node.test.ts')).toEqual([
        'src/modules/auth/lib/user.ts',
        'src/modules/platform/lib/run.ts',
        'src/modules/team/lib/host.ts',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads vi.mock and vi.doMock in their three forms and leaves a commented one out', () => {
    expect(mocksOf("vi.mock('./a.js');\n  vi.doMock(\"../b.js\", () => ({}));\nvi.mock(import('./c.js'));\n// vi.mock('./d.js');\n/**\n * vi.mock('./e.js')\n */\nvi.mock('pkg');\n")).toEqual(['./a.js', '../b.js', './c.js']);
    // `vi.mock(import('…'))` names a module to replace; it is not an import of it. A plain `import('…')` beside it is one.
    expect(tiesOf("vi.mock(import('./c.js'));\nconst m = await import('./d.js');\n")).toEqual({ imports: ['./d.js'], mocks: ['./c.js'] });
    // only `vi`'s own method, with a literal argument
    expect(tiesOf("other.vi.mock('./a.js');\nhelper.mock('./c.js');\nvi.mocked(fn);\nvi.mock(name);\nvi\n  .mock('./b.js');\n")).toEqual({ imports: [], mocks: ['./b.js'] });
  });

  it('counts a tie only where it is code: not in a comment, a string, a template or a regular expression', () => {
    // These were the cases of a text lexer the check had first. The parser reads them all; they stay as pins.
    // a block comment whose lines carry no leading star, and a line comment after code
    expect(tiesOf("/*\nvi.mock('./a.js');\nimport { x } from './b.js';\n  require('./c.js')\n*/\nconst y = 1; // import './d.js'\n")).toEqual({ imports: [], mocks: [] });
    // a string and a template that quote code, with an escaped quote and an escaped backtick on the way
    expect(tiesOf("const a = 'vi.mock(\"./a.js\")';\nconst b = \"it\\'s import('./b.js')\";\nconst c = `\nimport { x } from './c.js';\nvi.mock('./d.js');\n\\` still text: require('./e.js')\n`;\n")).toEqual({ imports: [], mocks: [] });
    // inside `${ … }` it is code again, and after it text again; a template nested in the expression is text
    expect(tiesOf("const t = `a ${await import('./real.js')} import('./text.js') ${fn(`require('./inner.js') ${{ k: require('./deep.js') }.k}`)} vi.mock('./t.js')`;\nvi.mock('./after.js');\n")).toEqual({
      imports: ['./real.js', './deep.js'],
      mocks: ['./after.js'],
    });
    // a regular expression holding a quote does not open a string; a division does not open a regular expression
    expect(tiesOf("const re = /['\"`]/g;\nimport './a.js';\nconst q = total / count; const p = (a + b) / 2; import './b.js';\nconst r = x.replace(/\\/\\*[^/]*'/, ''); import './c.js';\n")).toEqual({
      imports: ['./a.js', './b.js', './c.js'],
      mocks: [],
    });
    // a division before a string that holds a slash: read as a regular expression it would swallow the quote
    expect(tiesOf("const q = a / b; const s = '/'; import './a.js';\n")).toEqual({ imports: ['./a.js'], mocks: [] });
    // a brace inside `${ … }` does not end it: what follows the object is still code
    expect(tiesOf("const t = `${[{ a: 1 }, await import('./a.js')]} import('./text.js')`;\n")).toEqual({ imports: ['./a.js'], mocks: [] });
    // after the head of `if`, `while`, `for` or `with` a statement follows, so `/` opens a regular expression there;
    // after any other `)` it divides
    expect(tiesOf("if (x) /'/.test(s); import './a.js';\nwhile (y) /\"/.exec(s); import './b.js';\nfor (const z of zs) /`/.test(z); import './c.js';\n").imports).toEqual(['./a.js', './b.js', './c.js']);
    expect(tiesOf("const r = fn(a) / 2; const s = '/'; import './a.js';\nconst t = (await get()) / n; const u = \"/\"; import './b.js';\n").imports).toEqual(['./a.js', './b.js']);
    // a property named like a head keyword is not one, and a comment between the keyword and its `(` changes nothing
    expect(tiesOf("const r = obj.if(a) / 2; const s = '/'; import './a.js';\nif /* c */ (x) /'/.test(s); import './b.js';\n").imports).toEqual(['./a.js', './b.js']);
    // a postfix `++`, `--` or `!` leaves a value, so `/` divides; a keyword that is a property name is a value too
    expect(tiesOf("const a = n++ / 2; const s = '/'; import './a.js';\nconst b = m-- / 2; const t = '/'; import './b.js';\nconst c = total! / 2; const u = '/'; import './c.js';\nconst d = gen.return / 2; const v = '/'; import './d.js';\n").imports).toEqual([
      './a.js',
      './b.js',
      './c.js',
      './d.js',
    ]);
    // `}` leaves a value when its `{` opened an object, so `/` divides; after a block or a body it opens a regular expression
    expect(
      tiesOf(
        "const v = <any>{} / 2; import './a.js';\nconst w = ({ a: 1 }) / 2; const s = '/'; import './b.js';\nconst x = [{ a: 1 }.a / 2, '/']; import './c.js';\n" +
          "const y = fn({ a: { b: 1 } }.a.b / 2, '/'); import './d.js';\nconst z = `${{ a: 1 }.a / 2} ${'/'}`; import './e.js';\n",
      ).imports,
    ).toEqual(['./a.js', './b.js', './c.js', './d.js', './e.js']);
    expect(
      tiesOf(
        "if (x) { y(); } /'/.test(s); import './a.js';\nfunction f() { return 1; } /'/.test(s); import './b.js';\nconst g = () => { h(); }; /'/.test(s); import './c.js';\n" +
          "try { a(); } finally { b(); } /'/.test(s); import './d.js';\nif (x) { y(); } else { z(); } /'/.test(s); import './e.js';\nclass K { m() { return 1; } } /'/.test(s); import './f.js';\n",
      ).imports,
    ).toEqual(['./a.js', './b.js', './c.js', './d.js', './e.js', './f.js']);
    // and the operator forms still open a regular expression
    expect(tiesOf("const a = x !== /'/.test(s); import './a.js';\nconst b = !/'/.test(s); import './b.js';\nconst c = () => { return /'/.test(s); }; import './c.js';\n").imports).toEqual(['./a.js', './b.js', './c.js']);
    // `//` inside a string is not a comment
    expect(tiesOf("const u = 'http://host/x'; import './a.js';\n")).toEqual({ imports: ['./a.js'], mocks: [] });
    // a type literal is not an object and a labelled or a `case` block is not one either: a regular expression that
    // starts the next statement is read as one (three forms a text lexer gets wrong)
    expect(
      tiesOf(
        "async function f(p: { a: number }): Promise<{ b: number }> { return g(p); }\n/'/.test(s); import './a.js';\n" +
          "const n = (v as { k: number }).k / 2; const s = '/'; import './b.js';\nouter: { break outer; }\n/'/.test(s); import './c.js';\n" +
          "switch (x) { case 1: { y(); } }\n/'/.test(s); import './d.js';\n",
      ).imports,
    ).toEqual(['./a.js', './b.js', './c.js', './d.js']);
  });

  it('counts a statement wherever on its line it starts, in every static and dynamic form', () => {
    expect(tiesOf("export const x = 1; import '../../platform/lib/app.js';\n").imports).toEqual(['../../platform/lib/app.js']);
    expect(
      tiesOf(
        "import a from './a.js'; import * as b from './b.js'; import type { C } from './c.js';\nimport {\n  d,\n  type E,\n} from './d.js';\n" +
          "export * from './e.js'; export * as f from './f.js'; export { g } from './g.js'; export type { H } from './h.js';\n" +
          "type I = import('./i.js').I; const j = typeof import('./j.js'); const k = require('./k.js'); const l = await import('./l.js');\n",
      ).imports,
    ).toEqual(['./a.js', './b.js', './c.js', './d.js', './e.js', './f.js', './g.js', './h.js', './i.js', './j.js', './k.js', './l.js']);
    expect(tiesOf("import legacy = require('./m.js');\n").imports).toEqual(['./m.js']);
    // a `.test.mjs` file is read as JavaScript
    expect(tiesOf("import { a } from './a.js';\nvi.mock('./b.js');\nconst r = /'/.test(a); const s = require('./c.js');\n", 'x.test.mjs')).toEqual({ imports: ['./a.js', './c.js'], mocks: ['./b.js'] });
    // not imports: a method of that name, an export that is no re-export, a package, a non-literal argument
    expect(tiesOf("x.require('./a.js'); obj.import('./b.js'); export const from = './c.js'; import pkg from 'pkg'; import(name); import('./d.js', opts);\n").imports).toEqual([]);
    const root = fixture({ ...TREE, 'src/modules/core/lib/late.ts': "export const x = 1; import '../../platform/lib/app.js';\n" });
    try {
      expect(countTree(root).counts.get('import\tsrc/modules/core/lib/late.ts')).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a mock or an import written in a comment or a string of a test is not a rise', () => {
    const root = fixture(TREE);
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      run(root, '--rebuild');
      writeFileSync(
        join(root, 'src/modules/core/lib/doc.test.ts'),
        "/*\nvi.mock('../../platform/lib/run.js');\nimport { app } from '../../platform/lib/app.js';\n*/\nconst sample = `vi.mock('../../platform/lib/run.js')`;\nexport const s = \"import '../../platform/lib/app.js'\" + sample;\n",
      );
      const r = run(root);
      expect(r.stdout).toContain('Module boundaries hold');
      expect(r.status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('holds when every count equals its stored number, and --rebuild writes exactly that', () => {
    const root = fixture(TREE);
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      expect(run(root).status, 'no baseline is an error, not a pass').toBe(2);
      expect(run(root, '--rebuild').status).toBe(0);
      expect(baselineOf(root)).toBe(
        'kind\tfile\tcount\nimport\tsrc/modules/core/lib/node.ts\t2\ntest-import\tsrc/modules/core/lib/node.test.ts\t1\n' +
          'test-mock\tsrc/modules/core/lib/node.test.ts\t3\ntest-mock\tsrc/modules/platform/lib/app.test.ts\t1\n' +
          'test-composition\tsrc/modules/core/lib/node.test.ts\t1\n',
      );
      const again = run(root);
      expect(again.status).toBe(0);
      expect(again.stdout).toContain('Module boundaries hold');
      expect(again.stdout).toContain('Totals: import 2, test-import 1, test-mock 4.');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);

  it('fails when a count rises, for an old file and for a file with no row, and names what it reaches', () => {
    const root = fixture(TREE);
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      run(root, '--rebuild');
      // an old file gains a tie
      writeFileSync(join(root, 'src/modules/core/lib/node.ts'), TREE['src/modules/core/lib/node.ts'] + "import '../../team/lib/host.js';\n");
      // a new file starts with one
      writeFileSync(join(root, 'src/modules/auth/lib/fresh.ts'), "import { node } from '../../core/lib/node.js';\nexport const f = node;\n");
      const r = run(root);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('2 counts ROSE');
      expect(r.stdout).toContain('src/modules/core/lib/node.ts\n    imports of a folder its own folder may not import: 2 stored, 3 now.');
      expect(r.stdout).toContain('      src/modules/team/lib/host.ts');
      expect(r.stdout).toContain('src/modules/auth/lib/fresh.ts\n    imports of a folder its own folder may not import: 0 stored, 1 now.');
      const json = JSON.parse(run(root, '--json').stdout);
      expect(json.ok).toBe(false);
      expect(json.rises.map((x: { file: string }) => x.file)).toEqual(['src/modules/auth/lib/fresh.ts', 'src/modules/core/lib/node.ts']);
      // --lower cannot hide a rise: it changes nothing here and the check still fails
      const before = baselineOf(root);
      expect(run(root, '--lower').status).toBe(1);
      expect(baselineOf(root)).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);

  it('fails on a stored number the tree no longer reaches, and --lower keeps the gain without raising anything', () => {
    const root = fixture(TREE);
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      run(root, '--rebuild');
      // one tie leaves node.ts; the platform test is deleted; the core test gains a mock (a rise that --lower must not accept)
      writeFileSync(join(root, 'src/modules/core/lib/node.ts'), "import { app } from '../../platform/lib/app.js';\nexport const node = app;\n");
      rmSync(join(root, 'src/modules/platform/lib/app.test.ts'));
      const stale = run(root);
      expect(stale.status).toBe(1);
      expect(stale.stdout).toContain('2 stored numbers are higher than the tree');
      expect(stale.stdout).toContain('import\tsrc/modules/core/lib/node.ts\t2 -> 1');
      expect(stale.stdout).toContain('test-mock\tsrc/modules/platform/lib/app.test.ts\t1 -> 0');
      expect(stale.stdout).toContain('node scripts/modules/check-boundaries.mjs --lower');
      expect(run(root, '--lower').status).toBe(0);
      expect(baselineOf(root)).toBe(
        'kind\tfile\tcount\nimport\tsrc/modules/core/lib/node.ts\t1\ntest-import\tsrc/modules/core/lib/node.test.ts\t1\ntest-mock\tsrc/modules/core/lib/node.test.ts\t3\n' +
          'test-composition\tsrc/modules/core/lib/node.test.ts\t1\n',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);

  it('refuses a baseline it cannot read instead of reading a typo as zero', () => {
    expect(() => parseBaseline('file\tcount\n')).toThrow(/first line/);
    expect(() => parseBaseline('kind\tfile\tcount\nimport\tsrc/a.ts\n')).toThrow(/line 2/);
    expect(() => parseBaseline('kind\tfile\tcount\nimport\tsrc/a.ts\t0\n')).toThrow(/line 2/);
    expect(() => parseBaseline('kind\tfile\tcount\nimports\tsrc/a.ts\t1\n')).toThrow(/line 2/);
    expect(() => parseBaseline('kind\tfile\tcount\nimport\tsrc/a.ts\t1\nimport\tsrc/a.ts\t2\n')).toThrow(/repeats/);
    const rowsIn = parseBaseline('kind\tfile\tcount\ntest-mock\tsrc/b.test.ts\t2\nimport\tsrc/a.ts\t1\n');
    expect(renderBaseline(rowsIn)).toBe('kind\tfile\tcount\nimport\tsrc/a.ts\t1\ntest-mock\tsrc/b.test.ts\t2\n');
    expect(compare(new Map([['import\tsrc/a.ts', 1]]), rowsIn)).toEqual({ rises: [], falls: [{ kind: 'test-mock', file: 'src/b.test.ts', stored: 2, now: 0 }] });
  });

  it('runs when it is started through a symlink, and does not exit 0 without checking', () => {
    const root = fixture(TREE);
    try {
      const link = join(root, 'linked-check.mjs');
      symlinkSync(SCRIPT, link);
      // no baseline in the fixture: a run that checks exits 2 and says so; a run that did nothing would exit 0 in silence
      const r = spawnSync('node', [link, '--root', root], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL' });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('no baseline');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #6195: a source file the check does not read adds a tie with no count, so its presence fails the check.
  const TIE = "import { app } from '../../platform/lib/app.js';\nexport const x = app;\n";
  const unreadShapes: Array<[string, string, (root: string) => void]> = [
    ['a .ts file outside every module folder', 'src/stray.ts', (r) => writeFileSync(join(r, 'src/stray.ts'), TIE)],
    ['a .ts file in tools/ but outside tools/gh', 'src/tools/other/x.ts', (r) => put(r, 'src/tools/other/x.ts', TIE)],
    ['a file under a generated directory', 'src/modules/core/generated/x.ts', (r) => put(r, 'src/modules/core/generated/x.ts', TIE)],
    ['a file under src/generated beside prisma', 'src/generated/other/x.ts', (r) => put(r, 'src/generated/other/x.ts', TIE)],
    ['a data file under a generated directory', 'src/modules/core/generated/schema.json', (r) => put(r, 'src/modules/core/generated/schema.json', '{}\n')],
    ['a .tsx file', 'src/modules/core/lib/view.tsx', (r) => put(r, 'src/modules/core/lib/view.tsx', TIE)],
    ['a .mts file', 'src/modules/core/lib/m.mts', (r) => put(r, 'src/modules/core/lib/m.mts', TIE)],
    ['a .d.mts file', 'src/modules/core/lib/m.d.mts', (r) => put(r, 'src/modules/core/lib/m.d.mts', TIE)],
    ['a .cts file', 'src/modules/core/lib/c.cts', (r) => put(r, 'src/modules/core/lib/c.cts', TIE)],
    ['a symlink to a file', 'src/modules/core/lib/linked.ts', (r) => symlinkSync(join(r, 'src/modules/platform/lib/app.ts'), join(r, 'src/modules/core/lib/linked.ts'))],
    ['a symlink to a directory', 'src/modules/core/linkdir', (r) => symlinkSync(join(r, 'src/modules/platform/lib'), join(r, 'src/modules/core/linkdir'))],
  ];

  it.each(unreadShapes)('refuses %s and names it, in every mode, writing no baseline (#6195)', (_shape, path, add) => {
    const root = fixture(TREE);
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      expect(run(root, '--rebuild').status).toBe(0);
      const before = baselineOf(root) + 'import\tsrc/modules/core/lib/gone.ts\t1\n'; // a row --lower would remove
      writeFileSync(join(root, 'scripts/modules/boundary-baseline.tsv'), before);
      add(root);
      for (const args of [[], ['--lower'], ['--rebuild'], ['--json']]) {
        const r = run(root, ...args);
        expect(r.status, args.join()).toBe(2);
        expect(r.stderr).toContain(`  ${path}\n`);
        expect(r.stdout).not.toContain('Module boundaries hold');
        expect(baselineOf(root), args.join()).toBe(before);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);

  it('names every unread file at once (#6195)', () => {
    const root = fixture({ ...TREE, 'src/stray.ts': TIE, 'src/modules/core/lib/view.tsx': TIE });
    try {
      expect(() => countTree(root)).toThrow(/ {2}src\/modules\/core\/lib\/view\.tsx\n {2}src\/stray\.ts\n/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #6195: the refusal and the count decide from separate walks. A source file must be in exactly one of them.
  it('every source file under src/ is either counted or refused, never neither (#6195)', () => {
    const sources = [
      ...Object.keys(TREE),
      'src/stray.ts',
      'src/tools/gh/lib/a.ts',
      'src/tools/other/b.ts',
      'src/modules/core/generated/c.ts',
      'src/generated/other/d.ts',
      'src/generated/prisma-x/e.ts',
      'src/modules/core/lib/f.tsx',
      'src/modules/core/lib/g.mts',
      'src/modules/core/lib/h.cts',
      'src/modules/core/test/i.test.ts',
    ];
    const root = fixture({ ...TREE, ...Object.fromEntries(sources.map((f) => [f, TREE[f] ?? TIE])) });
    try {
      const walked: string[] = [];
      walk(root, 'src', walked);
      const counted = new Set(walked.filter((f) => folderOf(f) && (isSourceTs(f) || isTest(f))));
      const refused = new Set(unreadOf(root));
      expect(sources.filter((f) => counted.has(f) === refused.has(f))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('still passes with the Prisma client output, node_modules, data files and a .d.ts in a module (#6195)', () => {
    const root = fixture({
      ...TREE,
      'src/generated/prisma/index.js': 'module.exports = 1;\n',
      'src/generated/prisma/index.d.ts': 'export declare const p: number;\n',
      'src/generated/prisma/client.mts': 'export const c = 1;\n',
      'src/modules/core/node_modules/x/index.mts': 'export const n = 1;\n',
      'src/modules/core/lib/data.json': '{}\n',
      'src/modules/core/lib/query.graphql': 'query { a }\n',
      'src/README.md': '# src\n',
      'src/modules/core/lib/types.d.ts': 'export type T = string;\n',
    });
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      expect(run(root, '--rebuild').status).toBe(0);
      expect(run(root).status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);

  it('refuses to run without the parser instead of reading every file as holding no tie', () => {
    // the two scripts alone, in a directory from which no `typescript` package can be found
    const bare = mkdtempSync(join(tmpdir(), 'boundary-bare-'));
    const root = fixture(TREE);
    try {
      mkdirSync(join(bare, 'scripts/modules'), { recursive: true });
      for (const name of ['check-boundaries.mjs', 'report-boundaries.mjs']) writeFileSync(join(bare, 'scripts/modules', name), readFileSync(join(HERE, name)));
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      run(root, '--rebuild');
      const r = spawnSync('node', [join(bare, 'scripts/modules/check-boundaries.mjs'), '--root', root], { encoding: 'utf8', cwd: bare, timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL' });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('`typescript` package is not installed');
      expect(r.stdout).not.toContain('Module boundaries hold');
    } finally {
      rmSync(bare, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the workflow runs the check as its own step, with nothing that swallows its exit code', () => {
    const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/module-boundaries.yml'), 'utf8');
    const code = workflow
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
    expect(code).toMatch(/^ {8}run: node scripts\/modules\/check-boundaries\.mjs$/m);
    // the check needs the parser, so the install comes before it, and without any package's install script
    expect(code).toMatch(/^ {6}- run: pnpm install --frozen-lockfile --ignore-scripts$/m);
    expect(code.indexOf('pnpm install')).toBeLessThan(code.indexOf('check-boundaries.mjs'));
    expect(code).not.toMatch(/continue-on-error/);
    expect(code).not.toMatch(/check-boundaries\.mjs.*(\|\||;|&&)/);
  });

  it('reads more than the report where the report reads lines: the two numbers are not held equal', () => {
    // The report's scanner takes a static statement only at the start of a line; the check parses and takes it wherever it starts.
    // So the check can count a tie the report does not print, and no test may require the two totals to be equal: on
    // the real tree that would put a boundary outcome into the required `test` job.
    const root = fixture({ ...TREE, 'src/modules/core/lib/late.ts': "export const x = 1; import '../../platform/lib/app.js';\n" });
    try {
      const checked = [...countTree(root).counts].filter(([k]) => k.startsWith('import\t')).reduce((n, [, c]) => n + c, 0);
      expect(checked).toBe(3);
      expect(buildReport(root).notAllowed).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ── #6866: reads of a table a module above owns, and writes of another module's table ────────────────────────────────

const SCHEMA = ['User:users', 'Node:nodes', 'App:apps', 'AgentTask:agent_tasks'].map((m) => `model ${m.split(':')[0]} {\n  id String @id\n  @@map("${m.split(':')[1]}")\n}\n`).join('\n');
const OWNERS = 'model\ttable\towner\tbasis\tnote\nUser\tusers\tauth\tlisted\t\nNode\tnodes\tcore\tlisted\t\nApp\tapps\tplatform\tlisted\t\nAgentTask\tagent_tasks\tproj\tlisted\t\n';
/** A tree with a schema and its owners: `User` is auth's, `Node` core's, `App` platform's, `AgentTask` proj's. */
const TABLE_TREE: Record<string, string> = {
  'prisma/schema.prisma': SCHEMA,
  'scripts/modules/table-owners.tsv': OWNERS,
  'src/shared/lib/db.ts': 'export const db = {} as any;\n',
  // The four cases of #6866: platform reads proj's table (above it), reads core's (below), writes core's, writes its own.
  'src/modules/platform/lib/readsProj.ts': 'export const f = (db: any) => db.agentTask.findMany({});\n',
  'src/modules/platform/lib/readsCore.ts': 'export const f = (db: any) => db.node.findFirst({});\n',
  'src/modules/platform/lib/writesCore.ts': 'export const f = (tx: any) => tx.node.update({});\n',
  'src/modules/platform/lib/writesOwn.ts': 'export const f = (tx: any) => [tx.app.create({}), tx.app.findMany({})];\n',
};
const CLIENT_NAMES = new Map([['user', 'User'], ['node', 'Node'], ['app', 'App'], ['agentTask', 'AgentTask']]);
const tableRows = (root: string) => Object.fromEntries([...countTree(root).counts].filter(([key]) => key.startsWith('table-')).sort());

describe('#6866 the check counts table access across modules', () => {
  it('counts a read of a table a module above owns and a write of another module\'s table, and neither below nor at home', () => {
    const root = fixture(TABLE_TREE);
    try {
      expect(rows(countTree(root).counts)).toEqual({
        'table-read-up\tsrc/modules/platform/lib/readsProj.ts': 1,
        'table-write\tsrc/modules/platform/lib/writesCore.ts': 1,
      });
      expect(countTree(root).why.get('table-read-up\tsrc/modules/platform/lib/readsProj.ts')).toEqual(['AgentTask (proj)']);
      expect(countTree(root).why.get('table-write\tsrc/modules/platform/lib/writesCore.ts')).toEqual(['Node (core)']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('counts models per file: the same model once, each kind on its own, by the order the imports follow', () => {
    const root = fixture({
      ...TABLE_TREE,
      // two upward models read, one of them twice; a write of an upward table is a write, not a read
      'src/modules/core/lib/wide.ts': 'export const f = (db: any) => [db.app.findMany(), db.app.count(), db.agentTask.findUnique({}), db.agentTask.delete({}), db.user.findMany()];\n',
      // shared is below every module: every table is above it. The composition is above every module: it reads no
      // table "above", and a table it writes is still not its own.
      'src/shared/lib/peek.ts': 'export const f = (db: any) => db.user.count();\n',
      'src/composition/boot.ts': 'export const f = (db: any) => [db.agentTask.findMany(), db.user.upsert({})];\n',
      // sideways counts as above: specs may import core and auth, not platform
      'src/modules/specs/lib/side.ts': 'export const f = (db: any) => [db.app.findFirst(), db.node.findFirst()];\n',
      // a test file and a test helper are left out, as in the report
      'src/modules/core/lib/wide.test.ts': 'export const f = (db: any) => db.agentTask.create({});\n',
      'src/modules/core/test/factory.ts': 'export const f = (db: any) => db.agentTask.create({});\n',
    });
    try {
      expect(tableRows(root)).toEqual({
        'table-read-up\tsrc/modules/core/lib/wide.ts': 2,
        'table-read-up\tsrc/modules/platform/lib/readsProj.ts': 1,
        'table-read-up\tsrc/modules/specs/lib/side.ts': 1,
        'table-read-up\tsrc/shared/lib/peek.ts': 1,
        'table-write\tsrc/composition/boot.ts': 1,
        'table-write\tsrc/modules/core/lib/wide.ts': 1,
        'table-write\tsrc/modules/platform/lib/writesCore.ts': 1,
      });
      expect(countTree(root).why.get('table-read-up\tsrc/modules/core/lib/wide.ts')).toEqual(['AgentTask (proj)', 'App (platform)']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads a client call where it is code, on any receiver, and nothing else', () => {
    const of = (text: string) => tableAccessOf(text, 'x.ts', CLIENT_NAMES);
    // every receiver: a name, a property, `this`, a call, an optional chain, a chain over several lines
    expect(of('a.node.findMany(); ctx.db.user.count(); this.prisma.app.create({}); (await client()).agentTask.deleteMany(); tx?.node.update({});\ndb\n  .user\n  .upsert({});')).toEqual({
      reads: ['Node', 'User'],
      writes: ['AgentTask', 'App', 'Node', 'User'],
      rawSql: false,
    });
    // every read and write method the report names
    for (const method of ['findMany', 'findFirst', 'findUnique', 'findFirstOrThrow', 'findUniqueOrThrow', 'count', 'aggregate', 'groupBy']) {
      expect(of(`db.node.${method}({})`), method).toEqual({ reads: ['Node'], writes: [], rawSql: false });
    }
    for (const method of ['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'updateManyAndReturn', 'upsert', 'delete', 'deleteMany']) {
      expect(of(`db.node.${method}({})`), method).toEqual({ reads: [], writes: ['Node'], rawSql: false });
    }
    // not code: a comment, a string, a template's text, a regular expression
    expect(of("// db.node.update({})\n/* db.user.create({}) */\nconst a = 'db.node.update({})';\nconst b = `db.app.delete({})`;\nconst c = /db.node.update\\(/;\n")).toEqual({ reads: [], writes: [], rawSql: false });
    // code inside a template's expression is code
    expect(of('const a = `${await db.node.count()}`;')).toEqual({ reads: ['Node'], writes: [], rawSql: false });
    // not a client call: another method, a model the schema does not hold, the model with no method call, no receiver
    expect(of('db.node.findManyish(); db.widget.findMany(); const m = db.node; node.findMany(); db.node.findMany;')).toEqual({ reads: [], writes: [], rawSql: false });
  });

  it('reads a client call whose model access has a non-null assertion or parentheses around it, and not a model named by a string', () => {
    const of = (text: string) => tableAccessOf(text, 'x.ts', CLIENT_NAMES);
    expect(of('db.node!.update({}); (db.user).create({}); (db.app!).findMany({}); ((db.agentTask)!).deleteMany({});')).toEqual({
      reads: ['App'],
      writes: ['AgentTask', 'Node', 'User'],
      rawSql: false,
    });
    expect(of('(db.node as any).update({}); (db.user satisfies object).create({}); (<any>db.app).findMany({});')).toEqual({ reads: ['App'], writes: ['Node', 'User'], rawSql: false });
    expect(of("db['node'].update({}); db['user']!.create({});")).toEqual({ reads: [], writes: [], rawSql: false });
  });

  it('reads a client call whose method has a non-null assertion, parentheses or a cast around it (#7565)', () => {
    const of = (text: string) => tableAccessOf(text, 'x.ts', CLIENT_NAMES);
    expect(of('db.node.update!({});')).toEqual({ reads: [], writes: ['Node'], rawSql: false });
    expect(of('(db.node.update)({});')).toEqual({ reads: [], writes: ['Node'], rawSql: false });
    expect(of('(db.user.findMany as any)({}); ((db.app.create)!)({});')).toEqual({ reads: ['User'], writes: ['App'], rawSql: false });
    expect(of('(db.node.update satisfies unknown)({}); (<any>db.user.findMany)({});')).toEqual({ reads: ['User'], writes: ['Node'], rawSql: false });
    // the raw-SQL methods are read the same way
    expect(of('(db.$queryRaw)`select 1`; db.$executeRaw!`select 1`;')).toEqual({ reads: [], writes: [], rawSql: true });
    // still not a client call: another method, a model the schema does not hold
    expect(of('db.node.findManyish!(); (db.widget.findMany)();')).toEqual({ reads: [], writes: [], rawSql: false });
    // KNOWN LIMITS (#7620): both of these do call the method, and the checker does not read them, so neither is counted.
    // It reads only `<client>.<model>.<method>(...)`: not a method named by a key, not one invoked through `.call`.
    expect(of("(db.node['update'])({});")).toEqual({ reads: [], writes: [], rawSql: false });
    expect(of('db.node.update.call(db.node, {});')).toEqual({ reads: [], writes: [], rawSql: false });
  });

  it('refuses a model listed twice in the owners list, as it refuses a missing row', () => {
    const twice = fixture({ ...TABLE_TREE, 'scripts/modules/table-owners.tsv': `${OWNERS}Node\tnodes\tplatform\tlisted\t\n` });
    try {
      expect(() => countTree(twice)).toThrow(/Node.*more than one row in scripts\/modules\/table-owners\.tsv/s);
    } finally {
      rmSync(twice, { recursive: true, force: true });
    }
  });

  it('refuses a tree with no schema while it still has an owners list or a stored table row, and --lower deletes nothing', () => {
    const { 'prisma/schema.prisma': _schema, ...noSchema } = TABLE_TREE;
    const withOwners = fixture({ ...noSchema, 'scripts/modules/boundary-baseline.tsv': 'kind\tfile\tcount\n' });
    const { 'scripts/modules/table-owners.tsv': _owners, ...noOwners } = noSchema;
    const withRows = fixture(noOwners);
    try {
      const a = run(withOwners);
      expect(a.status).toBe(2);
      expect(a.stderr).toContain('prisma/schema.prisma');
      // no owners list, but a stored table row: --lower must not delete it
      mkdirSync(join(withRows, 'scripts/modules'), { recursive: true });
      const stored = 'kind\tfile\tcount\ntable-write\tsrc/modules/platform/lib/writesCore.ts\t1\n';
      writeFileSync(join(withRows, 'scripts/modules/boundary-baseline.tsv'), stored);
      const b = run(withRows, '--lower');
      expect(b.status).toBe(2);
      expect(b.stderr).toContain('prisma/schema.prisma');
      expect(readFileSync(join(withRows, 'scripts/modules/boundary-baseline.tsv'), 'utf8')).toBe(stored);
      // --rebuild must not write a baseline without the table rows either
      const c = run(withRows, '--rebuild');
      expect(c.status).toBe(2);
      expect(readFileSync(join(withRows, 'scripts/modules/boundary-baseline.tsv'), 'utf8')).toBe(stored);
    } finally {
      for (const root of [withOwners, withRows]) rmSync(root, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);

  it('does not parse raw SQL: it says how many source files call it, and counts none of it', () => {
    const of = (text: string) => tableAccessOf(text, 'x.ts', CLIENT_NAMES);
    expect(of('db.$queryRaw`SELECT 1 FROM nodes`').rawSql).toBe(true);
    expect(of("tx.$executeRawUnsafe('DELETE FROM nodes')").rawSql).toBe(true);
    expect(of('db.$queryRawUnsafe(sql); db.$executeRaw`UPDATE nodes SET x = 1`;')).toEqual({ reads: [], writes: [], rawSql: true });
    expect(of('db.$queryRawTyped(sqlFile)').rawSql).toBe(true);
    expect(of("// db.$queryRaw`x`\nconst s = 'db.$executeRaw';").rawSql).toBe(false);
    const root = fixture({
      ...TABLE_TREE,
      'src/modules/auth/lib/raw.ts': 'export const f = (db: any) => db.$executeRaw`DELETE FROM agent_tasks`;\n',
      'src/modules/auth/lib/raw2.ts': "export const f = (db: any) => db.$queryRawUnsafe('SELECT * FROM agent_tasks');\n",
      'src/modules/auth/lib/raw.test.ts': 'export const f = (db: any) => db.$executeRaw`DELETE FROM agent_tasks`;\n',
    });
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      expect(countTree(root).rawSqlFiles).toEqual(['src/modules/auth/lib/raw.ts', 'src/modules/auth/lib/raw2.ts']);
      expect(tableRows(root)).toEqual({ 'table-read-up\tsrc/modules/platform/lib/readsProj.ts': 1, 'table-write\tsrc/modules/platform/lib/writesCore.ts': 1 });
      expect(run(root, '--rebuild').status).toBe(0);
      const r = run(root);
      expect(r.stdout).toContain('Totals: import 0, test-import 0, test-mock 0.');
      expect(r.stdout).toContain('Table access: table-read-up 1, table-write 1. Raw SQL ($queryRaw, $executeRaw, their Unsafe forms and $queryRawTyped) is not parsed and not counted: 2 source files call it.');
      expect(JSON.parse(run(root, '--json').stdout)).toMatchObject({ ok: true, totals: { import: 0, 'table-read-up': 1, 'table-write': 1 }, rawSqlFileCount: 2 });
      expect(JSON.parse(run(root, '--json').stdout)).not.toHaveProperty('rawSqlFiles');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);

  it('holds with the stored numbers, fails when a file adds one upward read or one write, and names the model and its owner', () => {
    const root = fixture(TABLE_TREE);
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      expect(run(root, '--rebuild').status).toBe(0);
      expect(baselineOf(root)).toBe('kind\tfile\tcount\ntable-read-up\tsrc/modules/platform/lib/readsProj.ts\t1\ntable-write\tsrc/modules/platform/lib/writesCore.ts\t1\n');
      expect(run(root).status).toBe(0);
      // a new file reads a table above it; an old file writes one more table that is not its module's
      put(root, 'src/modules/auth/lib/fresh.ts', 'export const f = (db: any) => db.node.findMany({});\n');
      put(root, 'src/modules/platform/lib/writesCore.ts', TABLE_TREE['src/modules/platform/lib/writesCore.ts'] + 'export const g = (tx: any) => tx.user.delete({});\n');
      const r = run(root);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('2 counts ROSE');
      expect(r.stdout).toContain('src/modules/auth/lib/fresh.ts\n    tables read that a module above owns: 0 stored, 1 now. It reaches:\n      Node (core)');
      expect(r.stdout).toContain("src/modules/platform/lib/writesCore.ts\n    tables written that another module owns: 1 stored, 2 now. It reaches:\n      Node (core)\n      User (auth)");
      expect(r.stdout).toContain("through the owner's functions");
      // --lower cannot hide it; removing the read again holds; removing an old tie is a stale number until lowered
      const before = baselineOf(root);
      expect(run(root, '--lower').status).toBe(1);
      expect(baselineOf(root)).toBe(before);
      rmSync(join(root, 'src/modules/auth/lib/fresh.ts'));
      put(root, 'src/modules/platform/lib/writesCore.ts', 'export const f = 1;\n');
      const stale = run(root);
      expect(stale.status).toBe(1);
      expect(stale.stdout).toContain('table-write\tsrc/modules/platform/lib/writesCore.ts\t1 -> 0');
      expect(run(root, '--lower').status).toBe(0);
      expect(baselineOf(root)).toBe('kind\tfile\tcount\ntable-read-up\tsrc/modules/platform/lib/readsProj.ts\t1\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);

  it('refuses a model with no owner, an owner that is no folder and a missing list, instead of counting nothing for it', () => {
    const noRow = fixture({ ...TABLE_TREE, 'scripts/modules/table-owners.tsv': OWNERS.replace('AgentTask\tagent_tasks\tproj\tlisted\t\n', '') });
    const noFolder = fixture({ ...TABLE_TREE, 'scripts/modules/table-owners.tsv': OWNERS.replace('\tproj\t', '\tprojects\t') });
    const { 'scripts/modules/table-owners.tsv': _dropped, ...withoutList } = TABLE_TREE;
    const noList = fixture(withoutList);
    try {
      expect(() => countTree(noRow)).toThrow(/AgentTask.*no row in scripts\/modules\/table-owners\.tsv/s);
      expect(() => countTree(noFolder)).toThrow(/AgentTask.*"projects".*not a folder/s);
      expect(() => countTree(noList)).toThrow(/scripts\/modules\/table-owners\.tsv is missing/);
      mkdirSync(join(noRow, 'scripts/modules'), { recursive: true });
      writeFileSync(join(noRow, 'scripts/modules/boundary-baseline.tsv'), 'kind\tfile\tcount\n');
      const r = run(noRow);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('AgentTask');
    } finally {
      for (const root of [noRow, noFolder, noList]) rmSync(root, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);

  it('a tree with no Prisma schema has no table to count, and the import kinds are unchanged', () => {
    const root = fixture(TREE);
    try {
      const counted = countTree(root);
      expect([...counted.counts.keys()].filter((key) => key.startsWith('table-'))).toEqual([]);
      expect(counted.rawSqlFiles).toBeNull();
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      run(root, '--rebuild');
      const r = run(root);
      expect(r.stdout).toContain('Totals: import 2, test-import 1, test-mock 4.');
      expect(r.stdout).not.toContain('Table access:');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);
});

// ── #6867: the tests of auth and core that load the whole server ─────────────────────────────────────────────────────

/** A tree with a composition, one test helper of it that starts the server, and the three core tests of #6867. */
const COMPOSITION_TREE: Record<string, string> = {
  'src/shared/lib/db.ts': 'export const db = 1;\n',
  'src/modules/core/lib/node.ts': 'export const node = 1;\n',
  'src/composition/api/graphql/schema/resolvers.ts': "import { node } from '../../../../modules/core/lib/node.js';\nexport const resolvers = { node };\n",
  'src/composition/server.ts': "import { resolvers } from './api/graphql/schema/resolvers.js';\nexport const server = resolvers;\n",
  'src/composition/test/startServerFixture.ts': "import { server } from '../server.js';\nexport const start = () => server;\n",
  'src/modules/core/lib/direct.test.ts': "import { resolvers } from '../../../composition/api/graphql/schema/resolvers.js';\nexport const t = resolvers;\n",
  'src/modules/core/lib/own.test.ts': "import { node } from './node.js';\nimport { db } from '../../../shared/lib/db.js';\nexport const t = [node, db];\n",
  'src/modules/core/lib/fixture.test.ts': "import { start } from '../../../composition/test/startServerFixture.js';\nexport const t = start;\n",
};
const compositionRows = (root: string) => Object.fromEntries([...countTree(root).counts].filter(([key]) => key.startsWith('test-composition\t')).sort());

describe('#6867 the check holds the tests of auth and core that import the composition', () => {
  it('counts 1 for a core test that imports a composition file, 1 for one that reaches it through a test fixture, and 0 for one that imports only core and shared', () => {
    const root = fixture(COMPOSITION_TREE);
    try {
      expect(compositionRows(root)).toEqual({
        'test-composition\tsrc/modules/core/lib/direct.test.ts': 1,
        'test-composition\tsrc/modules/core/lib/fixture.test.ts': 1,
      });
      const { why, testComposition } = countTree(root);
      expect(why.get('test-composition\tsrc/modules/core/lib/direct.test.ts')).toEqual(['src/composition/api/graphql/schema/resolvers.ts']);
      expect(why.get('test-composition\tsrc/modules/core/lib/fixture.test.ts')).toEqual(['src/composition/server.ts, through src/composition/test/startServerFixture.ts']);
      expect(testComposition).toEqual({ held: { auth: 0, core: 2 }, reported: {} });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('counts a file once however many composition files it reaches, follows a chain of test helpers, and ends on helpers that import each other', () => {
    const root = fixture({
      ...COMPOSITION_TREE,
      // three composition files, one of them through the fixture: still 1
      'src/modules/auth/lib/many.test.ts':
        "import { server } from '../../../composition/server.js';\nimport { resolvers } from '../../../composition/api/graphql/schema/resolvers.js';\n" +
        "import { start } from '../../../composition/test/startServerFixture.js';\nexport const t = [server, resolvers, start];\n",
      // a helper of core imports a second helper, which imports the first again and the composition's fixture
      'src/modules/core/test/a.ts': "import { b } from './b.js';\nexport const a = () => b;\n",
      'src/modules/core/test/b.ts': "import { a } from './a.js';\nimport { start } from '../../../composition/test/startServerFixture.js';\nexport const b = [a, start];\n",
      'src/modules/core/lib/chain.test.ts': "import { a } from '../test/a.js';\nexport const t = a;\n",
      // two helpers that import each other and nothing of the composition: 0, and the reading ends
      'src/modules/core/test/c.ts': "import { d } from './d.js';\nexport const c = () => d;\n",
      'src/modules/core/test/d.ts': "import { c } from './c.js';\nexport const d = () => c;\n",
      'src/modules/core/lib/circle.test.ts': "import { c } from '../test/c.js';\nexport const t = c;\n",
    });
    try {
      const rowsNow = compositionRows(root);
      expect(rowsNow['test-composition\tsrc/modules/auth/lib/many.test.ts']).toBe(1);
      expect(rowsNow['test-composition\tsrc/modules/core/lib/chain.test.ts']).toBe(1);
      expect(rowsNow['test-composition\tsrc/modules/core/lib/circle.test.ts']).toBeUndefined();
      const why = countTree(root).why;
      expect(why.get('test-composition\tsrc/modules/auth/lib/many.test.ts')).toEqual(['src/composition/api/graphql/schema/resolvers.ts', 'src/composition/server.ts']);
      expect(why.get('test-composition\tsrc/modules/core/lib/chain.test.ts')).toEqual([
        'src/composition/server.ts, through src/modules/core/test/a.ts > src/modules/core/test/b.ts > src/composition/test/startServerFixture.ts',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('counts every form of import in auth and core, a type-only one too, and in a .test.mjs as well', () => {
    const root = fixture({
      ...COMPOSITION_TREE,
      'src/modules/auth/lib/typeOnly.test.ts': "import type { server } from '../../../composition/server.js';\nexport type T = typeof server;\n",
      'src/modules/auth/lib/dynamic.test.ts': "export const t = async () => (await import('../../../composition/server.js')).server;\n",
      'src/modules/auth/lib/script.test.mjs': "import { server } from '../../../composition/server.js';\nexport const t = server;\n",
      'src/modules/auth/lib/reexport.test.ts': "export { server } from '../../../composition/server.js';\n",
    });
    try {
      expect(Object.keys(compositionRows(root))).toEqual([
        'test-composition\tsrc/modules/auth/lib/dynamic.test.ts',
        'test-composition\tsrc/modules/auth/lib/reexport.test.ts',
        'test-composition\tsrc/modules/auth/lib/script.test.mjs',
        'test-composition\tsrc/modules/auth/lib/typeOnly.test.ts',
        'test-composition\tsrc/modules/core/lib/direct.test.ts',
        'test-composition\tsrc/modules/core/lib/fixture.test.ts',
      ]);
      expect(countTree(root).testComposition).toEqual({ held: { auth: 4, core: 2 }, reported: {} });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('holds auth and core only: a test of another folder that imports the composition has no row and is reported, and the composition has neither', () => {
    const root = fixture({
      ...COMPOSITION_TREE,
      'src/modules/platform/lib/app.test.ts': "import { server } from '../../../composition/server.js';\nexport const t = server;\n",
      'src/modules/platform/lib/run.test.ts': "import { start } from '../../../composition/test/startServerFixture.js';\nexport const t = start;\n",
      'src/modules/platform/lib/own.test.ts': 'export const t = 1;\n',
      'src/modules/team/lib/host.test.ts': "import { server } from '../../../composition/server.js';\nexport const t = server;\n",
      'src/shared/lib/db.test.ts': "import { server } from '../../composition/server.js';\nexport const t = server;\n",
      'src/tools/gh/lib/sync.test.ts': "import { start } from '../../../composition/test/startServerFixture.js';\nexport const t = start;\n",
      // the composition's own tests are the server's tests: no row, no number
      'src/composition/server.test.ts': "import { server } from './server.js';\nexport const t = server;\n",
      'src/composition/test/wiring.test.ts': "import { start } from './startServerFixture.js';\nexport const t = start;\n",
    });
    try {
      expect(Object.keys(compositionRows(root))).toEqual(['test-composition\tsrc/modules/core/lib/direct.test.ts', 'test-composition\tsrc/modules/core/lib/fixture.test.ts']);
      expect(countTree(root).testComposition).toEqual({ held: { auth: 0, core: 2 }, reported: { shared: 1, platform: 2, team: 1, 'tools/gh': 1 } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not count a helper of the composition that reaches none of its source, one of its test files, a mock, a module source file on the way, or a path in a comment', () => {
    const root = fixture({
      ...COMPOSITION_TREE,
      // a helper under the composition that imports no source file of it
      'src/composition/test/names.ts': "import { db } from '../../shared/lib/db.js';\nexport const names = [db];\n",
      'src/modules/core/lib/names.test.ts': "import { names } from '../../../composition/test/names.js';\nexport const t = names;\n",
      // a test file of the composition is neither its source nor a helper that is followed
      'src/composition/server.test.ts': "import { server } from './server.js';\nexport const shared = server;\n",
      'src/modules/core/lib/viaTest.test.ts': "import { shared } from '../../../composition/server.test.js';\nexport const t = shared;\n",
      // vi.mock names a file to replace: it is not an import of it
      'src/modules/core/lib/mocked.test.ts': "vi.mock('../../../composition/server.js', () => ({}));\nvi.mock(import('../../../composition/server.js'));\nexport const t = 1;\n",
      // a source file of a module that imports the composition has that tie as its own `import` count; it is not followed
      'src/modules/auth/lib/upward.ts': "import { server } from '../../../composition/server.js';\nexport const upward = server;\n",
      'src/modules/auth/lib/upward.test.ts': "import { upward } from './upward.js';\nexport const t = upward;\n",
      'src/modules/core/lib/comment.test.ts': "// import { server } from '../../../composition/server.js';\nexport const t = \"import '../../../composition/server.js'\";\n",
    });
    try {
      expect(Object.keys(compositionRows(root))).toEqual(['test-composition\tsrc/modules/core/lib/direct.test.ts', 'test-composition\tsrc/modules/core/lib/fixture.test.ts']);
      expect(countTree(root).counts.get('import\tsrc/modules/auth/lib/upward.ts')).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves the other test kinds as they were: the composition and a test helper stay free for test-import', () => {
    const root = fixture(COMPOSITION_TREE);
    try {
      expect([...countTree(root).counts.keys()].filter((key) => !key.startsWith('test-composition\t'))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads vi.mock(import(…)), wrapped or not, as a mock and not an import', () => {
    expect(tiesOf("vi.mock(import('./a.js'));\nvi.mock(\n  import('./b.js'),\n);\nconst c = await import('./c.js');")).toEqual({ imports: ['./c.js'], mocks: ['./a.js', './b.js'] });
  });

  it('has these kinds, in this order', () => {
    expect(KINDS).toEqual(['import', 'test-import', 'test-mock', 'table-read-up', 'table-write', 'test-composition']);
  });

  it('holds with the stored numbers, fails when a test of auth or core starts to import the composition, names what it reaches, and --lower keeps a test that stopped', () => {
    const root = fixture(COMPOSITION_TREE);
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      expect(run(root, '--rebuild').status).toBe(0);
      expect(baselineOf(root)).toBe('kind\tfile\tcount\ntest-composition\tsrc/modules/core/lib/direct.test.ts\t1\ntest-composition\tsrc/modules/core/lib/fixture.test.ts\t1\n');
      const held = run(root);
      expect(held.status).toBe(0);
      expect(held.stdout).toContain('Totals: import 0, test-import 0, test-mock 0.');
      expect(held.stdout).toContain('Tests that import the composition: test-composition 2 (auth 0, core 2), held per file. Other folders, reported and not held: 0.');
      // a counted test that imports one more composition file stays at 1: no rise
      put(root, 'src/modules/core/lib/direct.test.ts', COMPOSITION_TREE['src/modules/core/lib/direct.test.ts'] + "import '../../../composition/server.js';\n");
      expect(run(root).status).toBe(0);
      // the test that imported only core starts the server through the fixture; a new auth test imports the composition
      put(root, 'src/modules/core/lib/own.test.ts', COMPOSITION_TREE['src/modules/core/lib/own.test.ts'] + "import '../../../composition/test/startServerFixture.js';\n");
      put(root, 'src/modules/auth/lib/fresh.test.ts', "import { server } from '../../../composition/server.js';\nexport const t = server;\n");
      const r = run(root);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('2 counts ROSE');
      expect(r.stdout).toContain('src/modules/auth/lib/fresh.test.ts\n    a test of auth or core that imports the composition (1 however many of its files): 0 stored, 1 now. It reaches:\n      src/composition/server.ts\n');
      expect(r.stdout).toContain(
        'src/modules/core/lib/own.test.ts\n    a test of auth or core that imports the composition (1 however many of its files): 0 stored, 1 now. It reaches:\n      src/composition/server.ts, through src/composition/test/startServerFixture.ts\n',
      );
      expect(r.stdout).toContain('src/composition/test/');
      expect(r.stdout).toContain('Tests that import the composition: test-composition 4 (auth 1, core 3), held per file.');
      const json = JSON.parse(run(root, '--json').stdout);
      expect(json.totals['test-composition']).toBe(4);
      expect(json.testComposition).toEqual({ held: { auth: 1, core: 3 }, reported: {} });
      // --lower cannot hide the rise
      const before = baselineOf(root);
      expect(run(root, '--lower').status).toBe(1);
      expect(baselineOf(root)).toBe(before);
      // both rises are taken back, and an old test stops importing the composition: stale until lowered
      rmSync(join(root, 'src/modules/auth/lib/fresh.test.ts'));
      put(root, 'src/modules/core/lib/own.test.ts', COMPOSITION_TREE['src/modules/core/lib/own.test.ts']);
      put(root, 'src/modules/core/lib/fixture.test.ts', 'export const t = 1;\n');
      const stale = run(root);
      expect(stale.status).toBe(1);
      expect(stale.stdout).toContain('test-composition\tsrc/modules/core/lib/fixture.test.ts\t1 -> 0');
      expect(run(root, '--lower').status).toBe(0);
      expect(baselineOf(root)).toBe('kind\tfile\tcount\ntest-composition\tsrc/modules/core/lib/direct.test.ts\t1\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);

  it('a new platform test that imports the composition is reported and does not fail the check, and a row written for it reads as stale', () => {
    const root = fixture(COMPOSITION_TREE);
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      run(root, '--rebuild');
      const seeded = baselineOf(root);
      put(root, 'src/modules/platform/lib/fresh.test.ts', "import { server } from '../../../composition/server.js';\nexport const t = server;\n");
      put(root, 'src/modules/proj/lib/fresh.test.ts', "import { start } from '../../../composition/test/startServerFixture.js';\nexport const t = start;\n");
      const r = run(root);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('Module boundaries hold');
      expect(r.stdout).toContain('Tests that import the composition: test-composition 2 (auth 0, core 2), held per file. Other folders, reported and not held: 2 (platform 1, proj 1).');
      expect(JSON.parse(run(root, '--json').stdout).testComposition).toEqual({ held: { auth: 0, core: 2 }, reported: { platform: 1, proj: 1 } });
      // --rebuild writes no row for it either
      run(root, '--rebuild');
      expect(baselineOf(root)).toBe(seeded);
      // a row added by hand for a folder that is not held is a stored number the tree does not reach
      writeFileSync(join(root, 'scripts/modules/boundary-baseline.tsv'), seeded + 'test-composition\tsrc/modules/platform/lib/fresh.test.ts\t1\n');
      const stale = run(root);
      expect(stale.status).toBe(1);
      expect(stale.stdout).toContain('test-composition\tsrc/modules/platform/lib/fresh.test.ts\t1 -> 0');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);

  it('a helper that starts to import the composition raises every test of auth and core that imports the helper', () => {
    const root = fixture({
      ...COMPOSITION_TREE,
      'src/modules/core/test/factory.ts': 'export const make = () => 1;\n',
      'src/modules/core/lib/one.test.ts': "import { make } from '../test/factory.js';\nexport const t = make;\n",
      'src/modules/core/lib/two.test.ts': "import { make } from '../test/factory.js';\nexport const t = make;\n",
      'src/modules/platform/lib/three.test.ts': "import { make } from '../../core/test/factory.js';\nexport const t = make;\n",
    });
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      run(root, '--rebuild');
      expect(run(root).status).toBe(0);
      put(root, 'src/modules/core/test/factory.ts', "import { server } from '../../../composition/server.js';\nexport const make = () => server;\n");
      const r = run(root);
      expect(r.status).toBe(1);
      // the helper is a source file of core: its own tie is an `import` count, and each of its two core tests rises too
      expect(r.stdout).toContain('3 counts ROSE');
      expect(r.stdout).toContain(
        'src/modules/core/lib/one.test.ts\n    a test of auth or core that imports the composition (1 however many of its files): 0 stored, 1 now. It reaches:\n      src/composition/server.ts, through src/modules/core/test/factory.ts\n',
      );
      expect(r.stdout).toContain('src/modules/core/lib/two.test.ts\n');
      expect(r.stdout).not.toContain('src/modules/platform/lib/three.test.ts');
      expect(r.stdout).toContain('Other folders, reported and not held: 1 (platform 1).');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);
});

// ── #9491 (A1 of #9490): the memory-only composition is free for the tests of auth and core ──────────────────────────

/** COMPOSITION_TREE plus a memory-only server, one composition file it uses, and core tests that reach them. */
const MEMORY_ONLY_TREE: Record<string, string> = {
  ...COMPOSITION_TREE,
  'src/modules/auth/lib/user.ts': 'export const user = 1;\n',
  'src/composition/lib/serve.ts': "import { db } from '../../shared/lib/db.js';\nexport const serve = db;\n",
  'src/composition/memoryOnly/server.ts':
    "import { node } from '../../modules/core/lib/node.js';\nimport { user } from '../../modules/auth/lib/user.js';\nimport { serve } from '../lib/serve.js';\nexport const memoryOnly = [node, user, serve];\n",
  'src/composition/memoryOnly/test/fixture.ts': "import { memoryOnly } from '../server.js';\nexport const startMemoryOnly = () => memoryOnly;\n",
  'src/modules/core/lib/memoryOnly.test.ts': "import { memoryOnly } from '../../../composition/memoryOnly/server.js';\nexport const t = memoryOnly;\n",
  'src/modules/core/lib/closure.test.ts': "import { serve } from '../../../composition/lib/serve.js';\nexport const t = serve;\n",
  'src/modules/auth/lib/memoryOnlyFixture.test.ts': "import { startMemoryOnly } from '../../../composition/memoryOnly/test/fixture.js';\nexport const t = startMemoryOnly;\n",
  'src/modules/core/lib/both.test.ts':
    "import { memoryOnly } from '../../../composition/memoryOnly/server.js';\nimport { resolvers } from '../../../composition/api/graphql/schema/resolvers.js';\nexport const t = [memoryOnly, resolvers];\n",
};

describe('#9491 the memory-only composition is free for the tests of auth and core', () => {
  it('counts no row for a test that reaches only the memory-only server and the composition files it is made of', () => {
    const root = fixture(MEMORY_ONLY_TREE);
    try {
      const rows = compositionRows(root);
      expect(rows['test-composition\tsrc/modules/core/lib/memoryOnly.test.ts']).toBeUndefined();
      expect(rows['test-composition\tsrc/modules/core/lib/closure.test.ts']).toBeUndefined();
      expect(rows['test-composition\tsrc/modules/auth/lib/memoryOnlyFixture.test.ts']).toBeUndefined();
      // the positive control in the same tree: exactly direct, fixture and both count (#9507 blind F5)
      expect(Object.keys(rows)).toEqual([
        'test-composition\tsrc/modules/core/lib/both.test.ts',
        'test-composition\tsrc/modules/core/lib/direct.test.ts',
        'test-composition\tsrc/modules/core/lib/fixture.test.ts',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('still counts a test that also reaches a composition file outside the memory-only closure, and names only that file', () => {
    const root = fixture(MEMORY_ONLY_TREE);
    try {
      expect(compositionRows(root)['test-composition\tsrc/modules/core/lib/both.test.ts']).toBe(1);
      expect(countTree(root).why.get('test-composition\tsrc/modules/core/lib/both.test.ts')).toEqual(['src/composition/api/graphql/schema/resolvers.ts']);
      expect(countTree(root).testComposition).toEqual({ held: { auth: 0, core: 3 }, reported: {} });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('frees nothing for a test of a folder the check does not hold: a platform test of the memory-only server is reported, with no row (#9507 F4)', () => {
    const root = fixture({ ...MEMORY_ONLY_TREE, 'src/modules/platform/lib/app.test.ts': "import { memoryOnly } from '../../../composition/memoryOnly/server.js';\nexport const t = memoryOnly;\n" });
    try {
      expect(compositionRows(root)['test-composition\tsrc/modules/platform/lib/app.test.ts']).toBeUndefined();
      expect(countTree(root).testComposition.reported).toEqual({ platform: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails, naming the edge, when the memory-only closure reaches a module above core, directly or through a composition file', () => {
    for (const [file, text, edge] of [
      // every import form the parser reads is an edge of the closure too (#9507 blind F1)
      ['src/composition/memoryOnly/server.ts', "export * from '../../modules/platform/lib/app.js';\n", 'src/composition/memoryOnly/server.ts -> src/modules/platform/lib/app.ts'],
      ['src/composition/memoryOnly/server.ts', "export { app } from '../../modules/platform/lib/app.js';\n", 'src/composition/memoryOnly/server.ts -> src/modules/platform/lib/app.ts'],
      ['src/composition/memoryOnly/server.ts', "import '../../modules/platform/lib/app.js';\nexport const memoryOnly = 1;\n", 'src/composition/memoryOnly/server.ts -> src/modules/platform/lib/app.ts'],
      ['src/composition/memoryOnly/server.ts', "import type { App } from '../../modules/platform/lib/app.js';\nexport type M = App;\n", 'src/composition/memoryOnly/server.ts -> src/modules/platform/lib/app.ts'],
      ['src/composition/lib/serve.ts', "export const serve = require('../../modules/platform/lib/app.js');\n", 'src/composition/lib/serve.ts -> src/modules/platform/lib/app.ts'],
      ['src/composition/lib/serve.ts', "import { team } from '../../modules/team/index.js';\nexport const serve = team;\n", 'src/composition/lib/serve.ts -> src/modules/team/index.ts'],
      ['src/composition/memoryOnly/server.ts', "import { app } from '../../modules/platform/lib/app.js';\nexport const memoryOnly = app;\n", 'src/composition/memoryOnly/server.ts -> src/modules/platform/lib/app.ts'],
      ['src/composition/lib/serve.ts', "export const serve = async () => (await import('../../modules/platform/lib/app.js')).app;\n", 'src/composition/lib/serve.ts -> src/modules/platform/lib/app.ts'],
    ]) {
      const root = fixture({ ...MEMORY_ONLY_TREE, 'src/modules/platform/lib/app.ts': 'export const app = 1;\nexport type App = 1;\n', 'src/modules/team/index.ts': 'export const team = 1;\n', [file]: text });
      try {
        expect(() => countTree(root)).toThrow(edge);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it('the CLI exits 2 on an escape, naming the edge, under every flag, and writes no baseline (#9507 blind F7)', () => {
    const root = fixture({
      ...MEMORY_ONLY_TREE,
      'src/modules/platform/lib/app.ts': 'export const app = 1;\n',
      'src/composition/memoryOnly/server.ts': "import { app } from '../../modules/platform/lib/app.js';\nexport const memoryOnly = app;\n",
    });
    try {
      put(root, 'scripts/modules/boundary-baseline.tsv', 'kind\tfile\tcount\n');
      const before = baselineOf(root);
      for (const args of [[], ['--lower'], ['--rebuild'], ['--json']]) {
        const r = run(root, ...args);
        expect(r.status, args.join()).toBe(2);
        expect(r.stderr).toContain("check-boundaries: the memory-only server's import closure reaches a module above core");
        expect(r.stderr).toContain('  src/composition/memoryOnly/server.ts -> src/modules/platform/lib/app.ts\n');
        expect(r.stdout, args.join()).toBe('');
        expect(baselineOf(root), args.join()).toBe(before);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, SPAWNING_CASE_TIMEOUT_MS);

  // #9507 blind M1: the refusal does not depend on reach, and that is the guarantee: a file the walk cannot read is
  // refused before any walk, so it cannot carry an edge the closure misses, imported or not.
  it('refuses a folderless .ts or a .tsx under src/ before any walk, whether the memory-only server imports it or not (#9507 blind N1, M1)', () => {
    for (const [file, spec] of [
      ['src/stray.ts', '../../stray.js'],
      ['src/modules/core/lib/view.tsx', '../../modules/core/lib/view.js'],
    ]) {
      for (const imported of [true, false]) {
        const root = fixture({
          ...MEMORY_ONLY_TREE,
          [file]: "import { app } from './modules/platform/lib/app.js';\nexport const view = app;\n",
          'src/modules/platform/lib/app.ts': 'export const app = 1;\n',
          ...(imported ? { 'src/composition/memoryOnly/server.ts': `import { view } from '${spec}';\nexport const memoryOnly = view;\n` } : {}),
        });
        try {
          let message = '';
          try {
            countTree(root);
          } catch (err) {
            message = (err as Error).message;
          }
          expect(message, `${file} imported=${imported}`).toContain('src/ holds files this check does not read');
          expect(message, `${file} imported=${imported}`).toContain(`  ${file}\n`);
          expect(message, `${file} imported=${imported}`).not.toContain('import closure');
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    }
  });
});

// #7690: `spawnSync` blocks the event loop, so a case's own limit cannot interrupt a child that hangs: every call here must
// carry its own `timeout`, and the per-case limit is named as in report-transactions.test.ts.
describe('this file bounds its children (#7690)', () => {
  const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  it('every spawnSync call carries a timeout', () => {
    const calls = source.split('\n').filter((l) => /\bspawnSync\(/.test(l) && !/^import /.test(l));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((l) => !/timeout:/.test(l))).toEqual([]);
  });
  it('names the per-case limit SPAWNING_CASE_TIMEOUT_MS, as the sibling file does', () => {
    expect(source).toContain('const SPAWNING_CASE_TIMEOUT_MS =');
    expect(source).not.toContain(['SPAWNS', 'TIMEOUT', 'MS'].join('_')); // joined, so this line does not match itself
  });
});
