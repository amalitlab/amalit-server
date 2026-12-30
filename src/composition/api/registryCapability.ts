/**
 * amalit-server#8928 (S12 of the registry epic, amalitlab/amalit-registry#1; D-2026-12-25-006): the `registry` token of
 * `GET /capabilities`. Present when this server runs in registry mode, absent on an island, so an island's body stays
 * byte-for-byte what it was.
 *
 * It asks `auth`'s `registryMode` slot, the answer every other registry-mode decision reads: the full server's `fed` filler
 * answers from the three `REGISTRY_*` settings (`activeRegistryConfig`); the memory-only server fills nothing, so it stays an
 * island and leaves the token out even when the settings are set (`registry.config_ignored`).
 *
 * The token says only that the server is in registry mode, so a client can tell what "delete my account" covers. It does NOT
 * say whether the registry currently counts the server as joined, suspended or revoked (the registry's own `GET /v1/servers`
 * says that), and it makes no registry call. The settings change only on restart, so the route's once-at-mount body stays
 * right.
 */
import { authNeeds } from '../../modules/auth/needs.js';

export function registryCapabilities(): string[] {
  return authNeeds.use('registryMode')() === 'registry' ? ['registry'] : [];
}
