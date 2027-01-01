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
// hadron-server#4534: the library reads `ama:`, `hrn:` and `urn:` and writes `ama:`. Since #7852 the server writes `ama:`
// too (`EMITTED_SCHEME`), so a wrapper no longer changes what the library writes; it still turns a `hrn:` the library
// reports into the server's scheme and reads `hrn:` input (`inLibraryScheme`). Every export that writes a scheme stays
// wrapped here: a URN it returns, a URN field of what it returns and the text of an error it throws come back under
// the scheme the server writes. A wrapped error keeps its class, and the value the caller sent, echoed in the message, keeps its own spelling. Each function the
// library exports is either wrapped or listed in `WRITES_NO_SCHEME`; the door test fails on one that is neither.
import * as lib from '@amalit/urn-lib-js';
import { EMITTED_SCHEME, hasCurrentScheme, inCurrentForm, inEmittedScheme } from './urnScheme.js';
import { chargeUrnText } from './urnTextBudget.js';

export * from '@amalit/urn-lib-js';

/**
 * The library's `CANONICAL_SCHEME` is `ama`, the scheme it writes. Through this door it is the scheme the server writes, so
 * a URN built from it is written under `ama:` like every other URN the door hands out. Name schemes through `urnScheme.ts`.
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

/**
 * `fn`, its result passed through `out` and its error's text rewritten. `readsUrnText`: the function reads its first
 * argument as a whole URN, so that text is counted against the request's URN-text budget (`urnTextBudget.ts`, hadron-internal#115)
 * before the library sees it. Composers and the slug validators are not counted: they write what the server decided, or
 * judge one short part. A client string that reaches a composer is counted where a caller first reads it; a composer is not
 * itself a gate (hadron-internal#250: `urnTextBudgetDoor250.test.ts` holds the list of what is uncounted, and why).
 * The `out` functions below read their input a second time without a charge: a constant factor, inside the ceiling that
 * `urnTextBudgetMargin250.test.ts` holds.
 */
function wrapped<A extends unknown[], R>(fn: (...args: A) => R, out?: (result: R, ...args: A) => R, readsUrnText = false) {
  const wrapper = (...args: A): R => {
    if (readsUrnText) chargeUrnText(args[0]);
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
      // parse, so the mapped input's refusal stands (#8290 item 3). Its own refusal propagates as thrown (#9535 N2).
      fn(...args);
      throw mappedErr;
    }
  };
}

/**
 * A URN read under the pre-rename scheme, under the scheme the library compares with. Never for output. The server now
 * writes the library's scheme (#7852), so the one scheme this must turn is the one stored data and older clients still hold.
 */
const inLibraryScheme = (input: string): string =>
  input.startsWith(`${lib.PRE_RENAME_SCHEME}:`) ? `${lib.CANONICAL_SCHEME}${input.slice(lib.PRE_RENAME_SCHEME.length)}` : input;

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
export const toParserCanonical = wrapped(lib.toParserCanonical, inEmittedScheme, true);
/** Any scheme to the one the server writes (the library's turns all three into `ama:`). */
export const normalizeScheme = wrapped(lib.normalizeScheme, inEmittedScheme, true);

// Parsers: the URN fields of what they return, and their errors. A `scheme` field stays the library's: it names the
// grammar, and nothing in the server reads it.
// The library counts `hrn:` as a legacy scheme it rewrote; here, as before, only `urn:` is.
// Each parser reads its input in the current form (#8229): a former organization root is read as the current one.
export const parseUrn = wrapped(readingCurrentForm(lib.parseUrn), (p, input) => ({
  ...p,
  parserCanonical: inEmittedScheme(p.parserCanonical),
  parserRewrites: hasCurrentScheme(input) ? p.parserRewrites.filter((r) => r !== 'legacy-urn-scheme') : p.parserRewrites,
}), true);
export const parseDisplayUrn = wrapped(readingCurrentForm(lib.parseDisplayUrn), (p) => ({ ...p, fullUrn: inEmittedScheme(p.fullUrn) }), true);
export const parseFor = wrapped(lib.parseFor, (p) => ({ ...p, canonical: inEmittedScheme(p.canonical) }));
export const parseUrnV2 = wrapped(readingCurrentForm(lib.parseUrnV2), undefined, true);
export const parseSecretUrnV2 = wrapped(readingCurrentForm(lib.parseSecretUrnV2), undefined, true);
export const parseNodeRevUrnV2 = wrapped(readingCurrentForm(lib.parseNodeRevUrnV2), undefined, true);
export const parseUrnInput = wrapped(readingCurrentForm(lib.parseUrnInput), undefined, true);
export const splitNodeUrn = wrapped(readingCurrentForm(lib.splitNodeUrn), undefined, true);
export const splitEdgeUrn = wrapped(readingCurrentForm(lib.splitEdgeUrn), undefined, true);
export const splitMemoryUrn = wrapped(readingCurrentForm(lib.splitMemoryUrn), undefined, true);
export const assertFullyQualifiedUrn = wrapped(readingCurrentForm(lib.assertFullyQualifiedUrn), undefined, true);
export const validateAtomShape = wrapped(lib.validateAtomShape);
export const validateUserSlug = wrapped(lib.validateUserSlug);
export const validateOrgSlug = wrapped(lib.validateOrgSlug);
export const validateUserHandle = wrapped(lib.validateUserHandle);
/** The refusal it returns names the type by the scheme the server writes. */
export const validateUrnType = wrapped(lib.validateUrnType, (message) => (message === null ? null : inEmittedText(message, [])));

// Whether a URN is canonical: the library says yes only to `ama:`; here the scheme the server writes counts as well.
export const isFlatV2 = wrapped(lib.isFlatV2, (yes, input) => yes || lib.isFlatV2(inLibraryScheme(input)), true);
export const isParserCanonical = wrapped(lib.isParserCanonical, (yes, input) => yes || lib.isParserCanonical(inLibraryScheme(input)), true);

// The readers that write no scheme (`WRITES_NO_SCHEME`) take a whole URN too, and are counted the same way. They stay in that
// list: the door test holds each to it, and the list says what they do not do.
function counted<A extends [string, ...unknown[]], R>(fn: (...args: A) => R) {
  const wrapper = (...args: A): R => {
    chargeUrnText(args[0]);
    return fn(...args);
  };
  WRAPPED.add(wrapper);
  return wrapper;
}
export const hasSchemePrefix = counted(lib.hasSchemePrefix);
export const normalizeUrnForLookup = counted(lib.normalizeUrnForLookup);
export const legacyMemoryUrnToCanonical = counted(lib.legacyMemoryUrnToCanonical);
export const agentSlugFromUrn = counted(lib.agentSlugFromUrn);
/**
 * #8793: `normalizeUrnForLookup` for a value the server stored (a row's bare memory urn), read without a charge. Emission
 * composes every node and edge URN of a read from its row's stored memory urn; counting that text spent the request's budget
 * on the server's own rows, so a long list read ran out and every later row was served as a fallback. Never pass it client
 * text: that is counted where a caller first reads it, through `normalizeUrnForLookup` above. The door test lists it.
 */
export const normalizeStoredUrnForLookup = (stored: string): string => lib.normalizeUrnForLookup(stored);
