/**
 * #6160 (local F1 on #6156): the SDL claims audit reads typeDefs.ts from wherever it lived at the ref it is given.
 * Before the fix it read only the pre-move path, so a run at any commit after the folder move failed (and its 1 MiB
 * execFileSync buffer was below the size of the SDL, so the current head could not be read even at the right path).
 * The current head's SDL interpolates constants, which the audit refuses by design (an older pin); see the first test.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(__dirname, '..');
const script = join(root, 'scripts/audit-sdl-claims2301.mjs');
const audit = (cwd: string, ref: string) => spawnSync(process.execPath, [script, ref], { cwd, encoding: 'utf8', maxBuffer: 256 << 20 });

describe('#6160 SDL claims audit: both layouts', () => {
  it('at this checkout\'s HEAD it finds and reads the post-move SDL, and reaches its own refusal of an interpolated template', () => {
    // The current SDL interpolates constants (e.g. METRICS_IDS_CAP), which scanClaims refuses on purpose (the #2301
    // pin "rejects an interpolated template rather than auditing an incomplete SDL"). What #6160 fixes is everything
    // before that: no "path does not exist" from git, no ENOBUFS from a 1 MiB buffer.
    const r = audit(root, 'HEAD');
    expect(r.stderr).not.toMatch(/does not exist in|ENOBUFS|maxBuffer/);
    expect(r.stderr).toContain('Expected one static typeDefs template.');
  });

  it('reads a post-move SDL larger than 1 MiB in full', () => {
    const dir = mkdtempSync(join(tmpdir(), 'claims6160-big-'));
    try {
      const fields = Array.from({ length: 30_000 }, (_, i) => `  "Plain field with a long enough description to fill the file." f${i}: String`);
      mkdirSync(join(dir, 'src/composition/api/graphql/schema'), { recursive: true });
      writeFileSync(join(dir, 'src/composition/api/graphql/schema/typeDefs.ts'), `export const typeDefs = \`type Query {\n  "Only last." last: String\n${fields.join('\n')}\n}\`;\n`);
      const g = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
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
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
      expect(r.status, `git ${a.join(' ')}: ${r.stderr}`).toBe(0);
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
});
