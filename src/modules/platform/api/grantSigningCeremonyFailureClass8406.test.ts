/**
 * #8406 item 1: the ceremony routes' failure class, as a pure function, table-tested. `null` means routine: no line.
 * The class is a closed shape: `sqlstate:<SQLSTATE>`, `prisma:<Pnnnn>`, `error:<code-defined class name>` or `other`.
 * Never the message, the stack, or anything the caller sent.
 */
import { describe, expect, it } from 'vitest';
import { ceremonyFailureClass } from './grantSigningCeremonyRoutes.js';
import { CeremonyRefused } from '../lib/signing/grantCeremony.js';
import { GrantSigningRefusal } from '../lib/signing/grantRequests.js';

const SECRET = 'SECRET-grant-terms-req_8406_token';

/** An Error subclass whose constructor name is `name`, however odd. */
function errorNamed(name: string): Error {
  const C = class extends Error {};
  Object.defineProperty(C, 'name', { value: name });
  return new C(SECRET);
}

/** A driver error as Prisma shapes one: `code` is Prisma's, `meta.code` PostgreSQL's SQLSTATE. */
function driverError(code: unknown, metaCode?: unknown): Error {
  const e = new Error(SECRET) as Error & { code?: unknown; meta?: unknown };
  e.code = code;
  if (metaCode !== undefined) e.meta = { code: metaCode, message: SECRET };
  return e;
}

describe('#8406 item 1: ceremonyFailureClass', () => {
  it.each([
    // Routine: typed refusals any anonymous caller can cause.
    ['CeremonyRefused', new CeremonyRefused(), null],
    ['GrantSigningRefusal', new GrantSigningRefusal('SIGNER_NOT_ELIGIBLE', SECRET), null],
    // Item 3 (gate): untyped errors from malformed caller input are refusals too.
    ['TypeError', new TypeError(SECRET), null],
    ['SyntaxError', new SyntaxError(SECRET), null],
    ['a TypeError subclass', new (class BadShape extends TypeError {})(SECRET), null],
    // Driver classes.
    ['SQLSTATE in meta.code', driverError('P2010', '55P03'), 'sqlstate:55P03'],
    ['SQLSTATE wins over the Prisma code', driverError('P2028', '57014'), 'sqlstate:57014'],
    ['Prisma code only', driverError('P2028'), 'prisma:P2028'],
    ['a meta.code that is no SQLSTATE falls back to the Prisma code', driverError('P2010', 'drop table; --'), 'prisma:P2010'],
    // A code-defined class name.
    ['a named Error subclass', errorNamed('LeakyDriverError'), 'error:LeakyDriverError'],
    ['a plain Error', new Error(SECRET), 'error:Error'],
    ['a RangeError (not caller-input class)', new RangeError(SECRET), 'error:RangeError'],
    // The name regex rejects anything that is not a plain identifier, up to 64 characters.
    ['a name with a space', errorNamed('Bad Name'), 'other'],
    ['a name carrying a secret', errorNamed(`x ${SECRET}`), 'other'],
    ['a name starting with a digit', errorNamed('9Lives'), 'other'],
    ['a name with a newline', errorNamed('Name\nforged'), 'other'],
    ['a 65-character name', errorNamed(`A${'b'.repeat(64)}`), 'other'],
    ['a 64-character name', errorNamed(`A${'b'.repeat(63)}`), `error:A${'b'.repeat(63)}`],
    ['an anonymous class', new (class extends Error {})(SECRET), 'other'],
    // Non-Error throws.
    ['a string', SECRET, 'other'],
    ['null', null, 'other'],
    ['undefined', undefined, 'other'],
    ['a number', 42, 'other'],
    ['a plain object with a Prisma code', { code: 'P2028', message: SECRET }, 'prisma:P2028'],
    ['a plain object with a forged name', { name: 'TypeError', message: SECRET }, 'other'],
  ] as const)('%s → %s', (_label, error, expected) => {
    expect(ceremonyFailureClass(error)).toBe(expected);
  });

  it('never returns the message or anything outside the closed shapes', () => {
    const shape = /^(sqlstate:[0-9A-Z]{5}|prisma:P[0-9]{4}|error:[A-Za-z][A-Za-z0-9_]{0,63}|other)$/;
    for (const e of [errorNamed(SECRET), driverError(SECRET, SECRET), new Error(SECRET), { code: SECRET }, SECRET]) {
      const c = ceremonyFailureClass(e);
      expect(c).toMatch(shape);
      expect(c).not.toContain('SECRET');
    }
  });
});
