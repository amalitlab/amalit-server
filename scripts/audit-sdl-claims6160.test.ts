/**
 * #6160 (local F1 on #6156): the SDL claims audit reads typeDefs.ts from wherever it lived at the ref it is given.
 * Before the fix it read only the pre-move path, so a run at any commit after the folder move failed (and its 1 MiB
 * execFileSync buffer was below the size of the SDL, so the current head could not be read even at the right path).
 * The current SDL is joined from three files and interpolates constants: the audit resolves what is static at the ref
 * and refuses the rest, so it never audits an incomplete SDL.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { typeDefs } from '../src/composition/api/graphql/schema/typeDefs.js';
import { TYPEDEFS_PATHS, scanClaims, staticTypeDefs } from './audit-sdl-claims2301.mjs';

const root = join(__dirname, '..');
const script = join(root, 'scripts/audit-sdl-claims2301.mjs');
// `spawnSync` blocks the worker, so vitest's own timeout cannot fire while a child runs: a hung audit would hang the file. The child gets its
// own limit, under the describe's 30 s, so a hang is killed and the assertions on its exit status fail.
const SPAWN_LIMIT_MS = 25_000;
const audit = (cwd: string, ref: string) => spawnSync(process.execPath, [script, ref], { cwd, encoding: 'utf8', maxBuffer: 256 << 20, timeout: SPAWN_LIMIT_MS });
// #9413: the same limit on the plain `git` helpers (the 1 MiB test and the pre-move test run `git` in a temp repository): a hung `git`
// is killed at the limit, its `status` is null and the assertions on it fail, where it would otherwise block the worker for good.
const GIT_IDENT = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
const gitWithLimit = (timeout: number) => (cwd: string, a: string[], env?: NodeJS.ProcessEnv) =>
  spawnSync('git', [...GIT_IDENT, ...a], { cwd, encoding: 'utf8', timeout, ...(env ? { env } : {}) });
const runGit = gitWithLimit(SPAWN_LIMIT_MS);

// #9379: an explicit budget, on the describe. Three tests here do real process work with `spawnSync` (the HEAD audit; the 1 MiB SDL,
// three `git` and one audit; the pre-move test, six `git` and two audits, each audit a cold `node` that loads typescript and graphql).
// Idle cost: 576 ms for the slowest, about 450 ms for the 1 MiB test. On a saturated CI shard the pre-move test took 5568 ms, over the
// 5 s default, because every spawned process started slowly (process start-up, not compute). 30 s is about 50 times the idle cost of the
// slowest test and still far below a hang: a ceiling, not a mask (the assertions are untouched; a hung audit is killed at 25 s by its own spawn limit and fails).
describe('#6160 SDL claims audit: both layouts', { timeout: 30_000 }, () => {
  it('at this checkout\'s HEAD it audits the whole SDL: every module\'s part, the interpolated constants filled in', () => {
    const r = audit(root, 'HEAD');
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as { count: number; rows: Array<{ path: string; line: number; coord: string; text: string }> };
    expect(out.count).toBe(out.rows.length);
    expect(new Set(out.rows.map((x) => x.path))).toEqual(new Set([
      'src/shared/api/graphql/schema/typeDefs.ts', 'src/composition/api/graphql/schema/typeDefs.ts', 'src/modules/auth/api/graphql/schema/typeDefs.ts',
      'src/modules/core/api/graphql/schema/typeDefs.ts', 'src/modules/fed/api/graphql/schema/typeDefs.ts',
    ]));
    expect(out.rows.filter((x) => x.text.includes('${'))).toEqual([]);
  });

  it('the SDL it audits is the one the server serves, character for character', () => {
    const entry = TYPEDEFS_PATHS[0];
    const read = (path: string) => readFileSync(join(root, path), 'utf8');
    expect(staticTypeDefs(read(entry), entry, read).map((x: { text: string }) => x.text).join('')).toBe(typeDefs);
  });

  it('fills in constants from the same file and from an import, and gives each row its own file and line', () => {
    const files: Record<string, string> = {
      'src/a/typeDefs.ts': "import { CAP as LIMIT } from '../b/caps.js';\nimport { part } from '../b/part.js';\nconst NOTE = 'Only ' + 'this.';\nconst rest = `type Query {\n  \"At most ${LIMIT} rows.\" a: Int\n  \"${NOTE}\" b: Int\n}`;\nexport const typeDefs = [rest, part].join('\\n');",
      'src/b/caps.ts': 'export const CAP = 1_000;',
      'src/b/part.ts': '\nexport const part = `type Other {\n  "Always." c: Int\n}`;',
    };
    expect(scanClaims(files['src/a/typeDefs.ts'], 'src/a/typeDefs.ts', (p: string) => files[p])).toEqual([
      { path: 'src/a/typeDefs.ts', line: 5, coord: 'Query.a', text: 'At most 1000 rows.' },
      { path: 'src/a/typeDefs.ts', line: 6, coord: 'Query.b', text: 'Only this.' },
      { path: 'src/b/part.ts', line: 3, coord: 'Other.c', text: 'Always.' },
    ]);
  });

  // The SDL's text and the file's text differ wherever a literal has an escape: a row names the line in the file (#6676).
  it.each([
    ['an escaped newline in a string', String.raw`'type Query {\n  "Only a." a: Int\n}'`, 2],
    ['an escaped newline in a template', '`type Query {\\n\\x0A\\u000A\\u{A}\n  "Only a." a: Int\n}`', 3],
    ['a line continuation in a string', "'type Query { \\\n\\\n  \"Only a.\" a: Int }'", 4],
    ['a line continuation in a template', '`type Query { \\\n  "Only a." a: Int }`', 3],
    ['escapes that are no newline', '`type Query { # \\` \\$ \\\\n \\u{1F600} \\t\n  "Only a." a: Int }`', 3],
    ['an escaped newline in a template part after an expression', '`type ${"Query"} {\\n\n  "Only a." a: Int }`', 3],
    ['CRLF line ends', '`type Query {\r\n\r\n  "Only a." a: Int }`', 4],
  ])('names the source line after %s', (_what, literal, line) => {
    expect(scanClaims(`\nexport const typeDefs = ${literal};`)).toEqual([
      { path: TYPEDEFS_PATHS[0], line, coord: 'Query.a', text: 'Only a.' },
    ]);
  });

  it.each([
    ['a function call', 'const x = f();'],
    ['a let', "let x = 'a';"],
    ['an environment read', 'const x = process.env.X;'],
    ['an import from a package', "import { x } from 'pkg';"],
    ['a constant defined by itself', 'const x = `${x}`;'],
  ])('still refuses an SDL that interpolates %s', (_what, decl) => {
    expect(() => scanClaims(`${decl}\nexport const typeDefs = \`type Query { "Only \${x}." a: Int }\`;`)).toThrow('static typeDefs');
  });

  it('reads a post-move SDL larger than 1 MiB in full', () => {
    const dir = mkdtempSync(join(tmpdir(), 'claims6160-big-'));
    try {
      const fields = Array.from({ length: 30_000 }, (_, i) => `  "Plain field with a long enough description to fill the file." f${i}: String`);
      mkdirSync(join(dir, 'src/composition/api/graphql/schema'), { recursive: true });
      writeFileSync(join(dir, 'src/composition/api/graphql/schema/typeDefs.ts'), `export const typeDefs = \`type Query {\n  "Only last." last: String\n${fields.join('\n')}\n}\`;\n`);
      const g = (...a: string[]) => runGit(dir, a);
      g('init', '-q'); g('add', '-A'); g('commit', '-qm', 'big');
      expect(Number(g('cat-file', '-s', 'HEAD:src/composition/api/graphql/schema/typeDefs.ts').stdout)).toBeGreaterThan(1 << 20);
      const r = audit(dir, 'HEAD');
      expect(r.status, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout).rows.map((x: { coord: string }) => x.coord)).toEqual(['Query.last']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('in one repository, a pre-move commit and a post-move commit each read their own path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'claims6160-'));
    const git = (...a: string[]) => {
      const r = runGit(dir, a);
      expect(r.status, `git ${a.join(' ')}: ${r.stderr}${r.error ? ` (${r.error.message})` : ''}`).toBe(0);
      return r.stdout.trim();
    };
    const put = (rel: string, field: string) => {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      writeFileSync(join(dir, rel), `export const typeDefs = \`type Query {\n  "Only ${field}." ${field}: String\n}\`;\n`);
    };
    try {
      put('src/api/graphql/schema/typeDefs.ts', 'before');
      git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'pre-move');
      const before = git('rev-parse', 'HEAD');
      rmSync(join(dir, 'src/api'), { recursive: true });
      put('src/composition/api/graphql/schema/typeDefs.ts', 'after');
      git('add', '-A'); git('commit', '-qm', 'post-move');
      const coords = (ref: string) => { const r = audit(dir, ref); expect(r.status, r.stderr).toBe(0); return JSON.parse(r.stdout).rows.map((x: { coord: string }) => x.coord); };
      expect(coords(before)).toEqual(['Query.before']);
      expect(coords('HEAD')).toEqual(['Query.after']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('#9413: a hung `git` is killed at the spawn limit and fails, it does not hang the file', () => {
    const bin = mkdtempSync(join(tmpdir(), 'claims6160-hung-git-'));
    try {
      // A `git` that never returns, first on the PATH: the helper must be the thing that ends it.
      writeFileSync(join(bin, 'git'), '#!/bin/sh\nexec sleep 20\n', { mode: 0o755 });
      const started = Date.now();
      const r = gitWithLimit(300)(bin, ['status'], { ...process.env, PATH: `${bin}:${process.env.PATH}` });
      expect(r.error, 'the child was not killed by its spawn limit').toMatchObject({ code: 'ETIMEDOUT' });
      expect(r.status).toBeNull();
      expect(Date.now() - started).toBeLessThan(10_000);
      // The default limit is the audit's own, so the helpers and `audit()` cannot drift apart.
      expect(SPAWN_LIMIT_MS).toBe(25_000);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
