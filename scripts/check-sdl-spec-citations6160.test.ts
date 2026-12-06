/**
 * #6160 (p03f3): the SDL citation gate reads the SDL at the merge base from where it lived THERE, and diffs that
 * file's contents against the working tree. Before the fix it named both paths to `git diff --find-renames`, which
 * pairs them only above git's rename-similarity threshold: once the moved file had changed enough, the old path read
 * as deleted and the new one as added, so every untouched bare citation counted as new and the gate failed.
 *
 * The scripts run in a throwaway repository (as in the #4586 pins), so no real file is touched.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(__dirname, '..');
const OLD = 'src/api/graphql/schema/typeDefs.ts';
const NEW = 'src/composition/api/graphql/schema/typeDefs.ts';

/** An SDL-shaped file: one line holding a bare citation, then `filler` lines that differ between versions. */
const sdl = (cite: string, filler: string[], extra = '') => ['export const typeDefs = `', `  "Untouched rule (${cite})." a: String`, ...filler, extra, '`;', ''].join('\n');

let dir: string;
const git = (...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
  expect(r.status, `git ${a.join(' ')}: ${r.stderr}`).toBe(0);
  return r.stdout;
};
const put = (rel: string, body: string) => { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), body); };
const check = (base: string) => spawnSync(process.execPath, ['scripts/check-sdl-spec-citations.mjs', base], { cwd: dir, encoding: 'utf8' });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sdl6160-'));
  mkdirSync(join(dir, 'scripts'));
  copyFileSync(join(root, 'scripts/check-sdl-spec-citations.mjs'), join(dir, 'scripts/check-sdl-spec-citations.mjs'));
  put('scripts/sdl-spec-citations-snapshot.txt', 'cor:agt:130:04\n');
  // The untouched citation is allowed once: it was there before the change.
  put('scripts/sdl-spec-citations-baseline.txt', 'cor:agt:050:21 1\n');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A base commit from before the move, then the move plus an edit too large for git to call it a rename. */
function preMoveBase(extra = '') {
  put(OLD, sdl('cor:agt:050:21', Array.from({ length: 40 }, (_, i) => `  "Old field ${i}." old${i}: String`)));
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base, before the move');
  const base = git('rev-parse', 'HEAD').trim();
  rmSync(join(dir, OLD));
  put(NEW, sdl('cor:agt:050:21', Array.from({ length: 40 }, (_, i) => `  "Rewritten field ${i}, wholly new text." new${i}: Int`), extra));
  git('add', '-A');
  git('commit', '-qm', 'the move, with a large edit');
  // Proof the fixture is what it claims: git does not pair the two paths as a rename.
  expect(git('diff', '--name-status', '--find-renames', base, 'HEAD')).not.toMatch(/^R/m);
  return base;
}

describe('#6160 SDL citation gate: a base from before the folder move', () => {
  it('an untouched bare citation is not read as added', () => {
    const r = check(preMoveBase());
    expect(r.stderr).not.toContain('on a line this change adds or edits');
    expect(r.status, r.stderr).toBe(0);
  });

  it('a bare citation the change adds is still caught', () => {
    const r = check(preMoveBase('  "Newly cited (cor:agt:130:04)." added: String'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('bare spec citation cor:agt:130:04 on a line this change adds or edits');
    expect(r.stderr).not.toContain('bare spec citation cor:agt:050:21 on a line this change adds');
  });

  it('a base with the SDL at neither path is refused, not read as an empty file', () => {
    put('README', 'no SDL here\n');
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'no sdl');
    const base = git('rev-parse', 'HEAD').trim();
    put(NEW, sdl('cor:agt:050:21', []));
    const r = check(base);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`typeDefs.ts at neither ${NEW} nor ${OLD}`);
  });
});
