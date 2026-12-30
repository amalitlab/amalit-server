/**
 * #7861 item 5: the step-4 rename script (scripts/rename/rename-mcp-tools.mjs) works from any directory, skips a tracked file
 * that is gone from the working tree, protects every comment line of the version log, and is idempotent on this repository.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const script = resolve(__dirname, 'rename-mcp-tools.mjs');
/** The environment without the `GIT_*` variables a git hook sets, which would point a scratch repo at the real one. */
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const run = (cwd: string, ...args: string[]) => {
  const got = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', env: cleanEnv() });
  if (got.error) throw got.error;
  return got;
};
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A scratch repository holding `files`, all committed. */
function scratchRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'rename7861-'));
  dirs.push(dir);
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore', env: cleanEnv() });
  git('init', '-q');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'x');
  return dir;
}

describe('rename-mcp-tools.mjs (#7861 item 5)', () => {
  it('judges every tracked file of the repository when run from a subdirectory, with the skip list read from the root', () => {
    const migration = "-- hadron_get_node\n";
    const dir = scratchRepo({ 'top.ts': "call('hadron_get_node');\n", 'src/a.ts': "call('hadron_get_node');\n", 'prisma/migrations/1_x/migration.sql': migration });
    const got = run(join(dir, 'src'));
    expect(got.status, got.stderr).toBe(0);
    expect(readFileSync(join(dir, 'src/a.ts'), 'utf8')).toBe("call('amalit_get_node');\n");
    expect(readFileSync(join(dir, 'top.ts'), 'utf8')).toBe("call('amalit_get_node');\n");
    expect(readFileSync(join(dir, 'prisma/migrations/1_x/migration.sql'), 'utf8')).toBe(migration);
  });

  it('skips a tracked file that was deleted from the working tree', () => {
    const dir = scratchRepo({ 'src/a.ts': "call('hadron_get_node');\n", 'src/gone.ts': "call('hadron_get_node');\n" });
    rmSync(join(dir, 'src/gone.ts'));
    const got = run(dir);
    expect(got.status, got.stderr).toBe(0);
    expect(readFileSync(join(dir, 'src/a.ts'), 'utf8')).toBe("call('amalit_get_node');\n");
  });

  it('leaves every comment line of the version log as written, indented or not', () => {
    const log = "// 1.0: hadron_get_node\n  // 1.1: hadron_get_node\n/* 1.2: hadron_get_node */\nconst x = 'hadron_get_node';\n";
    const dir = scratchRepo({ 'src/composition/mcp/deploymentInfo.ts': log });
    expect(run(dir).status).toBe(0);
    expect(readFileSync(join(dir, 'src/composition/mcp/deploymentInfo.ts'), 'utf8')).toBe(log.replace("const x = 'hadron_get_node'", "const x = 'amalit_get_node'"));
  });

  it('leaves every line of a multi-line block comment in the version log as written', () => {
    const log = "/*\n * 1.2: hadron_get_node\n * 1.3: hadron_get_node\n */\nconst x = 'hadron_get_node';\n/** doc: hadron_get_node */\n";
    const dir = scratchRepo({ 'src/composition/mcp/deploymentInfo.ts': log });
    expect(run(dir).status).toBe(0);
    expect(readFileSync(join(dir, 'src/composition/mcp/deploymentInfo.ts'), 'utf8')).toBe(log.replace("const x = 'hadron_get_node'", "const x = 'amalit_get_node'").replace('doc: hadron_get_node', 'doc: amalit_get_node'));
  });

  it('outside a git repository it says so in one line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rename7861-nogit-'));
    dirs.push(dir);
    const got = run(dir);
    expect(got.status).toBe(2);
    expect(got.stderr.trim()).toBe('rename-mcp-tools: not inside a git repository');
  });

  const repoRoot = resolve(__dirname, '../..');
  const inGit = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: repoRoot, env: cleanEnv() }).status === 0;
  it.skipIf(!inGit)('is idempotent on this repository: --check finds nothing left to change', () => {
    const got = run(repoRoot, '--check');
    expect(got.stdout, got.stderr).toMatch(/would change 0 files/);
    expect(got.status).toBe(0);
  }, 60_000);
});
