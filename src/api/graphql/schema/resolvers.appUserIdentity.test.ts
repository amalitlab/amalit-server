import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { resolvers, type Context } from './resolvers.js';
import { generateId } from '../../../lib/id.js';

// Synthetic fixtures only. Run through the provisioning surface.
let orgId: string;
let appId: string;
let otherAppId: string;
let agentId: string;
let secondAgentId: string;
let userId: string;
const ctx = (): Context => ({ db, appId, organizationId: orgId, roles: [] });
const start = (id = agentId) => resolvers.Mutation.startAgentSession(
  {}, { agentId: id, externalUserId: 'member' }, ctx(),
);

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Synthetic', urn: 'synthetic-app-user' } });
  orgId = org.id;
  const a = await db.agent.create({ data: { organizationId: orgId, name: 'One', urn: `${org.urn}:one`, type: 'CHATBOT' } });
  const b = await db.agent.create({ data: { organizationId: orgId, name: 'Two', urn: `${org.urn}:two`, type: 'CHATBOT' } });
  agentId = a.id;
  secondAgentId = b.id;
  const app = await db.app.create({ data: {
    organizationId: orgId, name: 'First', urn: `${org.urn}:first`, identifyUserMethod: 'USER_ID',
    appAgents: { create: [{ agentId }, { agentId: secondAgentId }] },
  } });
  appId = app.id;
  const other = await db.app.create({ data: {
    organizationId: orgId, name: 'Second', urn: `${org.urn}:second`, identifyUserMethod: 'USER_ID',
    appAgents: { create: { agentId } },
  } });
  otherAppId = other.id;
  const user = await db.user.create({ data: {
    handle: `member-${generateId()}`, externalAppId: appId, externalId: 'member', identityProvider: 'APP',
  } });
  userId = user.id;
});

async function holding(overrides: Record<string, unknown> = {}) {
  return db.memory.create({ data: {
    organizationId: orgId, appId, userId, userMemoryOfAgentId: agentId,
    class: 'personal', visibility: null, urn: `synthetic-app-user:${generateId()}`,
    name: 'Holding', createdBy: userId, ...overrides,
  } as never });
}

describe('App-member identity', () => {
  it('uses one identity for the same user across two installed Agents', async () => {
    const first = await start();
    const second = await start(secondAgentId);
    expect(second.memoryId).toBe(first.memoryId);
  });

  it('never selects another App holding for the same owning user and Agent', async () => {
    const foreign = await holding({ appId: otherAppId });
    const session = await start();
    expect(session.memoryId).not.toBe(foreign.id);
    const memory = await db.memory.findUniqueOrThrow({ where: { id: session.memoryId! } });
    expect(memory.appId).toBe(appId);
    expect(memory.userId).toBe(userId);
  });

  it('uses owning user rather than creator when reusing a holding', async () => {
    const ownerHolding = await holding({ createdBy: appId });
    expect((await start()).memoryId).toBe(ownerHolding.id);
  });

  it('does not select another owner holding merely because this user created it', async () => {
    const other = await db.user.create({ data: { handle: `other-${generateId()}` } });
    const otherHolding = await holding({ userId: other.id });
    expect((await start()).memoryId).not.toBe(otherHolding.id);
  });
});
