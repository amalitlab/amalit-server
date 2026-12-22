/**
 * #6573: a test that runs `git` in a temporary directory must act on that directory, whatever the caller exported.
 * `GIT_DIR` (and `GIT_WORK_TREE`, `GIT_INDEX_FILE`, ...) in the environment of the run points git at the CALLER's
 * repository: the commits, the staged files and the `user.name` of a fixture landed in it, and three of the seven files
 * stayed green while they did. The class is closed where every child process gets its environment: each test worker
 * drops the variables that choose a repository (`gitEnvSetup.ts`, wired in `vitest.config.ts`), so no spawn in any file
 * can inherit them, and a new file needs nothing.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REPO_SELECTING_GIT_VARS, isolateGitEnv, withoutCallerGitRepo } from './gitEnv.js';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'gitenv6573-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A throwaway repository with one commit: the caller's repository in the issue's repro. */
function victim(): string {
  const v = tmp();
  const g = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=v', '-c', 'user.email=v@v', ...a], { cwd: v, encoding: 'utf8', env: withoutCallerGitRepo(process.env) });
  g('init', '-q', '-b', 'main');
  g('commit', '-q', '--allow-empty', '-m', 'victim');
  return v;
}
const state = (v: string): string => {
  const g = (...a: string[]) => execFileSync('git', ['-C', v, ...a], { encoding: 'utf8', env: withoutCallerGitRepo(process.env) });
  return [g('log', '--oneline', '--all'), g('status', '--porcelain'), readFileSync(join(v, '.git', 'config'), 'utf8')].join('\n--\n');
};

describe('#6573 the variables that choose a git repository never reach a child', () => {
  it('withoutCallerGitRepo drops every repo-choosing variable and keeps the rest', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/bin', GIT_AUTHOR_NAME: 'a', GIT_CONFIG_GLOBAL: '/dev/null' };
    for (const k of REPO_SELECTING_GIT_VARS) env[k] = '/somewhere';
    const out = withoutCallerGitRepo(env);
    for (const k of REPO_SELECTING_GIT_VARS) expect(out[k], k).toBeUndefined();
    expect(out).toEqual({ PATH: '/bin', GIT_AUTHOR_NAME: 'a', GIT_CONFIG_GLOBAL: '/dev/null' });
    expect(env.GIT_DIR).toBe('/somewhere'); // a copy: the caller's object is not touched
  });

  it('the list names what git reads to find a repository, an index, a work tree or injected config', () => {
    for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT'])
      expect(REPO_SELECTING_GIT_VARS, k).toContain(k);
    // The variables a test sets for itself on purpose stay: identity, the global config switches, the ceiling.
    for (const k of ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CEILING_DIRECTORIES'])
      expect(REPO_SELECTING_GIT_VARS, k).not.toContain(k);
  });

  it('isolateGitEnv clears the worker environment, and the numbered config entries with it', () => {
    const env: NodeJS.ProcessEnv = { GIT_DIR: '/x', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'v', KEEP: '1' };
    isolateGitEnv(env);
    expect(env).toEqual({ KEEP: '1' });
  });

  it('the setup file does it to the worker: with GIT_DIR exported, a fixture repo is the fixture, the caller\'s is unchanged', async () => {
    const v = victim();
    const before = state(v);
    vi.stubEnv('GIT_DIR', join(v, '.git'));
    vi.stubEnv('GIT_INDEX_FILE', join(v, '.git', 'index'));
    await import('./gitEnvSetup.js'); // what vitest runs ahead of each test file
    expect(process.env.GIT_DIR).toBeUndefined();
    expect(process.env.GIT_INDEX_FILE).toBeUndefined();
    // The shape of the seven files: git in a temp dir with the parent environment.
    const fixture = tmp();
    for (const a of [['init', '-q', '-b', 'main'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'fixture'], ['config', 'user.name', 'fixture']]) {
      const r = spawnSync('git', a, { cwd: fixture, encoding: 'utf8' });
      expect(r.status, `${a.join(' ')}: ${r.stderr}`).toBe(0);
    }
    expect(execFileSync('git', ['log', '--format=%s'], { cwd: fixture, encoding: 'utf8' }).trim()).toBe('fixture');
    vi.unstubAllEnvs();
    expect(state(v)).toBe(before);
  });

  it('the setup file is wired in the vitest config, ahead of every test file', () => {
    // Read as text: the config is outside the `src` tree this file is compiled in.
    const config = readFileSync(fileURLToPath(new URL('../../../vitest.config.ts', import.meta.url)), 'utf8');
    expect(/setupFiles:\s*\[\s*'\.\/src\/shared\/test\/gitEnvSetup\.ts'/.test(config)).toBe(true);
  });
});
