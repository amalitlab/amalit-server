/**
 * hadron-internal#141: the creator arm of a per-user chat holding has an App dimension (cor:cht:010:02, cor:acl:010:01, cor:api:000).
 *
 * The creator reads a `knowledge` holding that has NO App (the no-App chat home). A knowledge or group row that carries the holding
 * marker AND an App is reached only through its App: no shipped path creates one, and the MCP gate, the list filter and the write
 * gate already refuse the creator. The node-access set (`getAccessibleMemoryIds`) and the record gate (`canReadMemoryRecord`,
 * through `userHoldingCreatorMayRead`) must answer the same, so the two doors never grant different access (cor:api:000).
 *
 * Rows: A the creator is outside the App; B the creator is an App member; C the same as A with the App active on the request;
 * D no App (stays readable); G a group-class row with an App. Both gates are asked per row, with MCP beside them, and the
 * `chatHistory` transcript gate for an App-bound row, and each caller of the shared predicate (clone, transfer, public link).
 * Spec revisions used (all NOT_APPROVED, read on 2026-12-26): cor:acl:010:01 (hrn:node:hadronmemory.com:specs:cor:acl:010:01),
 * cor:cht:010:02 (hrn:node:hadronmemory.com:specs:cor:cht:010:02) and cor:api:000 (hrn:node:hadronmemory.com:specs:cor:api:000).
 *
 * The manage gate (`requireMemoryManageAccess`) is deliberately not narrowed here: it refuses every non-creator of a holding and
 * then applies its own role rules to the creator, so a creator who also holds an org role keeps what the role gives. That answer is
 * pinned below as it stands, so a later change to it is a decision, not a drift.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { canReadMemoryRecord, getAccessibleMemoryIds, requireMemoryWriteAccess } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { canReadMemory } from '../../../../core/mcp/access-control.js';
import { canManageAssetPublicLink } from '../../../../core/lib/asset/publicLink.js';
import { requireMemoryManageAccess } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { userHoldingCreatorMayRead } from '../../../../core/lib/auth/userHolding.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
let orgId: string, appId: string, agentId: string;
const u: Record<string, string> = {};
const rows: Record<string, string> = {};
const gql = (who: string, extra: Partial<Context> = {}): Context => ({ db, userId: u[who], roles: ['READER'], ...extra }) as Context;
const mcpAuth = (who: string, extra: Record<string, unknown> = {}) => ({ userId: u[who], roles: [], clientId: `user:${u[who]}`, ...extra });

type Shape = { class: 'knowledge' | 'group'; appId: string | null; createdBy: string };
async function holding(key: string, shape: Shape): Promise<void> {
  rows[key] = (await db.memory.create({ data: {
    id: generateId(), name: `Holding ${key}`, urn: `holding141.test:${key.toLowerCase()}`, organizationId: orgId, class: shape.class, visibility: shape.class === 'group' ? 'GROUP' : 'ORGANIZATION',
    appId: shape.appId, userMemoryOfAgentId: agentId, createdBy: shape.createdBy,
  } })).id;
  await db.node.create({ data: { id: generateId(), memoryId: rows[key], loc: 'docs:entry', name: `needle141 ${key}`, content: `content ${key}` } });
}

beforeEach(async () => {
  await cleanDb(db);
  for (const h of ['outsider', 'member', 'orgmember', 'other', 'orgadmin']) u[h] = (await db.user.create({ data: { handle: `h141${h}`, roles: ['READER'] } })).id;
  orgId = (await db.organization.create({ data: { name: 'Holding141 org', urn: 'holding141.test' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: u.orgmember, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: u.orgadmin, role: 'ADMIN' } });
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'Agent 141', urn: 'holding141.test:agent', visibility: 'ORGANIZATION', createdBy: u.orgmember } })).id;
  appId = (await db.app.create({ data: { name: 'App 141', urn: 'holding141.test:app', organizationId: orgId, appAgents: { create: { agentId } } } })).id;
  await db.appMember.create({ data: { appId, userId: u.member, role: 'member' } });
  await holding('A', { class: 'knowledge', appId, createdBy: u.outsider });
  await holding('B', { class: 'knowledge', appId, createdBy: u.member });
  await holding('D', { class: 'knowledge', appId: null, createdBy: u.outsider });
  await holding('E', { class: 'knowledge', appId, createdBy: u.orgadmin });
  await holding('G', { class: 'group', appId, createdBy: u.outsider });
});

const record = async (ctx: Context, key: string) => {
  const row = await db.memory.findUniqueOrThrow({ where: { id: rows[key] } });
  return canReadMemoryRecord(ctx, row as never);
};

describe('the creator arm of a holding, per row and gate (App dimension)', () => {
  it('A: a creator outside the App reads neither the nodes nor the record, and MCP agrees', async () => {
    expect(await getAccessibleMemoryIds(gql('outsider'), rows.A)).toEqual([]);
    expect(await record(gql('outsider'), 'A')).toBe(false);
    expect(await canReadMemory(db, mcpAuth('outsider') as never, rows.A)).toBe(false);
  });

  it('B: a creator who is also an App member reads neither (the row is reached through its App, not by creator)', async () => {
    expect(await getAccessibleMemoryIds(gql('member'), rows.B)).toEqual([]);
    expect(await record(gql('member'), 'B')).toBe(false);
    expect(await canReadMemory(db, mcpAuth('member') as never, rows.B)).toBe(false);
  });

  it('C: with the App active on the request the creator still reads neither gate', async () => {
    const withApp = gql('outsider', { appId });
    expect(await getAccessibleMemoryIds(withApp, rows.A)).toEqual([]);
    expect(await record(withApp, 'A')).toBe(false);
    expect(await canReadMemory(db, mcpAuth('outsider', { appId }) as never, rows.A)).toBe(false);
  });

  it('G: an App-bound group-class row carrying the marker is read by neither gate', async () => {
    expect(await getAccessibleMemoryIds(gql('outsider'), rows.G)).toEqual([]);
    expect(await record(gql('outsider'), 'G')).toBe(false);
    expect(await canReadMemory(db, mcpAuth('outsider') as never, rows.G)).toBe(false);
  });

  it('D: a holding with no App stays readable by its creator on both gates and on MCP, and by nobody else', async () => {
    expect(await getAccessibleMemoryIds(gql('outsider'), rows.D)).toEqual([rows.D]);
    expect(await record(gql('outsider'), 'D')).toBe(true);
    expect(await canReadMemory(db, mcpAuth('outsider') as never, rows.D)).toBe(true);
    for (const who of ['member', 'orgmember', 'other']) {
      expect(await getAccessibleMemoryIds(gql(who), rows.D), who).toEqual([]);
      expect(await record(gql(who), 'D'), who).toBe(false);
    }
  });

  it('the write gate refuses the creator of an App-bound holding and admits the creator of the no-App one', async () => {
    await expect(requireMemoryWriteAccess(gql('outsider'), rows.A)).rejects.toThrow();
    await expect(requireMemoryWriteAccess(gql('outsider'), rows.G)).rejects.toThrow();
    await expect(requireMemoryWriteAccess(gql('outsider'), rows.D)).resolves.toBeUndefined();
  });

  const history = async (key: string) => {
    const loc = `chats:holding141-${key}-${generateId().slice(0, 8)}`;
    await db.node.create({ data: { id: generateId(), memoryId: rows[key], loc, name: 'chat', nodeType: 'chat', content: '{}', createdBy: u.outsider } });
    return Q.chatHistory({}, { chatId: loc }, gql('outsider')).then(() => 'read', (e: any) => `${e?.extensions?.code}`);
  };

  it('chatHistory (the node gate) refuses the creator of an App-bound holding that holds a chat', async () => {
    expect(await history('A')).toBe('FORBIDDEN');
    expect(await history('G')).toBe('FORBIDDEN');
  });

  it('chatHistory still answers the creator of the no-App holding', async () => {
    expect(await history('D')).toBe('read');
  });
});

describe('each caller of the shared predicate refuses the creator of an App-bound holding', () => {
  const full = (key: string) => db.memory.findUniqueOrThrow({ where: { id: rows[key] } });

  it('the public-link switch is closed for the creator, org admin or not, and for an App-bound group row', async () => {
    for (const [who, key] of [['outsider', 'A'], ['orgadmin', 'E'], ['outsider', 'G']] as const) {
      expect(await canManageAssetPublicLink(gql(who), (await full(key)) as never), `${who}/${key}`).toBe(false);
    }
  });

  it('clone refuses the creator of an App-bound holding', async () => {
    for (const [who, key] of [['outsider', 'A'], ['orgadmin', 'E'], ['outsider', 'G']] as const) {
      const refused = await M.cloneMemory({}, { ref: rows[key], targetUrn: `holding141.test:clone-${key}` }, gql(who)).then(() => null, (e: any) => e?.extensions?.code ?? 'error');
      expect(refused, `${who}/${key}`).not.toBeNull();
    }
  });

  it('transfer refuses the creator of an App-bound holding', async () => {
    for (const [who, key] of [['outsider', 'A'], ['orgadmin', 'E'], ['outsider', 'G']] as const) {
      const refused = await M.transferMemoryOwnership({}, { memoryRef: rows[key], orgRef: orgId, dryRun: true }, gql(who)).then(() => null, (e: any) => e?.extensions?.code ?? 'error');
      expect(refused, `${who}/${key}`).not.toBeNull();
    }
  });

  it('E: an org ADMIN who created an App-bound holding reads neither gate, and MCP agrees', async () => {
    expect(await getAccessibleMemoryIds(gql('orgadmin'), rows.E)).toEqual([]);
    expect(await record(gql('orgadmin'), 'E')).toBe(false);
    expect(await canReadMemory(db, mcpAuth('orgadmin') as never, rows.E)).toBe(false);
  });

  it('the manage gate is not narrowed: an org ADMIN creator keeps the management an org role gives (pinned as it stands)', async () => {
    const row = await full('E');
    await expect(requireMemoryManageAccess(gql('orgadmin'), row as never, 'ADMIN')).resolves.toBeUndefined();
    // Anybody who is not the creator is refused by the holding rule first, whatever their role.
    await expect(requireMemoryManageAccess(gql('orgmember'), row as never, 'ADMIN')).rejects.toThrow();
  });
});

describe('the shared predicate (callers: clone, transfer, public link, questions, the write gate)', () => {
  const base = { userId: 'creator-1', impersonation: undefined, clientId: null };
  it('admits a knowledge holding with no App and refuses every other shape, an undefined App included', () => {
    const row = { createdBy: 'creator-1', class: 'knowledge', appId: null as string | null };
    expect(userHoldingCreatorMayRead(base, row)).toBe(true);
    expect(userHoldingCreatorMayRead(base, { ...row, appId: 'app-1' })).toBe(false);
    expect(userHoldingCreatorMayRead(base, { ...row, class: 'group' })).toBe(false);
    expect(userHoldingCreatorMayRead(base, { ...row, appId: undefined as never })).toBe(false);
    expect(userHoldingCreatorMayRead({ ...base, userId: 'someone-else' }, row)).toBe(false);
  });
});
