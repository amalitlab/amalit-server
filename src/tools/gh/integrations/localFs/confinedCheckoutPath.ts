/** Checkout IO boundary. Parent safety relies on the per-memory checkout lock;
 * O_NOFOLLOW separately closes the final-open race. No host-writer guarantee. */
import {
  constants, fstatSync, lstatSync, mkdirSync, openSync, closeSync, readFileSync,
  writeFileSync, readdirSync, unlinkSync, rmdirSync, realpathSync, ftruncateSync,
} from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve, relative, isAbsolute, sep, dirname, basename, parse, join } from 'node:path';

interface CheckoutAnchor { configured: string; canonical?: string }
const checkoutAnchors = new AsyncLocalStorage<CheckoutAnchor>();
/** Capture the operator-configured root under the checkout lock. Resolve it
 * lazily so DB-only lock users never need filesystem storage. */
export function withConfiguredCheckoutAnchor<T>(configured: string, work: () => T): T {
  return checkoutAnchors.run({ configured: resolve(configured) }, work);
}
function within(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}
/** Provision only the operator-configured root, never a caller-selected anchor.
 * Existing operator aliases resolve normally. Missing components are created
 * individually and rechecked; a dangling alias is never followed or repaired. */
function configuredRootDirectory(configured: string): string {
  try {
    const canonical = realpathSync(configured);
    if (!lstatSync(canonical).isDirectory()) throw new UnsafeCheckoutPathError();
    return canonical;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const parent = dirname(configured);
  if (parent === configured) throw new UnsafeCheckoutPathError();
  const canonicalParent = configuredRootDirectory(parent);
  const target = join(canonicalParent, basename(configured));
  try { mkdirSync(target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(target);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new UnsafeCheckoutPathError();
  return target;
}

function anchoredTarget(root: string, path: string): { anchor: string; target: string } {
  const base = resolve(root), target = resolve(path);
  if (!within(base, target)) throw new UnsafeCheckoutPathError();
  const context = checkoutAnchors.getStore();
  // Unbound legacy helper callers retain the stricter filesystem-root walk;
  // no trusted root is ever inferred from a caller-supplied checkout path.
  if (!context) return { anchor: parse(target).root, target };
  if (!within(context.configured, base)) throw new UnsafeCheckoutPathError();
  if (!context.canonical) {
    try {
      context.canonical = configuredRootDirectory(context.configured);
      if (!lstatSync(context.canonical).isDirectory()) throw new UnsafeCheckoutPathError();
    } catch { throw new UnsafeCheckoutPathError(); }
  }
  return { anchor: context.canonical, target: resolve(context.canonical, relative(context.configured, target)) };
}

export class UnsafeCheckoutPathError extends Error {
  readonly code = 'UNSAFE_PATH';
  constructor() {
    super('Checkout path refused');
    this.name = 'UnsafeCheckoutPathError';
  }
}
/** The one test for a refusal from this module: a refused path (UNSAFE_PATH) or a link met by a no-follow open (ELOOP). No other code is accepted. */
export function isUnsafeCheckoutPathError(err: unknown): boolean {
  const code = err !== null && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  return code === 'UNSAFE_PATH' || code === 'ELOOP';
}
const absent = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';
class MissingCheckoutParentError extends Error {}
/** The final-open race is closed only by O_NOFOLLOW. A platform that does not define it cannot give that guarantee, so every
 * entry that opens a file refuses first, before it creates or truncates anything, with the same typed refusal as a link. */
function requireNoFollow(): number {
  const flag = constants.O_NOFOLLOW;
  if (typeof flag !== 'number' || flag === 0) throw new UnsafeCheckoutPathError();
  return flag;
}
function openNoFollow(path: string, flags: number, mode?: number): number {
  const noFollow = requireNoFollow();
  try {
    return openSync(path, flags | noFollow, mode);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') throw new UnsafeCheckoutPathError();
    throw err;
  }
}


/** Check ancestors, root and leaf, including dangling links. Missing tails are
 * allowed for preflight; only ensureCheckoutDirectory creates them, one at a time. */
export function confinedCheckoutPath(root: string, path: string): string {
  return inspectCheckoutPath(root, path, false);
}

function inspectCheckoutPath(root: string, path: string, existenceOnly: boolean): string {
  const { anchor, target } = anchoredTarget(root, path);
  let current = anchor;
  const anchorStat = lstatSync(anchor);
  if (anchorStat.isSymbolicLink() || !anchorStat.isDirectory()) throw new UnsafeCheckoutPathError();
  const parts = relative(anchor, target).split(sep).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) throw new UnsafeCheckoutPathError();
      if (i < parts.length - 1 && !stat.isDirectory()) {
        if (existenceOnly) throw new MissingCheckoutParentError();
        throw new UnsafeCheckoutPathError();
      }
    } catch (err) {
      if (absent(err)) return target;
      throw err;
    }
  }
  return target;
}

export function checkoutPathExists(root: string, path: string): boolean {
  try {
    const target = inspectCheckoutPath(root, path, true);
    lstatSync(target);
    return true;
  } catch (err) {
    if (absent(err) || err instanceof MissingCheckoutParentError) return false;
    throw err;
  }
}

export function ensureCheckoutDirectory(root: string, path: string): void {
  confinedCheckoutPath(root, path);
  // A fresh checkout may not yet exist. Create/recheck each component from
  // the trusted anchor, including org and checkout, without recursive mkdir.
  const { anchor, target } = anchoredTarget(root, path);
  let current = anchor;
  for (const part of relative(anchor, target).split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      mkdirSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new UnsafeCheckoutPathError();
  }
}

/** Remove an obsolete ordinary file, preserving user-owned directories. */
export function removeCheckoutFile(root: string, path: string): void {
  const target = confinedCheckoutPath(root, path);
  try {
    if (lstatSync(target).isFile()) unlinkSync(target);
  } catch (error) {
    if (!absent(error)) throw error;
  }
}

export function readCheckoutFile(root: string, path: string): string {
  requireNoFollow();
  const target = confinedCheckoutPath(root, path);
  const fd = openNoFollow(target, constants.O_RDONLY);
  try {
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * The one way a checkout file is opened to be overwritten (`writeCheckoutFile`, `copyCheckoutPath`). It is opened without O_TRUNC and
 * checked on the descriptor (a regular file with one link) before it is cut, so a destination that is hard-linked elsewhere is refused
 * with the typed refusal and the other link is left as it was. Non-blocking: a leaf swapped for a pipe after an up-front check is
 * refused (ENXIO with no reader, the descriptor check with one), never waited on. The caller closes the descriptor it gets back.
 */
function openForOverwrite(target: string, mode: number): number {
  let fd: number;
  try {
    fd = openNoFollow(target, constants.O_WRONLY | constants.O_CREAT | constants.O_NONBLOCK, mode);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENXIO') throw new UnsafeCheckoutPathError();
    throw err;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink > 1) throw new UnsafeCheckoutPathError();
    ftruncateSync(fd, 0);
  } catch (err) {
    closeSync(fd);
    throw err;
  }
  return fd;
}

export function writeCheckoutFile(root: string, path: string, content: string): void {
  requireNoFollow();
  confinedCheckoutPath(root, path);
  ensureCheckoutDirectory(root, dirname(path));
  const fd = openForOverwrite(confinedCheckoutPath(root, path), 0o666);
  try {
    writeFileSync(fd, content, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** Validate the complete tree before removing anything; never follow a child link. */
export function preflightCheckoutTree(root: string, path: string, only: { regularFiles?: boolean } = {}): void {
  confinedCheckoutPath(root, path);
  if (!checkoutPathExists(root, path)) return;
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) preflightCheckoutTree(root, join(path, name), only);
  } else if (only.regularFiles && !stat.isFile()) {
    // A pipe, socket or device is not content to copy: opening one can block while the checkout lock is held.
    throw new UnsafeCheckoutPathError();
  }
}

export function removeCheckoutPath(root: string, path: string): void {
  preflightCheckoutTree(root, path);
  function remove(target: string): void {
    if (!checkoutPathExists(root, target)) return;
    if (lstatSync(target).isDirectory()) {
      for (const name of readdirSync(target)) remove(join(target, name));
      rmdirSync(target);
    } else {
      unlinkSync(target);
    }
  }
  remove(path);
}

/** Binary-safe checkpoint/restore through the same final-open boundary. */
export function copyCheckoutPath(root: string, source: string, destination: string): void {
  requireNoFollow();
  // Match cpSync's identity/descendant refusal before opening or allocating:
  // a checkpoint must never truncate its input or recursively copy itself.
  const sourcePath = resolve(source), destinationPath = resolve(destination);
  const child = relative(sourcePath, destinationPath);
  if (child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep))) {
    throw new UnsafeCheckoutPathError();
  }
  // Both trees are validated once, whole, before anything is created. The entries below then keep the checks that
  // guard their own use (each path, just before it is opened, listed or created) and do not re-walk their subtree.
  preflightCheckoutTree(root, source, { regularFiles: true });
  // A pipe, socket or device already at the destination is refused too: opening one for writing can block as well.
  preflightCheckoutTree(root, destination, { regularFiles: true });
  copyValidatedEntry(root, source, destination);
}

function copyValidatedEntry(root: string, source: string, destination: string): void {
  confinedCheckoutPath(root, source);
  confinedCheckoutPath(root, destination);
  const stat = lstatSync(source);
  if (stat.isDirectory()) {
    ensureCheckoutDirectory(root, destination);
    for (const name of readdirSync(source)) copyValidatedEntry(root, join(source, name), join(destination, name));
    return;
  }
  if (!stat.isFile()) throw new UnsafeCheckoutPathError();
  // Non-blocking, and the descriptor itself is checked: an entry swapped for a pipe after the up-front check is refused, not waited on.
  const input = openNoFollow(confinedCheckoutPath(root, source), constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(input).isFile()) throw new UnsafeCheckoutPathError();
    ensureCheckoutDirectory(root, dirname(destination));
    confinedCheckoutPath(root, destination);
    const output = openForOverwrite(confinedCheckoutPath(root, destination), stat.mode & 0o777);
    try {
      writeFileSync(output, readFileSync(input));
    } finally {
      closeSync(output);
    }
  } finally {
    closeSync(input);
  }
}
