/**
 * amalit-server#8923 (S2b): an account deletion clears the identity id and the account's registry rows, in its own
 * transaction, and tells the registry nothing. Here, not beside `deleteUser`, because it needs `fed`'s fillers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { deleteUserAccount } from '../../auth/controller/operations/deleteUser.js';
import { authNeeds } from '../../auth/needs.js';
import { fillFedSlots } from '../fill.js';
import { joinRegistry } from './joinRegistry.js';
import {
  account, CLEARED, HERE, linkTarget, openClaim, pendingLink, refusedLink, registryStateOf,
} from './registryAccountFixture.js';

const realFetch = globalThis.fetch;
beforeEach(async () => { await cleanDb(db); });
afterEach(() => { globalThis.fetch = realFetch; vi.unstubAllEnvs(); fillFedSlots(); });

/** The real filler, with what it answered each time kept. */
function watchSlot() {
  fillFedSlots();
  const real = authNeeds.use('erasePersonRegistryRows');
  const answers: Array<Awaited<ReturnType<typeof real>>> = [];
  authNeeds.provide('erasePersonRegistryRows', 'fed', async (...args) => {
    const answer = await real(...args);
    answers.push(answer);
    return answer;
  });
  return answers;
}

const remove = (id: string) => deleteUserAccount(db, { targetUserId: id, actorUserId: id });

describe('#8923 deleting an account and the registry rows', () => {
  it('clears the columns and every row, answers what was there, and calls nobody', async () => {
    const registry = await joinRegistry();
    globalThis.fetch = registry.fetch;
    const answers = watchSlot();
    const ana = await account('d8923-ana', { identity: 1, holder: HERE });
    const bo = await account('d8923-bo', { identity: 2, holder: HERE });
    for (const who of [ana, bo]) {
      await db.user.update({ where: { id: who.id }, data: { emailCodeVerifiedAt: new Date() } });
      await linkTarget(who.id, 'us');
      await linkTarget(who.id, 'ap');
      await refusedLink(who.id);
      await pendingLink(who.identityId!);
      await openClaim(`by-id-${who.id}`, { identityId: who.identityId });
    }
    const boBefore = await registryStateOf(bo);

    await remove(ana.id);

    expect(await registryStateOf(ana)).toEqual(CLEARED);
    expect(await registryStateOf(bo)).toEqual(boBefore);
    expect(answers).toEqual([{ linkedServers: ['ap', 'us'], hadReceipt: true }]);
    expect(await db.principal.findUniqueOrThrow({ where: { id: ana.principalId } })).toMatchObject({ name: 'd8923-ana', status: 'released' });
    expect(registry.calls()).toEqual([]);
  });

  it('an account with an open claim and no receipt: `hadReceipt` is false and the claim goes', async () => {
    await joinRegistry();
    const answers = watchSlot();
    const ana = await account('d8923-open', { identity: 1 });
    await openClaim('open', { identityId: ana.identityId });
    await remove(ana.id);
    expect(answers).toEqual([{ linkedServers: [], hadReceipt: false }]);
    expect(await registryStateOf(ana)).toEqual(CLEARED);
  });

  it("an organization's claim that carries the person's identity id stays", async () => {
    const ana = await account('d8923-org', { identity: 1 });
    await openClaim('their-org', { identityId: ana.identityId }, 'org');
    await remove(ana.id);
    expect(await db.registryClaim.count({ where: { name: 'their-org' } })).toBe(1);
  });

  it('a server that lost its settings still removes the rows', async () => {
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, '');
    const ana = await account('d8923-lost', { identity: 1, holder: HERE });
    await remove(ana.id);
    expect(await registryStateOf(ana)).toEqual(CLEARED);
  });

  it('on an island a deletion works as before', async () => {
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, '');
    const answers = watchSlot();
    const ana = await account('d8923-island');
    await remove(ana.id);
    expect(answers).toEqual([{ linkedServers: [], hadReceipt: false }]);
    expect((await db.user.findUniqueOrThrow({ where: { id: ana.id } })).deletedAt).not.toBeNull();
  });
});
