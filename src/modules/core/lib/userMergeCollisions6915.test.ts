/**
 * #6915 item 1 (follow-ups of the #6863 review): the memory-class gate of the merge preview's `memory-member` rows.
 * `Memory.members` is a group roster, so a membership collision on a memory of another class is not listed even when the
 * caller reads that memory.
 */
import { beforeEach, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import type { Context } from '../api/graphql/schema/resolvers.helpers.js';
import { readableMemoryMergeCollisions } from './userMergeCollisions.js';

beforeEach(() => cleanDb(db));

it('lists a membership collision on a readable group memory and not on a readable memory of another class', async () => {
  const n = generateId().slice(-8);
  const person = async (h: string, roles: string[] = ['READER']) => (await db.user.create({ data: { handle: `${h}-${n}`, roles: roles as never } })).id;
  const [admin, source, target] = [await person('c6915-admin', ['ADMIN']), await person('c6915-source'), await person('c6915-target')];
  const org = await db.organization.create({ data: { name: 'C6915', urn: `c6915-${n}.example` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'OWNER' } });
  const group = await db.memory.create({ data: { name: 'group', urn: `${org.urn}:group`, class: 'group', organizationId: org.id } });
  const knowledge = await db.memory.create({ data: { name: 'k', urn: `${org.urn}:k`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id } as never });
  for (const memoryId of [group.id, knowledge.id]) await db.memoryMember.createMany({ data: [
    { memoryId, userId: source, role: 'reader' }, { memoryId, userId: target, role: 'writer' },
  ] });
  const ctx = { db, userId: admin, roles: ['ADMIN'] } as Context;
  const rows = await readableMemoryMergeCollisions(ctx, source, target);
  expect(rows).toEqual([{ kind: 'memory-member', resourceId: group.id, rule: 'strongest-memory-role' }]);
  await db.memory.update({ where: { id: group.id }, data: { deletedAt: new Date() } });
  expect(await readableMemoryMergeCollisions(ctx, source, target)).toEqual([]);
});
