/**
 * amalit-server#8921 — `fed` fills the slots `auth` asks it through (`auth/needs.ts`, "Asking the registry"). This file
 * is the first import of every stand-alone script (through `composition/hooks.ts`), so it loads no client, job or
 * resolver.
 *
 * The later slices of the registry epic (amalitlab/amalit-registry#1, Part C) replace the answers that are still an island's.
 */
import { authNeeds } from '../auth/needs.js';
import { erasePersonRegistryRows } from './lib/erasePersonRegistryRows.js';
import { registrySourceUnlinked } from './lib/registrySourceUnlinked.js';
import { activeRegistryConfig } from '../../shared/lib/registryConfig.js';
import { provideRootClaimSlots } from './lib/rootClaims.js';
import { registryRowsWithoutSettings } from './lib/registryBootCheck.js';

export function fillFedSlots(): void {
  authNeeds.provide('registryMode', 'fed', () => (activeRegistryConfig() ? 'registry' : 'island'));
  // Neither looks at whether the server has joined: a server that lost its settings still holds what it recorded.
  authNeeds.provide('erasePersonRegistryRows', 'fed', erasePersonRegistryRows);
  authNeeds.provide('registrySourceUnlinked', 'fed', registrySourceUnlinked);
  // amalit-server#8924: the four slots through which a sign-up claims its name. Each does nothing for a null reservation, and `auth`
  // asks `reserveRoot` only when `registryMode` answers registry.
  provideRootClaimSlots();
  authNeeds.provide('rootHolderServer', 'fed', async () => null);
  authNeeds.provide('registryFeedSilent', 'fed', async () => false);
  authNeeds.provide('accountLinkedServers', 'fed', async () => []);
  // amalit-server#8925: a host script that writes a name asks this first.
  authNeeds.provide('registryRowsWithoutSettings', 'fed', (db) => registryRowsWithoutSettings(db));
}
