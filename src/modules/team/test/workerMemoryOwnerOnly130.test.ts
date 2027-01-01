/**
 * hadron-internal#130: a Worker's working memory is read and written by its holder and its owner only
 * (cor:acl:010:01 R2, R3, R6). An organization ADMIN reaches it by the role no longer; the organization's OWNER, who takes
 * the owner role of an organization App's memory (it has none of its own), does. A user-owned App's owner is pinned in
 * `platform/mcp/access-control.appClassRead.test.ts`.
 *
 * One case per row of the gate's caller table, on both surfaces: the MCP gate (`canReadMemory`, `canWriteToMemory`,
 * `getWorkerMemoryAccess`) and the GraphQL gates (`getAccessibleMemoryIds`, `requireMemoryWriteAccess`, the record
 * gate, `computeEffectiveAccess`). The ADMIN keeps the acts on the memory itself and its record; the platform's own
 * handoff write, made when an ADMIN ends someone else's session, stays.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { addInstallWorker } from '../../platform/test/installWorker.js';
import { serveAgentBootPrompt } from '../../platform/test/servedBootPrompt.js';
import { canReadMemory, canWriteToMemory } from '../../core/mcp/access-control.js';
import {
  canReadMemoryRecord, getAccessibleMemoryIds, requireMemoryManageAccess, requireMemoryWriteAccess,
} from '../../core/api/graphql/schema/resolvers.helpers.js';
import { getWorkerMemoryAccess } from '../../platform/lib/auth/workingMemoryReach.js';
import { computeEffectiveAccess } from '../../platform/lib/auth/effectiveAccess.js';
import type { AuthContext } from '../../auth/middleware/auth.js';

const M = resolvers.Mutation as any;
const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] }) as Context;

let orgId: string;
let appId: string;
let workerId: string;
let memoryId: string;
const who: Record<'owner' | 'admin' | 'holder' | 'appOwnerRole' | 'contributor', string> = {} as never;

async function user(tag: string): Promise<string> {
  const n = Math.floor(Math.random() * 1_000_000_000);
  return (await db.user.create({ data: { id: generateId(), githubId: n, githubUsername: `w130-${tag}-${n}`, roles: ['READER'] } })).id;
}

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'w130-org', urn: `w130-org-${suffix}.com` } })).id;
  for (const tag of ['owner', 'admin', 'holder', 'appOwnerRole', 'contributor'] as const) who[tag] = await user(tag);
  const roles = { owner: 'OWNER', admin: 'ADMIN', holder: 'CONTRIBUTOR', contributor: 'CONTRIBUTOR' } as const;
  for (const [tag, role] of Object.entries(roles)) {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: who[tag as keyof typeof who], role } });
  }
  const mainAgent = (await M.createAgent({}, { orgRef: orgId, name: 'Main', personaRole: 'engineer' }, ctx(who.owner))).id;
  const otherAgent = (await M.createAgent({}, { orgRef: orgId, name: 'Other', personaRole: 'engineer' }, ctx(who.owner))).id;
  for (const a of [mainAgent, otherAgent]) await serveAgentBootPrompt(db, a, 'You are {{worker.name}}.');
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'W130 App', urn: `w130-org-${suffix}.com:team` } })).id;
  await db.appAgent.create({ data: { appId, agentId: mainAgent } });
  await db.appAgent.create({ data: { appId, agentId: otherAgent } });
  for (const a of [mainAgent, otherAgent]) await addInstallWorker(db, appId, a);
  await db.appMember.create({ data: { appId, userId: who.appOwnerRole, role: 'owner' } });
  // A Worker of an Agent that is not the App's main Agent has a working memory of its own.
  workerId = (await M.castWorker({}, { appRef: appId, agentRef: otherAgent, name: 'Ada' }, ctx(who.owner))).id;
  await db.worker.update({ where: { id: workerId }, data: { heldByUserId: who.holder } });
  memoryId = (await db.worker.findUniqueOrThrow({ where: { id: workerId } })).memoryId!;
  expect(memoryId).toBeTruthy();
});

const auth = (userId: string) => ({ workerCredential: null, userId, roles: [] }) as AuthContext;
const gctx = (userId: string) => ({ db, ...auth(userId) }) as Context;
const rowOf = () => db.memory.findUniqueOrThrow({ where: { id: memoryId }, include: { workerOf: true } });

async function answers(userId: string) {
  const row = await rowOf();
  const effective = await computeEffectiveAccess(db, { id: userId, roles: [] }, { kind: 'memory', memory: row });
  return {
    mcpRead: await canReadMemory(db, auth(userId), memoryId),
    mcpWrite: await canWriteToMemory(db, auth(userId), memoryId),
    mcpReach: (await getWorkerMemoryAccess(db, auth(userId))).includes(memoryId),
    gqlRead: (await getAccessibleMemoryIds(gctx(userId), memoryId)).includes(memoryId),
    gqlList: (await getAccessibleMemoryIds(gctx(userId))).includes(memoryId),
    gqlWrite: await requireMemoryWriteAccess(gctx(userId), memoryId).then(() => true, () => false),
    record: await canReadMemoryRecord(gctx(userId), row),
    manage: await requireMemoryManageAccess(gctx(userId), row, 'ADMIN').then(() => true, () => false),
    effective: { read: effective.canRead, write: effective.canWrite, manage: effective.canManage, del: effective.canDelete },
  };
}

const CONTENT = { mcpRead: true, mcpWrite: true, mcpReach: true, gqlRead: true, gqlList: true, gqlWrite: true };
const NO_CONTENT = { mcpRead: false, mcpWrite: false, mcpReach: false, gqlRead: false, gqlList: false, gqlWrite: false };

describe('hadron-internal#130 a Worker\'s working memory is read by its holder and its owner only', () => {
  it('the holder reads and writes it', async () => {
    expect(await answers(who.holder)).toMatchObject(CONTENT);
  });

  it('the organization\'s OWNER, its owner, reads and writes it', async () => {
    expect(await answers(who.owner)).toMatchObject({ ...CONTENT, record: true, manage: true });
  });

  it('an organization ADMIN who does not hold it reads and writes nothing in it, and keeps its record and the acts on the memory itself', async () => {
    const a = await answers(who.admin);
    expect(a).toMatchObject({ ...NO_CONTENT, record: true, manage: true });
    expect(a.effective).toEqual({ read: false, write: false, manage: true, del: true });
  });

  it('the same ADMIN reaches nothing through a run of the App either', async () => {
    const run = { workerCredential: null, userId: who.admin, appId, roles: [], runId: generateId() } as unknown as AuthContext;
    expect(await canReadMemory(db, run, memoryId)).toBe(false);
    expect(await canWriteToMemory(db, run, memoryId)).toBe(false);
  });

  it('an App member with the owner role, and an organization CONTRIBUTOR, who do not hold it reach nothing', async () => {
    for (const userId of [who.appOwnerRole, who.contributor]) {
      expect(await answers(userId)).toMatchObject({ ...NO_CONTENT, record: false });
    }
  });

  it('a retired holder who is also the ADMIN reaches nothing, and an OWNER keeps it', async () => {
    await db.worker.update({ where: { id: workerId }, data: { heldByUserId: who.admin } });
    expect(await answers(who.admin)).toMatchObject(CONTENT);
    await db.worker.update({ where: { id: workerId }, data: { retiredAt: new Date() } });
    expect(await answers(who.admin)).toMatchObject(NO_CONTENT);
    expect(await answers(who.owner)).toMatchObject(CONTENT);
  });

  it('a revoked OWNER membership reaches nothing', async () => {
    await db.orgMember.updateMany({ where: { organizationId: orgId, userId: who.owner }, data: { deletedAt: new Date() } });
    expect(await answers(who.owner)).toMatchObject(NO_CONTENT);
  });

  it('the platform\'s own handoff write stays: an ADMIN ending the holder\'s session still leaves the handoff in the memory', async () => {
    const session = await M.startSession({}, { input: { id: generateId(), tool: 'vitest', workerRef: workerId, appRef: appId } }, ctx(who.holder));
    expect(await answers(who.admin)).toMatchObject(NO_CONTENT);
    // Ending another person's session is a platform ADMIN's act; this one is also the organization's ADMIN.
    await M.endSession({}, { id: session.id, handoff: 'the work in flight' }, { ...ctx(who.admin), roles: ['ADMIN'] });
    const handoffs = await db.node.findMany({ where: { memoryId, loc: { startsWith: 'handoffs:' }, deletedAt: null } });
    expect(handoffs.length).toBe(1);
    // and the ADMIN still reads nothing of it.
    expect(await answers(who.admin)).toMatchObject(NO_CONTENT);
  });
  it('no act an ADMIN keeps on the memory opens its contents to them: clone, merge, update and a visibility change leave them without it', async () => {
    const node = await db.node.create({ data: { id: generateId(), memoryId, loc: 'notes', name: 'notes', nodeType: 'info', content: 'private working note' } });
    const other = await db.memory.create({ data: {
      id: generateId(), organizationId: orgId, urn: `w130-other-${generateId().toLowerCase()}`, name: 'other', class: 'knowledge', visibility: 'ORGANIZATION',
    } });
    const admin = ctx(who.admin);
    const memories = async () => (await db.memory.findMany({ select: { id: true } })).length;
    const before = await memories();
    const urn = (await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).urn;
    // An ADMIN who owns ANOTHER organization too: the routes that would carry the memory, or its contents, to one they own.
    const away = await db.organization.create({ data: { id: generateId(), name: 'w130-owned', urn: `w130-owned-${generateId().toLowerCase()}.com` } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: away.id, userId: who.admin, role: 'OWNER' } });
    const refused = async (label: string, attempt: Promise<unknown>, code: string) => {
      const error = await attempt.then(() => null, (e: any) => e);
      expect(error, `${label}: refused`).not.toBeNull();
      expect(error?.extensions?.code, `${label}: the refusal`).toBe(code);
    };
    await refused('clone', M.cloneMemory({}, { ref: memoryId, targetUrn: `w130-clone-${generateId().toLowerCase()}` }, admin), 'UNSUPPORTED_MEMORY_CLASS');
    await refused('merge as source', M.mergeMemories({}, { input: { source: memoryId, target: other.id } }, admin), 'UNSUPPORTED_MEMORY_CLASS');
    await refused('merge as target', M.mergeMemories({}, { input: { source: other.id, target: memoryId } }, admin), 'UNSUPPORTED_MEMORY_CLASS');
    await refused('visibility', M.updateMemory({}, { ref: memoryId, visibility: 'PUBLIC' }, admin), 'BAD_USER_INPUT');
    await refused('move by update', M.updateMemory({}, { ref: memoryId, orgRef: away.id }, admin), 'USE_TRANSFER_MEMORY_OWNERSHIP');
    await refused('transfer', M.transferMemoryOwnership({}, { memoryRef: memoryId, orgRef: away.id, targetClass: 'knowledge' }, admin), 'UNSUPPORTED_MEMORY_CLASS');
    // The act the ADMIN keeps lands, and opens nothing.
    await M.updateMemory({}, { ref: memoryId, description: 'changed by an admin' }, admin);
    const after = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
    expect(after.description).toBe('changed by an admin');
    expect([after.organizationId, after.visibility, after.ownerUserId]).toEqual([orgId, null, null]);
    expect(await memories()).toBe(before);
    expect(await db.node.count({ where: { memoryId: { not: memoryId }, content: 'private working note' } })).toBe(0);
    expect((await db.node.findUniqueOrThrow({ where: { id: node.id } })).memoryId).toBe(memoryId);
    expect(await answers(who.admin)).toMatchObject(NO_CONTENT);
    expect((await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).urn).toBe(urn);
  });
  it('the record admission is the App\'s own organization only, and a live App only', async () => {
    const otherOrg = await db.organization.create({ data: { id: generateId(), name: 'w130-away', urn: `w130-away-${generateId().toLowerCase()}.com` } });
    const away = await user('away');
    await db.orgMember.create({ data: { id: generateId(), organizationId: otherOrg.id, userId: away, role: 'ADMIN' } });
    expect(await answers(away)).toMatchObject({ ...NO_CONTENT, record: false, manage: false });
    expect((await answers(who.admin)).record).toBe(true);
    await db.app.update({ where: { id: appId }, data: { uninstalledAt: new Date() } });
    try {
      expect((await answers(who.admin)).record).toBe(false);
    } finally {
      await db.app.update({ where: { id: appId }, data: { uninstalledAt: null } });
    }
  });
});
