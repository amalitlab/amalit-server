/**
 * amalit-server#8928 (S12 pin; QAMF, QAMJ, QAMK, 2026-12-29): merging two accounts on one server keeps the TARGET's identity id,
 * receipt and handle. The target here is a real registry sign-up (reserve, confirm, commit at the fake); the source is a local
 * account. What happens to a source that holds an identity of its own is S2b's (#8923, `mergeRegistryColumns.test.ts`).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { provisionEmailUser } from '../../auth/auth/userProvision.js';
import { ensureUserPrincipal } from '../../auth/lib/principal/mintPrincipal.js';
import { mergeUsers } from '../../auth/test/mergeConsent.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { fillFedSlots } from '../fill.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;

// #9733: the last test's registry rows would stay in this worker's database for the next file (a server started there refuses to boot).
afterAll(async () => { await cleanDb(db); });
beforeEach(async () => {
  await cleanDb(db);
  fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  setRegistryClientForTests(null);
  globalThis.fetch = fake.fetch;
  fillFedSlots();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
});

const stateOf = async (userId: string) => {
  const user = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { handle: true, identityId: true, principalId: true } });
  const receipt = user.principalId ? await db.registryReceipt.findUnique({ where: { principalId: user.principalId } }) : null;
  return { handle: user.handle, identityId: user.identityId, principalId: user.principalId, receipt: receipt?.receipt ?? null };
};

describe('#8928 a merge keeps the target\'s identity', () => {
  it('after a merge the target has its own identity id, receipt and handle, and the source has none', async () => {
    const signedUp = await provisionEmailUser(db, 'target8928@example.test');
    const target = await stateOf(signedUp.id);
    expect(target.identityId).toBeTruthy();
    expect(target.receipt).toBeTruthy();
    expect(fake.nameState(target.handle!)).toBe('active');

    const source = await db.user.create({ data: { id: generateId(), handle: 'source8928', email: 'source8928@example.test', roles: ['READER'] } });
    await ensureUserPrincipal(db, source);

    await mergeUsers(db, { sourceUserId: source.id, targetUserId: signedUp.id });

    expect(await stateOf(signedUp.id)).toEqual(target);
    // The merge ran: the source's handle is gone (a merged-… placeholder) and its principal is released.
    const after = await stateOf(source.id);
    expect(after.handle).toMatch(/^merged-/);
    expect((await db.principal.findUniqueOrThrow({ where: { id: after.principalId! } })).status).toBe('released');
    expect(after.identityId).toBeNull();
    expect(after.receipt).toBeNull();
    expect(fake.nameState(target.handle!)).toBe('active');
  });
});
