/**
 * The pins of the App-ref resolution failure predicate (#6153: moved with it from
 * `platform/lib/auth/workerRead.test.ts`, text unchanged; that file's header says why the predicate is pinned directly).
 */
import { describe, it, expect } from 'vitest';
import { isAppRefResolutionFailure } from './appRefResolutionFailure.js';
import { AppNotFoundError, AmbiguousLegacyUrnError } from './errors.js';
import { UrnNotQualifiedError, UrnParseError } from '../urn.js';

describe('isAppRefResolutionFailure (#4838 shared fold predicate)', () => {
  it('admits exactly the four ref-resolution failures', () => {
    expect(isAppRefResolutionFailure(new AppNotFoundError('x'))).toBe(true);
    expect(isAppRefResolutionFailure(new AmbiguousLegacyUrnError('x', []))).toBe(true);
    expect(isAppRefResolutionFailure(new UrnNotQualifiedError('x', undefined, 'app'))).toBe(true);
    expect(isAppRefResolutionFailure(new UrnParseError('x', 'invalid-charset'))).toBe(true);
  });

  it('refuses everything else (a database fault stays out — narrow catch)', () => {
    expect(isAppRefResolutionFailure(new Error('synthetic db fault'))).toBe(false);
    expect(isAppRefResolutionFailure(null)).toBe(false);
    expect(isAppRefResolutionFailure(undefined)).toBe(false);
  });
});
