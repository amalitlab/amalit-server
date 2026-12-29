/** #9116: a refused overwrite closes the descriptor `openForOverwrite` opened, once, whichever of its two callers asked. */
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyCheckoutPath, withConfiguredCheckoutAnchor, writeCheckoutFile } from '../localFs/confinedCheckoutPath.js';

/** Every open and close the module under test makes, in order. Descriptor numbers are reused, so the order is what tells. */
const log = vi.hoisted(() => [] as Array<{ op: 'open' | 'close'; fd: number; path?: string }>);
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      log.push({ op: 'open', fd, path: String(args[0]) });
      return fd;
    },
    closeSync: (fd: number) => {
      log.push({ op: 'close', fd });
      fs.closeSync(fd);
    },
  };
});

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const r = mkdtempSync(join(tmpdir(), 'close-on-refusal-')); roots.push(r); return r; };

const REFUSALS = 3;

it.each([
  ['writeCheckoutFile', (root: string) => writeCheckoutFile(root, join(root, 'dst'), 'new')],
  ['copyCheckoutPath', (root: string) => copyCheckoutPath(root, join(root, 'src'), join(root, 'dst'))],
])('%s: each refused overwrite of a hard-linked file closes what it opened, once', (_name, overwrite) => {
  const root = tmp();
  const other = join(tmp(), 'other'); writeFileSync(other, 'keep me');
  linkSync(other, join(root, 'dst'));
  writeFileSync(join(root, 'src'), 'from the copy');
  log.length = 0;
  for (let i = 0; i < REFUSALS; i++) {
    expect(() => withConfiguredCheckoutAnchor(root, () => overwrite(root))).toThrow('Checkout path refused');
  }
  expect(log.filter((e) => e.op === 'open' && e.path?.endsWith('/dst'))).toHaveLength(REFUSALS);
  const open = new Set<number>();
  for (const { op, fd } of log) {
    if (op === 'open') open.add(fd);
    else expect(open.delete(fd), `descriptor ${fd} closed while not open`).toBe(true);
  }
  expect([...open], 'descriptors left open').toEqual([]);
});
