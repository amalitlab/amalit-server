import { boundWorkerId } from '../../../../shared/lib/boundWorker.js';
import { currentActorAmbiguity } from '../../../../shared/lib/requestActor.js';
import { isRunPrincipal } from './runPrincipal.js';

/** The slice of the GraphQL Context the person gate reads. */
export interface PersonGateContext {
  userId?: string;
  impersonation?: unknown;
  clientId?: string | null;
  sessionId?: string;
  sessionBindingRefused?: unknown;
  workerCredential?: unknown;
  db: { session: { findFirst(args: { where: { id: string; workerId: { not: null } }; select: { id: true } }): Promise<unknown> } };
}

/**
 * A signed-in PERSON acting as themselves, and nothing else (cor:agt:010:01's door shape, as the adoption doors
 * decide it): no user, an impersonation, a run principal and a worker-bound session are all refused with `refuse()`.
 * A worker-bound session is read from the request's published actor AND from the session row, never from a client
 * flag; an ambiguous MCP actor (several live worker bindings, none named) and a refused session binding are worker
 * shapes too. Returns the person's user id.
 */
export async function requirePersonAsThemselves(ctx: PersonGateContext, refuse: () => Error): Promise<string> {
  if (!ctx.userId || await notPersonShape(ctx)) throw refuse();
  return ctx.userId;
}

/** The credential fields a person gate that admits no key or App reads (#9907, F1 of the design seat). */
export interface KeyOrAppShape { apiKeyId?: string; appId?: string; appKeyId?: string; sessionId?: string }

/**
 * A user API key (`apiKeyId`, OAuth-issued keys included), an App or App key (`appId`, `appKeyId`) and a session
 * (`sessionId`) are not a person on a sign-in. `requirePersonAsThemselves` does not read these four, so a door that admits
 * only a person's own sign-in calls this first. One list for `requireFreshPortalPerson` and the doors of
 * amalit-server#9907, so the two cannot drift.
 */
export function refuseKeyOrApp(ctx: KeyOrAppShape, refuse: () => Error): void {
  if (ctx.apiKeyId || ctx.appId || ctx.appKeyId || ctx.sessionId) throw refuse();
}

/** The kinds of caller {@link notPersonShape} names, in the order it judges them (#7269). */
export type NotPersonShape = 'IMPERSONATION' | 'RUN' | 'WORKER_SESSION';

/**
 * Which kind of non-person a caller is, or null when it is none of the three kinds: an impersonation, a run principal, a
 * worker-bound session, judged in that order, so a caller of several kinds has one answer. The worker kinds are the ones
 * {@link requirePersonAsThemselves} reads (the published actor, an ambiguous MCP actor, a refused session binding, the
 * session row). It does not read `userId`: a caller with none is the caller of the gate's own refusal.
 */
export async function notPersonShape(ctx: PersonGateContext): Promise<NotPersonShape | null> {
  if (ctx.impersonation) return 'IMPERSONATION';
  if (isRunPrincipal(ctx)) return 'RUN';
  // #1880: a worker session's own credential is never the person, whatever actor was published.
  if (ctx.workerCredential) return 'WORKER_SESSION';
  if (boundWorkerId() || currentActorAmbiguity() !== null || ctx.sessionBindingRefused) return 'WORKER_SESSION';
  if (ctx.sessionId && await ctx.db.session.findFirst({ where: { id: ctx.sessionId, workerId: { not: null } }, select: { id: true } })) return 'WORKER_SESSION';
  return null;
}

/**
 * #3277 (S3a of #2483): the PERSON-ONLY acts that rulings 0098 A and 0099 A (Holger, 2026-11-03) add to
 * hrn:node:hadronmemory.com:specs:cor:dmo:050:12. A worker session is refused them with or without its holder's
 * instruction, so no instructed-worker check (S1) may ever admit one:
 *  - `app-key.mint`, `app-key.rotate`: both return the raw secret, which would land in a model transcript (0098).
 *    Listing and revoking keys are NOT on the list (allowed on an instruction once S1 lands; S3b).
 *  - `grant.give`: giving a grant, any grant door; a worker never gives a grant to itself (0099). Revoking one is not
 *    on the list either (S3b).
 *  - `secret.delete`: deleting an App-owned secret (#3997, Holger's ruling R1 on open question 6, 2026-11-12): its creator
 *    or whoever manages the App, each as a person; a worker session and a run are refused.
 *  - `secret.change`: opening or completing a protected change, or changing protection (#3999; cor:sec:070:02).
 *  - `secret.issue-read-client`: issuing a client that may reveal an App secret's value (#3998, plan R4; the writer of the
 *    secret's current version or a manager of the App, each as a person; a worker session and a run are refused).
 *  - `agent-webhook.rotate`: rotating a webhook's credentials returns the new secret path and a platform token, which
 *    would land in a model transcript (#3511, ruling 0177, cor:dmo:050:12 r40). Creating and deleting one are not on it.
 *  - `agent-team-host.remove`: removing a host of a team App revokes its keys (#5259, cor:agt:070:07): whoever manages the
 *    App, as a person; never a held worker on an instruction, never an App key. Joining one is `app-key.mint`.
 *  - `user-key.mint`, `user-key.revoke`: minting a user API key returns a raw secret that reaches everything the person
 *    reaches, and revoking one ends the person's own sign-ins (hadron-internal#127; QABC and QABM, Holger, 2026-12-24;
 *    the mint is cor:dmo:050:12's "creating a login token or key for the person"). Deleting one is already person-only on
 *    its own door (#2659). Revoking an App key stays off the list.
 *  - `host-launch-consent.give`, `host-launch-consent.withdraw`: a person's standing permission for one host of one App to
 *    start the workers they hold with no personal token on it (amalit-server#8996, S5 of #1880). Giving it hands access
 *    out; both are built person-only as Proposed (Victor's FIT 8119483730, Xan's gate item 7), the stricter reading.
 *  - `worker-credential.reissue`: issuing a worker session's credential again (#8997, S6 of #1880; QMF, Decided): the old
 *    credential never earns a new one, and no worker session credential asks for one, its own session's or another's.
 * The rule's older person-only acts (adoption, passkeys, impersonation) have their own doors on
 * {@link requirePersonAsThemselves} and are not repeated here; so has account merge, whose person-only rule is
 * hrn:node:hadronmemory.com:specs:cor:api:010:02 ('Who May Call It'), not this one (#8299). CLOSED: a new door joins by naming one of these acts.
 */
export const PERSON_ONLY_ACTS = ['app-key.mint', 'app-key.rotate', 'grant.give', 'agent-webhook.rotate', 'secret.delete', 'secret.change', 'secret.issue-read-client', 'agent-team-host.remove',
  'user-key.mint', 'user-key.revoke', 'host-launch-consent.give', 'host-launch-consent.withdraw', 'worker-credential.reissue'] as const;
export type PersonOnlyAct = (typeof PERSON_ONLY_ACTS)[number];

/**
 * The one gate for a {@link PERSON_ONLY_ACTS} door: {@link requirePersonAsThemselves}, with the door's own refusal.
 * The door's manager check runs after it. `act` names which entry of the closed list the door is.
 */
export async function requirePersonOnlyAct(ctx: PersonGateContext, act: PersonOnlyAct, refuse: () => Error): Promise<string> {
  void act;
  return requirePersonAsThemselves(ctx, refuse);
}
