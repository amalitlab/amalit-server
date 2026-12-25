/** A directory copy walks each entry's path a bounded number of times, however deep the tree is. */
import { afterEach, expect, it, vi } from 'vitest';
import * as io from 'node:fs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync, existsSync } from 'node:fs';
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
  expect(large / small).toBeLessThan(5);
});

it('stays within a fixed number of lstat calls per entry and component', () => {
  const root = tmp(); const depth = 40;
  const base = root.split('/').filter(Boolean).length;
  const calls = lstatCalls(root, depth);
  const entries = depth * 2;
  expect(calls / (entries * (base + depth))).toBeLessThan(20);
});

it('copies every file and directory', () => {
  const root = tmp(); const top = chain(root, 6);
  withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, top, join(root, 'dst')));
  expect(readFileSync(join(root, 'dst', 'd0', 'd1', 'f2.md'), 'utf8')).toBe('file 2');
  expect(existsSync(join(root, 'dst', 'd0', 'd1', 'd2', 'd3', 'd4', 'd5'))).toBe(true);
});

it('still refuses a link that appears after the up-front check, before reading through it', () => {
  const root = tmp(); const top = chain(root, 3);
  const outside = join(root, 'outside'); writeFileSync(outside, 'PRECIOUS');
  const real = io.readdirSync; let listings = 0;
  vi.spyOn(io, 'readdirSync').mockImplementation(((...args: Parameters<typeof real>) => {
    // The first listing of the source is the up-front check; the second is the copy's own.
    if (String(args[0]) === top && ++listings === 2) symlinkSync(outside, join(top, 'late.md'));
    return real(...args);
  }) as typeof real);
  expect(() => withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, top, join(root, 'dst')))).toThrow('Checkout path refused');
  expect(listings).toBe(2);
  expect(existsSync(join(root, 'dst', 'late.md'))).toBe(false);
  expect(readFileSync(outside, 'utf8')).toBe('PRECIOUS');
});
