/**
 * #6160 (p06f2, p07f1, p08f1, p11f1, p20f1 and the lines the gate added): every hand-run command a job file documents
 * names a file that exists. The folder move left these comments naming the pre-move jobs directory after the jobs moved
 * into their modules, and the tests that spawn the jobs used the new paths, so the documented commands failed while
 * every test passed.
 *
 * Scans each `jobs/` directory under src/ (no file list to keep): any `tsx <path>.ts` written in it must resolve from
 * the repository root.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const repo = join(__dirname, '..', '..', '..');

function jobDirs(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (!statSync(p).isDirectory() || name === 'node_modules') continue;
    if (name === 'jobs') out.push(p);
    jobDirs(p, out);
  }
  return out;
}

/** Every `tsx <path>.ts` in a source file, with its line. */
function handRunPaths(source: string): { line: number; path: string }[] {
  const out: { line: number; path: string }[] = [];
  for (const [i, text] of source.split('\n').entries()) {
    for (const m of text.matchAll(/\btsx\s+((?:\.\/)?(?:src|scripts)\/[\w./-]+\.ts)\b/g)) out.push({ line: i + 1, path: m[1] });
  }
  return out;
}

describe('#6160 documented hand-run commands', () => {
  const files = jobDirs(join(repo, 'src')).flatMap((d) => readdirSync(d).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).map((f) => join(d, f)));
  const commands = files.flatMap((f) => handRunPaths(readFileSync(f, 'utf8')).map((c) => ({ file: relative(repo, f).split(sep).join('/'), ...c })));

  it('the scan sees the job directories and their commands (it cannot pass on nothing)', () => {
    expect(files.length).toBeGreaterThan(20);
    expect(commands.length).toBeGreaterThan(20);
    expect(handRunPaths(' *   pnpm tsx src/a/jobs/x.ts [--apply]\n// Allow `tsx ./src/b.ts` to run\n * tsx scripts/jobs/c.ts')).toEqual([
      { line: 1, path: 'src/a/jobs/x.ts' }, { line: 2, path: './src/b.ts' }, { line: 3, path: 'scripts/jobs/c.ts' },
    ]);
  });

  it('every documented `tsx <path>` exists', () => {
    const missing = commands.filter((c) => !existsSync(join(repo, c.path))).map((c) => `${c.file}:${c.line} ${c.path}`);
    expect(missing).toEqual([]);
  });
});
