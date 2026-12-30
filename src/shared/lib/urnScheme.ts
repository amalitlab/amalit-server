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
 *
 * Changing the canonical scheme (step 2 of #4534, `hrn` to `ama`): were `CURRENT_SCHEMES` `[CANONICAL_SCHEME]` alone, the
 * stricter doors would refuse `hrn:` the moment the canonical one changes. So that change adds the old scheme to
 * `CURRENT_SCHEMES` (done in PR 2: `[ama, hrn]`), for as long as stored data or clients still hold it;
 * `urnSchemeGuard4534.test.ts` pins what each set accepts.
 */
// The library itself, not `./urn.js`: that file wraps the library with what is defined here.
import { CANONICAL_SCHEME, LEGACY_SCHEME, PRE_RENAME_SCHEME } from '@amalit/urn-lib-js';

/**
 * The scheme of every URN the server writes: `ama:`, the library's canonical scheme (hadron-server#7852, step 3 of #4534).
 * Two things stay `hrn:` on purpose: an automation pin keeps `hrn:` inside its hash (`automationPin1719.test.ts`, block
 * `#4534`), and a URN already stored is not rewritten; both are read as before, and `./urn.js` reads `hrn:` and `urn:`
 * input as it did.
 */
export const EMITTED_SCHEME: string = CANONICAL_SCHEME;

/**
 * `ama:` is the scheme after the rename to Amalit and `hrn:` the one before it; both are read forever. This is the step the
 * header describes: the old scheme stays in the set on purpose.
 */
const CURRENT_SCHEMES: readonly string[] = [CANONICAL_SCHEME, PRE_RENAME_SCHEME];
const ANY_SCHEMES: readonly string[] = [...CURRENT_SCHEMES, LEGACY_SCHEME];

/**
 * Every scheme word the server reads, the legacy one included. amalit-server#8928 (QAHP, cor:urn:010:01): each is also a
 * root name nobody may take, in either registry mode (`FIXED_ROOT_NAMES` in `mintPrincipal.ts`).
 */
export const SCHEME_WORDS: readonly string[] = ANY_SCHEMES;

const oneOf = (schemes: readonly string[]) => `(?:${schemes.join('|')})`;
/** `abc` as `[Aa][Bb][Cc]`: matches in any case inside a pattern whose other parts are case-sensitive. */
const inAnyCase = (word: string) => [...word].map((c) => `[${c.toUpperCase()}${c.toLowerCase()}]`).join('');

/*
 * The three `*_SCHEME_PATTERN` values are pattern source for `new RegExp`, not schemes to compare with `===`: one
 * non-capturing group, no colon.
 */
/** Any scheme the server reads, the legacy `urn` included. */
export const ANY_SCHEME_PATTERN = oneOf(ANY_SCHEMES);
/** {@link ANY_SCHEME_PATTERN} in any letter case, for a pattern that cannot take the `i` flag. */
export const ANY_SCHEME_PATTERN_IN_ANY_CASE = oneOf(ANY_SCHEMES.map(inAnyCase));
/** The current schemes only, never the legacy `urn`. */
export const CURRENT_SCHEME_PATTERN = oneOf(CURRENT_SCHEMES);

/**
 * `urn` under the scheme the server writes, when it starts with another current scheme (`ama:node:x` → `hrn:node:x`).
 * Any other text, the legacy `urn:` included, is returned as it is. For a full URN only: a bare `<root>:<slug>` whose
 * root is the handle `ama` would be changed.
 */
export const inEmittedScheme = (urn: string): string => {
  const other = CURRENT_SCHEMES.find((scheme) => scheme !== EMITTED_SCHEME && urn.startsWith(`${scheme}:`));
  return other === undefined ? urn : `${EMITTED_SCHEME}${urn.slice(other.length)}`;
};

/**
 * The scheme an automation pin keeps inside its hash (hadron-server#4534 plan, PR 2; #7852): a pin hashed under `hrn:`
 * must keep verifying, so the server writes `ama:` everywhere except here. A pin's URNs are not rewritten when read.
 */
export const PIN_SCHEME: string = PRE_RENAME_SCHEME;

/** `urn` under the scheme a pin keeps, when it starts with another current scheme (`ama:node:x` → `hrn:node:x`); other text as it is. */
export const inPinScheme = (urn: string): string => {
  const other = CURRENT_SCHEMES.find((scheme) => scheme !== PIN_SCHEME && urn.startsWith(`${scheme}:`));
  return other === undefined ? urn : `${PIN_SCHEME}${urn.slice(other.length)}`;
};

/**
 * `urn` under every current scheme, the one the server writes first (`ama:asset:x` → `ama:asset:x`, `hrn:asset:x`). For code
 * that looks for a URN it knows in text a person or an older server stored: a stored URN keeps the scheme it was written
 * under (#7852), so a search by the emitted spelling alone misses every reference stored before the switch.
 */
export const inEachCurrentScheme = (urn: string): string[] => {
  const emitted = inEmittedScheme(urn);
  const colon = emitted.indexOf(':');
  return [emitted, ...CURRENT_SCHEMES.filter((scheme) => scheme !== EMITTED_SCHEME).map((scheme) => `${scheme}${emitted.slice(colon)}`)];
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

/** A pattern from the builders below is hoisted and shared; `g` and `y` make `lastIndex` state, so they are refused (#7914). */
const refuseStatefulFlags = (flags: string): void => {
  if (/[gy]/.test(flags)) throw new Error(`a URN prefix pattern is shared, so stateful flags are refused: "${flags}" has g or y`);
};

/**
 * `^<any scheme>:<type>:` as a pattern (case-insensitive unless `flags` says otherwise). `type` is a literal word, not
 * user input: it is put into the pattern as written. `g` and `y` in `flags` throw: the pattern is usually kept in a
 * module constant, and those flags would carry `lastIndex` from one `test` to the next.
 */
export const anyUrnTypePrefixPattern = (type: string, flags = 'i'): RegExp => {
  refuseStatefulFlags(flags);
  return new RegExp(`^${ANY_SCHEME_PATTERN}:${type}:`, flags);
};

/** {@link anyUrnTypePrefixPattern} for the current schemes: the legacy `urn:` does not match. Refuses `g` and `y` the same way. */
export const currentUrnTypePrefixPattern = (type: string, flags = 'i'): RegExp => {
  refuseStatefulFlags(flags);
  return new RegExp(`^${CURRENT_SCHEME_PATTERN}:${type}:`, flags);
};

const ANY_SCHEME_PREFIX = new RegExp(`^${ANY_SCHEME_PATTERN}:`, 'i');

/** Whether `value` starts with any scheme the server reads (the legacy `urn:` included), in any letter case. Nothing after the colon is checked. */
export const hasAnyScheme = (value: string): boolean => ANY_SCHEME_PREFIX.test(value);

/** A node URN's scheme and type, any scheme and any case. The one definition: the specs reader and the MCP door share it. */
export const NODE_URN_PREFIX = anyUrnTypePrefixPattern('node');
