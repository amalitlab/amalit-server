/**
 * amalit-server#8921 — most of `auth`'s registry slots are optional, with the answers of an island. A server with the
 * registry settings whose `fed` fill did not run would give out names the registry never saw, and say nothing.
 */
import { authNeeds } from '../../modules/auth/needs.js';
import { activeRegistryConfig } from '../../shared/lib/registryConfig.js';

export function assertRegistrySlotsFilled(): void {
  if (activeRegistryConfig() && authNeeds.use('registryMode')() === 'island') {
    throw new Error(
      'The registry settings are set but auth.registryMode answers island: fed did not fill its slots (src/composition/hooks.ts).',
    );
  }
}
