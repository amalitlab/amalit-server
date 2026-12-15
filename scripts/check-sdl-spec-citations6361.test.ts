/**
 * #6361 pins: the moved-line exemption counts each line text (a NEW copy of an existing line is added, not moved), and
 * a `git show` that fails for any reason but "the base has no such part" is reported. The command runs against a
 * throwaway repository, so no real file is touched.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SDL_PART_FILES } from './sdl-part-files.mjs';

const root = join(__dirname, '..');
const [FIRST, SECOND, THIRD] = SDL_PART_FILES;
const LEGACY = '  "see cor:acl:040:02"';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A repository whose one commit holds `parts`; the baseline allows enough that only the added-line check can fail. */
function repo(parts: Record<string, string[]>) {
  const dir = mkdtempSync(join(tmpdir(), 'sdl6361-'));
  dirs.push(dir);
  const write = (path: string, text: string) => {
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  for (const f of ['check-sdl-spec-citations.mjs', 'sdl-part-files.mjs']) {
    copyFileSync(join(root, 'scripts', f), join(dir, 'scripts', f));
  }
  write('scripts/sdl-spec-citations-baseline.txt', 'cor:acl:040:02 9\n');
  write('scripts/sdl-spec-citations-snapshot.txt', 'cor:acl:040:02\n');
  const part = (path: string, lines: string[]) => write(path, [...lines, ''].join('\n'));
  for (const [path, lines] of Object.entries(parts)) part(path, lines);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  git('config', 'commit.gpgsign', 'false');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const check = () => spawnSync(process.execPath, ['scripts/check-sdl-spec-citations.mjs', 'HEAD'], { cwd: dir, encoding: 'utf8' });
  return { dir, git, part, check };
}

const BASE = { [FIRST]: ['type A {', LEGACY, '  a: Int', '}'], [SECOND]: ['type B {', '  b: Int', '}'], [THIRD]: ['scalar C'] };

describe('#6361 — the moved-line exemption counts each line text', () => {
  it('a new copy of an existing line in the same part is added', () => {
    const r = repo(BASE);
    r.part(FIRST, ['type A {', LEGACY, '  a: Int', LEGACY, '  a2: Int', '}']);
    const out = r.check();
    expect(out.stderr).toContain('bare spec citation cor:acl:040:02 on a line this change adds or edits');
    expect(out.status).toBe(1);
  });

  it('a new copy of an existing line in another part is added', () => {
    const r = repo(BASE);
    r.part(SECOND, ['type B {', LEGACY, '  b: Int', '}']);
    const out = r.check();
    expect(out.stderr).toContain(`file=${SECOND},line=2::bare spec citation cor:acl:040:02`);
    expect(out.status).toBe(1);
  });

  it('a line that only moved from one part to another is not added', () => {
    const r = repo(BASE);
    r.part(FIRST, ['type A {', '  a: Int', '}']);
    r.part(SECOND, ['type B {', LEGACY, '  b: Int', '}']);
    const out = r.check();
    expect(out.stderr).not.toContain('::error');
    expect(out.status).toBe(0);
  });
});

describe('#6361 — the fixture stays in its own directory', () => {
  it('ignores a GIT_DIR inherited from a hook or wrapper', () => {
    const decoy = mkdtempSync(join(tmpdir(), 'sdl6361-decoy-'));
    dirs.push(decoy);
    execFileSync('git', ['init', '-q', '-b', 'main', decoy]);
    const before = readFileSync(join(decoy, '.git', 'config'), 'utf8');
    vi.stubEnv('GIT_DIR', join(decoy, '.git'));
    try {
      const r = repo(BASE);
      expect(r.check().status).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(readFileSync(join(decoy, '.git', 'config'), 'utf8')).toBe(before);
    expect(existsSync(join(decoy, '.git', 'index'))).toBe(false);
  });
});

describe('#6361 — a git failure while reading the base', () => {
  it('a part the base did not have is skipped', () => {
    const r = repo({ [FIRST]: BASE[FIRST], [SECOND]: BASE[SECOND] });
    r.part(THIRD, ['scalar C']);
    const out = r.check();
    expect(out.stderr).not.toContain('::error');
    expect(out.status).toBe(0);
  });

  it('a part the base has but git cannot read is reported, with the reason from git', () => {
    const r = repo(BASE);
    // The part is unchanged, so `git diff` never opens its blob: only `git show` meets the damage.
    const blob = r.git('rev-parse', `HEAD:${SECOND}`);
    rmSync(join(r.dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
    const out = r.check();
    // One annotation line carries it all: the command that failed and git's own words.
    const annotation = out.stderr.split('\n').find((l) => l.startsWith('::error::'));
    expect(annotation).toContain('cannot diff against base "HEAD"');
    expect(annotation).toContain(SECOND);
    expect(annotation).toMatch(/fatal: /);
    expect(out.status).toBe(2);
  });
});
