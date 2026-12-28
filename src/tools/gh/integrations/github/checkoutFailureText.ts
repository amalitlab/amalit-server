import { FILESYSTEM_SYSCALLS, mirrorFailureMetadata, type MirrorFailureMetadata, type MirrorFailurePhase } from './mirrorFailureMetadata.js';
type MirrorFailureClass = MirrorFailureMetadata['class'];

const CHECKOUT_IO_CODES = new Set(['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EISDIR', 'ENOSPC', 'EIO', 'EMFILE', 'ENFILE', 'EROFS', 'ENAMETOOLONG', 'EBUSY', 'EEXIST', 'ENOTEMPTY', 'ELOOP', 'EINVAL', 'EDQUOT', 'ESTALE', 'EFBIG']);

function ownValue(error: unknown, key: string): unknown {
  try { return error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, key)?.value : undefined; } catch { return undefined; }
}
// A POSIX errno name, bounded: ECONNREFUSED, EHOSTUNREACH, EADDRINUSE. Node's own ERR_* codes and Prisma's P-codes do not match.
const ERRNO_NAME = /^E[A-Z0-9]{1,31}$/;
/** The error names an address, a port or a syscall outside the file system: it did not come from a checkout read or write. */
function namesAnotherOrigin(error: unknown): boolean {
  if (ownValue(error, 'address') !== undefined || ownValue(error, 'port') !== undefined) return true;
  const syscall = ownValue(error, 'syscall');
  return typeof syscall === 'string' && !FILESYSTEM_SYSCALLS.has(syscall);
}
/** The error carries a syscall, an address or a port: the runtime raised it, so its code is a real errno. */
function namesAnOrigin(error: unknown): boolean {
  return namesAnotherOrigin(error) || typeof ownValue(error, 'syscall') === 'string';
}
/**
 * A native errno: a code from the finite checkout set, or any other errno name on an error that names its origin (a
 * syscall, an address or a port): EXDEV, ETXTBSY, EAGAIN, EMLINK on a file system call and ECONNREFUSED, EHOSTUNREACH on a
 * socket are all native, so none puts a path or an address into a published text. An errno name with no origin field at
 * all (a synthetic or wrapped error) keeps the caller's text.
 */
function isNativeErrno(error: unknown): boolean {
  const code = ownValue(error, 'code');
  if (typeof code !== 'string') return false;
  return CHECKOUT_IO_CODES.has(code) || (ERRNO_NAME.test(code) && namesAnOrigin(error));
}

/**
 * Checkout I/O is a file system errno that the file system raised: the code is in the finite set and the error does not name
 * another origin. A spawn (`syscall: 'spawn git'`) or a socket connect to the database (`syscall: 'connect'`, or an address
 * or port) shares codes such as ENOENT and EACCES with the file system and is not checkout I/O. An error with no origin
 * field at all keeps the code classification.
 */
export function isCheckoutFilesystemFailure(error: unknown): boolean {
  if (!isNativeErrno(error)) return false;
  const syscall = ownValue(error, 'syscall');
  if (syscall !== undefined) return typeof syscall === 'string' && FILESYSTEM_SYSCALLS.has(syscall);
  return ownValue(error, 'address') === undefined && ownValue(error, 'port') === undefined;
}

/** Preserve ordinary failures, but never publish native filesystem paths or the text of another origin's native error. */
export function checkoutFailureText(error: unknown, otherwise: string): string {
  if (isCheckoutFilesystemFailure(error)) return 'Git checkout operation failed';
  // Its message can carry a socket path or the command line: say only that the operation failed.
  if (isNativeErrno(error)) return 'Git operation failed';
  return otherwise;
}

/**
 * The one diagnostic of a failure whose text `checkoutFailureText` replaces (a native errno). A checkout filesystem
 * failure is labelled as checkout I/O; a native errno of another origin keeps the caller's phase and class. Returns
 * whether it reported, so a caller that logs its own line for every other failure logs exactly one line per failure.
 * The metadata is bounded fields only: no path, no message. A label is the caller's fixed text (a memory id at most).
 */
export function reportCheckoutFailure(
  error: unknown,
  where: { phase: MirrorFailurePhase; failureClass: MirrorFailureClass },
  labels = { filesystem: '[gitCheckout] Checkout IO failed', other: '[gitCheckout] Operation failed' },
): boolean {
  if (isCheckoutFilesystemFailure(error)) {
    console.error(labels.filesystem, mirrorFailureMetadata(error, 'tree', 'TREE_WRITE'));
    return true;
  }
  if (!isNativeErrno(error)) return false;
  console.error(labels.other, mirrorFailureMetadata(error, where.phase, where.failureClass));
  return true;
}
