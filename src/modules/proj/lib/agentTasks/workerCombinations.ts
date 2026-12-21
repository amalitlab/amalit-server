/**
 * Worker combinations: the App's workers grouped by family, tier and role, and which of them are eligible
 * (amalit-server#6891, slice 27 of the #6153 remainder epic #6864).
 *
 * The saturation evaluator (`saturation.ts`, cor:agt:060:14) and `team`'s utilization read (cor:agt:060:13) share ONE
 * eligibility predicate. It is a rule about `proj`'s own worker states (`loadWorkerWorkStates`), so it lives here and
 * `team/lib/agentTasks/utilization.ts` imports it, downward, and hands it out under the same names. Moved as it was.
 */
import { tierOf, type ModelTier } from '../../../platform/lib/family.js';
import type { loadWorkerWorkStates } from './matcher.js';

export interface UtilizationFilters { family?: string | null; tier?: ModelTier | null; role?: string | null }

/**
 * The key a combination has in both worlds: a worker row's (family, tier, role) and a match outcome's, where an open
 * dimension is none (V41) and the role compares case-insensitively (`combinationsOf`).
 */
export const combinationKey = (c: { family: string | null; tier: string | null; role: string | null }): string =>
  JSON.stringify([c.family ?? '', c.tier ?? '', (c.role ?? '').toLowerCase()]);

type WorkerState = Awaited<ReturnType<typeof loadWorkerWorkStates>>[number];
export interface WorkerCombination { family: string; tier: ModelTier | null; role: string | null; workers: string[]; eligible: string[] }

/**
 * The current, non-retired workers of one App grouped by family/tier/role, with which of them are eligible: not marked
 * unavailable themselves and their family not paused (`ModelFamilyAvailability`, V42). The ONE eligibility predicate the
 * read and the saturation evaluator share. An unbound multi-host worker contributes to each family it can run.
 */
export function groupWorkerCombinations(workers: WorkerState[], filters: UtilizationFilters = {}): Map<string, WorkerCombination> {
  const groups = new Map<string, WorkerCombination>();
  for (const worker of workers) {
    const tier = tierOf(worker.bindingModel);
    for (const family of worker.families) {
      if ((filters.family != null && filters.family !== family) || (filters.tier != null && filters.tier !== tier)
          || (filters.role != null && filters.role !== worker.role)) continue;
      const key = combinationKey({ family, tier, role: worker.role });
      let group = groups.get(key);
      if (!group) {
        group = { family, tier, role: worker.role, workers: [], eligible: [] };
        groups.set(key, group);
      }
      group.workers.push(worker.id);
      if (worker.availability.ownInEffect || worker.availability.familyAvailable.get(family) !== true) continue;
      group.eligible.push(worker.id);
    }
  }
  return groups;
}
