/**
 * #3464 slice B (Q1, Holger's ruling A): the reads behind `App.agentInstallation(agentRef:)`.
 *
 * A list of Apps asks one field per App, so a read per App would be an N+1 (the repo has no DataLoader, see
 * `costCorrectionReads.ts`). Every ask that arrives while the batch is open joins it (it closes after a short quiet spell, see QUIET_MS), keyed on the request's context object: one request never
 * reads another's, and the batch is dropped when it fires. The batch is fed only the (App, Agent) pairs
 * the resolver has already passed through the audience and the Agent read gate, so no pair is asked for an App the gate
 * dropped; it reads no role (that is the resolver's, once per organization per request). It reads the licences of the Agents x
 * Apps cross product of the pairs asked and extracts the asked pairs, so a pair nobody asked can be read, never returned.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { appInstallVerdictsForAgents, type AppInstallUnusableReason } from './appAgent.js';

/** `reason: null` is a usable install; `null` is no entry: not installed here, or deleted. */
export type AppInstallVerdict = { reason: AppInstallUnusableReason | null } | null;

// Sibling Apps of a list reach this point after different numbers of earlier reads, on different connections, so a fixed tick
// splits them into several batches, and a 5 ms window still split two Apps on a loaded CI runner. The batch closes after QUIET_MS with no
// new ask, and never later than MAX_WAIT_MS after the first: the field waits at most that long, once per request.
const QUIET_MS = 30;
const MAX_WAIT_MS = 250;
type Batch = { touch: () => void; pairs: Map<string, { appId: string; agentId: string }>; result: Promise<Map<string, AppInstallUnusableReason | null>> };
const open = new WeakMap<object, Batch>();
const keyOf = (appId: string, agentId: string) => `${appId}:${agentId}`;

/**
 * One (App, Agent) install verdict, read in the request's one batch. Not {@link appInstallVerdictsForAgents} (many at once, no
 * batching, the shared definition of usable) and not the resolver `agentInstallationOf` (the audience and the Agent gate first).
 */
export function batchedAppInstallVerdict(key: object, db: PrismaClient, appId: string, agentId: string): Promise<AppInstallVerdict> {
  let batch = open.get(key);
  if (!batch) {
    const pairs = new Map<string, { appId: string; agentId: string }>();
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let close!: () => void;
    const closed = new Promise<void>((resolve) => { close = resolve; });
    const created: Batch = {
      pairs,
      touch: () => {
        clearTimeout(timer);
        timer = setTimeout(close, Math.max(0, Math.min(QUIET_MS, startedAt + MAX_WAIT_MS - Date.now())));
      },
      result: closed.then(async () => {
        open.delete(key);
        const asked = [...pairs.values()];
        const verdicts = await appInstallVerdictsForAgents(
          db, [...new Set(asked.map((p) => p.agentId))], [...new Set(asked.map((p) => p.appId))],
        );
        const out = new Map<string, AppInstallUnusableReason | null>();
        for (const { appId: a, agentId: g } of asked) {
          const verdict = verdicts.get(g)?.get(a);
          if (verdict !== undefined) out.set(keyOf(a, g), verdict);
        }
        return out;
      }),
    };
    open.set(key, created);
    batch = created;
  }
  batch.pairs.set(keyOf(appId, agentId), { appId, agentId });
  batch.touch();
  return batch.result.then((m) => (m.has(keyOf(appId, agentId)) ? { reason: m.get(keyOf(appId, agentId))! } : null));
}

/** The fine reasons are told only to a caller allowed to act on them; everyone else in the install-list audience reads this one. */
const COARSE_REASON = 'LICENSE_UNAVAILABLE' as const;

/** What a caller who may not read the fine reason is told: an App fact stays, every licence cause is one value. */
export function coarsen(reason: AppInstallUnusableReason): AppInstallUnusableReason | typeof COARSE_REASON {
  return reason === 'APP_UNINSTALLED' ? reason : COARSE_REASON;
}
