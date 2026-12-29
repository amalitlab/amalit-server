/**
 * amalit-server#8921 — `fed` fills the slots `auth` asks it through (`auth/needs.ts`, "Asking the registry"). This file
 * is the first import of every stand-alone script (through `composition/hooks.ts`), so it loads no client, job or
 * resolver.
 *
 * The later slices of the registry epic (amalitlab/amalit-registry#1, Part C) replace the answers that are still an island's.
 */
import { authNeeds } from '../auth/needs.js';
import { activeRegistryConfig } from '../../shared/lib/registryConfig.js';
import { provideRootClaimSlots } from './lib/rootClaims.js';
import { registryStateAges } from './lib/registryState.js';

/** After this long without word from the registry (a push or a feed answer), the server counts the feed as silent (amalit-server#8929). */
const FEED_SILENT_AFTER_SECONDS = 15 * 60;

export function fillFedSlots(): void {
  authNeeds.provide('registryMode', 'fed', () => (activeRegistryConfig() ? 'registry' : 'island'));
  // Does not look at the settings: a server that lost them still holds what it recorded while it had them.
  authNeeds.provide('erasePersonRegistryRows', 'fed', async () => {});
  // amalit-server#8924: the four slots through which a sign-up claims its name. Each does nothing for a null reservation, and `auth`
  // asks `reserveRoot` only when `registryMode` answers registry.
  provideRootClaimSlots();
  authNeeds.provide('rootHolderServer', 'fed', async () => null);
  // amalit-server#8929: no word for 15 minutes (or never). Reads the database only: no registry call.
  authNeeds.provide('registryFeedSilent', 'fed', async (db) => {
    if (!activeRegistryConfig()) return false;
    const { wordAgeSeconds } = await registryStateAges(db);
    return wordAgeSeconds === null || wordAgeSeconds > FEED_SILENT_AFTER_SECONDS;
  });
  authNeeds.provide('accountLinkedServers', 'fed', async () => []);
}
