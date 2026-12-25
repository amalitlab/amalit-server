import { GraphQLError } from 'graphql';
import type { AuthContext } from '../../middleware/auth.js';
import type { ActConfirmationCompletion } from '../actConfirmation/requests.js';
import { requirePersonAsThemselves, type PersonGateContext } from './personAsThemselves.js';

/** hrn:node:hadronmemory.com:specs:cor:aut:040:09: a fresh sign-in is no more than ten minutes old. */
export const FRESH_SIGN_IN_MAX_AGE_MS = 10 * 60_000;

/** The login methods a verified first-party login callback writes (`verifiedLoginEvidence`). */
const SIGN_IN_METHODS: ReadonlySet<string> = new Set(['github', 'google', 'apple', 'email']);

/** The slice of the request context {@link requireFreshPortalPerson} reads. */
export interface FreshPortalSignInContext extends PersonGateContext {
  db: PersonGateContext['db'] & { $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T> };
  login?: AuthContext['login'];
  portalHumanUserId?: string;
  apiKeyId?: string;
  appId?: string;
  appKeyId?: string;
  actConfirmation?: ActConfirmationCompletion;
}

export function freshSignInRequired(): GraphQLError {
  return new GraphQLError('This needs a fresh sign-in: sign in to the portal again and retry within ten minutes.', {
    extensions: { code: 'FRESH_SIGN_IN_REQUIRED' },
  });
}

/**
 * hadron-internal#29 (hrn:node:hadronmemory.com:specs:cor:aut:020:03; Holger's QXD = A, 2026-12-23): the caller of
 * `deleteUser`, on the self path and the admin-names-another path alike, is a person on a fresh interactive sign-in.
 *
 * - No API key (`apiKeyId`, OAuth-issued and key-minted keys included), App (`appId`, `appKeyId`) or session
 *   (`sessionId`, with or without a worker); and a person as themselves ({@link requirePersonAsThemselves}: no
 *   impersonation, run principal, worker credential, bound or ambiguous MCP worker, refused session binding). These are
 *   judged on a passkey completion too, whose context carries the credential the request was staged under.
 * - On the request: the portal person (`portalHumanUserId`, set only by the /graphql context builder for a sign-in
 *   JWT), whose sign-in carries login evidence no more than {@link FRESH_SIGN_IN_MAX_AGE_MS} old by the database
 *   clock, the window of hrn:node:hadronmemory.com:specs:cor:aut:040:09. Only a verified login callback writes that
 *   evidence; token issuance, the development login and every bearer credential carry none.
 * - On a passkey completion (`actConfirmation`, set only by `completeAct` after the requester's assertion verified):
 *   the request was staged past this gate, and the verified assertion is the fresh act, so no sign-in is read.
 *
 * Every refusal is {@link freshSignInRequired}, judged before anything about the target is read. Returns the user id.
 *
 * Status: a Proposed reading (Vera, hadron-internal#29; Holger decides it as QABZ). It borrows cor:aut:040:09's ten
 * minutes but is not that clause's fresh sign-in: the evidence is the request's own JWT, not a single-use record bound
 * to the browser, and a portal email sign-in link counts. Within the window, a replay of the person's own JWT passes.
 */
export async function requireFreshPortalPerson(ctx: FreshPortalSignInContext): Promise<string> {
  if (ctx.apiKeyId || ctx.appId || ctx.appKeyId || ctx.sessionId) throw freshSignInRequired();
  const userId = await requirePersonAsThemselves(ctx, freshSignInRequired);
  if (ctx.actConfirmation) return userId;
  if (ctx.portalHumanUserId !== userId) throw freshSignInRequired();
  const login = ctx.login;
  if (!login || !Number.isSafeInteger(login.at) || !SIGN_IN_METHODS.has(login.method)) throw freshSignInRequired();
  const [{ now }] = await ctx.db.$queryRaw<{ now: Date }[]>`SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS now`;
  const age = now.getTime() - login.at;
  if (age < 0 || age > FRESH_SIGN_IN_MAX_AGE_MS) throw freshSignInRequired();
  return userId;
}
