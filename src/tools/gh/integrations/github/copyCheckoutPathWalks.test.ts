/** A directory copy walks each entry's path a bounded number of times, however deep the tree is. */
import { afterEach, expect, it, vi } from 'vitest';
import * as io from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyCheckoutPath, withConfiguredCheckoutAnchor } from '../localFs/confinedCheckoutPath.js';
vi.mock('node:fs', async original => ({ ...(await original<typeof import('node:fs')>()) }));

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const r = mkdtempSync(join(tmpdir(), 'copy-walks-')); roots.push(r); return r; };
/** A chain `depth` directories deep with one file at each level: 2 * depth entries. */
function chain(root: string, depth: number): string {
  const top = join(root, 'src'); mkdirSync(top);
  let dir = top;
  for (let i = 0; i < depth; i++) { writeFileSync(join(dir, `f${i}.md`), `file ${i}`); dir = join(dir, `d${i}`); mkdirSync(dir); }
  return top;
}
const lstatCalls = (root: string, depth: number) => {
  const top = chain(root, depth);
  const spy = vi.spyOn(io, 'lstatSync');
  withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, top, join(root, 'dst')));
  const calls = spy.mock.calls.length; spy.mockRestore();
  return calls;
};

it('a copy costs about the same per entry at depth 40 as at depth 20', () => {
  const small = lstatCalls(tmp(), 20), large = lstatCalls(tmp(), 40);
  // Entries double and each is twice as deep, so a walk per entry per component grows 4x. Re-walking every subtree at each level grows 8x or more.
  expect(large / small).toBeLessThan(4.5);
});

it('copies every file and directory', () => {
  const root = tmp(); const top = chain(root, 6);
  withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, top, join(root, 'dst')));
  expect(readFileSync(join(root, 'dst', 'd0', 'd1', 'f2.md'), 'utf8')).toBe('file 2');
  expect(existsSync(join(root, 'dst', 'd0', 'd1', 'd2', 'd3', 'd4', 'd5'))).toBe(true);
});

/** Run a copy of a chain while `late` is called once the up-front check of the source has listed `watched`, before the copy lists it. */
function copyWithLateChange(root: string, top: string, watched: string, late: () => void): void {
  const real = io.readdirSync; let listings = 0; let changed = false;
  vi.spyOn(io, 'readdirSync').mockImplementation(((...args: Parameters<typeof real>) => {
    // The first listing of a directory is the up-front check; the second is the copy's own.
    if (String(args[0]) === watched && ++listings === 2) { late(); changed = true; }
    return real(...args);
  }) as typeof real);
  try { withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, top, join(root, 'dst'))); }
  finally { expect(changed).toBe(true); }
}

it('refuses a link that appears in the top directory after the up-front check', () => {
  const root = tmp(); const top = chain(root, 3);
  const outside = join(root, 'outside'); writeFileSync(outside, 'PRECIOUS');
  expect(() => copyWithLateChange(root, top, top, () => symlinkSync(outside, join(top, 'late.md')))).toThrow('Checkout path refused');
  expect(existsSync(join(root, 'dst', 'late.md'))).toBe(false);
  expect(readFileSync(outside, 'utf8')).toBe('PRECIOUS');
});

it('refuses a link that appears two levels down after the up-front check', () => {
  const root = tmp(); const top = chain(root, 4);
  const deep = join(top, 'd0', 'd1');
  const outside = join(root, 'outside'); writeFileSync(outside, 'PRECIOUS');
  expect(() => copyWithLateChange(root, top, deep, () => symlinkSync(outside, join(deep, 'late.md')))).toThrow('Checkout path refused');
  expect(existsSync(join(root, 'dst', 'd0', 'd1', 'late.md'))).toBe(false);
  expect(readFileSync(outside, 'utf8')).toBe('PRECIOUS');
});

it('refuses a directory swapped for a link to one outside after the up-front check', () => {
  const root = tmp(); const top = chain(root, 3);
  const outsideDir = join(root, 'outsideDir'); mkdirSync(outsideDir); writeFileSync(join(outsideDir, 'secret.md'), 'PRECIOUS');
  const swapped = join(top, 'd0');
  expect(() => copyWithLateChange(root, top, top, () => { rmSync(swapped, { recursive: true }); symlinkSync(outsideDir, swapped); })).toThrow('Checkout path refused');
  expect(existsSync(join(root, 'dst', 'd0', 'secret.md'))).toBe(false);
});

it('refuses to list a directory through an ancestor that was swapped for a link after the ancestor was listed', () => {
  const root = tmp(); const top = join(root, 'src'); mkdirSync(join(top, 'd0', 'd1'), { recursive: true });
  writeFileSync(join(top, 'd0', 'd1', 'f.md'), 'ordinary');
  const outsideDir = join(root, 'outsideDir'); mkdirSync(join(outsideDir, 'd1'), { recursive: true }); writeFileSync(join(outsideDir, 'd1', 'secret.md'), 'PRECIOUS');
  const d0 = join(top, 'd0');
  const real = io.readdirSync; let listings = 0; let swapped = false;
  vi.spyOn(io, 'readdirSync').mockImplementation(((...args: Parameters<typeof real>) => {
    const names = real(...args);
    // The copy's own listing of d0 has just returned [d1]; now d0 becomes a link, before d1 is copied.
    if (String(args[0]) === d0 && ++listings === 2) { rmSync(d0, { recursive: true }); symlinkSync(outsideDir, d0); swapped = true; }
    return names;
  }) as typeof real);
  expect(() => withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, top, join(root, 'dst')))).toThrow('Checkout path refused');
  expect(swapped).toBe(true);
  expect(existsSync(join(root, 'dst', 'd0', 'd1'))).toBe(false); // nothing of the outside tree was mirrored
});

it('refuses a destination directory swapped for a link to one outside after the up-front check', () => {
  const root = tmp(); const top = chain(root, 3);
  const dst = join(root, 'dst'); mkdirSync(join(dst, 'd0'), { recursive: true });
  const outsideDir = join(root, 'outsideDir'); mkdirSync(outsideDir);
  expect(() => copyWithLateChange(root, top, top, () => { rmSync(join(dst, 'd0'), { recursive: true }); symlinkSync(outsideDir, join(dst, 'd0')); })).toThrow('Checkout path refused');
  expect(readdirSync(outsideDir)).toEqual([]); // nothing was written through the link
});

it('refuses a pipe in the source before creating anything, without waiting on it', () => {
  const root = tmp(); const top = chain(root, 2);
  execFileSync('mkfifo', [join(top, 'd0', 'pipe')]);
  expect(() => withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, top, join(root, 'dst')))).toThrow('Checkout path refused');
  expect(existsSync(join(root, 'dst'))).toBe(false);
});

it('refuses a file swapped for a pipe after the up-front check, without waiting on it', () => {
  const root = tmp(); const top = chain(root, 2);
  const file = join(top, 'f0.md');
  expect(() => copyWithLateChange(root, top, top, () => { rmSync(file); execFileSync('mkfifo', [file]); })).toThrow('Checkout path refused');
});
