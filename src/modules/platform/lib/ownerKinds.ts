/**
 * The kinds of owner of a scope or a memory config template that `platform` owns, as registered in `core`'s slot
 * `ownerKinds` (#6153; `core/needs.ts`, "What can own a scope or a template"): the App (a scope's owner, a template's
 * owner, and the context a scope name is resolved in) and the Agent (a scope's owner).
 *
 * This list states each kind's word, column and parts and nothing heavier: the members' bodies live in
 * `ownerKinds/appOwner.ts` and `ownerKinds/agentOwner.ts` and are loaded when a door asks one. So the composition
 * (`src/composition/hooks.ts`) and the test setup (`src/composition/test/registerHooks.ts`) register the same list, and
 * registering it loads no body.
 */
import { ownerKindLoadedOnCall } from '../../core/lib/ownerKinds.js';
import type { OwnerKind } from '../../core/needs.js';

/** `platform`'s kinds, in the order `core` asks them where it asks every kind (the App's arm before the Agent's). */
export const platformOwnerKinds: readonly OwnerKind[] = [
  ownerKindLoadedOnCall('APP', 'appId', { scope: true, template: true, context: true }, async () => (await import('./ownerKinds/appOwner.js')).appOwnerKind),
  ownerKindLoadedOnCall('AGENT', 'agentId', { scope: true }, async () => (await import('./ownerKinds/agentOwner.js')).agentOwnerKind),
];

/** The filler of `core`'s slot `ownerKinds`. */
export function platformOwnerKindList(): readonly OwnerKind[] {
  return platformOwnerKinds;
}
