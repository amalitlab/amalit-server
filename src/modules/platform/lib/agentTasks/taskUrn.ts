/**
 * The URN a task is served under, moved down from `proj/lib/agentTasks/handle.ts` (hadron-server#6882, slice 18 of
 * #6153), which re-exports it: global search (`platform`) and `AgentTask.urn` (`proj`) apply the one rule, and it
 * needs only the URN composer of `shared`.
 */
import { composeAgentTaskUrnV2, UrnNotQualifiedError, UrnParseError } from '../../../../shared/lib/urn.js';
import { urnPrefix } from '../../../../shared/lib/urnScheme.js';

/**
 * #3878 (hrn:node:hadronmemory.com:specs:cor:urn:010:01, the Agent task row; ruling 0278): the task's URN,
 * `hrn:agenttask:<root>:<app-slug>:<handle>`, COMPUTED from the App's stored bare `<root>:<slug>` urn and the stored
 * handle (no column), and EMITTED WITH THE HANDLE IN LOWER CASE (`…:at3.405`). Input stays case-insensitive
 * ({@link parseTaskHandle} upper-cases), and the displayed handle stays `AT3.405`. The App part is emitted EXACTLY as
 * stored, never normalized or case-folded: App references are matched against the stored urn as written
 * (resolveAppRef), so any rewrite (a legacy `::` collapsed to `:`, a case fold) would emit an address that does not
 * resolve. A stored urn that is not the bare `<root>:<slug>` pair (a legacy `::` row, a wrong arity) cannot compose.
 *
 * The one emission of this URN: `AgentTask.urn` and the MCP task read (which reads that field) use it, so no two
 * spellings disagree. It THROWS `UrnParseError` when the App urn is not the `<root>:<slug>` pair the fixed arity needs
 * (composeAgentTaskUrnV2 checks the atoms and the arity), so a caller turns that refusal into null (as AgentTask.urn
 * does) and never calls it from an error path. The hint texts spell the placeholder form instead.
 */
export function agentTaskUrn(appUrn: string, handle: string): string {
  const firstColon = appUrn.indexOf(':');
  if (firstColon === -1) throw new UrnParseError(appUrn, 'invalid-segment-shape');
  return composeAgentTaskUrnV2(appUrn.slice(0, firstColon), appUrn.slice(firstColon + 1), handle.toLowerCase());
}

/** The scheme and type every served task URN starts with (`hrn:agenttask:`); the composer's own output prefix (#5977). */
export const AGENT_TASK_URN_PREFIX = urnPrefix('agenttask');

/**
 * #3950: the task URN as it is SERVED, the one rule `AgentTask.urn` and global search both apply: {@link agentTaskUrn}
 * over the App's current stored urn, null when that urn is missing or cannot compose the fixed-arity URN (a wrong
 * address is worse than none). Only the compose refusal is null; any other fault propagates (#2975, cor:api:260:01).
 */
export function servedAgentTaskUrn(appUrn: string | null, handle: string): string | null {
  if (appUrn === null) return null;
  try {
    return agentTaskUrn(appUrn, handle);
  } catch (error) {
    if (!(error instanceof UrnParseError || error instanceof UrnNotQualifiedError)) throw error;
    return null;
  }
}
