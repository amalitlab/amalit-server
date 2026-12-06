/**
 * #6160 (local F1 on #6156): the SDL claims audit reads typeDefs.ts from wherever it lived at the ref it is given.
 * Before the fix it read only the pre-move path, so a run at any commit after the folder move failed (and its 1 MiB
 * execFileSync buffer was below the size of the SDL, so the current head could not be read even at the right path).
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(__dirname, '..');
const script = join(root, 'scripts/audit-sdl-claims2301.mjs');
const audit = (cwd: string, ref: string) => spawnSync(process.execPath, [script, ref], { cwd, encoding: 'utf8', maxBuffer: 256 << 20 });

describe('#6160 SDL claims audit: both layouts', () => {
  it('runs at this checkout\'s HEAD (post-move layout, an SDL larger than 1 MiB of output)', () => {
    const r = audit(root, 'HEAD');
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.count).toBeGreaterThan(0);
    expect(out.count).toBe(out.rows.length);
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
