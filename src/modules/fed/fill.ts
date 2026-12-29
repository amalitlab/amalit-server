/**
 * amalit-server#8921 — `fed` fills the slots `auth` asks it through (`auth/needs.ts`, "Asking the registry"). This file
 * is the first import of every stand-alone script (through `composition/hooks.ts`), so it loads no client, job or
 * resolver.
 *
 * `fed` holds no tables yet, so every slot but `registryMode` answers as an island does. The later slices of the
 * registry epic (amalitlab/amalit-registry#1, Part C) replace those answers.
 */
import { authNeeds } from '../auth/needs.js';
import { activeRegistryConfig } from '../../shared/lib/registryConfig.js';

export function fillFedSlots(): void {
  authNeeds.provide('registryMode', 'fed', () => (activeRegistryConfig() ? 'registry' : 'island'));
  // Does not look at the settings: a server that lost them still holds what it recorded while it had them.
  authNeeds.provide('erasePersonRegistryRows', 'fed', async () => {});
  authNeeds.provide('reserveRoot', 'fed', async () => null);
  authNeeds.provide('confirmRootInTx', 'fed', async () => {});
  authNeeds.provide('reportRoot', 'fed', async () => {});
  authNeeds.provide('releaseRoot', 'fed', async () => {});
  authNeeds.provide('rootHolderServer', 'fed', async () => null);
  authNeeds.provide('registryFeedSilent', 'fed', async () => false);
  authNeeds.provide('accountLinkedServers', 'fed', async () => []);
}
