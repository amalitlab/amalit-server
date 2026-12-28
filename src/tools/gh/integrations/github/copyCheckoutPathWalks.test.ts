/** A directory copy walks each entry's path a bounded number of times, however deep the tree is. */
import { afterEach, expect, it, vi } from 'vitest';
import * as io from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync, existsSync, readdirSync, closeSync, linkSync, constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyCheckoutPath, withConfiguredCheckoutAnchor } from '../localFs/confinedCheckoutPath.js';
vi.mock('node:fs', async original => ({ ...(await original<typeof import('node:fs')>()) }));

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const r = mkdtempSync(join(tmpdir(), 'copy-walks-')); roots.push(r); return r; };
/** A pipe can be made here; the pipe tests are skipped where mkfifo is missing (a platform without it). */
let mkfifoWorks: boolean | undefined;
/** Asked when a pipe test runs, not when this file loads, so a run that skips them makes no directory. */
const canMkfifo = (): boolean => {
  if (mkfifoWorks !== undefined) return mkfifoWorks;
  const dir = mkdtempSync(join(tmpdir(), 'copy-walks-fifo-'));
  try { execFileSync('mkfifo', [join(dir, 'p')], { stdio: 'ignore' }); return (mkfifoWorks = true); } catch { return (mkfifoWorks = false); } finally { rmSync(dir, { recursive: true, force: true }); }
};
/** A test that needs a pipe: skipped where mkfifo is missing. */
const pipeIt = (name: string, body: () => void) => it(name, ctx => { if (!canMkfifo()) return ctx.skip(); body(); });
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
  // What happened to `watched`, in order: each listing once it has returned, and the late change where it ran.
  const events: string[] = [];
  vi.spyOn(io, 'readdirSync').mockImplementation(((...args: Parameters<typeof real>) => {
    if (String(args[0]) !== watched) return real(...args);
    // The up-front check lists a directory first; the copy's own listing is the second one of it. Counted, not read from the stack.
    if (++listings === 2) { events.push('late change'); late(); changed = true; }
    const names = real(...args);
    events.push(`listing ${listings}`);
    return names;
  }) as typeof real);
  let failure: unknown;
  try { withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, top, join(root, 'dst'))); } catch (error) { failure = error; }
  // The late change must have happened, whatever the copy did: a refusal that came before it proves nothing.
  expect(changed, 'the late change ran').toBe(true);
  // ...and after the up-front check had listed the directory and before the copy did. A change that landed earlier would be seen by
  // the up-front check itself, and every case below would refuse for that reason and still pass (amalit-server#9103).
  expect(events.slice(0, 3), 'the up-front listing returned, then the late change, then the copy listed').toEqual(['listing 1', 'late change', 'listing 2']);
  if (failure !== undefined) throw failure;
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

pipeIt('refuses a pipe in the source before creating anything, without waiting on it', () => {
  const root = tmp(); const top = chain(root, 2);
  execFileSync('mkfifo', [join(top, 'd0', 'pipe')]);
  expect(() => withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, top, join(root, 'dst')))).toThrow('Checkout path refused');
  expect(existsSync(join(root, 'dst'))).toBe(false);
});

pipeIt('refuses a file swapped for a pipe after the up-front check, without waiting on it', () => {
  const root = tmp(); const top = chain(root, 2);
  const file = join(top, 'f0.md');
  expect(() => copyWithLateChange(root, top, top, () => { rmSync(file); execFileSync('mkfifo', [file]); })).toThrow('Checkout path refused');
});

/** Run `late` once, just before the copy opens `target`: after every earlier check of it, before the open that uses it. */
function lateBeforeOpen(target: string, late: () => void): { ran: () => boolean } {
  const real = io.openSync; let ran = false;
  vi.spyOn(io, 'openSync').mockImplementation(((...args: Parameters<typeof real>) => {
    if (!ran && String(args[0]) === target) { ran = true; late(); }
    return real(...args);
  }) as typeof real);
  return { ran: () => ran };
}

pipeIt('refuses a file swapped for a pipe between its lstat and its open, by the descriptor check alone', () => {
  const root = tmp(); const top = chain(root, 1);
  const file = join(top, 'f0.md');
  const hook = lateBeforeOpen(file, () => { rmSync(file); execFileSync('mkfifo', [file]); });
  expect(() => withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, file, join(root, 'dst')))).toThrow('Checkout path refused');
  expect(hook.ran()).toBe(true);
  expect(existsSync(join(root, 'dst'))).toBe(false); // the destination is created only after the descriptor was checked
});

it('refuses a link at the destination leaf and leaves the file it points to unchanged', () => {
  const root = tmp(); const top = chain(root, 1);
  const outside = join(root, 'outside'); writeFileSync(outside, 'PRECIOUS');
  const dst = join(root, 'dst'); symlinkSync(outside, dst);
  expect(() => withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, join(top, 'f0.md'), dst))).toThrow('Checkout path refused');
  expect(readFileSync(outside, 'utf8')).toBe('PRECIOUS');
});

it('refuses a destination leaf that became a link after the up-front check, and leaves the file it points to unchanged', () => {
  const root = tmp(); const top = chain(root, 1);
  const outside = join(root, 'outside'); writeFileSync(outside, 'PRECIOUS');
  const dst = join(root, 'dst');
  const hook = lateBeforeOpen(dst, () => symlinkSync(outside, dst));
  expect(() => withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, join(top, 'f0.md'), dst))).toThrow('Checkout path refused');
  expect(hook.ran()).toBe(true);
  expect(readFileSync(outside, 'utf8')).toBe('PRECIOUS');
});

/** A reader held open on a pipe, so that a (wrongly attempted) write to it ends instead of waiting for one: a regression fails the test, it does not hang it. */
function holdReader(pipe: string): () => void {
  const fd = io.openSync(pipe, constants.O_RDONLY | constants.O_NONBLOCK);
  return () => closeSync(fd);
}

pipeIt('refuses a pipe at the destination leaf before creating or writing anything', () => {
  const root = tmp(); const top = chain(root, 1);
  const dst = join(root, 'dst'); execFileSync('mkfifo', [dst]);
  const release = holdReader(dst);
  try {
    expect(() => withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, join(top, 'f0.md'), dst))).toThrow('Checkout path refused');
    const probe = Buffer.alloc(16);
    const fd = io.openSync(dst, constants.O_RDONLY | constants.O_NONBLOCK);
    try { expect(io.readSync(fd, probe)).toBe(0); } finally { closeSync(fd); } // nothing was written into the pipe (no data, no writer: end of file)
  } finally { release(); }
});

pipeIt('refuses a pipe in an existing destination tree before anything is written', () => {
  const root = tmp(); const top = chain(root, 2); // top/d0/f1.md and top/d0/d1/ are listed before top/f0.md
  const dst = join(root, 'dst'); mkdirSync(dst);
  const pipe = join(dst, 'f0.md'); execFileSync('mkfifo', [pipe]);
  const release = holdReader(pipe);
  try {
    expect(() => withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, top, dst))).toThrow('Checkout path refused');
    expect(existsSync(join(dst, 'd0'))).toBe(false); // the entries before the pipe were not copied
  } finally { release(); }
});

pipeIt('refuses a destination leaf that became a pipe after the up-front check', () => {
  const root = tmp(); const top = chain(root, 1);
  const dst = join(root, 'dst');
  let release = () => {};
  const hook = lateBeforeOpen(dst, () => { execFileSync('mkfifo', [dst]); release = holdReader(dst); });
  try {
    expect(() => withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, join(top, 'f0.md'), dst))).toThrow('Checkout path refused');
    expect(hook.ran()).toBe(true);
  } finally { release(); }
});

/**
 * The destination open must be O_NONBLOCK: a pipe with no reader makes a blocking open wait for ever, and that wait is a synchronous
 * system call, so no timer in this process (a vitest timeout included) can end it. The case therefore runs in a child process with a
 * hard timeout and SIGKILL, and a timeout is the failure (amalit-server#9066).
 */
const NO_READER_CHILD = (modulePath: string) => `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';
const { copyCheckoutPath, withConfiguredCheckoutAnchor } = await import(${JSON.stringify(modulePath)});
const [root, source, dst] = process.argv.slice(2);
const real = fs.openSync; let ran = false;
// Once, just before the copy opens the destination: after every earlier check of it, make the leaf a pipe nobody reads.
fs.openSync = (...args) => { if (!ran && String(args[0]) === dst) { ran = true; execFileSync('mkfifo', [dst]); } return real(...args); };
syncBuiltinESMExports();
let refusal = null;
try { withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, source, dst)); } catch (e) { refusal = String(e && e.message); }
console.log(JSON.stringify({ ran, refusal }));
`;

pipeIt('a destination leaf that became a pipe with no reader is refused, not waited on', () => {
  const root = tmp(); const top = chain(root, 1);
  const dst = join(root, 'dst');
  const script = join(root, 'noReaderChild.mjs');
  writeFileSync(script, NO_READER_CHILD(fileURLToPath(new URL('../localFs/confinedCheckoutPath.ts', import.meta.url))));
  let out: string;
  try {
    out = execFileSync(process.execPath, ['--import', 'tsx', script, root, join(top, 'f0.md'), dst], { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ETIMEDOUT') throw new Error('the copy waited on a pipe with no reader (the destination open lost O_NONBLOCK?): killed after 30 s');
    throw e;
  }
  const result = JSON.parse(out.trim().split('\n').pop() ?? '{}') as { ran: boolean; refusal: string | null };
  expect(result.ran).toBe(true);
  expect(result.refusal).toContain('Checkout path refused');
});

it('refuses a destination that is hard-linked elsewhere, and leaves the other link untouched', () => {
  const root = tmp(); const top = chain(root, 1);
  const outside = join(tmp(), 'victim.md'); writeFileSync(outside, 'keep me');
  const dst = join(root, 'dst'); linkSync(outside, dst);
  expect(() => withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, join(top, 'f0.md'), dst))).toThrow('Checkout path refused');
  expect(readFileSync(outside, 'utf8')).toBe('keep me');
});

it('still overwrites a plain existing destination with a shorter file', () => {
  const root = tmp(); const top = chain(root, 1);
  const dst = join(root, 'dst'); writeFileSync(dst, 'a much longer previous content');
  withConfiguredCheckoutAnchor(root, () => copyCheckoutPath(root, join(top, 'f0.md'), dst));
  expect(readFileSync(dst, 'utf8')).toBe('file 0');
});
