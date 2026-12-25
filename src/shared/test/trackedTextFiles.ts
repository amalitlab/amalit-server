/**
 * The tracked text files of the repository, for the guards that read every one of them (the two old-CLI-name guards,
 * `src/shared/test/noHadronCliHint7381.test.ts` and `scripts/hostScriptsBinaryName7469.test.ts`; #7844).
 *
 * - Without a git checkout (a tarball, a build context) it throws an error that says so, not a raw spawn error.
 * - A tracked path that is not a regular file in the working tree (deleted and not yet committed, or a link to a
 *   directory) is left out: it holds no text to read, and reading it would fail with ENOENT or EISDIR.
 * - A file whose extension is in {@link BINARY_EXTENSION} is left out, and so is one that holds a NUL byte in its first
 *   8 KiB, so a binary kind that the list does not name yet is not read as text either.
 */
import { execFileSync } from 'node:child_process';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** The binary kinds both guards skip without opening them. */
export const BINARY_EXTENSION = /\.(png|jpe?g|gif|ico|icns|webp|pdf|woff2?|ttf|otf|eot|zip|t?gz|bz2|7z|jar|wasm|mp4|sqlite|db)$/i;

function holdsNul(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const head = Buffer.alloc(8192);
    return head.subarray(0, readSync(fd, head, 0, head.length, 0)).includes(0);
  } finally {
    closeSync(fd);
  }
}

/** The tracked text files under `pathspec` (the whole repository when not given), as paths relative to `root`. */
export function trackedTextFiles(root: string, pathspec?: string): string[] {
  let out: string;
  try {
    out = execFileSync('git', ['ls-files', '-z', ...(pathspec ? ['--', pathspec] : [])], { cwd: root, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8');
  } catch (err) {
    throw new Error(`trackedTextFiles: this guard reads the tracked files and needs a git checkout with git on the PATH; \`git ls-files\` failed in ${root}: ${(err as Error).message.split('\n')[0]}`);
  }
  return out.split('\0').filter((f) => {
    if (!f || BINARY_EXTENSION.test(f)) return false;
    const path = join(root, f);
    try {
      if (!statSync(path).isFile()) return false;
    } catch {
      return false;
    }
    return !holdsNul(path);
  });
}
