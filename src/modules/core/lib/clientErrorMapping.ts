/**
 * The shape of one entry of the client-error register (#6871, cor:api:260:01): a class of error that is a caller's refusal
 * and not a server fault, with the code it answers under and whether Sentry skips it. `formatGraphQLError`,
 * `isTrustedRefusal` and `isExpectedClientError` (`core/api/graphql/formatError.ts`) read the list; the composition fills
 * it (`core/needs.ts`, slot `clientErrorMappings`, required) with the entries every module raises, in the order they are tried.
 */

export interface ClientErrorMapping {
  matches: (err: unknown) => boolean;
  /** The extensions to merge onto the formatted error — `code` and any detail. */
  extensionsFor: (err: unknown) => Record<string, unknown>;
  /**
   * Whether the Sentry plugin should SKIP this error.
   *
   * Deliberately NOT implied by being mapped. Mapping answers *"does the caller
   * get a typed code?"*; this answers *"do we want to hear about it?"*, and
   * those are different questions — @Holger's call, 2026-09-06.
   *
   * Every entry states it, so adding a mapping forces the second question to be
   * answered rather than inherited. That is the anti-drift property the shared
   * list is actually for: one list, two declared columns, no second hand-kept
   * `instanceof` chain in the plugin.
   */
  silenceInSentry: boolean;
  /**
   * #4591: when set, the mapping renders the WHOLE public error. The message is this value (never
   * the thrown one) and the extensions are exactly `extensionsFor`'s: nothing Apollo copied off
   * the thrown error is merged under them.
   */
  fixedMessageFor?: (err: unknown) => string;
}

/** Type-safe definition site; the cast is contained here. */
export function mapping<E>(
  matches: (err: unknown) => err is E,
  extensionsFor: (err: E) => Record<string, unknown>,
  { silenceInSentry, fixedMessageFor }: { silenceInSentry: boolean; fixedMessageFor?: (err: E) => string },
): ClientErrorMapping {
  return {
    matches,
    extensionsFor: (err) => extensionsFor(err as E),
    silenceInSentry,
    fixedMessageFor: fixedMessageFor && ((err) => fixedMessageFor(err as E)),
  };
}

