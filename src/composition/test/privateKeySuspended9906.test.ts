/**
 * amalit-server#9906 (Xabat ruling 6): the key of an App a person owns reads nothing while that person is suspended by the registry
 * (`cor:aut:020:05` family; #9623), and reads again when the suspension is lifted or the deployment ignores suspensions. Suspended on
 * this server (#9738), it reads nothing under any policy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { buildPrivateWorld, makeReadKey, type PrivateWorld } from './privateKeyProbe9906.js';

const { joinFake, leaveFake } = await import('../../modules/fed/test/registryFixture.js');
const Q = resolvers.Query as any; // eslint-disable-line @typescript-eslint/no-explicit-any
let w: PrivateWorld;

beforeEach(async () => {
  await joinFake(); // empties the database first
  vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'block');
  w = await buildPrivateWorld();
}, 120000);
afterEach(() => { leaveFake(); vi.unstubAllEnvs(); });

describe('#9906 a suspended owner', () => {
  it('the key reads nothing while the owner is suspended, reads again when it is lifted, and a deployment that ignores suspensions is not blocked', async () => {
    const k = await makeReadKey(w);
    const sees = async () => (await Q.memory(null, { ref: w.privateId }, k.ctx))?.id === w.privateId;
    expect(await sees()).toBe(true);
    await db.user.update({ where: { id: w.ownerId }, data: { registrySuspendedAt: new Date() } });
    expect(await sees()).toBe(false);
    vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'ignore');
    expect(await sees()).toBe(true);
    vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'block');
    await db.user.update({ where: { id: w.ownerId }, data: { registrySuspendedAt: null } });
    expect(await sees()).toBe(true);
  });

  it('#9738: suspended on this server, the key reads nothing, under any policy, and reads again once the suspension is lifted', async () => {
    const k = await makeReadKey(w);
    const sees = async () => (await Q.memory(null, { ref: w.privateId }, k.ctx))?.id === w.privateId;
    await db.user.update({ where: { id: w.ownerId }, data: { localSuspendedAt: new Date() } });
    expect(await sees()).toBe(false);
    vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'ignore');
    expect(await sees(), 'the local mark counts whatever the registry policy').toBe(false);
    await db.user.update({ where: { id: w.ownerId }, data: { localSuspendedAt: null } });
    expect(await sees()).toBe(true);
  });
});
