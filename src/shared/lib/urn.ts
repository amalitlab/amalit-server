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
import { EMITTED_SCHEME, inEmittedScheme } from './urnScheme.js';

export * from '@amalit/urn-lib-js';

/** `text` with each scheme the library wrote changed to the one the server writes, except inside `echoed`. */
function inEmittedText(text: string, echoed: unknown): string {
  const rewrite = (part: string) => part.split(`${lib.CANONICAL_SCHEME}:`).join(`${EMITTED_SCHEME}:`);
  return typeof echoed === 'string' && echoed !== '' ? text.split(echoed).map(rewrite).join(echoed) : rewrite(text);
}

/**
 * A library error with its text under the scheme the server writes. A value the caller passed keeps its spelling; a value
 * the library made (the URN a composer built and then refused) is rewritten too.
 */
function rewrittenError(err: unknown, args: readonly unknown[]): unknown {
  const fromCaller = (value: unknown) => (args.includes(value) ? value : null);
  if (err instanceof lib.UrnParseError) {
    err.message = inEmittedText(err.message, fromCaller(err.input));
    if (fromCaller(err.input) === null) (err as { input: string }).input = inEmittedScheme(err.input);
  } else if (err instanceof lib.UrnNotQualifiedError) {
    err.message = inEmittedText(err.message, fromCaller(err.offendingValue));
    if (fromCaller(err.offendingValue) === null) {
      (err as { offendingValue: string }).offendingValue = inEmittedScheme(err.offendingValue);
    }
  }
  return err;
}

/** `fn`, its result passed through `out` and its library error's text rewritten. */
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

/** The wrappers defined here, for the door test. */
export const WRAPPED = new Set<unknown>();

/**
 * Library functions that neither return a scheme nor throw a library error whose text names one. Bare values and slugs
 * are among them: `inEmittedScheme` must never see a bare `<root>:<slug>`, whose root may be any handle.
 */
export const WRITES_NO_SCHEME: ReadonlySet<string> = new Set([
  'hasSchemePrefix', 'normalizeUrnForLookup', 'legacyMemoryUrnToCanonical', 'agentSlugFromUrn', 'deriveSlugFromName',
  'isValidSlug', 'UrnParseError', 'UrnNotQualifiedError',
]);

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
export const parseUrn = wrapped(lib.parseUrn, (p) => ({ ...p, parserCanonical: inEmittedScheme(p.parserCanonical) }));
export const parseDisplayUrn = wrapped(lib.parseDisplayUrn, (p) => ({ ...p, fullUrn: inEmittedScheme(p.fullUrn) }));
export const parseFor = wrapped(lib.parseFor, (p) => ({ ...p, canonical: inEmittedScheme(p.canonical) }));
export const parseUrnV2 = wrapped(lib.parseUrnV2);
export const parseSecretUrnV2 = wrapped(lib.parseSecretUrnV2);
export const parseNodeRevUrnV2 = wrapped(lib.parseNodeRevUrnV2);
export const parseUrnInput = wrapped(lib.parseUrnInput);
export const splitNodeUrn = wrapped(lib.splitNodeUrn);
export const splitEdgeUrn = wrapped(lib.splitEdgeUrn);
export const assertFullyQualifiedUrn = wrapped(lib.assertFullyQualifiedUrn);
export const validateAtomShape = wrapped(lib.validateAtomShape);
export const validateUserSlug = wrapped(lib.validateUserSlug);
export const validateOrgSlug = wrapped(lib.validateOrgSlug);
export const validateUserHandle = wrapped(lib.validateUserHandle);
/** The refusal it returns names the type by the scheme the server writes. */
export const validateUrnType = wrapped(lib.validateUrnType, (message) => (message === null ? null : inEmittedText(message, null)));

// Whether a URN is canonical: the library says yes only to `ama:`; here the scheme the server writes counts as well.
export const isFlatV2 = wrapped(lib.isFlatV2, (yes, input) => yes || lib.isFlatV2(inLibraryScheme(input)));
export const isParserCanonical = wrapped(lib.isParserCanonical, (yes, input) => yes || lib.isParserCanonical(inLibraryScheme(input)));
