/**
 * What `analytics` needs from the modules above it (#6153, slice 09 of the remainder epic, amalit-server#6873).
 *
 * `analytics` records usage rows and imports no module above it. One column of a row is not its to decide:
 * `countsAsActivity` says whether the request counts as live activity of the session it is attributed to
 * (cor:agt:020:03), and sessions, their owners and their idle windows are `platform`'s. So `analytics` declares the
 * question and `platform` answers it; the composition does the filling (`src/composition/hooks.ts`, with
 * `attributedRequestActivity` of `platform/lib/requestActivity.ts`).
 *
 * | Slot | What `analytics` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `requestCountsAsActivity` | Does a request attributed to this session count as its live activity, judged at this instant? | `platform` | `use` throws and the server does not start (`NeedsUnfilledError`) |
 *
 * **Why an empty slot refuses** (decided when the slot was proposed, amalit-server#6873, 2026-12-17). The answer
 * decides whether a session is live (cor:agt:020:03). A default of "does not count" would make a missed wiring
 * silent: every usage row would stop counting and sessions would lapse while their workers work. So a composition
 * that leaves the slot empty has not said who judges activity, and it does not start. No composition runs
 * `analytics` without `platform` today; one that ever does fills the slot on purpose with a filler that answers
 * `false` (it has no sessions).
 *
 * **What the filler can rely on, and must keep to.** It is called off the request path, after the work it measures,
 * with the request's outer client, or inside the caller's transaction when the caller passes one as `opts.tx`. `at`
 * is the instant the caller also writes as the row's `createdAt`. Outside a transaction it never throws and answers
 * `false` on any failure; inside one it lets the failure through, so the caller's transaction aborts with it. It may
 * write: for a request an App key alone authenticated, the filler resumes the key's own lapsed worker session.
 *
 * A process that reads the slot without having loaded the composition is refused (`NeedsNotComposedError`);
 * `scripts/modules/check-slot-readers.mjs` names such a script before it is run.
 *
 * The ruling for this slot is the blanket one for slots that carry existing behaviour unchanged (question QOS of
 * the remainder epic amalit-server#6864, answered by Holger on 2026-12-16).
 */
import { defineNeeds } from '../../shared/lib/needs.js';
import type { NodeUser } from '../core/needs.js';

export interface AnalyticsNeeds {
  /** Whether a request by `user`, attributed to `sessionId`, counts as that session's live activity. See the head of this file. */
  requestCountsAsActivity: (
    db: unknown,
    user: NodeUser,
    sessionId: string | null | undefined,
    opts?: { at?: Date; tx?: unknown },
  ) => Promise<boolean>;
}

export const analyticsNeeds = defineNeeds<AnalyticsNeeds>('analytics', {
  requestCountsAsActivity: { required: true },
});
