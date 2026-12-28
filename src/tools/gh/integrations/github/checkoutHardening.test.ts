/** Checkout reads, classification and diagnostics: what a failure is, where it is reported, and which checks exist once. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspect } from 'node:util';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import * as confined from '../localFs/confinedCheckoutPath.js';
import { preserveUnmanagedFrontmatter, readNodeFileId } from './nodeFrontmatter.js';
import { checkoutFailureText, isCheckoutFilesystemFailure, reportCheckoutFailure } from './checkoutFailureText.js';
import { writeNodeFile, removeNodeFile, restoreLegacyRootFile, type NodeForGit } from './writeNodeToGit.js';
import { rootReadmeBelongsToRepository } from './rootPages.js';
import { mirrorFailureMetadata } from './mirrorFailureMetadata.js';
import * as mirrorLock from './mirrorCheckoutLock.js';
import { pushMemoryToGit } from './pushMemoryToGit.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) { try { chmodSync(root, 0o700); } catch { /* gone */ } rmSync(root, { recursive: true, force: true }); }
});
const tmp = () => { const root = mkdtempSync(join(tmpdir(), 'checkout-hardening-')); roots.push(root); return root; };
const asOwner = process.getuid?.() === 0 ? it.skip : it; // a superuser reads a mode-000 file

describe('an unmanaged metadata file that cannot be read', () => {
  asOwner('is an error of its own, not a discard', () => {
    const root = tmp(); const file = join(root, 'a.md');
    writeFileSync(file, '---\nname: a\nauthor: someone\n---\nbody');
    chmodSync(file, 0o000);
    const frontmatter: Record<string, unknown> = { name: 'a' };
    let thrown: NodeJS.ErrnoException | undefined;
    try { preserveUnmanagedFrontmatter(frontmatter, file, root); } catch (e) { thrown = e as NodeJS.ErrnoException; }
    expect(thrown?.code).toBe('EACCES');
    expect(frontmatter).toEqual({ name: 'a' });
  });

  asOwner('stops the node write before it overwrites the file', () => {
    const root = tmp(); const file = join(root, 'a.md');
    writeFileSync(file, '---\nname: a\nauthor: someone\n---\nbody');
    chmodSync(file, 0o200); // writable, not readable: only the metadata read can fail
    const node: NodeForGit = { id: 'a'.repeat(32), loc: 'a', name: 'a', content: 'new', tags: [], role: null, isRunnable: null, isPlaceholder: false, authorshipKind: null, authoredByTask: null, authoredByRevision: null, outgoingEdges: [] };
    expect(() => writeNodeFile(root, node, undefined, false)).toThrow(/EACCES/);
    chmodSync(file, 0o600);
    expect(readFileSync(file, 'utf8')).toContain('author: someone'); // not truncated
  });

  asOwner('reaches the diagnostics as bounded fields, never the path', () => {
    const root = tmp(); const file = join(root, 'secret-name.md');
    writeFileSync(file, '---\nname: a\n---\n'); chmodSync(file, 0o000);
    let thrown: unknown;
    try { preserveUnmanagedFrontmatter({}, file, root); } catch (e) { thrown = e; }
    expect(thrown).toBeDefined();
    expect(JSON.stringify(mirrorFailureMetadata(thrown, 'tree', 'TREE_WRITE'))).not.toContain(root);
  });

  it.each([
    ['not YAML', '---\n: : [unbalanced\n---\nbody'],
    ['a scalar', '---\njust text\n---\nbody'],
    ['an empty block', '---\n---\nbody'],
    ['no block', 'body only'],
  ])('keeps today\'s handling of malformed content (%s): nothing to preserve, no error', (_label, text) => {
    const root = tmp(); const file = join(root, 'a.md'); writeFileSync(file, text);
    const frontmatter: Record<string, unknown> = { name: 'a' };
    expect(() => preserveUnmanagedFrontmatter(frontmatter, file, root)).not.toThrow();
    expect(frontmatter).toEqual({ name: 'a' });
  });

  it('still carries urn and author from a readable file', () => {
    const root = tmp(); const file = join(root, 'a.md'); writeFileSync(file, '---\nname: a\nurn: u\nauthor: someone\n---\nbody');
    const frontmatter: Record<string, unknown> = { name: 'a' };
    preserveUnmanagedFrontmatter(frontmatter, file, root);
    expect(frontmatter).toEqual({ name: 'a', urn: 'u', author: 'someone' });
  });

  asOwner('the node id reader raises an unreadable file too, instead of answering null', () => {
    const root = tmp(); const file = join(root, 'a.md');
    writeFileSync(file, `---\nid: ${'a'.repeat(32)}\n---\nbody`);
    chmodSync(file, 0o000);
    expect(() => readNodeFileId(file, root)).toThrow(/EACCES/);
    chmodSync(file, 0o600);
    expect(readNodeFileId(file, root)).toBe('a'.repeat(32));
  });

  it.each([['not YAML', '---\n: : [unbalanced\n---\n'], ['no id', '---\nname: a\n---\n'], ['no block', 'body']])('the node id reader still answers null for content that names no id (%s)', (_l, text) => {
    const root = tmp(); const file = join(root, 'a.md'); writeFileSync(file, text);
    expect(readNodeFileId(file, root)).toBeNull();
  });

  it('a file that is gone by the read is absent, not an error, for both readers', () => {
    const root = tmp(); const file = join(root, 'a.md'); writeFileSync(file, '---\nname: a\n---\n');
    const read = vi.spyOn(confined, 'readCheckoutFile').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ENOENT', syscall: 'open' }); });
    expect(() => preserveUnmanagedFrontmatter({}, file, root)).not.toThrow();
    expect(readNodeFileId(file, root)).toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe('a caller of the node id reader sees its read error and changes nothing', () => {
  const eacces = () => Object.assign(new Error('EACCES open /private/path'), { code: 'EACCES', syscall: 'open' });
  const node = (loc: string): NodeForGit => ({ id: 'a'.repeat(32), loc, name: 'a', content: 'new', tags: [], role: null, isRunnable: null, isPlaceholder: false, authorshipKind: null, authoredByTask: null, authoredByRevision: null, outgoingEdges: [] });
  const owned = (root: string, name = 'a.md') => { const file = join(root, name); writeFileSync(file, `---\nid: ${'a'.repeat(32)}\n---\nbody`); return file; };

  it('removeNodeFile raises it and leaves the file in place', () => {
    const root = tmp(); const file = owned(root);
    vi.spyOn(confined, 'readCheckoutFile').mockImplementation(() => { throw eacces(); });
    expect(() => removeNodeFile(root, 'a', 'a'.repeat(32))).toThrow(/EACCES/);
    expect(readFileSync(file, 'utf8')).toContain('body');
  });
  it('restoreLegacyRootFile raises it and writes nothing', () => {
    const root = tmp(); const file = owned(root, 'a.md');
    vi.spyOn(confined, 'readCheckoutFile').mockImplementation(() => { throw eacces(); });
    expect(() => restoreLegacyRootFile(root, node('a'), 'b'.repeat(32), undefined)).toThrow(/EACCES/);
    expect(readFileSync(file, 'utf8')).toContain('body');
  });
  it('rootReadmeBelongsToRepository rejects with it before it asks the database anything', async () => {
    const root = tmp(); owned(root, 'README.md');
    vi.spyOn(confined, 'readCheckoutFile').mockImplementation(() => { throw eacces(); });
    const db = { node: { findFirst: vi.fn() } };
    await expect(rootReadmeBelongsToRepository(db as never, root, 'm', { urn: 'o:m', name: 'm', description: null, tags: [], source: 'https://github.com/o/r.git' } as never, { id: 'n', ownerRepo: null })).rejects.toThrow(/EACCES/);
    expect(db.node.findFirst).not.toHaveBeenCalled();
  });
});

describe('the unsafe-path test is one function', () => {
  it('accepts UNSAFE_PATH and ELOOP only', () => {
    const accepts = (confined as unknown as { isUnsafeCheckoutPathError?: (e: unknown) => boolean }).isUnsafeCheckoutPathError;
    expect(accepts).toBeTypeOf('function');
    for (const code of ['UNSAFE_PATH', 'ELOOP']) expect(accepts!(Object.assign(new Error('x'), { code }))).toBe(true);
    expect(accepts!(new confined.UnsafeCheckoutPathError())).toBe(true);
    for (const code of ['EACCES', 'ENOENT', 'ENOTDIR', 'EPERM', 'unsafe_path', 'GIT_COMMAND_FAILED', '']) expect(accepts!(Object.assign(new Error('x'), { code }))).toBe(false);
    for (const value of [null, undefined, 'UNSAFE_PATH', 40, {}]) expect(accepts!(value)).toBe(false);
  });

  it('is the only place that compares the code', () => {
    const src = join(__dirname, '..', '..', '..', '..');
    const files: string[] = [];
    const walk = (dir: string) => { for (const name of readdirSync(dir)) { const p = join(dir, name); if (statSync(p).isDirectory()) walk(p); else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) files.push(p); } };
    walk(src);
    // Any quoting or comparison shape: a file that names either code at all is listed, and only these three may.
    const holders = files.filter(f => /['"`](UNSAFE_PATH|ELOOP)['"`]/.test(readFileSync(f, 'utf8'))).map(f => relative(src, f));
    expect(holders.sort()).toEqual([
      'tools/gh/integrations/github/checkoutFailureText.ts', // the finite errno set (a code list, not a refusal test)
      'tools/gh/integrations/github/mirrorFailureMetadata.ts', // the allowed diagnostic codes
      'tools/gh/integrations/localFs/confinedCheckoutPath.ts', // the error's code, the helper, the no-follow open
    ]);
    // ...and the helper is the refusal test where the graph loader handles the refusal.
    expect(readFileSync(join(src, 'tools/gh/integrations/localFs/loadGraphFromFs.ts'), 'utf8')).toContain('isUnsafeCheckoutPathError');
  });
  it('reads the code from the error itself, an inherited one included', () => {
    expect((confined as unknown as { isUnsafeCheckoutPathError: (e: unknown) => boolean }).isUnsafeCheckoutPathError(Object.create({ code: 'ELOOP' }))).toBe(true);
  });
});

describe('a checkout filesystem failure is told by where it came from', () => {
  const errno = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(`${code} native text with /private/path`), { code, ...extra });
  it.each(['open', 'lstat', 'mkdir', 'scandir', 'unlink', 'rmdir', 'read', 'write'])('a %s errno is checkout I/O', syscall => {
    expect(isCheckoutFilesystemFailure(errno('EACCES', { syscall, path: '/private/path' }))).toBe(true);
    expect(checkoutFailureText(errno('EACCES', { syscall }), 'other')).toBe('Git checkout operation failed');
  });
  it('an errno with no origin field keeps the finite code classification', () => {
    expect(isCheckoutFilesystemFailure(errno('ENOSPC'))).toBe(true);
  });
  it.each([
    ['a spawn error', errno('ENOENT', { syscall: 'spawn git', path: 'git', spawnargs: ['clone'] })],
    ['a spawn permission error', errno('EACCES', { syscall: 'spawn /usr/bin/git' })],
    ['a database socket error', errno('ENOENT', { syscall: 'connect', address: '/var/run/postgresql/.s.PGSQL.5432' })],
    ['a database socket permission error', errno('EACCES', { syscall: 'connect', address: '/var/run/postgresql/.s.PGSQL.5432' })],
    ['an error that names an address and no syscall', errno('EPERM', { address: '10.0.0.5', port: 5432 })],
  ])('%s is not checkout I/O', (_label, error) => {
    expect(isCheckoutFilesystemFailure(error)).toBe(false);
    const text = checkoutFailureText(error, 'ordinary text');
    expect(text).not.toBe('Git checkout operation failed');
    expect(text).not.toContain('/private/path');
    expect(text).not.toContain('/var/run');
    expect(text).not.toContain('/usr/bin');
  });
  it('a failure that is not an errno keeps the caller\'s text', () => {
    expect(checkoutFailureText(new Error('ordinary'), 'ordinary')).toBe('ordinary');
  });
});

describe('a file system errno outside the listed codes is still native', () => {
  it.each(['EXDEV', 'ETXTBSY', 'EAGAIN', 'EMLINK'])('%s never puts the checkout path into the text', code => {
    const err = Object.assign(new Error(`${code}: rename '/srv/checkouts/secret/a' -> '/srv/checkouts/secret/b'`), { code, syscall: 'rename', path: '/srv/checkouts/secret/a' });
    expect(isCheckoutFilesystemFailure(err)).toBe(true);
    const text = checkoutFailureText(err, `Git checkout lock failed: ${String(err)}`);
    expect(text).toBe('Git checkout operation failed');
    expect(text).not.toMatch(/secret/);
  });
});

describe('an errno that names an address, a port or a syscall outside the file system is another origin, whatever its code', () => {
  const errno = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(`${code} native text`), { code, ...extra });
  const socketError = (code: string, extra: Record<string, unknown> = {}) =>
    Object.assign(new Error(`connect ${code} 10.9.8.7:5432 /var/run/secret.sock`), { code, syscall: 'connect', address: '10.9.8.7', port: 5432, ...extra });
  const CODES = ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRINUSE', 'EAFNOSUPPORT'];
  it.each(CODES)('%s is not checkout I/O, and its text is the fixed one', code => {
    expect(isCheckoutFilesystemFailure(socketError(code))).toBe(false);
    expect(checkoutFailureText(socketError(code), `Git checkout lock failed: ${String(socketError(code))}`)).toBe('Git operation failed');
  });
  it.each(CODES)('%s with only an address, or only a port, or only a socket syscall, is still another origin', code => {
    for (const extra of [{ syscall: undefined, port: undefined }, { syscall: undefined, address: undefined }, { address: undefined, port: undefined }]) {
      expect(checkoutFailureText(socketError(code, extra), 'ordinary text')).toBe('Git operation failed');
    }
  });
  it.each(CODES)('%s is reported once, with the caller\'s phase and class, and no address', code => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(reportCheckoutFailure(socketError(code), { phase: 'lock', failureClass: 'LOCK_FAILED' })).toBe(true);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][1]).toMatchObject({ phase: 'lock', class: 'LOCK_FAILED' });
    expect(log.mock.calls[0].some(arg => arg instanceof Error)).toBe(false);
    expect(inspect(log.mock.calls, { depth: 6 })).not.toMatch(/10\.9\.8\.7|secret\.sock|5432/);
  });
  it('a code with no origin field, and a code that is not an errno at all, keep the caller\'s text', () => {
    expect(checkoutFailureText(errno('ECONNRESET'), 'ordinary text')).toBe('ordinary text');
    expect(checkoutFailureText(Object.assign(new Error('x'), { code: 'P1001', address: '10.9.8.7' }), 'ordinary text')).toBe('ordinary text');
    expect(checkoutFailureText(Object.assign(new Error('x'), { code: 'ERR_SOCKET_CLOSED', syscall: 'connect' }), 'ordinary text')).toBe('ordinary text');
  });
  it('an errno name whose only origin field is `path` stays non-native: the caller\'s text, no checkout classification, no diagnostic', () => {
    const err = errno('EXDEV', { path: '/srv/checkouts/secret/a' });
    expect(isCheckoutFilesystemFailure(err)).toBe(false);
    expect(checkoutFailureText(err, 'ordinary text')).toBe('ordinary text');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(reportCheckoutFailure(err, { phase: 'push', failureClass: 'PUSH_FAILED' })).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });
  it.each([['ECONNRESET', 'read'], ['EPIPE', 'write']])('%s on a %s syscall with no address is checkout I/O with the fixed text', (code, syscall) => {
    const err = errno(code, { syscall });
    expect(isCheckoutFilesystemFailure(err)).toBe(true);
    expect(checkoutFailureText(err, 'ordinary text')).toBe('Git checkout operation failed');
  });
});

describe('the diagnostic of a replaced failure text', () => {
  const where = { phase: 'push', failureClass: 'PUSH_FAILED' } as const;
  it('a native errno of another origin is reported once with the caller\'s phase and class, never its text', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    // The secret is in the message and in an enumerable field, and the leak check inspects the whole call (an Error
    // argument serialises as {} under JSON.stringify, so only inspect would show it).
    const error = Object.assign(new Error('spawn git ENOENT /srv/private'), { code: 'ENOENT', syscall: 'spawn git', path: 'git', cwd: '/srv/private' });
    expect(reportCheckoutFailure(error, where)).toBe(true);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][1]).toMatchObject({ phase: 'push', class: 'PUSH_FAILED', providerCode: 'ENOENT' });
    expect(log.mock.calls[0].some(arg => arg instanceof Error)).toBe(false);
    expect(inspect(log.mock.calls, { depth: 6 })).not.toContain('/srv/private');
  });
  it('a failure whose own text reaches the caller is not reported here', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(reportCheckoutFailure(new Error('ordinary'), where)).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });
});

describe('one diagnostic per failure', () => {
  const failWithLock = async (error: unknown) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(mirrorLock, 'withMirrorCheckoutLock').mockRejectedValueOnce(error);
    const result = await pushMemoryToGit('0'.repeat(32));
    return { result, calls: log.mock.calls };
  };
  it('a checkout filesystem failure under the push lock is reported once, as checkout I/O', async () => {
    const { result, calls } = await failWithLock(Object.assign(new Error('EACCES open /private/path'), { code: 'EACCES', syscall: 'open' }));
    expect(result.error).toBe('Git checkout operation failed');
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ phase: 'tree', class: 'TREE_WRITE', providerCode: 'EACCES' });
    expect(inspect(calls, { depth: 6 })).not.toContain('/private/path');
  });
  it('a database socket failure under the push lock is reported once, as a lock failure, and its text hides the socket path', async () => {
    const { result, calls } = await failWithLock(Object.assign(new Error('connect ENOENT /var/run/postgresql/.s.PGSQL.5432'), { code: 'ENOENT', syscall: 'connect', address: '/var/run/postgresql/.s.PGSQL.5432' }));
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ phase: 'lock', class: 'LOCK_FAILED' });
    expect(result.error).not.toContain('/var/run');
    expect(inspect(calls, { depth: 6 })).not.toContain('/var/run');
  });
  it.each(['ECONNREFUSED', 'EHOSTUNREACH'])('a %s under the push lock is reported once, as a lock failure, and neither the result nor the log carries its text', async code => {
    const { result, calls } = await failWithLock(Object.assign(new Error(`connect ${code} 10.9.8.7:5432`), { code, syscall: 'connect', address: '10.9.8.7', port: 5432 }));
    expect(result.error).toBe('Git operation failed');
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ phase: 'lock', class: 'LOCK_FAILED' });
    expect(inspect(calls, { depth: 6 })).not.toMatch(/10\.9\.8\.7|5432/);
  });
  it('an ordinary lock failure is still reported once', async () => {
    const { calls } = await failWithLock(new Error('synthetic'));
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ phase: 'lock', class: 'LOCK_FAILED' });
  });
});

describe('the test anchor is not part of the checkout module', () => {
  it('exports no test-only helper', () => {
    expect(Object.keys(confined).sort()).toEqual([
      'UnsafeCheckoutPathError', 'checkoutPathExists', 'confinedCheckoutPath', 'copyCheckoutPath', 'ensureCheckoutDirectory',
      'isUnsafeCheckoutPathError', 'preflightCheckoutTree', 'readCheckoutFile', 'removeCheckoutFile', 'removeCheckoutPath',
      'withConfiguredCheckoutAnchor', 'writeCheckoutFile',
    ]);
  });
  it('production source never enters an anchor for the rest of its async context', () => {
    const src = readFileSync(join(__dirname, '..', 'localFs', 'confinedCheckoutPath.ts'), 'utf8');
    expect(src).not.toMatch(/\.enterWith\(/);
  });
  it('a scoped anchor holds for its run only', () => {
    const root = tmp(); const other = tmp();
    mkdirSync(join(root, 'd'));
    expect(confined.withConfiguredCheckoutAnchor(root, () => {
      expect(() => confined.confinedCheckoutPath(other, join(other, 'x'))).toThrow('Checkout path refused');
      return confined.confinedCheckoutPath(root, join(root, 'd'));
    })).toBe(join(root, 'd'));
    expect(confined.confinedCheckoutPath(other, join(other, 'x'))).toBe(join(other, 'x'));
  });
});
