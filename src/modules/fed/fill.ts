/**
 * amalit-server#8921 — `fed` fills the slots `auth` asks it through (`auth/needs.ts`, "Asking the registry"). This file
 * is the first import of every stand-alone script (through `composition/hooks.ts`), so it loads no client, job or
 * resolver.
 *
 * The slots not yet built answer as an island does; the later slices of the registry epic (amalitlab/amalit-registry#1,
 * Part C) replace those answers.
 */
import { authNeeds } from '../auth/needs.js';
import { erasePersonRegistryRows } from './lib/erasePersonRegistryRows.js';
import { registrySourceUnlinked } from './lib/registrySourceUnlinked.js';
import { activeRegistryConfig } from '../../shared/lib/registryConfig.js';

export function fillFedSlots(): void {
  authNeeds.provide('registryMode', 'fed', () => (activeRegistryConfig() ? 'registry' : 'island'));
  // Neither looks at whether the server has joined: a server that lost its settings still holds what it recorded.
  authNeeds.provide('erasePersonRegistryRows', 'fed', erasePersonRegistryRows);
  authNeeds.provide('registrySourceUnlinked', 'fed', registrySourceUnlinked);
  authNeeds.provide('reserveRoot', 'fed', async () => null);
  authNeeds.provide('confirmRootInTx', 'fed', async () => {});
  authNeeds.provide('reportRoot', 'fed', async () => {});
  authNeeds.provide('releaseRoot', 'fed', async () => {});
  authNeeds.provide('rootHolderServer', 'fed', async () => null);
  authNeeds.provide('registryFeedSilent', 'fed', async () => false);
  authNeeds.provide('accountLinkedServers', 'fed', async () => []);
}
