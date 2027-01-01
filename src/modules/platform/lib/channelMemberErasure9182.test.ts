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
import { AUDIT_USER_COLUMNS } from '../../auth/controller/operations/mergeUsers.js';
import { CHANNEL_MEMBER_ERASED_MARKER, CHANNEL_MEMBER_PERSON_STAMPS, eraseChannelMembersOfUser } from './channelMemberPerson.js';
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
    const rows = await db.channelMember.findMany();
    expect(rows).toHaveLength(2);
    const byWorker = rows.find((r) => r.workerId === w.id)!;
    const byUser = rows.find((r) => r.userId === other.id)!;
    expect(byWorker).toMatchObject({ workerId: w.id, addedBy: CHANNEL_MEMBER_ERASED_MARKER, removedBy: CHANNEL_MEMBER_ERASED_MARKER });
    expect(byUser).toMatchObject({ userId: other.id, addedBy: CHANNEL_MEMBER_ERASED_MARKER, removedBy: null });
  });

  it('leaves no row naming the erased person, and leaves stamps that name others untouched', async () => {
    const [c, gone, keep, other, w1, w2] = [await channel(), await user('gone-b'), await user('keep-b'), await user('other-b'), await worker(), await worker()];
    await member(c.id, { workerId: w1.id }, { addedBy: gone.id });
    await member(c.id, { workerId: w2.id }, { addedBy: keep.id, removedAt: new Date(), removedBy: keep.id });
    await member(c.id, { userId: other.id }, { addedBy: null });
    await erase(gone.id);
    const rows = await db.channelMember.findMany();
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.addedBy === gone.id || r.removedBy === gone.id)).toEqual([]);
    expect(rows.find((r) => r.workerId === w2.id)).toMatchObject({ addedBy: keep.id, removedBy: keep.id });
    expect(rows.find((r) => r.userId === other.id)).toMatchObject({ addedBy: null, removedBy: null });
  });

  it('replaces only the column that names the erased person when the other names someone else, in either order', async () => {
    const [c, gone, keep, w1, w2] = [await channel(), await user('gone-e'), await user('keep-e'), await worker(), await worker()];
    await member(c.id, { workerId: w1.id }, { addedBy: gone.id, removedAt: new Date(), removedBy: keep.id });
    await member(c.id, { workerId: w2.id }, { addedBy: keep.id, removedAt: new Date(), removedBy: gone.id });
    await erase(gone.id);
    const rows = await db.channelMember.findMany();
    expect(rows.find((r) => r.workerId === w1.id)).toMatchObject({ addedBy: CHANNEL_MEMBER_ERASED_MARKER, removedBy: keep.id });
    expect(rows.find((r) => r.workerId === w2.id)).toMatchObject({ addedBy: keep.id, removedBy: CHANNEL_MEMBER_ERASED_MARKER });
  });

  it('does the same when an administrator erases the person (actor is not the target)', async () => {
    const [c, gone, w] = [await channel(), await user('gone-f'), await worker()];
    const admin = await db.user.create({ data: { handle: 'admin-f', roles: ['ADMIN'] } });
    await member(c.id, { workerId: w.id }, { addedBy: gone.id });
    await deleteUserAccount(db, { targetUserId: gone.id, actorUserId: admin.id, reason: 'requested by the person' });
    expect(await db.channelMember.findFirstOrThrow()).toMatchObject({ addedBy: CHANNEL_MEMBER_ERASED_MARKER });
  });

  it('uses the same marker for every erased person, and the marker is no user id', async () => {
    const [c, g1, g2, w1, w2] = [await channel(), await user('gone-c1'), await user('gone-c2'), await worker(), await worker()];
    await member(c.id, { workerId: w1.id }, { addedBy: g1.id, removedAt: new Date(), removedBy: g1.id });
    await member(c.id, { workerId: w2.id }, { addedBy: g2.id, removedAt: new Date(), removedBy: g2.id });
    await erase(g1.id);
    await erase(g2.id);
    const rows = await db.channelMember.findMany();
    expect(new Set(rows.map((r) => r.addedBy))).toEqual(new Set([CHANNEL_MEMBER_ERASED_MARKER]));
    expect(new Set(rows.map((r) => r.removedBy))).toEqual(new Set([CHANNEL_MEMBER_ERASED_MARKER]));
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

describe('#9212 erasure covers every person stamp on a member row, paused_by included', () => {
  const column = (stamp: string) => stamp.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

  it('erases exactly the stamps the merge moves (AUDIT_USER_COLUMNS.channel_members, pinned to the schema)', () => {
    expect(CHANNEL_MEMBER_PERSON_STAMPS.map(column).sort()).toEqual([...AUDIT_USER_COLUMNS.channel_members].sort());
    expect(CHANNEL_MEMBER_PERSON_STAMPS.map(column).sort()).toEqual(['added_by', 'paused_by', 'removed_by']);
  });

  it('a pause an erased moderator made keeps the pause, with the marker, and still reads as someone else\'s', async () => {
    const [c, gone, other, w] = [await channel(), await user('gone-p'), await user('other-p'), await worker()];
    await member(c.id, { userId: other.id }, { active: false, pausedBy: gone.id });
    await member(c.id, { workerId: w.id }, { active: false, pausedBy: gone.id, pausedByWorkerId: w.id });
    await erase(gone.id);
    const rows = await db.channelMember.findMany();
    expect(rows.filter((r) => r.pausedBy === gone.id)).toEqual([]);
    expect(rows.find((r) => r.userId === other.id)).toMatchObject({ active: false, pausedBy: CHANNEL_MEMBER_ERASED_MARKER });
    expect(rows.find((r) => r.workerId === w.id)).toMatchObject({ active: false, pausedBy: CHANNEL_MEMBER_ERASED_MARKER, pausedByWorkerId: w.id });
  });
});
