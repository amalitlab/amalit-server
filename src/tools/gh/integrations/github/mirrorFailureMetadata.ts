/** #3057: diagnostic values are selected, never redacted from exception text. */
import type { MirrorErrorClass } from './mirrorObligations.js';
export type MirrorFailurePhase = 'token' | 'branch' | 'tree' | 'push' | 'lock' | 'restore' | 'sequence' | 'settle' | 'sweep' | 'git' | 'sync';
type DiagnosticClass = MirrorErrorClass | 'REMOTE_RESTORE' | 'ATTEMPT_SEQUENCE' | 'SETTLEMENT' | 'SWEEP' | 'GIT_COMMAND_FAILED' | 'SYNC_FAILED';
const ALLOWED_ERROR_CODES = ['UNSAFE_PATH', 'GIT_COMMAND_FAILED', 'EACCES', 'ENOENT', 'ENOSPC', 'EROFS', 'EPERM', 'ETIMEDOUT', 'ECONNRESET', 'P2002', 'P2010', 'P2028', 'P2034', 'P2024', 'P1001', 'P1017'] as const;
type ProviderCode = typeof ALLOWED_ERROR_CODES[number];
// Prisma and our wrapper assign own names. Native Error names are inherited and intentionally not classified.
const ERROR_TYPES = ['GitCommandError', 'PrismaClientInitializationError',
  'PrismaClientKnownRequestError', 'PrismaClientUnknownRequestError', 'PrismaClientRustPanicError', 'PrismaClientValidationError'] as const;
/** Where a native errno came from: a closed set, derived from the syscall and address fields, never copied from them. */
const ORIGINS = ['filesystem', 'spawn', 'socket'] as const;
export type MirrorFailureOrigin = typeof ORIGINS[number];
/** The calls Node's file system API reports an errno from. Any other syscall (a spawn, a socket connect) names another origin. */
export const FILESYSTEM_SYSCALLS: ReadonlySet<string> = new Set(['open', 'close', 'read', 'write', 'fstat', 'lstat', 'stat', 'statfs', 'mkdir', 'mkdtemp', 'rmdir', 'rm', 'unlink', 'rename', 'copyfile', 'cp', 'scandir', 'opendir', 'readlink', 'realpath', 'symlink', 'link', 'chmod', 'fchmod', 'chown', 'fchown', 'lchown', 'utime', 'futime', 'lutime', 'access', 'truncate', 'ftruncate', 'fsync', 'fdatasync']);
const SOCKET_SYSCALLS: ReadonlySet<string> = new Set(['connect', 'bind', 'listen', 'accept', 'send', 'sendto', 'recvfrom', 'shutdown', 'getaddrinfo', 'getnameinfo', 'setsockopt']);
const SIGNALS = ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGABRT'] as const;
export interface MirrorFailureMetadata {
  phase: MirrorFailurePhase;
  class: DiagnosticClass;
  exitCode?: number;
  httpStatus?: number;
  providerCode?: ProviderCode;
  errorType?: typeof ERROR_TYPES[number];
  signal?: typeof SIGNALS[number];
  /** Which kind of call raised a native errno: the file system, a spawn or a socket; absent when it names none of them. */
  origin?: MirrorFailureOrigin;
}

/** Own data properties only: no getters, conversion or prototype walk; throwing Proxy traps are contained. */
export function ownDataProperty(error: unknown, key: string): unknown {
  if ((typeof error !== 'object' || error === null) && typeof error !== 'function') return undefined;
  try { return Object.getOwnPropertyDescriptor(error, key)?.value; } catch { return undefined; }
}
function isBoundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}
/**
 * Codes only a socket or a pipe raises. A `read` or a `write` is a file system call and a socket call alike, and a socket one has no
 * address to say so; one of these codes on it is the socket (#9076). A code the file system also raises (EACCES, EIO) is not in it.
 */
const SOCKET_ONLY_CODES: ReadonlySet<string> = new Set(['ECONNRESET', 'ECONNABORTED', 'ECONNREFUSED', 'EPIPE', 'ENOTCONN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN']);
/** The error names an address, a port or any syscall: the runtime raised it, so its code is a real errno. */
export function namesAnOrigin(error: unknown): boolean {
  return ownDataProperty(error, 'address') !== undefined || ownDataProperty(error, 'port') !== undefined || typeof ownDataProperty(error, 'syscall') === 'string';
}
/**
 * The origin of a native errno, read from own data fields only; the field values select a closed name and are never echoed. The ONE
 * reader: the failure text (`checkoutFailureText`) and the log metadata both call it, so they cannot name two origins (#9076). An
 * address or a port wins over the syscall, as a spawn's own syscall wins over both.
 */
export function errnoOrigin(error: unknown): MirrorFailureOrigin | undefined {
  const syscall = ownDataProperty(error, 'syscall');
  if (typeof syscall === 'string' && (syscall === 'spawn' || syscall.startsWith('spawn '))) return 'spawn';
  if (ownDataProperty(error, 'address') !== undefined || ownDataProperty(error, 'port') !== undefined) return 'socket';
  if (typeof syscall !== 'string') return undefined;
  if (SOCKET_SYSCALLS.has(syscall)) return 'socket';
  if (FILESYSTEM_SYSCALLS.has(syscall)) {
    const code = ownDataProperty(error, 'code');
    return (syscall === 'read' || syscall === 'write') && typeof code === 'string' && SOCKET_ONLY_CODES.has(code) ? 'socket' : 'filesystem';
  }
  return undefined;
}
/** Caller supplies the fixed phase/class. The thrown value can supply only bounded numeric or closed-enum fields. */
export function mirrorFailureMetadata(error: unknown, phase: MirrorFailurePhase, failureClass: DiagnosticClass): MirrorFailureMetadata {
  const result: MirrorFailureMetadata = { phase, class: failureClass };
  const code = ownDataProperty(error, 'code');
  const errorCode = ownDataProperty(error, 'errorCode');
  const providerCode = ownDataProperty(error, 'providerCode');
  const name = ownDataProperty(error, 'name');
  const signal = ownDataProperty(error, 'signal');
  const exitCode = ownDataProperty(error, 'exitCode');
  const status = ownDataProperty(error, 'status');
  const httpStatus = ownDataProperty(error, 'httpStatus');
  if (isBoundedInteger(exitCode, 0, 255)) result.exitCode = exitCode;
  else if (isBoundedInteger(code, 0, 255)) result.exitCode = code;
  if (isBoundedInteger(httpStatus, 100, 599)) result.httpStatus = httpStatus;
  else if (isBoundedInteger(status, 100, 599)) result.httpStatus = status;
  // Only the fixed Git wrapper marker gives its retained spawn code precedence over the native code.
  // Prisma initialization errors instead put their code in errorCode; the same closed set applies.
  if (code === 'GIT_COMMAND_FAILED' && typeof providerCode === 'string' && (ALLOWED_ERROR_CODES as readonly string[]).includes(providerCode)) result.providerCode = providerCode as ProviderCode;
  else if (typeof code === 'string' && (ALLOWED_ERROR_CODES as readonly string[]).includes(code)) result.providerCode = code as ProviderCode;
  else if (typeof errorCode === 'string' && (ALLOWED_ERROR_CODES as readonly string[]).includes(errorCode)) result.providerCode = errorCode as ProviderCode;
  if (typeof name === 'string' && (ERROR_TYPES as readonly string[]).includes(name)) result.errorType = name as typeof ERROR_TYPES[number];
  if (typeof signal === 'string' && (SIGNALS as readonly string[]).includes(signal)) result.signal = signal as typeof SIGNALS[number];
  const origin = errnoOrigin(error);
  if (origin) result.origin = origin;
  return result;
}
