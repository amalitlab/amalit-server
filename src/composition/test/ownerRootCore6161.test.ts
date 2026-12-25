/**
 * #6161: core's handlers alone rename and alias owner-rooted memories, and platform's alone are refused. The slot
 * `beforeMemoryRemoved` stays filled by the composition: it is required, and is not part of these hooks.
 */
import { beforeEach, afterAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { approvedMergeProof } from '../../modules/auth/test/mergeConsent.js';
import { orgMutations } from '../../modules/auth/api/graphql/schema/resolvers.mutation.org.js';
import { mergeUsers } from '../../modules/auth/controller/operations/mergeUsers.js';
import { clearOwnerRootHandlers, OwnerRootHookUnregisteredError, registerOwnerRootRenamedHandler, registerUsersMergedHandler, runUsersMerged } from '../../modules/auth/lib/hooks/ownerRoot.js';
import { renameUserMemories } from '../../modules/core/lib/ownerRootRename.js';
import { coreOwnerRootRenamed, coreUsersMerged } from '../../modules/core/lib/ownerRootHandlers.js';
import { registerOwnerRootHooks } from '../hooks.js';

const M = orgMutations as unknown as Record<string, (p: unknown, a: never, c: never) => Promise<unknown>>;
const ctx = (userId: string) => ({ db, userId, roles: ['READER'] }) as never;
const coreOnly = () => {
  registerOwnerRootRenamedHandler('core', coreOwnerRootRenamed);
  registerUsersMergedHandler('core', coreUsersMerged);
};
async function userMemory(handle: string) {
  const user = await db.user.create({ data: { handle, email: `${handle}@core6161.test` } });
  const memory = await db.memory.create({ data: { urn: `${handle}:notes`, name: 'notes', class: 'knowledge', ownerUserId: user.id } });
  return { user, memory };
}
async function assertAlias(oldUrn: string, id: string, newUrn: string) {
  expect(await db.urnAlias.findFirst({ where: { urn: oldUrn, entityType: 'MEMORY', entityId: id }, select: { replacedByUrn: true } })).toEqual({ replacedByUrn: newUrn });
}
beforeEach(async () => { await cleanDb(db); clearOwnerRootHandlers(); });
afterAll(() => { clearOwnerRootHandlers(); registerOwnerRootHooks(); });

describe('#6161 core-only owner-root hooks', () => {
  it('moves and aliases a handle-rooted memory', async () => {
    coreOnly(); const { user, memory } = await userMemory('before6161');
    await M.updateMyProfile({}, { handle: 'after6161' } as never, ctx(user.id));
    expect((await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).urn).toBe('after6161:notes');
    await assertAlias('before6161:notes', memory.id, 'after6161:notes');
  });
  it('moves and aliases an organization memory and the organization itself', async () => {
    coreOnly(); const user = await db.user.create({ data: { handle: 'admin6161' } });
    const org = await db.organization.create({ data: { name: 'before', urn: 'before6161.test' } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'OWNER' } });
    const memory = await db.memory.create({ data: { urn: 'before6161.test:notes', name: 'notes', class: 'knowledge', organizationId: org.id } });
    await M.updateOrganization({}, { ref: org.id, urn: 'after6161.test' } as never, ctx(user.id));
    expect((await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).urn).toBe('after6161.test:notes');
    await assertAlias('before6161.test:notes', memory.id, 'after6161.test:notes');
    expect(await db.urnAlias.count({ where: { entityType: 'ORGANIZATION', entityId: org.id, urn: 'before6161.test' } })).toBe(1);
  });
  it('merges and aliases memories while minting past a forwarded target address', async () => {
    coreOnly(); const { user: source, memory } = await userMemory('source6161');
    const target = await db.user.create({ data: { handle: 'target6161' } });
    const held = await db.memory.create({ data: { urn: 'target6161:other', name: 'other', class: 'knowledge', ownerUserId: target.id } });
    await db.urnAlias.create({ data: { urn: 'target6161:notes', entityType: 'MEMORY', entityId: held.id, reason: 'RENAME' } });
    const actor = await db.user.create({ data: { roles: ['ADMIN'] } });
    const consentProof = await approvedMergeProof(db, source.id, target.id, actor.id);
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id, actorUserId: actor.id, consentProof });
    const moved = await db.memory.findUniqueOrThrow({ where: { id: memory.id } });
    expect(moved.ownerUserId).toBe(target.id); expect(moved.urn).not.toBe('target6161:notes');
    await assertAlias('source6161:notes', memory.id, moved.urn);
  });
  it('reclaims an unprotected target tombstone with only the core handlers', async () => {
    coreOnly(); const { user, memory } = await userMemory('before6161');
    const dead = await db.memory.create({ data: { urn: 'after6161:occupied', name: 'dead', class: 'knowledge', ownerUserId: user.id, deletedAt: new Date() } });
    await M.updateMyProfile({}, { handle: 'after6161' } as never, ctx(user.id));
    expect(await db.memory.findUnique({ where: { id: dead.id } })).toBeNull();
    expect((await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).urn).toBe('after6161:notes');
    await assertAlias('before6161:notes', memory.id, 'after6161:notes');
  });
  it('locks the reclaimed tombstone before the checked deletion', async () => {
    const { user } = await userMemory('before6161');
    const dead = await db.memory.create({ data: { urn: 'after6161:occupied', name: 'dead', class: 'knowledge', ownerUserId: user.id, deletedAt: new Date() } });
    let fired = false; let refusal: unknown;
    await db.$transaction(async tx => {
      const probing = new Proxy(tx, { get(target, property) {
        if (property !== '$executeRaw') return Reflect.get(target, property);
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (!fired && strings.join('?').includes('DELETE FROM memories')) {
            fired = true;
            refusal = await db.$queryRaw`SELECT id FROM memories WHERE id = ${dead.id} FOR UPDATE NOWAIT`
              .then(() => null, (error: Error) => error.message);
          }
          return target.$executeRaw(strings, ...values);
        };
      } });
      await renameUserMemories(probing, user.id, 'before6161', 'after6161');
    });
    expect(fired).toBe(true); expect(String(refusal)).toContain('55P03');
  });
  it('refuses reclaim of a target tombstone holding a question log', async () => {
    coreOnly(); const { user, memory } = await userMemory('before6161');
    const dead = await db.memory.create({ data: { urn: 'after6161:occupied', name: 'dead', class: 'knowledge', ownerUserId: user.id, deletedAt: new Date() } });
    await db.node.create({ data: { memoryId: dead.id, loc: 'questions', name: 'questions', role: 'question.log' } });
    await expect(M.updateMyProfile({}, { handle: 'after6161' } as never, ctx(user.id)))
      .rejects.toMatchObject({ extensions: { code: 'QUESTION_CONTAINED' } });
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).handle).toBe('before6161');
    expect((await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).urn).toBe('before6161:notes');
    expect(await db.memory.findUnique({ where: { id: dead.id } })).not.toBeNull();
  });
  it('refuses the merge hook when only platform is registered', async () => {
    registerUsersMergedHandler('platform', async () => { throw new Error('must not run'); });
    await expect(db.$transaction(tx => runUsersMerged(tx, { sourceUserId: 's', targetUserId: 't', sourceHandle: 's', targetHandle: 't' })))
      .rejects.toBeInstanceOf(OwnerRootHookUnregisteredError);
  });
  it('refuses platform-only registration without writing the handle', async () => {
    registerOwnerRootRenamedHandler('platform', async () => {});
    const { user } = await userMemory('before6161');
    await expect(M.updateMyProfile({}, { handle: 'after6161' } as never, ctx(user.id))).rejects.toBeInstanceOf(OwnerRootHookUnregisteredError);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).handle).toBe('before6161');
  });
});
