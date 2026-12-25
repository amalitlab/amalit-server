/**
 * #6211 (hrn:node:hadronmemory.com:specs:cor:agt:050:10 and hrn:node:hadronmemory.com:specs:cor:agt:070:08, "A
 * worker's own lifecycle"; Holger QDU, 2026-12-07: one worker's lifecycle may differ from its role Agent's) — the
 * ONE rule for a worker's effective lifecycle: its own (`Worker.lifecycleOverride`) when set, else its Agent's.
 *
 * Every place that decides something by a worker's lifecycle reads it through this file, so a worker never has two
 * lifecycles (the epic's central risk): the desired state (team/lib/desiredState), the session end and the agentless
 * end (team/lib/hostOperations/sessionEnd.ts `workerLifecycle`), the start's run settings and args
 * (team/lib/hostOperations/launch.ts), the matcher's launch rule (proj/lib/agentTasks/matcher.ts), the ticker
 * refusal (team resolvers.ticker.ts) and the due wakes (team/lib/tickers/dueWakes.ts).
 *
 * Out of scope by ruling (Holger QDT, 2026-12-07, "a: only whether it runs"): the context cap and reset-after-task
 * keep reading the Agent's own `lifecycle` (team/lib/contextReset/capSweep.ts, contextReset.ts). They do not call
 * this file, on purpose.
 */

import { Prisma, type AgentLifecycle } from '../../../generated/prisma/index.js';

/** The worker's effective lifecycle: its own when set, else its Agent's. */
export function effectiveLifecycle(override: AgentLifecycle | null | undefined, agentLifecycle: AgentLifecycle): AgentLifecycle;
export function effectiveLifecycle(override: string | null | undefined, agentLifecycle: string): string;
export function effectiveLifecycle(override: string | null | undefined, agentLifecycle: string): string {
  return override ?? agentLifecycle;
}

/**
 * The same rule in SQL, as text (`AgentLifecycle` cast to text), for a raw read that joins `workers` as `w` and the
 * Agent it judges by as `a`. The aliases are fixed identifiers chosen by the caller's own SQL, never input.
 */
export function effectiveLifecycleSql(workerAlias: string, agentAlias: string): Prisma.Sql {
  if (!/^[a-z_][a-z0-9_]*$/.test(workerAlias) || !/^[a-z_][a-z0-9_]*$/.test(agentAlias)) {
    throw new Error('effectiveLifecycleSql: an alias is a plain SQL identifier');
  }
  return Prisma.raw(`COALESCE(${workerAlias}.lifecycle_override, ${agentAlias}.lifecycle)::text`);
}
