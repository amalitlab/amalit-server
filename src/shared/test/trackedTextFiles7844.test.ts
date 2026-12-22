/**
 * #7844 (F2, F10): the file list both old-CLI-name guards read. A guard fails with a sentence, not a raw error, outside
 * a git checkout, and a tracked path that holds no text in the working tree is not read.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { trackedTextFiles } from './trackedTextFiles.js';

const dirs: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'tracked7844-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('#7844 trackedTextFiles', () => {
  it('lists the tracked text files and leaves out a deleted one, a link to a directory, a binary kind and a file with a NUL', () => {
    const repo = scratch();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    mkdirSync(join(repo, 'sub'));
    writeFileSync(join(repo, 'sub', 'a.ts'), 'text\n');
    writeFileSync(join(repo, 'gone.md'), 'text\n');
    writeFileSync(join(repo, 'pic.png'), 'not really a picture\n');
    writeFileSync(join(repo, 'blob.bin'), Buffer.from([0x61, 0x00, 0x62]));
    mkdirSync(join(repo, 'dir'));
    symlinkSync('dir', join(repo, 'link'));
    git('add', '-A');
    unlinkSync(join(repo, 'gone.md'));
    expect(trackedTextFiles(repo).sort()).toEqual(['sub/a.ts']);
    expect(trackedTextFiles(repo, 'sub')).toEqual(['sub/a.ts']);
    expect(trackedTextFiles(repo, 'link')).toEqual([]);
  });

  it('outside a git checkout it says that the guard needs one', () => {
    const dir = scratch();
    expect(() => trackedTextFiles(dir)).toThrow(/needs a git checkout/);
  });
});
