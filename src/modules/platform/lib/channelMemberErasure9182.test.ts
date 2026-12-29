/**
 * amalit-server#9182: erasing a person replaces their name in `added_by` and `removed_by` on OTHER people's Channel member
 * rows with one fixed marker, the same for everyone (Holger, QAMV tombstone and QANA A; the text `erased` is final, QANG).
 * Spec: hrn:node:hadronmemory.com:specs:cor:dmo:090:00 ("When a person is erased"). The columns are plain text with no
 * foreign key, so no migration is needed.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { generateId } from '../../../shared/lib/id.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { deleteUserAccount } from '../../auth/controller/operations/deleteUser.js';
import { CHANNEL_MEMBER_ERASED_MARKER, eraseChannelMembersOfUser } from './channelMemberPerson.js';
import { WORKER_SIGNATURE_DEFAULTS } from './workerSignature.js';

let memoryId: string;
let appId: string;
let agentId: string;
let n = 0;

beforeEach(async () => {
  await cleanDb(db);
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'cme-org', graphName: 'cme' });
  memoryId = graph.id;
  appId = (await db.app.create({ data: { organizationId: org.id, name: 'cme-app', urn: `${org.urn}:cme-app` } })).id;
  agentId = (await db.agent.create({ data: { organizationId: org.id, name: 'cme-agent', urn: `${org.urn}:cme-agent` } })).id;
});

const user = (handle: string) => db.user.create({ data: { handle } });
const worker = async () => {
  const name = `cme-worker-${++n}`;
  return db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name, slug: name } });
};
async function channel() {
  const loc = `chats:e${++n}`;
  const root = await createDbNode(db, { loc, memoryId, name: loc, content: 'x' });
  return db.channel.create({ data: { id: generateId(), memoryId, loc, name: loc, chatRootNodeId: root.id } });
}
const member = (channelId: string, who: { userId?: string; workerId?: string }, data: Record<string, unknown> = {}) =>
  db.channelMember.create({ data: { channelId, ...who, ...data } });
const erase = (id: string) => deleteUserAccount(db, { targetUserId: id, actorUserId: id });

describe('#9182 erasure replaces the erased person in added_by and removed_by on other rows', () => {
  it('marks added_by and removed_by on a Worker\'s row and on another person\'s row', async () => {
    const [c, gone, other, w] = [await channel(), await user('gone-a'), await user('other-a'), await worker()];
    await member(c.id, { workerId: w.id }, { addedBy: gone.id, removedAt: new Date(), removedBy: gone.id });
    await member(c.id, { userId: other.id }, { addedBy: gone.id });
    await erase(gone.id);
    const rows = await db.channelMember.findMany({ orderBy: { createdAt: 'asc' } });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ workerId: w.id, addedBy: CHANNEL_MEMBER_ERASED_MARKER, removedBy: CHANNEL_MEMBER_ERASED_MARKER });
    expect(rows[1]).toMatchObject({ userId: other.id, addedBy: CHANNEL_MEMBER_ERASED_MARKER, removedBy: null });
  });

  it('leaves no row naming the erased person, and leaves stamps that name others untouched', async () => {
    const [c, gone, keep, other, w1, w2] = [await channel(), await user('gone-b'), await user('keep-b'), await user('other-b'), await worker(), await worker()];
    await member(c.id, { workerId: w1.id }, { addedBy: gone.id });
    await member(c.id, { workerId: w2.id }, { addedBy: keep.id, removedAt: new Date(), removedBy: keep.id });
    await member(c.id, { userId: other.id }, { addedBy: null });
    await erase(gone.id);
    const rows = await db.channelMember.findMany({ orderBy: { createdAt: 'asc' } });
    expect(rows.filter((r) => r.addedBy === gone.id || r.removedBy === gone.id)).toEqual([]);
    expect(rows[1]).toMatchObject({ addedBy: keep.id, removedBy: keep.id });
    expect(rows[2]).toMatchObject({ addedBy: null, removedBy: null });
  });

  it('uses the same marker for every erased person, and the marker is no user id', async () => {
    const [c, g1, g2, w1, w2] = [await channel(), await user('gone-c1'), await user('gone-c2'), await worker(), await worker()];
    await member(c.id, { workerId: w1.id }, { addedBy: g1.id });
    await member(c.id, { workerId: w2.id }, { addedBy: g2.id });
    await erase(g1.id);
    await erase(g2.id);
    const rows = await db.channelMember.findMany();
    expect(new Set(rows.map((r) => r.addedBy))).toEqual(new Set([CHANNEL_MEMBER_ERASED_MARKER]));
    expect(CHANNEL_MEMBER_ERASED_MARKER).toBe('erased');
    expect(await db.user.count({ where: { id: CHANNEL_MEMBER_ERASED_MARKER } })).toBe(0);
  });

  it('is a no-op the second time', async () => {
    const [c, gone, w] = [await channel(), await user('gone-d'), await worker()];
    await member(c.id, { workerId: w.id }, { addedBy: gone.id });
    await erase(gone.id);
    const before = await db.channelMember.findFirstOrThrow();
    await db.$transaction((tx) => eraseChannelMembersOfUser(tx, gone.id));
    const after = await db.channelMember.findFirstOrThrow();
    expect(after).toEqual(before);
    expect(after.addedBy).toBe(CHANNEL_MEMBER_ERASED_MARKER);
  });
});
