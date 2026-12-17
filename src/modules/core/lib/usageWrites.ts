/**
 * The rule every writer of a usage row shares for the App key it stamps (#6153, slice 09 of the remainder epic,
 * hadron-server#6873).
 *
 * `analytics` records a use of nodes (`analytics/lib/usageRecorder.ts`, which fills `core`'s slot `nodesUsed`), and
 * `platform` and the composition write a few usage rows of their own (the `recordUsage` mutation, a run's step). The
 * rule was `analytics`' until this slice, which made `platform` import `analytics`; it sits here, below every writer,
 * beside `nodesUsed` (`./nodeUse.ts`), and reads only the caller as `core` already describes it ({@link NodeUser}).
 * `analytics/lib/usageRecorder.ts` exports it under its name for its own callers.
 *
 * The other thing the writers share, the wait for their writes in flight, knows nothing of nodes and is in
 * `src/shared/lib/pendingUsageWrites.ts`.
 */
import type { NodeUser } from '../needs.js';

/**
 * #2944 (hrn:node:hadronmemory.com:specs:cor:acl:090:01, ruling 0244 item 3): the App key an event is attributed
 * to. Only a request an App key authenticated carries one: a principal with a user (a person, a user API key, a
 * worker session) or under impersonation carries none, even if a key id is somehow present, so a key filter can
 * never return a person's event. The recorder, `platform`'s own usage rows and the composition's run tools stamp
 * `appKeyId` through this one function; `billing`'s LLM usage row takes the key its caller passes.
 */
export function usageAppKeyOf(principal: NodeUser): string | null {
  return principal.appKeyId && !principal.userId && !principal.impersonation ? principal.appKeyId : null;
}
