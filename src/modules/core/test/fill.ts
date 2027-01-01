/**
 * What `core` provides to the registers below it, for a test (hadron-server#6897; D7: a filler belongs to the module that
 * provides it). This is the test counterpart of `core/fill.ts`, and the one place the test setup
 * (`src/composition/test/registerHooks.ts`) gets `core`'s slots from, whatever modules the test loads.
 *
 * It holds only what `core` itself provides, so it imports nothing above `core`:
 *
 * | Register | Slot or hook | Filler |
 * |---|---|---|
 * | `auth` | `organizationsOnceNamed` | the alias map (`lib/urnAlias.ts`) |
 * | `auth` | `beforePersonMemoriesErased` | `controller/operations/erasePersonMemories.ts` |
 * | `auth` | owner-root renamed, users merged | `lib/ownerRootHandlers.ts` |
 * | the database client | `authoredNodeFields` | `lib/nodeTrackedFields.ts` |
 *
 * Unlike `core/fill.ts`, the fillers that name a file other tests mock load it when first called, never when this file is
 * imported: a module a setup file imports is evaluated before a test's `vi.mock` calls take effect (the header of
 * `src/composition/test/registerHooks.ts`). `nodeTrackedFields.ts` imports nothing at run time and no test mocks it, so
 * its slot is filled directly, as the database client's slot answers inside a statement.
 */
import { registerOwnerRootRenamedHandler, registerUsersMergedHandler } from '../../auth/lib/hooks/ownerRoot.js';
import { authNeeds } from '../../auth/needs.js';
import { dbClientNeeds } from '../../../shared/integrations/db/needs.js';
import { authoredNodeFields } from '../lib/nodeTrackedFields.js';

const handlers = () => import('../lib/ownerRootHandlers.js');
const aliases = () => import('../lib/urnAlias.js');
const erasure = () => import('../controller/operations/erasePersonMemories.js');

/** Registers `core`'s test fillers. Safe to call again: each provider replaces its own earlier function. */
export function fillCoreForTests(): void {
  registerOwnerRootRenamedHandler('core', async (tx, fact) => (await handlers()).coreOwnerRootRenamed(tx, fact));
  registerUsersMergedHandler('core', async (tx, fact) => (await handlers()).coreUsersMerged(tx, fact));
  // The alias lookup loads `core` when first called: tests mock `core/lib/urnAlias.js`.
  authNeeds.provide('organizationsOnceNamed', 'core', async (db, lookupUrn, findLive) => (await aliases()).organizationsOnceNamed(db, lookupUrn, findLive));
  authNeeds.provide('beforePersonMemoriesErased', 'core', async (tx, userId) => (await erasure()).assertPersonMemoriesMayBeErased(tx, userId));
  dbClientNeeds.provide('authoredNodeFields', 'core', authoredNodeFields);
}
