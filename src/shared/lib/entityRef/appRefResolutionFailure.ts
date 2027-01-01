/**
 * The App-ref resolution failure predicate (#6153: moved from `platform/lib/auth/workerRead.ts`, text unchanged). It is
 * a pure test over error classes of `shared`, so it lives beside them, and `core`'s doors fold with it without importing
 * `platform`.
 */
import { AmbiguousLegacyUrnError, AppNotFoundError } from './errors.js';
import { UrnNotQualifiedError, UrnParseError } from '../urn.js';

/**
 * Is `e` one of the four ref-RESOLUTION failures the concealed doors fold into their one unknown-App
 * answer (#4838)? The URN parser's own errors (`UrnNotQualifiedError` / `UrnParseError`) ECHO the
 * caller's value in their messages, so they fold exactly like `AppNotFoundError` /
 * `AmbiguousLegacyUrnError`; every OTHER failure — a database fault inside the lookup — stays out
 * (the narrow-catch rule, review:narrow-catch-blocks). Shared by the teamRole doors' `resolveApp` and
 * connectionGrant's grantee catch so the class list cannot drift between them. {@link resolveAppRefConcealed}
 * uses the same predicate since #4876, so the read doors and the write doors fold one list. The `UrnParseError` arm is
 * unreachable through `resolveAppRef` TODAY — `assertFullyQualifiedUrn` is the API boundary gate and
 * throws `UrnNotQualifiedError` only, and the tolerant `parseUrnInput` never throws — it is kept for
 * a parser swap and pinned as contract, not as a reachable door path (appRefResolutionFailure.test.ts).
 *
 * NOT an alias of `refNamesNothing({ ambiguousNamesNothing: true })`, deliberately (Elena F11 on
 * #4948): that list matches the `EntityNotFoundError` BASE — every entity's typed miss — while this
 * one matches `AppNotFoundError` alone. A door that resolves TWO refs in one try and folded the base
 * would turn an unknown AGENT (or memory, or org) into its unknown-APP answer; keeping this list
 * App-narrow is what makes a two-arm door's catch safe to write. Do not merge them.
 */
export const isAppRefResolutionFailure = (e: unknown): boolean =>
  e instanceof AppNotFoundError ||
  e instanceof AmbiguousLegacyUrnError ||
  e instanceof UrnNotQualifiedError ||
  e instanceof UrnParseError;
