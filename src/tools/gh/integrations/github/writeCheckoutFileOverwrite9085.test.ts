/** writeCheckoutFile overwrites a checkout file the way copyCheckoutPath does: one open, a check on the descriptor, then the cut. */
import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, statSync, linkSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyCheckoutPath, withConfiguredCheckoutAnchor, writeCheckoutFile, isUnsafeCheckoutPathError } from '../localFs/confinedCheckoutPath.js';

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const r = mkdtempSync(join(tmpdir(), 'write-overwrite-')); roots.push(r); return r; };
const write = (root: string, path: string, content: string) => withConfiguredCheckoutAnchor(root, () => writeCheckoutFile(root, join(root, path), content));

it('refuses a file that is hard-linked elsewhere, and leaves the other link as it was', () => {
  const root = tmp();
  const other = join(tmp(), 'other.md'); writeFileSync(other, 'keep me');
  linkSync(other, join(root, 'f.md'));
  let refused: unknown;
  try { write(root, 'f.md', 'new content'); } catch (err) { refused = err; }
  expect(isUnsafeCheckoutPathError(refused)).toBe(true);
  expect((refused as Error).message).toBe('Checkout path refused');
  expect(readFileSync(other, 'utf8')).toBe('keep me');
  expect(readFileSync(join(root, 'f.md'), 'utf8')).toBe('keep me');
});

it('the copy and the write refuse the same hard-linked file the same way', () => {
  const root = tmp();
  const other = join(tmp(), 'other.md'); writeFileSync(other, 'keep me');
  linkSync(other, join(root, 'dst'));
  writeFileSync(join(root, 'src.md'), 'from the copy');
  expect(() => withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, join(root, 'src.md'), join(root, 'dst')))).toThrow('Checkout path refused');
  expect(() => write(root, 'dst', 'from the write')).toThrow('Checkout path refused');
  expect(readFileSync(other, 'utf8')).toBe('keep me');
});

it('overwrites a plain existing file with a shorter content, leaving no tail', () => {
  const root = tmp();
  writeFileSync(join(root, 'f.md'), 'a much longer previous content');
  write(root, 'f.md', 'short');
  expect(readFileSync(join(root, 'f.md'), 'utf8')).toBe('short');
});

it('creates a missing file and its missing parent directories, with the same content', () => {
  const root = tmp();
  write(root, 'a/b/f.md', 'hello');
  expect(readFileSync(join(root, 'a/b/f.md'), 'utf8')).toBe('hello');
  expect(statSync(join(root, 'a/b/f.md')).nlink).toBe(1);
});

it('writes the same file twice (a repeat is an overwrite, not a refusal)', () => {
  const root = tmp(); mkdirSync(join(root, 'd'));
  write(root, 'd/f.md', 'one'); write(root, 'd/f.md', 'two');
  expect(readFileSync(join(root, 'd/f.md'), 'utf8')).toBe('two');
});

it('still refuses a link at the leaf and leaves its target as it was', () => {
  const root = tmp();
  const target = join(tmp(), 'target.md'); writeFileSync(target, 'keep me');
  symlinkSync(target, join(root, 'f.md'));
  let refused: unknown;
  try { write(root, 'f.md', 'new content'); } catch (err) { refused = err; }
  expect(isUnsafeCheckoutPathError(refused)).toBe(true);
  expect(readFileSync(target, 'utf8')).toBe('keep me');
});
