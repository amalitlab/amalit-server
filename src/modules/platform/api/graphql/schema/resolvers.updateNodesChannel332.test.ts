/**
 * #332 acceptance 1, the protected-loc row: a Channel owns its address, so `updateNodes` reports a node at one as
 * SKIPPED with the code the single update refuses it with, beside a writable node that is still UPDATED.
 * (Own file: a Channel is a `platform` idea, and a `core` test does not import `platform`.)
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
const M = resolvers.Mutation as any;
let userId: string, memoryId: string;
const ctx = (): Context => ({ db, userId, roles: ['CONTRIBUTOR'] } as Context);

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'upd332-chan', urn: 'upd332-chan' } });
  userId = (await db.user.create({ data: { handle: 'upd332-chan', email: 'upd332-chan@example.test' } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'CONTRIBUTOR' } });
  memoryId = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 'upd332-chan:mem', name: 'mem', class: 'knowledge' } })).id;
});

describe('#332 a Channel address in a batch', () => {
  it('is SKIPPED with the single update\'s code; the writable node beside it is UPDATED', async () => {
    await ensureChannelWithRoot(db, { memoryId, loc: 'chats:team', name: 'team', createdBy: userId });
    const root = await db.node.findFirstOrThrow({ where: { memoryId, loc: 'chats:team' } });
    const ok = await db.node.create({ data: { id: generateId(), memoryId, loc: 'ok', name: 'ok', content: 'x', nodeType: 'note' } as never });
    const single = await M.updateNode(null, { input: { ref: root.id, nodeType: 'info' } }, ctx()).then(() => null, (e: any) => e);
    expect(single?.extensions?.code).toBeTruthy();
    const before = await db.node.findUniqueOrThrow({ where: { id: root.id } });
    const out = await M.updateNodes(null, { input: { nodes: [root.id, ok.id], patch: { nodeType: 'info' }, reason: 'retype' } }, ctx());
    expect(out.results[0]).toMatchObject({ status: 'SKIPPED', reason: single.extensions.code });
    expect(out.results[1].status).toBe('UPDATED');
    expect(await db.node.findUniqueOrThrow({ where: { id: root.id } })).toEqual(before);
  });
});
