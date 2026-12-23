/**
 * What `billing` provides to the registers below it, for a test at the `all` level (hadron-server#6897, PR 3d): the
 * cleanup step `stateToForget` of `shared`, `auth`'s two slots for deleting an owner and `core`'s effect slot
 * `embeddingSpent`, under the composition's names (`src/composition/hooks.ts`). A filler belongs to the module that
 * PROVIDES it. `billing` imports `platform` and below, so this file imports no module above `platform`.
 *
 * **Order:** `fillAboveCore.ts` calls `fillBillingForTests()` after `platform`'s, `proj`'s and `team`'s fillers. No slot of
 * these has a second provider, so the order does not change a result.
 *
 * The rule of the setup holds: **a filler loads its module when first called, never when this file is imported**, because
 * a module a setup file imports is evaluated before a test's `vi.mock` calls take effect.
 */
import { authNeeds } from '../../auth/needs.js';
import { coreNeeds } from '../../core/needs.js';
import { testCleanupNeeds } from '../../../shared/test/cleanupSteps.js';

export function fillBillingForTests(): void {
  // What `cleanDb` asks of the modules above `shared` (`shared/test/cleanupSteps.ts`). A loader that `shared/test/helpers.ts`
  // calls when it is loaded, so the step acts on the module instance a static import there would have bound, and a test's
  // `vi.mock` still applies.
  testCleanupNeeds.provide('stateToForget', 'billing', async () => (await import('../lib/metering/priceCache.js')).clearPriceCache);

  // `auth`'s slots for deleting an owner, under the composition's names. `ledger` and `embeddingSpend` below are loaders
  // called at each use, not cached modules: a test's mock must apply when the slot runs. Loaded on the call: tests mock what these
  // files import (the tool client, the chat tool teardown, the asset purge).
  const ledger = () => import('../lib/metering/ledgerOwner.js');

  authNeeds.provide('ownerLedgerSnapshotFresh', 'billing', async (tx, db, owner) => (await ledger()).assertLedgerSnapshotFresh(tx, db, owner));
  authNeeds.provide('detachOwnerFromLedger', 'billing', async (tx, owner) => (await ledger()).detachOwnerFromLedger(tx, owner));

  // `core`'s effect slot `embeddingSpent`, under the composition's name. Loaded on the call, like the slots of a deletion:
  // the embedding job awaits it, and tests mock `billing/lib/metering/index.js`, which the filler's file imports.
  const embeddingSpend = () => import('../lib/metering/embeddingSpend.js');

  coreNeeds.provide('embeddingSpent', 'billing', async (db, spend) => (await embeddingSpend()).recordEmbeddingSpend(db, spend));
}
