/**
 * #3464 Q2 (Holger's ruling B): `Agent.appCount` counts usable installs only: installed, licensed and live. The App list
 * keeps the others (Q1). Red on main, which counted every live install.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { activeAppInstallLicenseIdsForAgent } from '../../../lib/appAgent.js';

const A = resolvers.Agent as any;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

type AgentRow = { id: string; organizationId: string | null; ownerUserId: string | null };
let agent: AgentRow;
let other: AgentRow;
let member: string;
let outsider: string;
const appIds: Record<string, string> = {};

beforeEach(async () => {
  await cleanDb(db);
  const tag = generateId().slice(-8);
  const mkOrg = (name: string, data: object = {}) =>
    db.organization.create({ data: { id: generateId(), name, urn: `${name}-${tag}`, ...data } });
  const home = await mkOrg('home');
  const licensed = await mkOrg('licensed');
  const lapsed = await mkOrg('lapsed');
  const nogrant = await mkOrg('nogrant');
  const importerOnly = await mkOrg('importer-only');
  const gone = await mkOrg('gone', { deletedAt: new Date() });
  member = (await db.user.create({ data: { id: generateId(), githubUsername: `m-${tag}` } })).id;
  outsider = (await db.user.create({ data: { id: generateId(), githubUsername: `o-${tag}` } })).id;
  await db.orgMember.create({ data: { id: generateId(), organizationId: home.id, userId: member, role: 'READER' } });
  const mkAgent = (name: string) => db.agent.create({
    data: { id: generateId(), organizationId: home.id, urn: `${home.urn}:${name}`, name, visibility: 'PUBLIC' },
  });
  agent = await mkAgent('counted');
  other = await mkAgent('importer');
  const mkApp = async (key: string, orgId: string, agentId: string, data: object = {}) => {
    const app = await db.app.create({
      data: { id: generateId(), name: key, urn: `${key}-${tag}:app`, organizationId: orgId, ...data },
    });
    await db.appAgent.create({ data: { appId: app.id, agentId } });
    appIds[key] = app.id;
  };
  // cor:dmo:050:07 is silent on an install already there: the owning org's own ROW stays usable with its grant revoked.
  await db.agentOrgGrant.create({ data: { orgId: home.id, agentId: agent.id, activatedAt: new Date(), revokedAt: new Date() } });
  // Usable: a same-org ROW, and a DERIVED install under the App holder's own active grant.
  await mkApp('usableRow', home.id, agent.id);
  await db.agentOrgGrant.create({ data: { orgId: licensed.id, agentId: agent.id, activatedAt: new Date() } });
  await db.agentOrgGrant.create({ data: { orgId: licensed.id, agentId: other.id, activatedAt: new Date() } });
  await mkApp('usableDerived', licensed.id, other.id);
  // Not usable.
  await db.agentOrgGrant.create({ data: { orgId: lapsed.id, agentId: agent.id, activatedAt: new Date(), revokedAt: new Date() } });
  await mkApp('revokedRow', lapsed.id, agent.id);
  await mkApp('unlicensedRow', nogrant.id, agent.id);
  await db.agentOrgGrant.create({ data: { orgId: importerOnly.id, agentId: other.id, activatedAt: new Date() } }); // the importer's, not the Agent's
  await mkApp('unlicensedDerived', importerOnly.id, other.id);
  await mkApp('uninstalled', home.id, agent.id, { uninstalledAt: new Date() });
  await mkApp('deletedOrg', gone.id, agent.id);
  await db.agentImport.create({
    data: {
      parentAgentId: other.id, importedAgentId: agent.id, position: 1,
      agentOrgGrantOrgId: licensed.id, agentOrgGrantAgentId: agent.id,
    },
  });
});

describe('Agent.appCount counts usable installs only (#3464 Q2)', () => {
  it('counts the usable ROW and DERIVED installs and nothing else', async () => {
    expect(await A.appCount(agent, {}, ctx(member))).toBe(2);
    const usable = await activeAppInstallLicenseIdsForAgent(db, agent.id, Object.values(appIds));
    expect(usable).toEqual(new Set([appIds.usableRow, appIds.usableDerived]));
  });

  it('a list read answers each Agent what its single read does', async () => {
    const [c, i] = await (async () => {
      const shared = ctx(member);
      return Promise.all([A.appCount(agent, {}, shared), A.appCount(other, {}, shared)]);
    })();
    expect(c).toBe(2);
    expect(i).toBe(await A.appCount(other, {}, ctx(member)));
  });

  it('is still 0 outside the owning tenant', async () => {
    expect(await A.appCount(agent, {}, ctx(outsider))).toBe(0);
  });

  it('the App side still lists an unlicensed ROW install', async () => {
    const rows = await (resolvers.App as any).appAgents(
      { id: appIds.unlicensedRow, organizationId: null }, {}, { db, userId: null, roles: ['ADMIN'] } as unknown as Context);
    expect(rows.map((r: { agentId: string }) => r.agentId)).toEqual([agent.id]);
  });
});
