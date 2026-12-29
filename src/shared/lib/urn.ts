// URN compose/parse/normalize — EXTRACTED to @amalit/urn-lib-js.
//
// Per #693 / design decision D-2026-07-15-005, this module moved to a
// standalone, fixture-corpus-driven package (paired with urn-lib-go) to end the
// copy-pasted URN-parser drift across server / portal / docs / cli (#239). The
// full surface — including the #684 `secret` URN type — is ported verbatim and
// verified against a 155-case conformance corpus in both TS and Go, and against
// this file's own former implementation before extraction.
//
// The library's only door into `src/` (src/shared/test/urnLibDoor4534.test.ts): import it from here, never directly.
//
// hadron-server#4534, PR 2: the library reads `ama:`, `hrn:` and `urn:` and writes `ama:`, but the server still writes
// `hrn:` (`EMITTED_SCHEME`) until the clients read `ama:`. So every export that writes a scheme is wrapped here: a URN it
// returns, a URN field of what it returns and the text of an error it throws come back under `hrn:`. A wrapped error
// keeps its class, and the value the caller sent, echoed in the message, keeps its own spelling. Each function the
// library exports is either wrapped or listed in `WRITES_NO_SCHEME`; the door test fails on one that is neither.
import * as lib from '@amalit/urn-lib-js';
import { EMITTED_SCHEME, hasCurrentScheme, inCurrentForm, inEmittedScheme } from './urnScheme.js';

export * from '@amalit/urn-lib-js';

/**
 * The library's `CANONICAL_SCHEME` is `ama`, the scheme it writes. Through this door it is the scheme the server writes, so
 * a URN built from it is written under `hrn:` like every other URN the door hands out. Name schemes through `urnScheme.ts`.
 */
export const CANONICAL_SCHEME: string = EMITTED_SCHEME;

/** The wrappers defined here, for the door test. */
export const WRAPPED = new Set<unknown>();

/** The scheme the library writes, where it starts a word: at the start, or after a space, a quote or a bracket. */
const LIBRARY_SCHEME_IN_TEXT = new RegExp(`(?<=^|[\\s"'\`(\\[])${lib.CANONICAL_SCHEME}:`, 'g');

/**
 * `text` with each scheme the library wrote changed to the one the server writes, except inside a value the caller sent
 * (`echoed`), which the library's messages quote (`URN "…"`) as it was given. Only the scheme at the start of a word is
 * the library's, so a root or slug that ends in it (`obama:`) is never touched. Only a value that holds the scheme
 * protects anything, and only where it stands whole between quotes, so a short one (`a`, `ama`, `ama:`) cannot hide the
 * library's own text.
 */
function inEmittedText(text: string, echoed: readonly unknown[]): string {
  const scheme = `${lib.CANONICAL_SCHEME}:`;
  const protectedRanges: Array<[number, number]> = [];
  for (const value of new Set(echoed)) {
    if (typeof value !== 'string' || !value.includes(scheme)) continue;
    const quoted = `"${value}"`;
    for (let at = text.indexOf(quoted); at !== -1; at = text.indexOf(quoted, at + 1)) protectedRanges.push([at + 1, at + quoted.length - 1]);
  }
  return text.replace(LIBRARY_SCHEME_IN_TEXT, (match, at: number) =>
    protectedRanges.some(([from, to]) => at >= from && at < to) ? match : `${EMITTED_SCHEME}:`);
}

/**
 * A library error with its text under the scheme the server writes. A value the caller passed keeps its spelling; a value
 * the library made (the URN a composer built and then refused) is rewritten too.
 */
function rewrittenError(err: unknown, args: readonly unknown[]): unknown {
  if (!(err instanceof Error)) return err;
  err.message = inEmittedText(err.message, args);
  if (err instanceof lib.UrnParseError && !args.includes(err.input)) (err as { input: string }).input = inEmittedScheme(err.input);
  if (err instanceof lib.UrnNotQualifiedError && !args.includes(err.offendingValue)) {
    (err as { offendingValue: string }).offendingValue = inEmittedScheme(err.offendingValue);
  }
  return err;
}

/** `fn`, its result passed through `out` and its error's text rewritten. */
function wrapped<A extends unknown[], R>(fn: (...args: A) => R, out?: (result: R, ...args: A) => R) {
  const wrapper = (...args: A): R => {
    let result: R;
    try {
      result = fn(...args);
    } catch (err) {
      throw rewrittenError(err, args);
    }
    return out ? out(result, ...args) : result;
  };
  WRAPPED.add(wrapper);
  return wrapper;
}

/**
 * The library's error classes, for the errors the server raises itself: the message names the scheme the server writes.
 * `instanceof` still matches an error the library threw, so a catch written for either catches both.
 */
export class UrnParseError extends lib.UrnParseError {
  static override [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof lib.UrnParseError;
  }
  constructor(...args: ConstructorParameters<typeof lib.UrnParseError>) {
    super(...args);
    this.message = inEmittedText(this.message, [args[0]]);
  }
}
export class UrnNotQualifiedError extends lib.UrnNotQualifiedError {
  static override [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof lib.UrnNotQualifiedError;
  }
  constructor(...args: ConstructorParameters<typeof lib.UrnNotQualifiedError>) {
    super(...args);
    this.message = inEmittedText(this.message, [args[0]]);
  }
}
WRAPPED.add(UrnParseError).add(UrnNotQualifiedError);

/**
 * Library functions that neither return a scheme nor throw an error whose text names one. Bare values and slugs are
 * among them: `inEmittedScheme` must never see a bare `<root>:<slug>`, whose root may be any handle.
 * `normalizeUrnForLookup` and `legacyMemoryUrnToCanonical` invent no scheme but hand back their input's
 * (`normalizeUrnForLookup('ama:node:o:m:a')` is `ama:node:o:m:a`): give them stored bare values, never a client's URN
 * whose result is returned.
 */
export const WRITES_NO_SCHEME: ReadonlySet<string> = new Set([
  'hasSchemePrefix', 'normalizeUrnForLookup', 'legacyMemoryUrnToCanonical', 'agentSlugFromUrn', 'deriveSlugFromName',
  'isValidSlug',
]);

/**
 * `fn` reading its first argument, a URN or ref a client may have sent, in the current form (hadron-server#8229,
 * cor:urn:030:01): a former organization root is read as the current one (`inCurrentForm`). A refusal is raised again
 * from the input as it was sent, so its message and `input` echo the client's own spelling; the rule changes no
 * grammar, so the two inputs are refused alike. A result is only ever the mapped input's. Exported for its test.
 */
export function readingCurrentForm<A extends [unknown, ...unknown[]], R>(fn: (...args: A) => R): (...args: A) => R {
  return (...args: A): R => {
    const [first, ...rest] = args;
    if (typeof first !== 'string') return fn(...args);
    const mapped = inCurrentForm(first);
    if (mapped === first) return fn(...args);
    try {
      return fn(...([mapped, ...rest] as unknown as A));
    } catch (mappedErr) {
      // Raise the refusal from the input as sent, so it echoes the client's spelling. The original is called only for
      // its error, never for a result: were it ever to parse where the mapped input is refused, it would be an old-root
      // parse, so the mapped input's refusal stands (#8290 item 3).
      try {
        fn(...args);
      } catch (originalErr) {
        throw originalErr;
      }
      throw mappedErr;
    }
  };
}

/** A URN read under any scheme, under the scheme the library compares with. Never for output. */
const inLibraryScheme = (input: string): string =>
  input.startsWith(`${EMITTED_SCHEME}:`) ? `${lib.CANONICAL_SCHEME}${input.slice(EMITTED_SCHEME.length)}` : input;

// Composers: the URN they return.
export const composeUrnV2 = wrapped(lib.composeUrnV2, inEmittedScheme);
export const composeSecretUrnV2 = wrapped(lib.composeSecretUrnV2, inEmittedScheme);
export const composeAppSecretUrnV2 = wrapped(lib.composeAppSecretUrnV2, inEmittedScheme);
export const composeAppRunUrnV2 = wrapped(lib.composeAppRunUrnV2, inEmittedScheme);
export const composeWorkerUrnV2 = wrapped(lib.composeWorkerUrnV2, inEmittedScheme);
export const composeTickerUrnV2 = wrapped(lib.composeTickerUrnV2, inEmittedScheme);
export const composeAgentTaskUrnV2 = wrapped(lib.composeAgentTaskUrnV2, inEmittedScheme);
export const composeAppEventUrnV2 = wrapped(lib.composeAppEventUrnV2, inEmittedScheme);
export const composeGrantUrnV2 = wrapped(lib.composeGrantUrnV2, inEmittedScheme);
export const composeAppKeyUrnV2 = wrapped(lib.composeAppKeyUrnV2, inEmittedScheme);
export const composeEventCodeUrnV2 = wrapped(lib.composeEventCodeUrnV2, inEmittedScheme);
export const composeNodeRevUrnV2 = wrapped(lib.composeNodeRevUrnV2, inEmittedScheme);
export const composeDataFragmentV2 = wrapped(lib.composeDataFragmentV2, inEmittedScheme);
export const formatCanonicalUrn = wrapped(lib.formatCanonicalUrn, inEmittedScheme);
export const composeNodeUrn = wrapped(lib.composeNodeUrn, inEmittedScheme);
export const composeEdgeUrn = wrapped(lib.composeEdgeUrn, inEmittedScheme);
export const composeInstalledAgentUrn = wrapped(lib.composeInstalledAgentUrn, inEmittedScheme);
export const formatUrn = wrapped(lib.formatUrn, inEmittedScheme);
export const toParserCanonical = wrapped(lib.toParserCanonical, inEmittedScheme);
/** Any scheme to the one the server writes (the library's turns all three into `ama:`). */
export const normalizeScheme = wrapped(lib.normalizeScheme, inEmittedScheme);

// Parsers: the URN fields of what they return, and their errors. A `scheme` field stays the library's: it names the
// grammar, and nothing in the server reads it.
// The library counts `hrn:` as a legacy scheme it rewrote; here, as before, only `urn:` is.
// Each parser reads its input in the current form (#8229): a former organization root is read as the current one.
export const parseUrn = wrapped(readingCurrentForm(lib.parseUrn), (p, input) => ({
  ...p,
  parserCanonical: inEmittedScheme(p.parserCanonical),
  parserRewrites: hasCurrentScheme(input) ? p.parserRewrites.filter((r) => r !== 'legacy-urn-scheme') : p.parserRewrites,
}));
export const parseDisplayUrn = wrapped(readingCurrentForm(lib.parseDisplayUrn), (p) => ({ ...p, fullUrn: inEmittedScheme(p.fullUrn) }));
export const parseFor = wrapped(lib.parseFor, (p) => ({ ...p, canonical: inEmittedScheme(p.canonical) }));
export const parseUrnV2 = wrapped(readingCurrentForm(lib.parseUrnV2));
export const parseSecretUrnV2 = wrapped(readingCurrentForm(lib.parseSecretUrnV2));
export const parseNodeRevUrnV2 = wrapped(readingCurrentForm(lib.parseNodeRevUrnV2));
export const parseUrnInput = wrapped(readingCurrentForm(lib.parseUrnInput));
export const splitNodeUrn = wrapped(readingCurrentForm(lib.splitNodeUrn));
export const splitEdgeUrn = wrapped(readingCurrentForm(lib.splitEdgeUrn));
export const assertFullyQualifiedUrn = wrapped(readingCurrentForm(lib.assertFullyQualifiedUrn));
export const validateAtomShape = wrapped(lib.validateAtomShape);
export const validateUserSlug = wrapped(lib.validateUserSlug);
export const validateOrgSlug = wrapped(lib.validateOrgSlug);
export const validateUserHandle = wrapped(lib.validateUserHandle);
/** The refusal it returns names the type by the scheme the server writes. */
export const validateUrnType = wrapped(lib.validateUrnType, (message) => (message === null ? null : inEmittedText(message, [])));

// Whether a URN is canonical: the library says yes only to `ama:`; here the scheme the server writes counts as well.
export const isFlatV2 = wrapped(lib.isFlatV2, (yes, input) => yes || lib.isFlatV2(inLibraryScheme(input)));
export const isParserCanonical = wrapped(lib.isParserCanonical, (yes, input) => yes || lib.isParserCanonical(inLibraryScheme(input)));
