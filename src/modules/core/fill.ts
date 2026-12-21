/**
 * `core` fills its own slots in the registers below it (amalit-server#6896; D7: the providing module fills them itself).
 *
 * | Register | Slot | `core`'s filler |
 * |---|---|---|
 * | `auth` (`auth/needs.ts`) | `organizationsOnceNamed` | the alias map (`lib/urnAlias.ts`) |
 * | `auth` | `beforePersonMemoriesErased` | asks, for each memory an erasure removes, whether a module holds it (`controller/operations/erasePersonMemories.ts`) |
 * | `shared/db` (`shared/integrations/db/needs.ts`) | `authoredNodeFields` | `lib/nodeTrackedFields.ts` |
 *
 * `module.ts` re-exports {@link fillCore} as the manifest's `fill`. The composition's `hooks.ts` imports this file, not
 * the manifest: `hooks.ts` is the first import of every stand-alone script, and the manifest loads `core`'s jobs and
 * routes. So this file imports only what its fillers need, and nothing of the composition.
 *
 * Each register's part is its own function, so `hooks.ts`'s `provideAuthNeeds()` and `provideDbClientNeeds()` still
 * fill their whole register for a test that empties it and fills it again.
 */
import { authNeeds } from '../auth/needs.js';
import { dbClientNeeds } from '../../shared/integrations/db/needs.js';
import { organizationsOnceNamed } from './lib/urnAlias.js';
import { assertPersonMemoriesMayBeErased } from './controller/operations/erasePersonMemories.js';
import { authoredNodeFields } from './lib/nodeTrackedFields.js';

/** `core`'s slots in `auth`'s register. */
export function fillCoreAuthNeeds(): void {
  authNeeds.provide('organizationsOnceNamed', 'core', organizationsOnceNamed);
  authNeeds.provide('beforePersonMemoriesErased', 'core', assertPersonMemoriesMayBeErased);
}

/** `core`'s slot in the database client's register. */
export function fillCoreDbClientNeeds(): void {
  dbClientNeeds.provide('authoredNodeFields', 'core', authoredNodeFields);
}

/** Every slot `core` fills below it: the manifest's `fill`. */
export function fillCore(): void {
  fillCoreAuthNeeds();
  fillCoreDbClientNeeds();
}
