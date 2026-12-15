/**
 * #848 (cor:dmo:050:08, QJH A): a person whose AgentSubscription was REVOKED is refused when they create an App of their
 * own with that Agent (`createApp`, personal) or install it into an App they own (`installAgentIntoApp`). The refusal
 * comes before any write, and the install never turns the revoked subscription back on.
 */
import { beforeEach, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
const mutation = resolvers.Mutation as any;
const REVOKED = new Date('2026-01-02T00:00:00Z');
let leeId: string, agentId: string, appId: string;
const ctx = (): Context => ({ db, userId: leeId, roles: ['READER'] });
beforeEach(async () => {
  await cleanDb(db);
  leeId = (await db.user.create({ data: { id: generateId(), handle: 'lee848', roles: ['READER'] } })).id;
  const org = await db.organization.create({ data: { id: generateId(), name: 'Publisher', urn: 'publisher848.test' } });
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Tutor', urn: 'publisher848.test:tutor', visibility: 'PUBLIC' } })).id;
  appId = (await db.app.create({ data: { id: generateId(), ownerUserId: leeId, name: 'Lee personal', urn: '@lee848:personal' } })).id;
  await db.appMember.create({ data: { appId, userId: leeId, role: 'owner' } });
});
const revoke = () => db.agentSubscription.create({ data: { userId: leeId, agentId, activatedAt: new Date('2025-01-01T00:00:00Z'), revokedAt: REVOKED } });
const sub = () => db.agentSubscription.findUnique({ where: { userId_agentId: { userId: leeId, agentId } } });
const refused = { extensions: { code: 'AGENT_SUBSCRIPTION_REVOKED' } };

it('A1: createApp with a revoked subscription is refused; no App, AppAgent or memory is made; the row is unchanged', async () => {
  await revoke();
  const apps = await db.app.count(), links = await db.appAgent.count(), memories = await db.memory.count();
  await expect(mutation.createApp({}, { agentRef: agentId, name: 'Revoked' }, ctx())).rejects.toMatchObject(refused);
  expect([await db.app.count(), await db.appAgent.count(), await db.memory.count()]).toEqual([apps, links, memories]);
  expect((await sub())?.revokedAt).toEqual(REVOKED);
});
it('A2: installAgentIntoApp into a personal App with a revoked subscription is refused; no link; the row is unchanged', async () => {
  await revoke();
  await expect(mutation.installAgentIntoApp({}, { appRef: appId, agentRef: agentId }, ctx())).rejects.toMatchObject(refused);
  expect(await db.appAgent.count({ where: { appId, agentId } })).toBe(0);
  expect((await sub())?.revokedAt).toEqual(REVOKED);
});
it('A3: with no subscription row both paths succeed and create an active subscription', async () => {
  const created = await mutation.createApp({}, { agentRef: agentId, name: 'Fresh' }, ctx());
  expect(created.ownerUserId).toBe(leeId);
  expect(await sub()).toMatchObject({ revokedAt: null });
  await db.agentSubscription.deleteMany({ where: { userId: leeId, agentId } });
  expect(await mutation.installAgentIntoApp({}, { appRef: appId, agentRef: agentId }, ctx())).toMatchObject({ appAgent: { agentId, appId } });
  expect(await sub()).toMatchObject({ revokedAt: null });
});
it('A4: with an active subscription both paths succeed and the row is untouched', async () => {
  const row = await db.agentSubscription.create({ data: { userId: leeId, agentId, activatedAt: new Date('2025-01-01T00:00:00Z') } });
  await mutation.createApp({}, { agentRef: agentId, name: 'Active' }, ctx());
  await mutation.installAgentIntoApp({}, { appRef: appId, agentRef: agentId }, ctx());
  expect(await sub()).toEqual(row);
});
for (const path of ['createApp', 'installAgentIntoApp'] as const) {
  it(`a revoke still uncommitted when ${path} reads the row is waited for, then refused (FOR SHARE)`, async () => {
    await db.agentSubscription.create({ data: { userId: leeId, agentId, activatedAt: new Date('2025-01-01T00:00:00Z') } });
    const apps = await db.app.count();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let revoking!: () => void;
    const started = new Promise<void>((r) => (revoking = r));
    const revoker = db.$transaction(async (tx) => {
      await tx.agentSubscription.update({ where: { userId_agentId: { userId: leeId, agentId } }, data: { revokedAt: REVOKED } });
      revoking();
      await held;
    });
    await started;
    const install = path === 'createApp'
      ? mutation.createApp({}, { agentRef: agentId, name: 'Racing' }, ctx())
      : mutation.installAgentIntoApp({}, { appRef: appId, agentRef: agentId }, ctx());
    const outcome = install.then(() => 'installed', (e: any) => e?.extensions?.code);
    await new Promise((r) => setTimeout(r, 500)); // the install is blocked on the row lock, not decided yet
    release();
    await revoker;
    expect(await outcome).toBe('AGENT_SUBSCRIPTION_REVOKED');
    expect(await db.app.count()).toBe(apps);
    expect(await db.appAgent.count({ where: { appId, agentId } })).toBe(0);
  });
}
it('A5: the owner of the Agent needs no subscription: a stale revoked row does not refuse either path', async () => {
  const own = await db.agent.create({ data: { id: generateId(), ownerUserId: leeId, name: 'Own', urn: '@lee848:own', visibility: 'PERSONAL' } });
  await db.agentSubscription.create({ data: { userId: leeId, agentId: own.id, activatedAt: new Date('2025-01-01T00:00:00Z'), revokedAt: REVOKED } });
  await expect(mutation.createApp({}, { agentRef: own.id, name: 'Own app' }, ctx())).resolves.toMatchObject({ ownerUserId: leeId });
  await expect(mutation.installAgentIntoApp({}, { appRef: appId, agentRef: own.id }, ctx())).resolves.toMatchObject({ appAgent: { agentId: own.id } });
});
it('A6: refusing never re-activates: after a refused attempt the subscription is still inactive', async () => {
  await revoke();
  const before = await sub();
  await expect(mutation.createApp({}, { agentRef: agentId, name: 'Again' }, ctx())).rejects.toMatchObject(refused);
  await expect(mutation.installAgentIntoApp({}, { appRef: appId, agentRef: agentId }, ctx())).rejects.toMatchObject(refused);
  expect(await sub()).toEqual(before); // revokedAt, activatedAt, expiresAt and updatedAt all unchanged
});
