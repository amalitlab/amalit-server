import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// #6052 QA N1: the operator runs these scripts from an install path. Started through a symlink, a URL comparison of
// import.meta.url with argv[1] was false and the script exited 0 with no output and no call. Both are now compared by
// real path, so a start with no arguments reaches the usage check (exit 2) however the file is reached.
const SCRIPTS = ['merge-train-operator-reject-invalid-tasks.mjs', 'merge-train-operator-close-out-train.mjs'];
const dir = mkdtempSync(join(tmpdir(), 'mt-entry-6052-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const start = (path: string) => spawnSync(process.execPath, [path], { encoding: 'utf8', env: { ...process.env, TRAIN_HOME: dir } });

describe('#6052 operator scripts: started from the command line', () => {
  for (const name of SCRIPTS) {
    const real = resolve('scripts', name);

    it(`${name}: no arguments prints the usage and exits 2`, () => {
      const r = start(real);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('usage:');
    });

    it(`${name}: started through a symlinked file, the same`, () => {
      const link = join(dir, `file-${name}`);
      symlinkSync(real, link);
      const r = start(link);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('usage:');
    });

    it(`${name}: started through a symlinked directory, the same`, () => {
      const linkDir = join(dir, `dir-${name}`);
      symlinkSync(resolve('scripts'), linkDir);
      const r = start(join(linkDir, name));
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('usage:');
    });
  }
});
