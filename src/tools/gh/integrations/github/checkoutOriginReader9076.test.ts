/**
 * amalit-server#9076 (follow-ups of #9022; cor:api:260:01: an unexpected error's detail, here a hostname, does not reach a caller):
 *  1. a resolver code (`EAI_AGAIN`, `EAI_NONAME`) is a native errno: its text, which carries the hostname, is replaced;
 *  2. the failure text and the log metadata read the origin of a native errno with ONE reader, so they cannot disagree
 *     (an error with `syscall: 'open'` and a port was socket in the metadata and checkout I/O in the text);
 *  3. a socket `read` or `write` that failed with a socket code and carries no address is a socket, not the file system.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkoutFailureText, isCheckoutFilesystemFailure, reportCheckoutFailure } from './checkoutFailureText.js';
import { mirrorFailureMetadata } from './mirrorFailureMetadata.js';

const errno = (code: string, fields: Record<string, unknown> = {}, message = `${code} somewhere`): Error =>
  Object.assign(new Error(message), { code, ...fields });
const origin = (e: unknown) => mirrorFailureMetadata(e, 'git', 'GIT_COMMAND_FAILED').origin;
const HOST = 'db.internal.example';

afterEach(() => vi.restoreAllMocks());

describe('a resolver code is a native errno (#9076 item 1)', () => {
  const EAI = ['EAI_AGAIN', 'EAI_NONAME', 'EAI_FAIL', 'EAI_MEMORY', 'EAI_SERVICE', 'EAI_BADFLAGS', 'EAI_FAMILY'];

  it.each(EAI)('%s from getaddrinfo is replaced by a fixed text that holds no hostname, and is not checkout I/O', (code) => {
    const e = errno(code, { syscall: 'getaddrinfo', hostname: HOST }, `getaddrinfo ${code} ${HOST}`);
    expect(checkoutFailureText(e, `caller text ${HOST}`)).toBe('Git operation failed');
    expect(isCheckoutFilesystemFailure(e)).toBe(false);
    expect(origin(e)).toBe('socket');
  });

  it('is reported once, with the caller\'s phase and class, and no hostname in the line', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const e = errno('EAI_AGAIN', { syscall: 'getaddrinfo', hostname: HOST }, `getaddrinfo EAI_AGAIN ${HOST}`);
    expect(reportCheckoutFailure(e, { phase: 'push', failureClass: 'LOCK_FAILED' })).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(spy.mock.calls)).not.toContain(HOST);
    expect(spy.mock.calls[0]![1]).toEqual({ phase: 'push', class: 'LOCK_FAILED', origin: 'socket' });
  });

  it('keeps the caller\'s text when it names no origin at all (a synthetic or wrapped error), as every errno name does', () => {
    expect(checkoutFailureText(errno('EAI_AGAIN'), 'caller text')).toBe('caller text');
    expect(checkoutFailureText(errno('ECONNREFUSED'), 'caller text')).toBe('caller text');
  });

  it('is bounded like ERRNO_NAME: 31 characters at most, upper case or digits after EAI_, never open-ended', () => {
    const fields = { syscall: 'getaddrinfo', hostname: HOST };
    const longest = `EAI_${'A'.repeat(27)}`;
    expect(longest).toHaveLength(31);
    expect(checkoutFailureText(errno(longest, fields), 'caller text')).toBe('Git operation failed');
    for (const code of [`EAI_${'A'.repeat(28)}`, `EAI_${'A'.repeat(500)}`, 'EAI_', 'EAI_again', 'EAI_A-B', 'EAI_A B', 'EAI__AGAIN\n', 'xEAI_AGAIN', 'EAI']) {
      expect(checkoutFailureText(errno(code, fields), 'caller text'), JSON.stringify(code)).toBe('caller text');
    }
  });
});

describe('the text and the log metadata read one origin (#9076 item 2)', () => {
  it('the issue\'s own case: syscall open with a port is a socket in both, and the text is a fixed one', () => {
    const e = errno('EACCES', { syscall: 'open', port: 5432, path: '/srv/private/file' }, "EACCES open '/srv/private/file'");
    expect(origin(e)).toBe('socket');
    expect(isCheckoutFilesystemFailure(e)).toBe(false);
    expect(checkoutFailureText(e, 'caller text')).toBe('Git operation failed');
  });

  it('an address with a file system syscall is the same', () => {
    const e = errno('ENOENT', { syscall: 'stat', address: '/var/run/postgresql/.s.PGSQL.5432' });
    expect(origin(e)).toBe('socket');
    expect(isCheckoutFilesystemFailure(e)).toBe(false);
    expect(checkoutFailureText(e, 'caller text')).toBe('Git operation failed');
  });

  const SYSCALLS = [undefined, 'open', 'read', 'write', 'stat', 'mkdir', 'connect', 'getaddrinfo', 'send', 'spawn git', 'kill', 7];
  const EXTRAS: Array<Record<string, unknown>> = [{}, { address: '10.0.0.5' }, { port: 5432 }, { address: '10.0.0.5', port: 5432 }];
  const CODES = ['EACCES', 'ENOENT', 'ENOSPC', 'EIO', 'EPERM', 'ECONNREFUSED', 'EHOSTUNREACH', 'EXDEV', 'EAI_AGAIN'];

  it('whatever the fields, a native errno that names an origin gets a fixed text, and the two labels agree', () => {
    for (const code of CODES) for (const syscall of SYSCALLS) for (const extra of EXTRAS) {
      const e = errno(code, { ...(syscall === undefined ? {} : { syscall }), ...extra });
      const names = syscall !== undefined && typeof syscall === 'string' || 'address' in extra || 'port' in extra;
      if (!names) continue;
      const label = `${code} ${String(syscall)} ${JSON.stringify(extra)}`;
      const text = checkoutFailureText(e, 'caller text');
      expect(['Git checkout operation failed', 'Git operation failed'], label).toContain(text);
      expect(isCheckoutFilesystemFailure(e), label).toBe(origin(e) === 'filesystem');
      expect(text === 'Git checkout operation failed', label).toBe(origin(e) === 'filesystem');
    }
  });

  it('a spawn and an unknown syscall stay not-checkout-I/O', () => {
    expect(isCheckoutFilesystemFailure(errno('ENOENT', { syscall: 'spawn git' }))).toBe(false);
    expect(origin(errno('ENOENT', { syscall: 'spawn git' }))).toBe('spawn');
    expect(isCheckoutFilesystemFailure(errno('ENOENT', { syscall: 'kill' }))).toBe(false);
    expect(origin(errno('ENOENT', { syscall: 'kill' }))).toBeUndefined();
    expect(checkoutFailureText(errno('ENOENT', { syscall: 'kill' }), 'caller text')).toBe('Git operation failed');
  });
});

describe('a socket read or write is a socket, not the file system (#9076 item 3)', () => {
  it.each([
    ['ECONNRESET', 'read'], ['ECONNRESET', 'write'], ['EPIPE', 'write'], ['ECONNABORTED', 'read'],
    ['ETIMEDOUT', 'read'], ['ENOTCONN', 'write'], ['ECONNREFUSED', 'read'],
  ])('%s from a %s with no address is the socket origin and not checkout I/O', (code, syscall) => {
    const e = errno(code, { syscall }, `${syscall} ${code} /srv/private`);
    expect(origin(e)).toBe('socket');
    expect(isCheckoutFilesystemFailure(e)).toBe(false);
    expect(checkoutFailureText(e, 'caller text')).toBe('Git operation failed');
  });

  it.each(['EACCES', 'ENOSPC', 'EIO', 'EISDIR', 'EROFS', 'EDQUOT'])('control: %s from a read or a write is still the file system', (code) => {
    for (const syscall of ['read', 'write']) {
      const e = errno(code, { syscall });
      expect(origin(e), `${code} ${syscall}`).toBe('filesystem');
      expect(checkoutFailureText(e, 'caller text'), `${code} ${syscall}`).toBe('Git checkout operation failed');
    }
  });
});
