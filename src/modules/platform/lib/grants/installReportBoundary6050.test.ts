/**
 * #6050 (hrn:node:hadronmemory.com:specs:cor:acl:140:05, :01): `installAgentIntoApp` reports the grants it wrote only to a caller who
 * manages the App (the shared grant-manager gate, as the #5525 successors do). A caller who does not gets all three buckets empty and no
 * count, while the install and its pending grants still commit. Each pin is red on main for the reason the issue gives: the contributor
 * receives the written entry (and the grant id) in the report.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { buildSchema } from 'graphql';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentOrgGrant } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';
import { upsertPlatformActions } from './actions.js';


const M = resolvers.Mutation as any;
const ctxOf = (userId: string): Context => ({ db, userId, roles: ['READER'], clientId: `user:${userId}` }) as Context;
const EMPTY = { written: [], alreadyPending: [], skipped: [] };

let orgId: string; let orgUrn: string; let appId: string; let admin: string; let contributor: string; let agentId: string; let sysMem: string;
const mkUser = async (tag: string) => (await db.user.create({ data: { id: generateId(), handle: `${tag}-${generateId().slice(-8)}`, roles: ['READER'] } })).id;
const node = async (loc: string, extra: Record<string, unknown> = {}) =>
  (await db.node.create({ data: { id: generateId(), memoryId: sysMem, loc, name: loc, content: 'x', ...extra } })).id;
const pendingGrants = () => db.grant.findMany({ where: { appId, agentId }, select: { id: true } });
const install = (userId: string) => M.installAgentIntoApp(null, { appRef: appId, agentRef: agentId }, ctxOf(userId));

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  const sfx = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: 'o6050', urn: `o6050-${sfx}.example` } });
  orgId = org.id; orgUrn = org.urn;
  admin = await mkUser('adm'); contributor = await mkUser('con');
  await db.orgMember.create({ data: { organizationId: orgId, userId: admin, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: contributor, role: 'CONTRIBUTOR' } });
  appId = (await db.app.create({ data: { id: generateId(), name: 'A', urn: `${orgUrn}:a`, organizationId: orgId } })).id;
  const mem = await db.memory.create({ data: { id: generateId(), class: 'system', organizationId: orgId, name: 'ag', urn: `${orgUrn}:ag-system` } });
  sysMem = mem.id;
  const a = await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'ag', urn: `${orgUrn}:ag`, visibility: 'ORGANIZATION', systemMemoryId: sysMem } });
  agentId = a.id;
  await createDbAgentOrgGrant(db, orgId, agentId);
  const entry = await node('processes:daily');
  await node('grant-requests:daily', { objectType: 'grant-request', content: 'Needs to schedule', properties: { action: 'schedule.create', values: { entryNode: entry } } });
  await node('grant-requests:free', { objectType: 'grant-request', content: 'free text', properties: { values: {} } });
});

describe('#6050 installAgentIntoApp: the report goes only to a caller who manages the App', () => {
  it('a CONTRIBUTOR who does not manage the App gets three empty buckets, and the pending grant still commits', async () => {
    const res = await install(contributor);
    expect(res.grantRequests).toEqual(EMPTY);
    expect(Object.keys(res.grantRequests).sort()).toEqual(['alreadyPending', 'skipped', 'written']);
    const [grant] = await pendingGrants();
    expect(JSON.stringify(res)).not.toContain(grant!.id); // no field of the whole payload carries the grant id
    expect(await pendingGrants()).toHaveLength(1);
  });

  it('a manager (org ADMIN) gets the full report: written and skipped', async () => {
    const res = await install(admin);
    const grants = await pendingGrants();
    expect(grants).toHaveLength(1);
    expect(res.grantRequests.written.map((w: any) => w.grantId)).toEqual([grants[0]!.id]);
    expect(res.grantRequests.skipped).toHaveLength(1);
  });

  it('an owner-role App member (manages under cor:dmo:050:12) gets the full report', async () => {
    await db.appMember.create({ data: { appId, userId: contributor, role: 'owner' } });
    const res = await install(contributor);
    expect(res.grantRequests.written).toHaveLength(1);
    expect(res.grantRequests.skipped).toHaveLength(1);
  });

  it('an already-pending request is hidden from a non-manager too (no entry, no count)', async () => {
    await install(admin);
    await db.appAgent.deleteMany({ where: { appId, agentId } });
    // Reinstall by a non-manager: the pending twin is "already pending"; the report may not name it.
    const res = await install(contributor);
    expect(res.grantRequests).toEqual(EMPTY);
  });

  it('positive control: the same reinstall by a manager names the already-pending request', async () => {
    await install(admin);
    await db.appAgent.deleteMany({ where: { appId, agentId } });
    const res = await install(admin);
    expect(res.grantRequests.alreadyPending).toHaveLength(1);
  });

  it('an org ADMIN who is not acting as a person (a run principal) gets the empty report; the install still writes', async () => {
    const res = await M.installAgentIntoApp(null, { appRef: appId, agentRef: agentId }, { ...ctxOf(admin), clientId: `run:${generateId()}` });
    expect(res.grantRequests).toEqual(EMPTY);
    expect(await pendingGrants()).toHaveLength(1);
  });

  it('a manager demoted while the install waits: the boundary is judged on the locked row, and the install still writes', async () => {
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: contributor } }, data: { role: 'ADMIN' } });
    await db.appMember.create({ data: { appId, userId: contributor, role: 'owner' } });
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let started!: () => void;
    const began = new Promise<void>((r) => { started = r; });
    const demote = db.$transaction(async (tx) => {
      await tx.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: contributor } }, data: { role: 'CONTRIBUTOR' } });
      await tx.appMember.delete({ where: { appId_userId: { appId, userId: contributor } } });
      started();
      await held;
    });
    await began;
    const pending = install(contributor);
    let res: Awaited<typeof pending>;
    try {
      await new Promise((r) => setTimeout(r, 400));
    } finally {
      release();
      await demote;
    }
    res = await pending;
    expect(res.grantRequests).toEqual(EMPTY);
    expect(await pendingGrants()).toHaveLength(1);
  });

  it('the SDL says the report covers only Apps the caller manages, and the field stays non-null', () => {
    const type: any = buildSchema(typeDefs).getType('InstallAgentIntoAppPayload');
    const field = type.getFields().grantRequests;
    expect(String(field.type)).toBe('InstallGrantRequestsReport!');
    expect(field.description).toMatch(/only\s+an\s+App\s+the\s+caller\s+manages/i);
    expect(field.description).toMatch(/person\s+acting\s+as\s+themselves/i);
    expect(field.description).toMatch(/does\s+not\s+mean\s+nothing\s+was\s+written/i);
  });
});
