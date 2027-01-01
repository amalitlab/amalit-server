import { errnoOrigin, mirrorFailureMetadata, namesAnOrigin, ownDataProperty, type MirrorFailureMetadata, type MirrorFailurePhase } from './mirrorFailureMetadata.js';
type MirrorFailureClass = MirrorFailureMetadata['class'];

const CHECKOUT_IO_CODES = new Set(['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EISDIR', 'ENOSPC', 'EIO', 'EMFILE', 'ENFILE', 'EROFS', 'ENAMETOOLONG', 'EBUSY', 'EEXIST', 'ENOTEMPTY', 'ELOOP', 'EINVAL', 'EDQUOT', 'ESTALE', 'EFBIG']);

// A POSIX errno name, bounded: ECONNREFUSED, EHOSTUNREACH, EADDRINUSE; or a resolver code, bounded the same (31 characters at most):
// EAI_AGAIN, EAI_NONAME (its text carries the hostname: cor:api:260:01, #9076). Node's own ERR_* codes and Prisma's P-codes do not match.
const ERRNO_NAME = /^(?:E[A-Z0-9]{1,31}|EAI_[A-Z0-9]{1,27})$/;
/**
 * A native errno: a code from the finite checkout set, or any other errno name on an error that names its origin (a
 * syscall, an address or a port): EXDEV, ETXTBSY, EAGAIN, EMLINK on a file system call and ECONNREFUSED, EHOSTUNREACH on a
 * socket are all native, so none puts a path or an address into a published text. An errno name with no origin field at
 * all (a synthetic or wrapped error) keeps the caller's text.
 */
function isNativeErrno(error: unknown): boolean {
  const code = ownDataProperty(error, 'code');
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
  const origin = errnoOrigin(error);
  if (origin !== undefined) return origin === 'filesystem';
  // No origin: either no origin field at all (the code classification stands) or a syscall that is none of the three.
  return !namesAnOrigin(error);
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
