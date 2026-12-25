/**
 * #6293 — the fixture and the two documents behind the statement budget and the answer comparison of
 * `organizationReads6293.test.ts`. Every id and date is fixed, so the answers of two runs can be compared byte for byte.
 */
import type { PrismaClient } from '../../generated/prisma/index.js';
import type { Context } from '../api/graphql/schema/resolvers.js';

const AT = new Date('2026-01-01T00:00:00.000Z');
const later = (minutes: number) => new Date(AT.getTime() + minutes * 60_000);
const two = (n: number) => String(n).padStart(2, '0');

export const USERS = {
  admin: 'u6293-admin',
  owner: 'u6293-owner',
  reader: 'u6293-reader',
  revoked: 'u6293-revoked',
  outsider: 'u6293-outsider',
  appMember: 'u6293-appmember',
} as const;

export const orgId = (i: number) => `o6293-${two(i)}`;
/** 32 hex digits: `agent(ref:)` reads a bare id of this shape. */
export const agentId = (i: number, j: number) => `a629300000007000800000000000${two(i)}0${j}`;
export const appId = (i: number, j: number) => `p6293-${two(i)}-${j}`;

/**
 * `orgs` organizations, each with three memories, four agents (organization, public, personal, deleted) and three Apps
 * (one deleted). The owner belongs to every organization, the reader to the even ones, the revoked user holds only
 * revoked memberships, and each organization's first agent imports two agents of the next one: one licensed, one whose
 * grant is revoked.
 */
export async function seedOrganizations(db: PrismaClient, orgs: number): Promise<void> {
  const stamp = { createdAt: AT, updatedAt: AT };
  for (const [name, id] of Object.entries(USERS)) {
    await db.user.create({ data: { id, handle: `h6293-${name.toLowerCase()}`, roles: name === 'admin' ? ['ADMIN'] : [], ...stamp } });
  }
  for (let i = 0; i < orgs; i++) {
    const organizationId = orgId(i);
    const root = `org6293-${two(i)}.example`;
    await db.organization.create({ data: { id: organizationId, name: `Org ${two(i)}`, urn: root, ...stamp } });
    const members = [
      { userId: USERS.owner, role: 'OWNER' as const, deletedAt: null },
      ...(i % 2 === 0 ? [{ userId: USERS.reader, role: 'READER' as const, deletedAt: null }] : []),
      { userId: USERS.revoked, role: 'ADMIN' as const, deletedAt: AT },
    ];
    for (const [k, member] of members.entries()) {
      await db.orgMember.create({ data: { id: `m6293-${two(i)}-${k}`, organizationId, createdAt: AT, ...member } });
    }
    const memory = (k: number, extra: Record<string, unknown>) =>
      db.memory.create({
        data: { id: `y6293-${two(i)}-${k}`, organizationId, name: `memory ${k}`, urn: `${root}:m${k}`, class: 'knowledge', ...stamp, ...extra },
      });
    await memory(0, { visibility: 'ORGANIZATION' });
    await memory(1, { visibility: 'PUBLIC' });
    await memory(2, { class: 'private', userId: USERS.owner, createdBy: USERS.owner });
    const visibility = ['ORGANIZATION', 'PUBLIC', 'PERSONAL', 'ORGANIZATION'] as const;
    for (let j = 0; j < 4; j++) {
      const id = agentId(i, j);
      await db.agent.create({
        data: {
          id, organizationId, name: `agent ${j}`, urn: `${root}:a${j}`, visibility: visibility[j],
          createdBy: USERS.owner, deletedAt: j === 3 ? AT : null, ...stamp,
        },
      });
      for (const k of [0, 2]) {
        await db.agentMemoryItem.create({ data: { id: `i6293-${two(i)}-${j}-${k}`, agentId: id, memoryId: `y6293-${two(i)}-${k}`, role: 'read', createdAt: later(k) } });
      }
    }
    await db.aiServiceConfig.create({
      data: { id: `c6293-${two(i)}`, agentId: agentId(i, 0), name: 'default', provider: 'anthropic', model: `model-${i}`, ...stamp },
    });
    for (let j = 0; j < 3; j++) {
      const id = appId(i, j);
      await db.app.create({
        data: { id, organizationId, name: `app ${j}`, urn: `${root}:app${j}`, deletedAt: j === 2 ? AT : null, ...stamp },
      });
      await db.appAgent.create({ data: { appId: id, agentId: agentId(i, j), createdAt: later(j) } });
      if (j === 1) await db.appAgent.create({ data: { appId: id, agentId: agentId(i, 3), createdAt: later(5) } });
      await db.appMember.create({ data: { appId: id, userId: USERS.owner, role: 'owner', createdAt: AT } });
      if (i === 0 && j === 0) await db.appMember.create({ data: { appId: id, userId: USERS.appMember, role: 'member', createdAt: later(1) } });
    }
  }
  for (let i = 0; i < orgs; i++) {
    const from = (i + 1) % orgs;
    for (const [n, j] of [0, 2].entries()) {
      const dependency = agentId(from, j);
      await db.agentOrgGrant.create({ data: { orgId: orgId(i), agentId: dependency, createdAt: AT, activatedAt: AT, revokedAt: n === 1 ? AT : null } });
      await db.agentImport.create({
        data: {
          parentAgentId: agentId(i, 0), importedAgentId: dependency, position: 100 * (2 - n), createdAt: later(10 + n),
          agentOrgGrantOrgId: orgId(i), agentOrgGrantAgentId: dependency,
        },
      });
    }
  }
}

export type Caller = Omit<Context, 'db'>;

export const CALLERS: Record<string, Caller> = {
  admin: { workerCredential: null, userId: USERS.admin, roles: ['ADMIN'] },
  owner: { workerCredential: null, userId: USERS.owner, roles: [] },
  reader: { workerCredential: null, userId: USERS.reader, roles: [] },
  revoked: { workerCredential: null, userId: USERS.revoked, roles: [] },
  outsider: { workerCredential: null, userId: USERS.outsider, roles: [] },
  appMember: { workerCredential: null, userId: USERS.appMember, roles: [] },
  appKey: { appId: appId(0, 0), organizationId: orgId(0), roles: [] } as unknown as Caller,
  impersonatedReader: { userId: USERS.reader, roles: [], impersonation: { orgId: orgId(0), adminUserId: USERS.admin, id: 'imp6293' } } as unknown as Caller,
  anonymous: { roles: [] } as unknown as Caller,
};

const AGENT_FIELDS = `
  id organizationId urn name description visibility hasAiApiKey aiProvider aiModel
  memoryItems { id role memory { id urn name organizationId visibility } }
  installationPolicy { maxMembers memberRoles }
  imports { parentAgentId importedAgentId position required createdAt importedAgent { id urn name personaRole } parentAgent { id urn } }
  appCount createdAt
`;

export const ORGANIZATIONS_DOCUMENT = `query Organizations($limit: Int, $offset: Int) {
  organizations(limit: $limit, offset: $offset) {
    total
    items {
      id name urn createdAt
      members { id role user { id handle } }
      memories { id urn name class visibility agent { id } organization { id name } }
      agents { ${AGENT_FIELDS} }
      apps {
        id name urn organizationId agentTools expiresAt createUserPermission agentId availableMemberRoles
        agent { id urn name memoryItems { id role memory { id urn } } installationPolicy { maxMembers } }
        agents { id urn name personaRole }
        appAgents { installMethod createdAt agent { id } importer { id } }
        organization { id name }
        memberCount trainingMode createdAt updatedAt
      }
    }
  }
}`;

export const AGENT_DOCUMENT = `query Agent($ref: ID!) {
  agent(ref: $ref) { ${AGENT_FIELDS} }
}`;
