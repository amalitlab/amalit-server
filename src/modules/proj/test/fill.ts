/**
 * What `proj` provides to the registers below it, for a test at the `all` level (hadron-server#6897, PR 3b): `auth`'s
 * `userMergeOpenAlarmCount`, `core`'s `urnKinds` list and `platform`'s three slots of `proj` (`projectZero`,
 * `modelGroups`, `taskRefs`), under the composition's names (`src/composition/hooks.ts`). A filler belongs to the module
 * that PROVIDES it, so the slots `proj` asks of `team` are not here: those are `team`'s own.
 *
 * The rule of the setup holds: **a filler loads its module when first called, never when this file is imported**, because
 * a module a setup file imports is evaluated before a test's `vi.mock` calls take effect. The one list imported here,
 * `lib/urnKinds.ts`, loads each kind's resolver only when a URN of the kind is resolved. This file imports no module
 * above `proj`.
 */
import { authNeeds } from '../../auth/needs.js';
import { coreNeeds } from '../../core/needs.js';
import { platformNeeds } from '../../platform/needs.js';
import { projUrnKindList } from '../lib/urnKinds.js';

export function fillProjForTests(): void {
  authNeeds.provide('userMergeOpenAlarmCount', 'proj', async (db, sourceId, targetId) => (await import('../lib/agentTasks/userMergeAlarmCount.js')).userMergeOpenAlarmCount(db, sourceId, targetId));

  // `core`'s answer slot `urnKinds`, `proj`'s list; `platform`'s is filled first, in `platform/test/fill.ts`, so the order is `platform`, then `proj`.
  coreNeeds.provide('urnKinds', 'proj', projUrnKindList);

  // `platform`'s three slots of `proj` (`platform/needs.ts`, "Three slots of `proj`"): `proj`'s own functions, loaded on the call.
  platformNeeds.provide('projectZero', 'proj', async () => {
    const m = await import('../lib/agentTasks/projectZero.js');
    return Object.freeze({ ensureProjectZero: m.ensureProjectZero });
  });
  platformNeeds.provide('modelGroups', 'proj', async () => {
    const m = await import('../lib/agentTasks/modelGroups.js');
    return Object.freeze({ effectiveModelGroups: m.effectiveModelGroups, matchingModelGroupNames: m.matchingModelGroupNames });
  });

  // `platform`'s slot `taskRefs` (hadron-server#7497), the same way: `proj`'s `resolveTaskRef`, loaded on the call.
  platformNeeds.provide('taskRefs', 'proj', async () => {
    const m = await import('../api/graphql/schema/resolvers.agentTask.js');
    return Object.freeze({ resolveTaskRef: m.resolveTaskRef });
  });
}
