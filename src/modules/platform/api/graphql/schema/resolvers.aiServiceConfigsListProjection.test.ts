/**
 * hadron-internal#38 (QZE = B): the owner-class projection of the unfiltered `aiServiceConfigs` list (the platform-only
 * cross-owner view). A personal-owned Agent's row answers `hasApiKey` and no `apiKeyPreview`, as `Agent.aiApiKeyPreview` and
 * the point query do; every other row is unchanged. User-owned App rows are out of scope (cor:dmo:050:10 is open).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { encryptToken } from '../../../../../shared/lib/tokenCrypto.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const Q = resolvers.Query as any;
const PREVIEW = '...q7Zk';
let seq = 0;
const ctx = (userId?: string, roles: Context['roles'] = ['READER']): Context => ({ workerCredential: null, db, userId, roles });

let platform: { id: string };
let owner: { id: string };
let orgAdmin: { id: string };
let rows: Record<'personalAgent' | 'orgAgent' | 'orgOwned' | 'orgApp' | 'userApp', { id: string }>;

async function config(owner: Record<string, string>, name: string) {
  return db.aiServiceConfig.create({
    data: { id: generateId(), name, provider: 'openai', model: 'm', enabled: true, apiKeyEncrypted: encryptToken('k'), apiKeyPreview: PREVIEW, ...owner },
  });
}

beforeEach(async () => {
  await cleanDb(db);
  const n = ++seq;
  const org = await db.organization.create({ data: { id: generateId(), name: 'proj', urn: `proj38-${n}.example` } });
  platform = await db.user.create({ data: { id: generateId(), handle: `proj-platform-${n}`, roles: ['ADMIN'] } });
  owner = await db.user.create({ data: { id: generateId(), handle: `proj-owner-${n}`, roles: ['READER'] } });
  orgAdmin = await db.user.create({ data: { id: generateId(), handle: `proj-orgadmin-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: orgAdmin.id, role: 'ADMIN' } });
  const personalAgent = await db.agent.create({ data: { id: generateId(), ownerUserId: owner.id, name: 'Personal', urn: `proj38-pa-${n}` } });
  const orgAgent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Org agent', urn: `proj38-oa-${n}` } });
  const orgApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Org app', urn: `proj38-ap-${n}` } });
  const userApp = await db.app.create({ data: { id: generateId(), ownerUserId: owner.id, name: 'User app', urn: `proj38-ua-${n}` } });
  rows = {
    personalAgent: await config({ agentId: personalAgent.id }, 'a-personal-agent'),
    orgAgent: await config({ agentId: orgAgent.id }, 'b-org-agent'),
    orgOwned: await config({ organizationId: org.id }, 'c-org'),
    orgApp: await config({ appId: orgApp.id }, 'd-org-app'),
    userApp: await config({ appId: userApp.id }, 'e-user-app'),
  };
});

const byId = (items: Array<{ id: string }>) => Object.fromEntries(items.map((i) => [i.id, i])) as Record<string, any>;

describe('unfiltered aiServiceConfigs: owner-class projection', () => {
  it('a platform admin: the personal Agent row has hasApiKey and no preview; every other row keeps its preview', async () => {
    const page = await Q.aiServiceConfigs(null, {}, ctx(platform.id, ['ADMIN']));
    expect(page.total).toBe(5);
    const got = byId(page.items);
    expect(got[rows.personalAgent.id]).toMatchObject({ hasApiKey: true, apiKeyPreview: null, name: 'a-personal-agent', ownerType: 'AGENT' });
    for (const key of ['orgAgent', 'orgOwned', 'orgApp', 'userApp'] as const) {
      expect(got[rows[key].id]).toMatchObject({ hasApiKey: true, apiKeyPreview: PREVIEW });
    }
  });

  it('paging keeps the projection per row: the personal Agent row is masked on page one, the others on page two keep their preview', async () => {
    const first = await Q.aiServiceConfigs(null, { limit: 2, offset: 0 }, ctx(platform.id, ['ADMIN']));
    expect(first.items.map((i: { name: string }) => i.name)).toEqual(['a-personal-agent', 'b-org-agent']);
    expect(first.items[0].apiKeyPreview).toBeNull();
    expect(first.items[1].apiKeyPreview).toBe(PREVIEW);
    const second = await Q.aiServiceConfigs(null, { limit: 2, offset: 2 }, ctx(platform.id, ['ADMIN']));
    expect(second.items.map((i: { name: string }) => i.name)).toEqual(['c-org', 'd-org-app']);
    for (const item of second.items) expect(item.apiKeyPreview).toBe(PREVIEW);
  });

  it('a soft-deleted personal Agent keeps its row masked', async () => {
    await db.agent.update({ where: { id: (await db.aiServiceConfig.findUniqueOrThrow({ where: { id: rows.personalAgent.id } })).agentId! }, data: { deletedAt: new Date() } });
    const got = byId((await Q.aiServiceConfigs(null, {}, ctx(platform.id, ['ADMIN']))).items);
    expect(got[rows.personalAgent.id]).toMatchObject({ hasApiKey: true, apiKeyPreview: null });
  });

  it('a platform admin filtering on the personal Agent is refused, so the filtered form shows staff no preview', async () => {
    const agent = await db.agent.findFirstOrThrow({ where: { ownerUserId: owner.id } });
    await expect(Q.aiServiceConfigs(null, { filter: { ownerType: 'AGENT', ownerRef: agent.id } }, ctx(platform.id, ['ADMIN']))).rejects.toThrow('Forbidden');
  });

  it('an ordinary caller is refused and an anonymous one is unauthenticated, as before', async () => {
    await expect(Q.aiServiceConfigs(null, {}, ctx(orgAdmin.id))).rejects.toThrow('Forbidden');
    await expect(Q.aiServiceConfigs(null, {}, ctx(undefined))).rejects.toMatchObject({ extensions: { code: expect.stringMatching(/UNAUTHENTICATED/i) } });
  });

  it('the owner still reads the preview on their own surfaces', async () => {
    const filtered = await Q.aiServiceConfigs(null, { filter: { ownerType: 'AGENT', ownerRef: (await db.agent.findFirstOrThrow({ where: { ownerUserId: owner.id } })).id } }, ctx(owner.id));
    expect(byId(filtered.items)[rows.personalAgent.id].apiKeyPreview).toBe(PREVIEW);
    const point = await Q.aiServiceConfig(null, { ref: rows.personalAgent.id }, ctx(owner.id));
    expect(point.apiKeyPreview).toBe(PREVIEW);
  });

  // The list skips the owner lookup when a filter is present, because a filter always names one owner (`AiServiceConfigFilter`:
  // `ownerType` and `ownerRef`, both required, no other field). A filter that names no owner is refused, so no filter shape
  // returns cross-owner rows to staff.
  it('a filter that names no owner returns no rows to platform staff', async () => {
    for (const filter of [{}, { ownerType: 'AGENT' }, { ownerRef: rows.personalAgent.id }]) {
      await expect(Q.aiServiceConfigs(null, { filter }, ctx(platform.id, ['ADMIN']))).rejects.toThrow();
    }
  });

  it('no list response carries key material', async () => {
    const page = await Q.aiServiceConfigs(null, {}, ctx(platform.id, ['ADMIN']));
    const wire = JSON.stringify(page);
    const stored = await db.aiServiceConfig.findMany({ select: { apiKeyEncrypted: true } });
    for (const { apiKeyEncrypted } of stored) expect(wire).not.toContain(apiKeyEncrypted as string);
    expect(wire).not.toContain('apiKeyEncrypted');
    expect(wire).not.toMatch(/"(apiKey|key|secret|token)"/i);
  });
});
