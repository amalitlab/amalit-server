/**
 * #8317 (pin only, no production line): the anchored membership recheck and org fence of the personal-App install doors
 * (`installAgentIntoApp` and `createApp`), pinned under a race. cor:dmo:050:22 (ruling 0235): a user-owned App may install an
 * ORGANIZATION-visible Agent only while its owner is a CURRENT member of the Agent's organization, judged when the install is written.
 *
 * The race: both doors decide once BEFORE their transaction (`requirePersonalAppAgentInstall(ctx, ...)`, unanchored) and again INSIDE
 * `withAuthorizedTx` after the anchors are held (`txCtx`). A second connection (the shared `db` pool, not the call's own transaction)
 * commits the change in the window between the two, so only the anchored recheck can refuse. A hook on the first call that follows the
 * pre-transaction decision opens that window (`installAgentIntoApp`: the duplicate pre-check `appAgent.findUnique`; `createApp`: the
 * dependency count `agentImport.count`).
 *
 * Classification (issue comment): the two FOR SHARE anchors do not block the second connection's plain commit, so serialization does
 * not refuse; the recheck does. Refusal is AGENT_NOT_FOUND when the owner can no longer read the Agent (membership ended), and
 * ORGANIZATION_MISMATCH when the owner can still read it but does not qualify (narrowed to PERSONAL), cor:dmo:050:22 S2. A change AFTER the commit leaves the install in place (S3/S5): the control rows.
 */
import { beforeEach, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { isAgentInstalledAndLicensed } from '../../../lib/appAgent.js';

const mutation = resolvers.Mutation as any;
let ownerId: string, orgId: string, agentId: string, appId: string;

/** A context whose `db` runs `window` once, right after `model.method` is first called: the second connection's commit. */
function windowContext(model: 'appAgent' | 'agentImport', method: 'findUnique' | 'count', window: () => Promise<unknown>): { ctx: Context; fired: () => number } {
  let fired = 0;
  const wrapDelegate = (delegate: any) => new Proxy(delegate, {
    get(target, prop) {
      const value = target[prop];
      if (prop !== method || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
      return async (...args: unknown[]) => {
        const out = await value.apply(target, args);
        if (fired === 0) { fired += 1; await window(); }
        return out;
      };
    },
  });
  const hooked = new Proxy(db as any, {
    get(target, prop) {
      const value = target[prop];
      if (prop === model) return wrapDelegate(value);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ctx: { db: hooked, userId: ownerId, roles: ['READER'] } as Context, fired: () => fired };
}

const endMembership = () => db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: ownerId } }, data: { deletedAt: new Date() } });
const narrowAgent = () => db.agent.update({ where: { id: agentId }, data: { visibility: 'PERSONAL' } });

beforeEach(async () => {
  await cleanDb(db);
  ownerId = (await db.user.create({ data: { id: generateId(), handle: 'race-owner', roles: ['READER'] } })).id;
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'Publisher', urn: 'publisher8317.test' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: ownerId, role: 'READER' } });
  const memory = await db.memory.create({ data: { class: 'system', organizationId: orgId, name: 'Agent system', urn: 'publisher8317.test:system' } });
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'Assistant', urn: 'publisher8317.test:assistant', visibility: 'ORGANIZATION', systemMemoryId: memory.id } })).id;
  appId = (await db.app.create({ data: { id: generateId(), ownerUserId: ownerId, name: 'Personal', urn: '@race-owner:personal' } })).id;
  await db.appMember.create({ data: { appId, userId: ownerId, role: 'owner' } });
});

const installRows = async () => ({
  appAgents: await db.appAgent.count({ where: { agentId } }),
  installMemories: await db.memory.count({ where: { installOfAgentId: agentId, isInstallMemory: true } }),
  subscriptions: await db.agentSubscription.count({ where: { userId: ownerId, agentId } }),
});

const doors = {
  install: {
    model: 'appAgent', method: 'findUnique',
    call: (ctx: Context) => mutation.installAgentIntoApp({}, { appRef: appId, agentRef: agentId }, ctx),
  },
  create: {
    model: 'agentImport', method: 'count',
    call: (ctx: Context) => mutation.createApp({}, { agentRef: agentId, name: 'Raced' }, ctx),
  },
} as const;

for (const [door, d] of Object.entries(doors)) {
  it(`${door}: the owner's membership ends between the first decision and the write: refused, nothing written`, async () => {
    const apps = await db.app.count();
    const { ctx, fired } = windowContext(d.model, d.method, endMembership);
    await expect(d.call(ctx)).rejects.toMatchObject({ code: 'AGENT_NOT_FOUND' });
    expect(fired()).toBe(1); // the window really opened: the first decision ran, and the commit landed before the transaction
    expect(await installRows()).toEqual({ appAgents: 0, installMemories: 0, subscriptions: 0 });
    expect(await db.app.count()).toBe(apps);
  });

  it(`${door}: the Agent is narrowed to PERSONAL between the first decision and the write: refused, nothing written`, async () => {
    const apps = await db.app.count();
    const { ctx, fired } = windowContext(d.model, d.method, narrowAgent);
    // The owner is still a current member who can read the Agent but no longer qualifies: ORGANIZATION_MISMATCH (S2's other code).
    await expect(d.call(ctx)).rejects.toMatchObject({ extensions: { code: 'ORGANIZATION_MISMATCH' } });
    expect(fired()).toBe(1);
    expect(await installRows()).toEqual({ appAgents: 0, installMemories: 0, subscriptions: 0 });
    expect(await db.app.count()).toBe(apps);
  });

  it(`${door}: control, a change AFTER the commit leaves the install in place and refuses use (cor:dmo:050:22 S3)`, async () => {
    const out = await d.call({ db, userId: ownerId, roles: ['READER'] } as Context);
    const installedApp = door === 'create' ? out.id : appId;
    expect(await db.appAgent.count({ where: { appId: installedApp, agentId } })).toBe(1);
    expect(await isAgentInstalledAndLicensed(db, installedApp, agentId)).toBe(true);
    await endMembership();
    expect(await db.appAgent.count({ where: { appId: installedApp, agentId } })).toBe(1);
    expect(await isAgentInstalledAndLicensed(db, installedApp, agentId)).toBe(false);
  });
}
