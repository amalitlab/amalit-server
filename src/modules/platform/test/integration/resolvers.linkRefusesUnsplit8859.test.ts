/**
 * #8859 D2 (Holger, QAPM = B): `linkMemoryToUser` with a key refuses `APP_MEMBER_HOLDING_MIGRATION_REQUIRED` while the user holds
 * an unmarked App-scoped personal or private holding, the same per-user predicate as `startChat`. The runbook order (split first)
 * stays: once the split has marked the holding, the link goes through. The refusal comes before any write.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { resolvers } from '../../../../composition/api/graphql/schema/resolvers.js';
import { withTestOperationKey } from '../../../../shared/test/operationKey.js';
import { generateId } from '../../../../shared/lib/id.js';

const dataKey = Buffer.alloc(32, 88).toString('base64');
const ORG = 'link8859.test';
let orgId: string;
let appId: string;
let otherAppId: string;
let agentId: string;
let memoryId: string;
let userId: string;

beforeEach(async () => {
  vi.restoreAllMocks();
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Link 8859', urn: ORG } });
  orgId = org.id;
  const app = await db.app.create({ data: { name: 'Link', urn: `${ORG}:app`, organizationId: org.id } });
  appId = app.id;
  otherAppId = (await db.app.create({ data: { name: 'Other', urn: `${ORG}:other`, organizationId: org.id } })).id;
  agentId = (await db.agent.create({ data: { name: 'Link', urn: `${ORG}:agent`, organizationId: org.id } })).id;
  memoryId = (await db.memory.create({ data: { name: 'Anonymous', urn: `${ORG}:anon`, organizationId: org.id,
    appId, userMemoryOfAgentId: agentId, class: 'app', anonymousExpiresAt: new Date(Date.now() + 86400000) } })).id;
  userId = (await db.user.create({ data: { id: generateId(), externalAppId: appId, externalId: 'end-user', identityProvider: 'APP', handle: 'link8859' } })).id;
});

/** A holding as the legacy provisioning wrote it: App-scoped, the user's, not yet marked by the offline split. */
const legacyHolding = (over: Record<string, unknown> = {}) => db.memory.create({ data: {
  name: 'Legacy', urn: `${ORG}:legacy-${generateId()}`, organizationId: orgId, userId, appId, userMemoryOfAgentId: agentId,
  class: 'personal', appMemberHolding: false, ...over,
} as never });

const link = () => resolvers.Mutation.linkMemoryToUser({}, { memoryRef: memoryId, externalUserId: 'end-user' }, { db, appId, roles: [] });
const promote = () => withTestOperationKey(dataKey, appId, link);
const stored = () => db.memory.findUniqueOrThrow({ where: { id: memoryId } });
const refusal = { extensions: { code: 'APP_MEMBER_HOLDING_MIGRATION_REQUIRED' } };

describe('#8859 D2: the keyed link refuses while an unsplit holding exists', () => {
  it.each(['personal', 'private'] as const)('refused with an unmarked %s holding, and the anonymous memory is untouched', async (cls) => {
    await legacyHolding(cls === 'private' ? { class: 'private', isEncrypted: true, keyVerifier: 'v' } : {});
    const before = await stored();
    await expect(promote()).rejects.toMatchObject(refusal);
    expect(await stored()).toEqual(before);
    expect(await db.urnAlias.count({ where: { entityType: 'MEMORY', entityId: memoryId } })).toBe(0);
  }, 60_000);

  // The predicate is per user, across Apps (as startChat's is): a holding in another App refuses this App's link until it is split.
  it('allowed once the split has marked a holding held in another App; refused before', async () => {
    const h = await legacyHolding({ appId: otherAppId });
    await expect(promote()).rejects.toMatchObject(refusal);
    await db.memory.update({ where: { id: h.id }, data: { appMemberHolding: true } });
    await promote();
    expect(await stored()).toMatchObject({ isEncrypted: true, class: 'private', userId });
  }, 60_000);

  it('a marked holding in this App still refuses as before (APP_MEMBER_HOLDING_EXISTS)', async () => {
    await legacyHolding({ appMemberHolding: true });
    await expect(promote()).rejects.toMatchObject({ extensions: { code: 'APP_MEMBER_HOLDING_EXISTS' } });
  }, 60_000);

  it('allowed with no holding at all', async () => {
    await promote();
    expect(await stored()).toMatchObject({ isEncrypted: true, userId });
  }, 60_000);

  // One `it` per filter of `findUnsplitAppMemberHolding`, so removing any one filter turns its own test red.
  it('a deleted unmarked holding does not refuse', async () => {
    await legacyHolding({ deletedAt: new Date() });
    await promote();
    expect(await stored()).toMatchObject({ isEncrypted: true, class: 'private', userId });
  }, 60_000);

  it("another user's unmarked holding does not refuse", async () => {
    const other = await db.user.create({ data: { id: generateId(), handle: 'other8859' } });
    await legacyHolding({ userId: other.id });
    await promote();
    expect(await stored()).toMatchObject({ isEncrypted: true, class: 'private', userId });
  }, 60_000);

  it('an unmarked holding that is not App-scoped does not refuse', async () => {
    await legacyHolding({ appId: null });
    await promote();
    expect(await stored()).toMatchObject({ isEncrypted: true, class: 'private', userId });
  }, 60_000);

  // Not pinned, on purpose: the `class in [personal, private]` and `userMemoryOfAgentId not null` clauses of
  // `findUnsplitAppMemberHolding`. No row can tell them from their absence: `chk_personal_visibility_user` makes
  // `class in (personal, private)` equivalent to `user_id IS NOT NULL` (already filtered), and `chk_memory_personal_agent_id`
  // requires `user_memory_of_agent_id` on a personal/private row with an app_id (already filtered). The database refuses the
  // control row, so a mutant that drops either clause is equivalent, not a gap.

  it('control: the plaintext link is not refused (the keyless path is unchanged)', async () => {
    await legacyHolding();
    const before = await stored();
    await link();
    const after = await stored();
    expect(after).toMatchObject({ isEncrypted: false, userId: null, class: 'app', anonymousExpiresAt: null });
    expect(after.urn).not.toBe(before.urn); // promoted: re-minted URN, anonymous expiry cleared
    expect(await db.urnAlias.count({ where: { entityType: 'MEMORY', entityId: memoryId } })).toBe(1);
  }, 60_000);
});
