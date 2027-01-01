/**
 * hadron-internal#129 (cor:acl:010:01 `system` row, cor:dmo:050:17; QAON = no, QMX): in the access-gate decision-table
 * world, the App lens and the shared gate give the same answer about agent-a's definition in app1.
 *
 * `o1-reader` (an organization READER of o1, not in app1) and `padmin` (a platform administrator with no role in o1) are
 * still admitted to the lens and get no definition from it, as `getAccessibleMemoryIds` gives them none. `o1-admin` and
 * `app-member` are the controls that see it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { getAccessibleMemoryIds } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { resolveAppNodeScope } from '../../modules/platform/api/graphql/schema/resolvers.appMemoryScope.js';
import { callers, gctx, memories, seedWorld } from './accessGateWorld6153.js';

const SLOW_MS = 240_000;

beforeAll(async () => {
  await seedWorld();
}, SLOW_MS);

const definition = () => memories['sys:agentA']!.id;

async function inLens(name: string): Promise<boolean> {
  const scope = await resolveAppNodeScope(gctx(callers[name]!), 'gp-o1:app1');
  return scope?.sources.has(definition()) ?? false;
}

async function inSharedGate(name: string): Promise<boolean> {
  return (await getAccessibleMemoryIds(gctx(callers[name]!))).includes(definition());
}

describe('hadron-internal#129: app1\'s lens shows agent-a\'s definition only to participants and managers', () => {
  it.each(['o1-reader', 'padmin'])('%s: admitted to the lens, refused the definition on both surfaces', async (name) => {
    await expect(resolveAppNodeScope(gctx(callers[name]!), 'gp-o1:app1')).resolves.not.toBeNull();
    expect({ lens: await inLens(name), sharedGate: await inSharedGate(name) }).toEqual({ lens: false, sharedGate: false });
  });

  it.each(['o1-admin', 'app-member'])('%s: sees the definition in the lens', async (name) => {
    expect(await inLens(name)).toBe(true);
  });
});
