/** Checkout IO boundary. Parent safety relies on the per-memory checkout lock;
 * O_NOFOLLOW separately closes the final-open race. No host-writer guarantee. */
import {
  constants, lstatSync, mkdirSync, openSync, closeSync, readFileSync,
  writeFileSync, readdirSync, unlinkSync, rmdirSync,
} from 'node:fs';
import { resolve, relative, isAbsolute, sep, dirname, parse, join } from 'node:path';

export class UnsafeCheckoutPathError extends Error {
  readonly code = 'UNSAFE_PATH';
  constructor() {
    super('Checkout path refused');
    this.name = 'UnsafeCheckoutPathError';
  }
}
const absent = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';
function openNoFollow(path: string, flags: number, mode?: number): number {
  try {
    return openSync(path, flags | constants.O_NOFOLLOW, mode);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') throw new UnsafeCheckoutPathError();
    throw err;
  }
}


/** Check ancestors, root and leaf, including dangling links. Missing tails are
 * allowed for preflight; only ensureCheckoutDirectory creates them, one at a time. */
export function confinedCheckoutPath(root: string, path: string): string {
  const base = resolve(root), target = resolve(path), rel = relative(base, target);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new UnsafeCheckoutPathError();
  }
  let current = parse(target).root;
  const parts = target.slice(current.length).split(sep).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || (i < parts.length - 1 && !stat.isDirectory())) {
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
  confinedCheckoutPath(root, path);
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    if (absent(err)) return false;
    throw err;
  }
}

export function ensureCheckoutDirectory(root: string, path: string): void {
  confinedCheckoutPath(root, path);
  // A fresh clone's root may not yet exist. Create/recheck every ancestor,
  // including ancestors above the checkout, rather than recursive mkdir.
  const target = resolve(path);
  let current = parse(target).root;
  for (const part of target.slice(current.length).split(sep).filter(Boolean)) {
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

export function readCheckoutFile(root: string, path: string): string {
  confinedCheckoutPath(root, path);
  const fd = openNoFollow(path, constants.O_RDONLY);
  try {
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function writeCheckoutFile(root: string, path: string, content: string): void {
  confinedCheckoutPath(root, path);
  ensureCheckoutDirectory(root, dirname(path));
  const fd = openNoFollow(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o666);
  try {
    writeFileSync(fd, content, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** Validate the complete tree before removing anything; never follow a child link. */
export function preflightCheckoutTree(root: string, path: string): void {
  confinedCheckoutPath(root, path);
  if (!checkoutPathExists(root, path)) return;
  if (lstatSync(path).isDirectory()) {
    for (const name of readdirSync(path)) preflightCheckoutTree(root, join(path, name));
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
  // Match cpSync's identity/descendant refusal before opening or allocating:
  // a checkpoint must never truncate its input or recursively copy itself.
  const sourcePath = resolve(source), destinationPath = resolve(destination);
  const child = relative(sourcePath, destinationPath);
  if (child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep))) {
    throw new UnsafeCheckoutPathError();
  }
  preflightCheckoutTree(root, source);
  preflightCheckoutTree(root, destination);
  const stat = lstatSync(source);
  if (stat.isDirectory()) {
    ensureCheckoutDirectory(root, destination);
    for (const name of readdirSync(source)) copyCheckoutPath(root, join(source, name), join(destination, name));
    return;
  }
  const input = openNoFollow(source, constants.O_RDONLY);
  try {
    ensureCheckoutDirectory(root, dirname(destination));
    confinedCheckoutPath(root, destination);
    const output = openNoFollow(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, stat.mode & 0o777);
    try {
      writeFileSync(output, readFileSync(input));
    } finally {
      closeSync(output);
    }
  } finally {
    closeSync(input);
  }
}
