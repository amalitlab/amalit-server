import { afterAll, afterEach, describe, expect, it as vitestIt } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { loadGraphFromFs } from '../localFs/loadGraphFromFs.js';
import { writeNodeFile, type NodeForGit } from './writeNodeToGit.js';
import { mutateMirrorFiles, mirrorMutationMarker } from './mirrorFileMutation.js';
import * as io from 'node:fs';
import { vi } from 'vitest';
import {
  confinedCheckoutPath,
  readCheckoutFile,
  writeCheckoutFile,
  checkoutPathExists,
  UnsafeCheckoutPathError,
  withConfiguredCheckoutAnchor,
} from '../localFs/confinedCheckoutPath.js';
import { refuseStagedCheckoutLinks } from './stagedCheckoutLinks.js';
import { readNodeFileId } from './nodeFrontmatter.js';
import { removeNodeFile } from './writeNodeToGit.js';
import { copyCheckoutPath } from '../localFs/confinedCheckoutPath.js';
const roots: string[] = [];
// Every test runs inside its own scoped run of the configured anchor: no anchor outlives a test, so the tests hold in any order.
const anchorRoot = mkdtempSync(join(tmpdir(), 'checkout-anchor-'));
afterAll(() => rmSync(anchorRoot, { recursive: true, force: true }));
const scoped =
  <A extends unknown[], R>(body: (...args: A) => R) =>
  (...args: A): R =>
    withConfiguredCheckoutAnchor(anchorRoot, () => body(...args));
const it = Object.assign((name: string, body: () => void | Promise<void>, timeout?: number) => vitestIt(name, scoped(body), timeout), {
  each:
    <T>(cases: readonly T[]) =>
    (name: string, body: (arg: T) => void | Promise<void>, timeout?: number) =>
      vitestIt.each(cases)(name, scoped(body), timeout),
});
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(anchorRoot, 'checkout-fixture-'));
  roots.push(root);
  const seed = join(root, 'seed');
  mkdirSync(seed);
  execFileSync('git', ['init', '-q', seed]);
  return { root, seed };
}
function clone(seed: string, root: string) {
  execFileSync('git', ['-C', seed, 'add', '-A']);
  execFileSync('git', ['-C', seed, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']);
  const checkout = join(root, 'checkout');
  execFileSync('git', ['clone', '-q', seed, checkout]);
  return checkout;
}
const node: NodeForGit = {
  id: 'a'.repeat(32),
  loc: 'a',
  name: 'a',
  content: 'new',
  tags: [],
  role: null,
  isRunnable: null,
  isPlaceholder: false,
  authorshipKind: null,
  authoredByTask: null,
  authoredByRevision: null,
  outgoingEdges: [],
};
it.each(['topic.md', 'node.yaml'])('refuses legacy %s instead of importing outside bytes', async leaf => {
  const { root, seed } = fixture();
  const sentinel = join(root, 'outside');
  writeFileSync(sentinel, leaf === 'topic.md' ? 'PRIVATE-SENTINEL' : 'name: stolen\n');
  mkdirSync(join(seed, 'x', '.node'), { recursive: true });
  writeFileSync(join(seed, 'x', '.node', 'node.yaml'), 'name: x\n');
  writeFileSync(join(seed, 'x', '.node', 'topic.md'), 'ordinary');
  rmSync(join(seed, 'x', '.node', leaf));
  symlinkSync(sentinel, join(seed, 'x', '.node', leaf));
  const checkout = clone(seed, root);
  const result = await loadGraphFromFs(checkout, 'memory', 'fixture/repo');
  expect(result.graph.nodes).toEqual([]);
  expect(result.unreadable.map(x => x.loc)).toContain('x');
  expect(readFileSync(sentinel, 'utf8')).toContain(leaf === 'topic.md' ? 'PRIVATE-SENTINEL' : 'stolen');
});
it.each(['leaf', 'parent'])('refuses %s link before mirror writes or cleanup', kind => {
  const { root, seed } = fixture();
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'a.md'), 'PRECIOUS');
  if (kind === 'leaf') symlinkSync(join(outside, 'a.md'), join(seed, 'a.md'));
  else symlinkSync(outside, join(seed, 'd'));
  const checkout = clone(seed, root);
  expect(() => writeNodeFile(checkout, { ...node, loc: kind === 'leaf' ? 'a' : 'd:a' }, undefined, false)).toThrow();
  expect(readFileSync(join(outside, 'a.md'), 'utf8')).toBe('PRECIOUS');
});
it('rejects an unsafe checkpoint before backup or marker', () => {
  const { root, seed } = fixture();
  writeFileSync(join(seed, 'ok.md'), 'ok');
  const checkout = clone(seed, root);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(checkout, 'd'));
  let called = false;
  expect(() =>
    mutateMirrorFiles(checkout, [join(checkout, 'd', 'a.md')], () => {
      called = true;
    }),
  ).toThrow();
  expect(called).toBe(false);
  expect(existsSync(mirrorMutationMarker(checkout))).toBe(false);
});
it('ordinary legacy source and mirror still work', async () => {
  const { root, seed } = fixture();
  mkdirSync(join(seed, 'x', '.node'), { recursive: true });
  writeFileSync(join(seed, 'x', '.node', 'node.yaml'), 'name: x\n');
  writeFileSync(join(seed, 'x', '.node', 'topic.md'), 'ordinary');
  const checkout = clone(seed, root);
  expect((await loadGraphFromFs(checkout, 'memory', 'fixture/repo')).graph.nodes[0].content).toBe('ordinary');
  expect(writeNodeFile(checkout, node, undefined, false)).toBe(true);
  expect(readFileSync(join(checkout, 'a.md'), 'utf8')).toContain('new');
});

vi.mock('node:fs', async original => ({ ...(await original<typeof import('node:fs')>()) }));
afterEach(() => vi.restoreAllMocks());
it('refuses an ancestor link even when the leaf itself is ordinary', () => {
  const { root, seed } = fixture();
  writeFileSync(join(seed, 'ok.md'), 'ok');
  const checkout = clone(seed, root);
  symlinkSync(checkout, join(root, 'alias'));
  expect(() => confinedCheckoutPath(join(root, 'alias'), join(root, 'alias', 'ok.md'))).toThrow('Checkout path refused');
});
it.each(['read', 'write'] as const)('the final no-follow %s open refuses a leaf swapped after component checks', intent => {
  const { root, seed } = fixture();
  writeFileSync(join(seed, 'ok.md'), 'ordinary');
  const checkout = clone(seed, root),
    path = join(checkout, 'ok.md'),
    victim = join(root, 'victim');
  writeFileSync(victim, 'PRECIOUS');
  const real = io.openSync;
  let injected = false;
  vi.spyOn(io, 'openSync').mockImplementation((...args: Parameters<typeof io.openSync>) => {
    if (String(args[0]) === path && !injected) {
      injected = true;
      rmSync(path);
      symlinkSync(victim, path);
    }
    return real(...args);
  });
  expect(() => (intent === 'read' ? readCheckoutFile(checkout, path) : writeCheckoutFile(checkout, path, 'overwrite'))).toThrow(
    'Checkout path refused',
  );
  expect(injected).toBe(true);
  expect(readFileSync(victim, 'utf8')).toBe('PRECIOUS');
});
it('refuses newly staged links but allows an unchanged committed link', async () => {
  const { root, seed } = fixture();
  symlinkSync('target', join(seed, 'link'));
  writeFileSync(join(seed, 'ok.md'), 'ordinary');
  const checkout = clone(seed, root);
  await expect(refuseStagedCheckoutLinks(checkout)).resolves.toBeUndefined();
  symlinkSync('target2', join(checkout, 'fresh'));
  execFileSync('git', ['-C', checkout, 'add', '-A']);
  await expect(refuseStagedCheckoutLinks(checkout)).rejects.toThrow('Checkout path refused');
});
it('a refused sidecar rejects its owning node rather than importing incomplete edges', async () => {
  const { root, seed } = fixture(),
    victim = join(root, 'victim');
  writeFileSync(victim, '[]');
  writeFileSync(join(seed, 'x.md'), '---\nname: x\n---\nordinary');
  symlinkSync(root, join(seed, '.x'));
  const checkout = clone(seed, root);
  const result = await loadGraphFromFs(checkout, 'memory', 'fixture/repo');
  expect(result.graph.nodes).toEqual([]);
  expect(result.unreadable.map(x => x.loc)).toContain('x');
});
it('rollback refuses a swapped parent and retains its recovery marker', () => {
  const { root, seed } = fixture();
  mkdirSync(join(seed, 'd'));
  writeFileSync(join(seed, 'd', 'x.md'), 'original');
  const checkout = clone(seed, root),
    victim = join(root, 'victim');
  mkdirSync(victim);
  writeFileSync(join(victim, 'x.md'), 'PRECIOUS');
  expect(() =>
    mutateMirrorFiles(checkout, [join(checkout, 'd', 'x.md')], () => {
      rmSync(join(checkout, 'd'), { recursive: true });
      symlinkSync(victim, join(checkout, 'd'));
      throw new Error('injected fault');
    }),
  ).toThrow('Checkout path refused');
  expect(existsSync(join(victim, 'x.md'))).toBe(true);
  expect(readFileSync(join(victim, 'x.md'), 'utf8')).toBe('PRECIOUS');
  expect(existsSync(mirrorMutationMarker(checkout))).toBe(true);
});

it('parent-link deletion cannot remove a sibling checkout file or metadata', () => {
  const { root, seed } = fixture();
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'a.md'), `---\nid: ${node.id}\n---\nPRECIOUS`);
  mkdirSync(join(outside, '.git'));
  writeFileSync(join(outside, '.git', 'sentinel'), 'KEEP');
  symlinkSync(outside, join(seed, 'd'));
  const checkout = clone(seed, root);
  expect(() => removeNodeFile(checkout, 'd:a', node.id)).toThrow('Checkout path refused');
  expect(readFileSync(join(outside, 'a.md'), 'utf8')).toContain('PRECIOUS');
  expect(readFileSync(join(outside, '.git', 'sentinel'), 'utf8')).toBe('KEEP');
});
it('an old core.symlinks=false checkout cannot publish changed link content', async () => {
  const { root, seed } = fixture();
  symlinkSync('target', join(seed, 'a.md'));
  execFileSync('git', ['-C', seed, 'add', '-A']);
  execFileSync('git', ['-C', seed, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']);
  const checkout = join(root, 'checkout');
  execFileSync('git', ['-c', 'core.symlinks=false', 'clone', '-q', seed, checkout]);
  execFileSync('git', ['-C', checkout, 'config', 'core.symlinks', 'false']);
  expect(writeNodeFile(checkout, node, undefined, false)).toBe(true);
  execFileSync('git', ['-C', checkout, 'add', '-A']);
  await expect(refuseStagedCheckoutLinks(checkout)).rejects.toThrow('Checkout path refused');
});

it('unsafe checkpoint allocates no backup before refusing', () => {
  const { root, seed } = fixture();
  writeFileSync(join(seed, 'ok.md'), 'ok');
  const checkout = clone(seed, root);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'a.md'), 'PRECIOUS');
  symlinkSync(outside, join(checkout, 'd'));
  const allocate = vi.spyOn(io, 'mkdtempSync');
  expect(() => mutateMirrorFiles(checkout, [join(checkout, 'd', 'a.md')], () => {})).toThrow('Checkout path refused');
  expect(allocate).not.toHaveBeenCalled();
});

it('refuses a checkpoint copy onto itself without truncating its source', () => {
  const { root } = fixture(),
    path = join(root, 'precious');
  writeFileSync(path, 'PRECIOUS');
  let error: unknown;
  try {
    copyCheckoutPath(root, path, path);
  } catch (err) {
    error = err;
  }
  expect(readFileSync(path, 'utf8')).toBe('PRECIOUS');
  expect(error).toMatchObject({ code: 'UNSAFE_PATH' });
});
it('refuses a checkpoint directory copy into itself before destination creation', () => {
  const { root } = fixture(),
    source = join(root, 'data'),
    destination = join(source, 'nested');
  mkdirSync(source);
  writeFileSync(join(source, 'value'), 'PRECIOUS');
  const real = io.mkdirSync;
  const mkdir = vi.spyOn(io, 'mkdirSync').mockImplementation((...args: Parameters<typeof io.mkdirSync>) => {
    // Bound the red control: never allow recursive self-copy to grow the tree.
    if (String(args[0]) === destination) throw new Error('bounded red-control destination creation');
    return real(...args);
  });
  expect(() => copyCheckoutPath(root, source, destination)).toThrow('Checkout path refused');
  expect(mkdir.mock.calls.some(args => String(args[0]) === destination)).toBe(false);
  expect(existsSync(destination)).toBe(false);
});

it('the staged-link backstop also sees a renamed link as an added destination', async () => {
  const { root, seed } = fixture();
  symlinkSync('target', join(seed, 'old-link'));
  writeFileSync(join(seed, 'ok.md'), 'ordinary');
  const checkout = clone(seed, root);
  execFileSync('git', ['-C', checkout, 'mv', 'old-link', 'new-link']);
  await expect(refuseStagedCheckoutLinks(checkout)).rejects.toThrow('Checkout path refused');
});

it('configured root aliases are trusted, but organization and checkout aliases below it are refused', () => {
  const { root } = fixture(),
    real = join(root, 'real'),
    alias = join(root, 'operator-root');
  mkdirSync(real);
  symlinkSync(real, alias);
  mkdirSync(join(real, 'org', 'checkout'), { recursive: true });
  writeFileSync(join(real, 'org', 'checkout', 'x.md'), 'ordinary');
  withConfiguredCheckoutAnchor(alias, () => {
    expect(readCheckoutFile(join(alias, 'org', 'checkout'), join(alias, 'org', 'checkout', 'x.md'))).toBe('ordinary');
    symlinkSync(join(real, 'org'), join(real, 'alias-org'));
    expect(() => readCheckoutFile(join(alias, 'alias-org', 'checkout'), join(alias, 'alias-org', 'checkout', 'x.md'))).toThrow(
      'Checkout path refused',
    );
    symlinkSync(join(real, 'org', 'checkout'), join(real, 'org', 'alias-checkout'));
    expect(() => readCheckoutFile(join(alias, 'org', 'alias-checkout'), join(alias, 'org', 'alias-checkout', 'x.md'))).toThrow(
      'Checkout path refused',
    );
  });
});
it('provisions only the configured root, never a caller-selected trust anchor', () => {
  const { root, seed } = fixture(),
    configured = join(root, 'missing');
  writeFileSync(join(seed, 'ok.md'), 'ordinary');
  withConfiguredCheckoutAnchor(configured, () => {
    expect(() => readCheckoutFile(seed, join(seed, 'ok.md'))).toThrow('Checkout path refused');
    expect(existsSync(configured)).toBe(false);
    const checkout = join(configured, 'org', 'checkout');
    writeCheckoutFile(checkout, join(checkout, 'ok.md'), 'ordinary');
    expect(readCheckoutFile(checkout, join(checkout, 'ok.md'))).toBe('ordinary');
  });
});
it('a dangling configured root is refused without provisioning its target', () => {
  const { root } = fixture(),
    target = join(root, 'never-created'),
    configured = join(root, 'broken');
  symlinkSync(target, configured);
  withConfiguredCheckoutAnchor(configured, () => {
    const checkout = join(configured, 'org', 'checkout');
    expect(() => writeCheckoutFile(checkout, join(checkout, 'ok.md'), 'ordinary')).toThrow('Checkout path refused');
  });
  expect(existsSync(target)).toBe(false);
});
it('writes recheck the created parent chain before the final open', () => {
  const { root } = fixture(),
    checkout = join(root, 'checkout'),
    victim = join(root, 'victim');
  mkdirSync(checkout);
  mkdirSync(victim);
  const real = io.mkdirSync;
  let injected = false;
  vi.spyOn(io, 'mkdirSync').mockImplementation((...args: Parameters<typeof io.mkdirSync>) => {
    let result;
    try {
      result = real(...args);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    if (String(args[0]) === join(checkout, 'new') && !injected) {
      injected = true;
    }
    return result;
  });
  // Swap just after the directory's creation check, before opening the leaf.
  const stat = io.lstatSync;
  let checked = false;
  vi.spyOn(io, 'lstatSync').mockImplementation((...args: Parameters<typeof io.lstatSync>) => {
    const result = stat(...args);
    if (injected && !checked && String(args[0]) === join(checkout, 'new')) {
      checked = true;
      rmSync(join(checkout, 'new'), { recursive: true });
      symlinkSync(victim, join(checkout, 'new'));
    }
    return result;
  });
  expect(() => writeCheckoutFile(checkout, join(checkout, 'new', 'value.md'), 'bad')).toThrow('Checkout path refused');
  expect(checked).toBe(true);
  expect(existsSync(join(victim, 'value.md'))).toBe(false);
});

it('the staged-link parser never treats an ordinary filename as a raw header', async () => {
  const { root, seed } = fixture();
  writeFileSync(join(seed, 'ok.md'), 'ordinary');
  const checkout = clone(seed, root);
  writeFileSync(join(checkout, ':100644 120000 ordinary'), 'ordinary');
  gitAdd();
  function gitAdd() {
    execFileSync('git', ['-C', checkout, 'add', '-A']);
  }
  await expect(refuseStagedCheckoutLinks(checkout)).resolves.toBeUndefined();
});

it('a configured anchor refuses a caller checkout outside it while admitting its own checkout', () => {
  const { root } = fixture(),
    configured = join(root, 'configured'),
    checkout = join(configured, 'org', 'checkout'),
    outside = join(root, 'other-checkout');
  mkdirSync(checkout, { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(checkout, 'ok.md'), 'ordinary');
  writeFileSync(join(outside, 'ok.md'), 'OUTSIDE');
  withConfiguredCheckoutAnchor(configured, () => {
    expect(readCheckoutFile(checkout, join(checkout, 'ok.md'))).toBe('ordinary');
    expect(() => readCheckoutFile(outside, join(outside, 'ok.md'))).toThrowError(UnsafeCheckoutPathError);
  });
  expect(readFileSync(join(outside, 'ok.md'), 'utf8')).toBe('OUTSIDE');
});

it('a regular-file parent is an existence miss but an unsafe write intent', () => {
  const { root } = fixture(),
    checkout = join(root, 'checkout');
  mkdirSync(checkout);
  const parent = join(checkout, 'blocked'),
    target = join(parent, 'value.md');
  writeFileSync(parent, 'KEEP');
  expect(checkoutPathExists(checkout, target)).toBe(false);
  expect(() => writeCheckoutFile(checkout, target, 'bad')).toThrowError(UnsafeCheckoutPathError);
  expect(readFileSync(parent, 'utf8')).toBe('KEEP');
  expect(existsSync(join(checkout, 'value.md'))).toBe(false);
});

it('a checkout root refuses a sibling escape even inside the same configured anchor', () => {
  const { root } = fixture(),
    configured = join(root, 'configured'),
    checkout = join(configured, 'checkout'),
    sibling = join(configured, 'sibling');
  mkdirSync(checkout, { recursive: true });
  mkdirSync(sibling);
  writeFileSync(join(checkout, 'ok.md'), 'ordinary');
  writeFileSync(join(sibling, 'ok.md'), 'SIBLING');
  withConfiguredCheckoutAnchor(configured, () => {
    expect(readCheckoutFile(checkout, join(checkout, 'ok.md'))).toBe('ordinary');
    expect(() => readCheckoutFile(checkout, join(checkout, '..', 'sibling', 'ok.md'))).toThrowError(UnsafeCheckoutPathError);
  });
  expect(readFileSync(join(sibling, 'ok.md'), 'utf8')).toBe('SIBLING');
});

it('checks every staged mode after an ordinary raw diff exceeds the default Git buffer', async () => {
  const { root, seed } = fixture();
  writeFileSync(join(seed, 'ok.md'), 'ordinary');
  const checkout = clone(seed, root);
  const oid = execFileSync('git', ['-C', checkout, 'hash-object', '-w', '--stdin'], { input: 'ordinary' }).toString().trim();
  const entries = Array.from({ length: 9000 }, (_, i) => `100644 ${oid}\tordinary-${String(i).padStart(6, '0')}-long-name.md\0`).join('');
  execFileSync('git', ['-C', checkout, 'update-index', '-z', '--index-info'], { input: entries });
  const raw = execFileSync('git', ['-C', checkout, 'diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames'], {
    maxBuffer: 64 * 1024 * 1024,
  });
  expect(raw.length).toBeGreaterThan(1024 * 1024);
  await expect(refuseStagedCheckoutLinks(checkout)).resolves.toBeUndefined();
  execFileSync('git', ['-C', checkout, 'update-index', '-z', '--index-info'], { input: `120000 ${oid}\tzz-last-link\0` });
  await expect(refuseStagedCheckoutLinks(checkout)).rejects.toThrow('Checkout path refused');
});

/** Every entry under `dir`, with its bytes or link target, in a stable order: "unchanged" means this snapshot is equal. */
function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string, prefix: string) => {
    for (const name of io.readdirSync(current).sort()) {
      const path = join(current, name),
        shown = prefix + name;
      const stat = io.lstatSync(path);
      if (stat.isSymbolicLink()) out[shown] = `link:${io.readlinkSync(path)}`;
      else if (stat.isDirectory()) {
        out[shown] = 'dir';
        walk(path, `${shown}/`);
      } else out[shown] = `file:${readFileSync(path).toString('hex')}`;
    }
  };
  walk(dir, '');
  return out;
}
/** Make directory reads come back in name order, so "later in the walk" does not depend on the host's order. Returns the spy. */
function readEntriesInNameOrder() {
  const real = io.readdirSync;
  const nameOf = (entry: unknown) => (typeof entry === 'string' ? entry : (entry as { name: string }).name);
  return vi.spyOn(io, 'readdirSync').mockImplementation(((...args: Parameters<typeof io.readdirSync>) => {
    const entries = real(...args);
    return Array.isArray(entries) ? [...entries].sort((a, b) => nameOf(a).localeCompare(nameOf(b))) : entries;
  }) as typeof io.readdirSync);
}

describe('a checkpoint copy judges both trees before it writes anything', () => {
  it.each(['an existing destination', 'a missing destination'] as const)(
    'a linked entry later in the source tree: refused, %s unchanged',
    which => {
      const { root } = fixture(),
        source = join(root, 'source'),
        destination = join(root, 'destination'),
        linkTarget = join(root, 'linkTarget');
      mkdirSync(source);
      mkdirSync(linkTarget);
      writeFileSync(join(source, 'a-file'), 'NEW');
      writeFileSync(join(source, 'b-file'), 'NEW');
      symlinkSync(linkTarget, join(source, 'zz-link'));
      writeFileSync(join(linkTarget, 'sentinel'), 'PRECIOUS');
      if (which === 'an existing destination') {
        mkdirSync(destination);
        writeFileSync(join(destination, 'a-file'), 'ORIGINAL');
      }
      const reads = readEntriesInNameOrder();
      expect(io.readdirSync(source)).toEqual(['a-file', 'b-file', 'zz-link']);
      const before = which === 'an existing destination' ? snapshotTree(destination) : null,
        linkTargetBefore = snapshotTree(linkTarget);
      expect(() => copyCheckoutPath(root, source, destination)).toThrowError(UnsafeCheckoutPathError);
      // The production walk reads through the spied function, so the order the test fixed is the order it walked.
      expect(reads.mock.calls.filter(call => call[0] === source).length).toBeGreaterThan(1);
      if (before) expect(snapshotTree(destination)).toEqual(before);
      else expect(existsSync(destination)).toBe(false);
      expect(snapshotTree(linkTarget)).toEqual(linkTargetBefore);
    },
  );
  it('a linked entry already in the destination tree: refused before any entry is copied', () => {
    const { root } = fixture(),
      source = join(root, 'source'),
      destination = join(root, 'destination'),
      linkTarget = join(root, 'linkTarget');
    mkdirSync(source);
    mkdirSync(join(source, 'zz-dir'));
    mkdirSync(destination);
    mkdirSync(linkTarget);
    writeFileSync(join(source, 'a-file'), 'NEW');
    writeFileSync(join(source, 'zz-dir', 'inner'), 'NEW');
    writeFileSync(join(destination, 'kept'), 'ORIGINAL');
    symlinkSync(linkTarget, join(destination, 'zz-dir'));
    writeFileSync(join(linkTarget, 'sentinel'), 'PRECIOUS');
    const reads = readEntriesInNameOrder();
    const before = snapshotTree(destination),
      linkTargetBefore = snapshotTree(linkTarget);
    expect(() => copyCheckoutPath(root, source, destination)).toThrowError(UnsafeCheckoutPathError);
    expect(reads.mock.calls.some(call => call[0] === source)).toBe(true);
    expect(snapshotTree(destination)).toEqual(before);
    expect(snapshotTree(linkTarget)).toEqual(linkTargetBefore);
  });
});

/** Run `body` as if the platform defined the no-follow open flag as `value` (undefined: not defined at all). */
function withNoFollowFlag(value: number | undefined, body: () => void): void {
  const original = Object.getOwnPropertyDescriptor(io, 'constants')!;
  Object.defineProperty(io, 'constants', { ...original, value: { ...io.constants, O_NOFOLLOW: value } });
  try {
    body();
  } finally {
    Object.defineProperty(io, 'constants', original);
  }
}
describe('a platform without the no-follow open flag is refused, never run implicitly', () => {
  const refused = (run: () => unknown) => {
    let error: unknown;
    try {
      run();
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(UnsafeCheckoutPathError);
    expect(error).toMatchObject({ code: 'UNSAFE_PATH', message: 'Checkout path refused' });
  };
  it.each([undefined, 0])('read, write and copy are refused with the flag at %s, and nothing is written', value => {
    const { root } = fixture(),
      checkout = join(root, 'checkout');
    mkdirSync(checkout);
    writeFileSync(join(checkout, 'ok.md'), 'ordinary');
    const before = snapshotTree(root);
    withNoFollowFlag(value, () => {
      refused(() => readCheckoutFile(checkout, join(checkout, 'ok.md')));
      refused(() => writeCheckoutFile(checkout, join(checkout, 'fresh', 'deeper', 'new.md'), 'x'));
      refused(() => writeCheckoutFile(checkout, join(checkout, 'ok.md'), 'overwritten'));
      refused(() => copyCheckoutPath(root, join(checkout, 'ok.md'), join(root, 'copied', 'ok.md')));
      refused(() => copyCheckoutPath(root, checkout, join(root, 'copied-tree')));
    });
    expect(snapshotTree(root)).toEqual(before);
  });
  it('with the flag defined, the same calls work as before', () => {
    const { root } = fixture(),
      checkout = join(root, 'checkout');
    mkdirSync(checkout);
    writeFileSync(join(checkout, 'ok.md'), 'ordinary');
    expect(readCheckoutFile(checkout, join(checkout, 'ok.md'))).toBe('ordinary');
    writeCheckoutFile(checkout, join(checkout, 'fresh', 'new.md'), 'x');
    expect(readFileSync(join(checkout, 'fresh', 'new.md'), 'utf8')).toBe('x');
    copyCheckoutPath(root, checkout, join(root, 'copied-tree'));
    expect(readFileSync(join(root, 'copied-tree', 'fresh', 'new.md'), 'utf8')).toBe('x');
  });
});

describe('the checkout root a caller names does not change what the frontmatter reader reads', () => {
  const FILE = '---\nid: node-1\nname: A\n---\nbody';
  const roots = (checkout: string, file: string) =>
    [
      ['the checkout', checkout],
      ["the file's own directory", dirname(file)],
    ] as const;
  it.each(['the checkout', "the file's own directory"])('an ordinary file answers its id with %s as the root', which => {
    const { root } = fixture(),
      checkout = join(root, 'checkout');
    mkdirSync(join(checkout, 'd'), { recursive: true });
    const file = join(checkout, 'd', 'a.md');
    writeFileSync(file, FILE);
    const named = roots(checkout, file).find(([label]) => label === which)![1];
    expect(readNodeFileId(file, named)).toBe('node-1');
    expect(readNodeFileId(join(checkout, 'd', 'missing.md'), named)).toBeNull();
  });
  it.each(['the checkout', "the file's own directory"])(
    'a linked directory between the checkout and the file is refused with %s as the root',
    which => {
      const { root } = fixture(),
        checkout = join(root, 'checkout'),
        linkTarget = join(root, 'linkTarget');
      mkdirSync(checkout);
      mkdirSync(linkTarget);
      writeFileSync(join(linkTarget, 'a.md'), FILE);
      symlinkSync(linkTarget, join(checkout, 'd'));
      const file = join(checkout, 'd', 'a.md');
      const named = roots(checkout, file).find(([label]) => label === which)![1];
      expect(() => readNodeFileId(file, named)).toThrowError(UnsafeCheckoutPathError);
    },
  );
});
