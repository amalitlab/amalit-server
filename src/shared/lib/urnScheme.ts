/**
 * The one place that names the URN schemes (hadron-server#4534): the scheme the server writes, and the schemes its
 * own readers accept. Code elsewhere in `src/` takes the scheme from here and never spells it, so a change of scheme
 * is a change of this file; `src/shared/test/urnSchemeGuard4534.test.ts` fails on a scheme spelled in code.
 *
 * Prefer the library's composers and parsers (`urn.ts`, `urnEmit.ts`). What is here serves the places they do not: a
 * prefix cut from or joined to a URN whose parts are already known, and patterns that find a URN in text.
 *
 * Two sets of readers, and the difference is deliberate:
 *   - ANY scheme: also accepts the legacy `urn:`, as the library does.
 *   - CURRENT schemes only: refuses the legacy `urn:`. These are the stricter doors (include tags, task references and
 *     handles, worker refs of tasks, skill-file headers, the role-task lint, instruction refs). Moving a door from one
 *     set to the other changes what it accepts.
 */
// The library itself, not `./urn.js`: that file wraps the library with what is defined here.
import { CANONICAL_SCHEME, LEGACY_SCHEME, PRE_RENAME_SCHEME } from '@amalit/urn-lib-js';

/**
 * The scheme of every URN the server writes: still `hrn:` (hadron-server#4534, PR 2). The library's composers write
 * `ama:`; `./urn.js` turns that back into this scheme, so the server reads `ama:` before any client sends it and writes
 * it only in a later step.
 */
export const EMITTED_SCHEME: string = PRE_RENAME_SCHEME;

/** `ama:` is the scheme after the rename to Amalit and `hrn:` the one before it; both are read forever. */
const CURRENT_SCHEMES: readonly string[] = [CANONICAL_SCHEME, PRE_RENAME_SCHEME];
const ANY_SCHEMES: readonly string[] = [...CURRENT_SCHEMES, LEGACY_SCHEME];

const oneOf = (schemes: readonly string[]) => `(?:${schemes.join('|')})`;
/** `abc` as `[Aa][Bb][Cc]`: matches in any case inside a pattern whose other parts are case-sensitive. */
const inAnyCase = (word: string) => [...word].map((c) => `[${c.toUpperCase()}${c.toLowerCase()}]`).join('');

/** Pattern source, one non-capturing group without the colon: any scheme the server reads, the legacy one included. */
export const ANY_SCHEME = oneOf(ANY_SCHEMES);
/** {@link ANY_SCHEME} in any letter case, for a pattern that cannot take the `i` flag. */
export const ANY_SCHEME_IN_ANY_CASE = oneOf(ANY_SCHEMES.map(inAnyCase));
/** Pattern source, one non-capturing group without the colon: the current schemes, never the legacy `urn`. */
export const CURRENT_SCHEME = oneOf(CURRENT_SCHEMES);

/**
 * `urn` under the scheme the server writes, when it starts with another current scheme (`ama:node:x` → `hrn:node:x`).
 * Any other text, the legacy `urn:` included, is returned as it is. For a full URN only: a bare `<root>:<slug>` whose
 * root is the handle `ama` would be changed.
 */
export const inEmittedScheme = (urn: string): string => {
  const other = CURRENT_SCHEMES.find((scheme) => scheme !== EMITTED_SCHEME && urn.startsWith(`${scheme}:`));
  return other === undefined ? urn : `${EMITTED_SCHEME}${urn.slice(other.length)}`;
};

/** What a URN of `type` that the server writes starts with, both colons included. */
export const urnPrefix = (type: string): string => `${EMITTED_SCHEME}:${type}:`;

/** Every prefix of `type` under any scheme the server reads, the current schemes first. */
export const anyUrnPrefixes = (type: string): string[] => ANY_SCHEMES.map((scheme) => `${scheme}:${type}:`);

/** Every prefix of `type` under a current scheme, never the legacy `urn:`. */
export const currentUrnPrefixes = (type: string): string[] => CURRENT_SCHEMES.map((scheme) => `${scheme}:${type}:`);

/** Whether `value` starts with a current scheme (case-sensitive); the library's `hasSchemePrefix` also takes `urn:`. */
export const hasCurrentScheme = (value: string): boolean => CURRENT_SCHEMES.some((scheme) => value.startsWith(`${scheme}:`));

/** Whether `value` starts with a current scheme and `type` (case-sensitive). It does not check the rest of the URN. */
export const hasCurrentUrnPrefix = (value: string, type: string): boolean =>
  currentUrnPrefixes(type).some((prefix) => value.startsWith(prefix));
