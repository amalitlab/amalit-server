/** #6198: concurrent organization and memory renames retain the committed roots and aliases. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { withTestOperationKey } from '../../../../shared/test/operationKey.js';
import { pauseAfter, raceUnderPause, type Pause } from '../../../../shared/test/integration/orgRenameRaceHarness.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { resolveMemoryRef } from '../../lib/entityRef/memoryRef.js';

const M = resolvers.Mutation as any;
const OLD = 'old6198.test';
const NEW = 'new6198.test';
let orgId: string;
let memoryId: string;
let ctx: Context;
let pause: Pause | undefined;
beforeEach(async () => {
  vi.restoreAllMocks();
  await cleanDb(db);
  const user = await db.user.create({ data: { handle: 'owner6198', roles: ['READER'] } });
  const org = await db.organization.create({ data: { name: 'Race', urn: OLD } });
  orgId = org.id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: user.id, role: 'ADMIN' } });
  const memory = await db.memory.create({ data: { organizationId: orgId, urn: `${OLD}:notes`, name: 'Notes', class: 'knowledge' } });
  memoryId = memory.id;
  ctx = { db, userId: user.id, roles: ['READER'] };
});
afterEach(() => { pause?.release(); pause?.restore(); pause = undefined; });
const renameOrg = () => M.updateOrganization({}, { ref: orgId, urn: NEW }, ctx);
const renameMemory = () => M.updateMemory({}, { ref: memoryId, urn: 'changed' }, ctx);

describe('#6198 memory and organization renames', () => {
  it('cascade first: memory uses the settled root and both held URNs resolve', async () => {
    pause = pauseAfter('UPDATE memories m');
    const result = await raceUnderPause(pause, renameOrg, renameMemory);
    expect(result.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).urn).toBe(`${NEW}:changed`);
    for (const urn of [`${OLD}:notes`, `${NEW}:notes`]) {
      await expect(resolveMemoryRef(db, `hrn:mem:${urn}`)).resolves.toMatchObject({ id: memoryId });
    }
    expect(await db.urnAlias.findFirst({ where: { entityType: 'MEMORY', entityId: memoryId, urn: `${OLD}:changed` } })).toBeNull();
  }, 60_000);
  it('memory first: the cascade aliases the intermediate address', async () => {
    pause = pauseAfter('SELECT urn, organization_id');
    const result = await raceUnderPause(pause, renameMemory, renameOrg);
    expect(result.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).urn).toBe(`${NEW}:changed`);
    for (const urn of [`${OLD}:notes`, `${OLD}:changed`]) {
      await expect(resolveMemoryRef(db, `hrn:mem:${urn}`)).resolves.toMatchObject({ id: memoryId });
    }
  }, 60_000);

  it('transfer into an organization waits for its rename and uses its settled root', async () => {
    const userId = ctx.userId!;
    const source = await db.memory.create({ data: { name: 'Private', urn: 'owner6198:private', class: 'private', ownerUserId: userId, userId } });
    pause = pauseAfter('UPDATE memories m');
    const result = await raceUnderPause(pause, renameOrg, () => M.transferMemoryOwnership({}, {
      memoryRef: source.id, orgRef: orgId, targetClass: 'knowledge',
    }, ctx));
    expect(result.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((await db.memory.findUniqueOrThrow({ where: { id: source.id } })).urn).toBe(`${NEW}:private`);
    await expect(resolveMemoryRef(db, 'hrn:mem:owner6198:private')).resolves.toMatchObject({ id: source.id });
  }, 60_000);

  it('transfer into a user namespace waits for the handle rename and uses the settled handle', async () => {
    pause = pauseAfter('UPDATE memories');
    const result = await raceUnderPause(pause,
      () => M.updateMyProfile({}, { handle: 'newowner6198' }, ctx),
      () => M.transferMemoryOwnership({}, { memoryRef: memoryId, userRef: ctx.userId, targetClass: 'personal' }, ctx));
    if (result[1].status === 'rejected') throw result[1].reason;
    expect(result[1]).toMatchObject({ status: 'fulfilled' });
    expect((await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).urn).toBe('newowner6198:notes');
    await expect(resolveMemoryRef(db, `hrn:mem:${OLD}:notes`)).resolves.toMatchObject({ id: memoryId });
  }, 60_000);

  async function promotionFixture(handle: string, held: boolean) {
    const app = await db.app.create({ data: { name: 'Promotion', urn: `${OLD}:app`, organizationId: orgId } });
    const agent = await db.agent.create({ data: { name: 'Promotion', urn: `${OLD}:agent`, organizationId: orgId } });
    const memory = await db.memory.create({ data: { name: 'Anonymous', urn: `${OLD}:anonymous`, organizationId: orgId,
      appId: app.id, userMemoryOfAgentId: agent.id, class: 'app', anonymousExpiresAt: new Date(Date.now() + 86400000) } });
    const principal = held ? await db.principal.create({ data: { name: handle, kind: 'user', status: 'active' } }) : null;
    const user = await db.user.create({ data: { externalAppId: app.id, externalId: 'promotion6198', identityProvider: 'APP', handle, principalId: principal?.id } });
    const link = () => M.linkMemoryToUser({}, { memoryRef: memory.id, externalUserId: 'promotion6198' }, { db, appId: app.id, roles: [] });
    const promote = () => withTestOperationKey(Buffer.alloc(32, 67).toString('base64'), app.id, link);
    return { memory, user, link, promote };
  }

  it('plaintext promotion racing an organization rename refuses a stale snapshot', async () => {
    const fixture = await promotionFixture('promo6198', true);
    pause = pauseAfter('UPDATE memories m');
    const result = await raceUnderPause(pause, renameOrg, fixture.link);
    expect(result[0].status).toBe('fulfilled');
    expect(result[1]).toMatchObject({ status: 'rejected', reason: { extensions: { code: 'MEMORY_WRITE_CONFLICT' } } });
    expect((await db.memory.findUniqueOrThrow({ where: { id: fixture.memory.id } })).urn).toBe(`${NEW}:anonymous`);
    await expect(resolveMemoryRef(db, `hrn:mem:${OLD}:anonymous`)).resolves.toMatchObject({ id: fixture.memory.id });
  }, 60_000);

  it('encrypted promotion waits for a concurrent handle rename and uses the settled handle', async () => {
    const fixture = await promotionFixture('promoold6198', true);
    pause = pauseAfter('UPDATE memories');
    const result = await raceUnderPause(pause,
      () => M.updateMyProfile({}, { handle: 'promonew6198' }, { db, userId: fixture.user.id, roles: [] }), fixture.promote);
    expect(result.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const moved = await db.memory.findUniqueOrThrow({ where: { id: fixture.memory.id } });
    expect(moved.urn).toMatch(/^promonew6198:/);
    await expect(resolveMemoryRef(db, `hrn:mem:${OLD}:anonymous`)).resolves.toMatchObject({ id: fixture.memory.id });
  }, 60_000);

  it('encrypted fallback promotion racing an organization rename refuses a stale snapshot', async () => {
    const fixture = await promotionFixture('notheld6198', false);
    pause = pauseAfter('UPDATE memories m');
    const result = await raceUnderPause(pause, renameOrg, fixture.promote);
    expect(result[0].status).toBe('fulfilled');
    expect(result[1]).toMatchObject({ status: 'rejected', reason: { extensions: { code: 'MEMORY_WRITE_CONFLICT' } } });
    expect((await db.memory.findUniqueOrThrow({ where: { id: fixture.memory.id } })).urn).toBe(`${NEW}:anonymous`);
  }, 60_000);

});
