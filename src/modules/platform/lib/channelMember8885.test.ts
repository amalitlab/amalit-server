/**
 * #8885 (#6382 piece 2, slice C1): the Channel member row. A participant is a person or a Worker, one row per participant per
 * Channel; account erasure removes a person's rows and a merge moves them to the survivor, keeping the further read mark.
 * Plan: hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge section 5.1.
 *
 * Q15 (account erasure, and a merge keeps the further mark) is Proposed in the plan, not Decided: the two cases below that
 * pin it say "built as, Proposed", and change with the ruling.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { generateId } from '../../../shared/lib/id.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { deleteUserAccount } from '../../auth/controller/operations/deleteUser.js';
import { mergeUsers } from '../../auth/test/mergeConsent.js';
import { WORKER_SIGNATURE_DEFAULTS } from './workerSignature.js';

let orgId: string;
let memoryId: string;
let appId: string;
let agentId: string;
let n = 0;

beforeEach(async () => {
  await cleanDb(db);
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'cm-org', graphName: 'cm' });
  orgId = org.id;
  memoryId = graph.id;
  appId = (await db.app.create({ data: { organizationId: orgId, name: 'cm-app', urn: `${org.urn}:cm-app` } })).id;
  agentId = (await db.agent.create({ data: { organizationId: orgId, name: 'cm-agent', urn: `${org.urn}:cm-agent` } })).id;
});

const user = (handle: string) => db.user.create({ data: { handle } });
const worker = async () => {
  const name = `cm-worker-${++n}`;
  return db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name, slug: name } });
};
async function channel(loc = `chats:c${++n}`) {
  const root = await createDbNode(db, { loc, memoryId, name: loc, content: 'x' });
  return db.channel.create({ data: { id: generateId(), memoryId, loc, name: loc, chatRootNodeId: root.id } });
}
/** The member row, written as the C3a/C4 code will write it. */
const member = (channelId: string, who: { userId?: string; workerId?: string }, data: Record<string, unknown> = {}) =>
  db.channelMember.create({ data: { channelId, ...who, ...data } });
/** A database refusal: the SQLSTATE and the constraint it names (Prisma wraps a raw one as P2010; a model write as P2002 or the raw code). */
async function refused(run: () => Promise<unknown>): Promise<string> {
  try { await run(); } catch (e) { return String((e as { message?: string }).message ?? e); }
  throw new Error('expected the database to refuse');
}

describe('#8885 the row: one participant, one row per participant per Channel', () => {
  it('refuses a row that names both a person and a Worker', async () => {
    const [c, u, w] = [await channel(), await user('both-u'), await worker()];
    expect(await refused(() => member(c.id, { userId: u.id, workerId: w.id }))).toContain('chk_channel_member_participant');
  });

  it('refuses a row that names neither', async () => {
    const c = await channel();
    expect(await refused(() => member(c.id, {}))).toContain('chk_channel_member_participant');
  });

  it('refuses a second row for one person in one Channel, and for one Worker', async () => {
    const [c, u, w] = [await channel(), await user('twice-u'), await worker()];
    await member(c.id, { userId: u.id });
    await member(c.id, { workerId: w.id });
    expect(await refused(() => member(c.id, { userId: u.id }))).toMatch(/channel_members_channel_id_user_id_key|channelId.*userId/s);
    expect(await refused(() => member(c.id, { workerId: w.id }))).toMatch(/channel_members_channel_id_worker_id_key|channelId.*workerId/s);
  });

  it('lets one person be in two Channels, and a person and a Worker share one (NULLs are distinct)', async () => {
    const [c1, c2, u, w] = [await channel(), await channel(), await user('many-u'), await worker()];
    await member(c1.id, { userId: u.id });
    await member(c2.id, { userId: u.id });
    await member(c1.id, { workerId: w.id });
    await member(c2.id, { workerId: w.id });
    expect(await db.channelMember.count()).toBe(4);
  });

  it('keeps a scripted Worker\'s state on a Worker\'s row only', async () => {
    const [c, u, w] = [await channel(), await user('script-u'), await worker()];
    expect(await refused(() => member(c.id, { userId: u.id }, { scriptState: { step: 1 } }))).toContain('chk_channel_member_script_state');
    const row = await member(c.id, { workerId: w.id }, { scriptState: { step: 1 }, scriptRevisionId: 'rev-1' });
    expect(row.scriptState).toEqual({ step: 1 });
  });

  it('starts a member as the plan states: notify ALL, may post, active, mark 0, not removed', async () => {
    const [c, u] = [await channel(), await user('defaults-u')];
    const row = await member(c.id, { userId: u.id });
    expect(row).toMatchObject({ notify: 'ALL', canPost: true, active: true, lastSeenSeq: 0, channelIncarnation: null, removedAt: null, removedBy: null, scriptState: null });
  });

  it('is deleted with its Channel, and a Worker\'s row with its Worker', async () => {
    const [c1, c2, u, w] = [await channel(), await channel(), await user('cascade-u'), await worker()];
    await member(c1.id, { userId: u.id });
    await member(c1.id, { workerId: w.id });
    await member(c2.id, { workerId: w.id });
    await db.worker.delete({ where: { id: w.id } });
    expect((await db.channelMember.findMany({ orderBy: { id: 'asc' } })).map((m) => [m.channelId, m.userId])).toEqual([[c1.id, u.id]]);
    await db.channel.delete({ where: { id: c1.id } });
    expect(await db.channelMember.count()).toBe(0);
  });

  it('puts the #1162 Worker fence on the Worker column', async () => {
    const rows = await db.$queryRaw<Array<{ tgname: string }>>`
      SELECT tgname FROM pg_trigger WHERE tgrelid = 'channel_members'::regclass AND NOT tgisinternal`;
    expect(rows.map((r) => r.tgname)).toContain('worker_reference_fence_1162');
  });

  it('names the Worker column in the fence\'s argument: a mistyped path would fence nothing (#9179)', async () => {
    const rows = await db.$queryRaw<Array<{ args: string }>>`
      SELECT encode(tgargs, 'escape') AS args FROM pg_trigger
      WHERE tgrelid = 'channel_members'::regclass AND tgname = 'worker_reference_fence_1162' AND NOT tgisinternal`;
    expect(rows).toHaveLength(1);
    // tgargs holds each argument followed by a NUL, which `escape` prints as \000.
    // #9212 adds paused_by_worker_id (channel-member-pause-invariants.sql re-creates the fence with both).
    expect(rows[0].args.split('\\000').filter(Boolean)).toEqual(['w:$.worker_id', 'w:$.paused_by_worker_id']);
  });
});

describe('#8885 the migration ships the invariants file verbatim', () => {
  const read = (p: string) => readFileSync(new URL(`../../../../prisma/${p}`, import.meta.url), 'utf8');
  it('carries it whole, and post-push.sql includes the same file', () => {
    const invariants = read('channel-member-invariants.sql');
    expect(read('migrations/20261228040000_channel_member/migration.sql')).toContain(invariants);
    expect(read('post-push.sql')).toContain('\\ir channel-member-invariants.sql');
  });
});

describe('#8885 account erasure removes the person\'s rows (Q15, built as the plan proposes: Proposed)', () => {
  it('deletes the erased person\'s memberships and leaves everyone else\'s', async () => {
    const [c, gone, stays, w] = [await channel(), await user('erased-u'), await user('stays-u'), await worker()];
    await member(c.id, { userId: gone.id }, { lastSeenSeq: 7 });
    await member(c.id, { userId: stays.id }, { lastSeenSeq: 3 });
    await member(c.id, { workerId: w.id });
    await deleteUserAccount(db, { targetUserId: gone.id, actorUserId: gone.id });
    // No order is assumed: rows made in one test can share a createdAt, so the pairs are compared as a set sorted by the row's own keys.
    const left = await db.channelMember.findMany({ orderBy: [{ userId: { sort: 'asc', nulls: 'last' } }, { workerId: { sort: 'asc', nulls: 'last' } }] });
    expect(left.map((m) => [m.userId, m.workerId, m.lastSeenSeq])).toEqual([[stays.id, null, 3], [null, w.id, 0]]);
  });
});

describe('#8885 a merge maps the source\'s rows to the target and keeps the further mark (Q15: Proposed)', () => {
  it('moves a row the target has no counterpart for, with its mark and settings', async () => {
    const [c, source, target] = [await channel(), await user('m-src'), await user('m-tgt')];
    const row = await member(c.id, { userId: source.id }, { lastSeenSeq: 9, notify: 'MENTIONS', canPost: false, channelIncarnation: 2 });
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    const after = await db.channelMember.findMany({ orderBy: { id: 'asc' } });
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: row.id, userId: target.id, lastSeenSeq: 9, notify: 'MENTIONS', canPost: false, channelIncarnation: 2 });
  });

  it.each([
    ['the source', 9, 4],
    ['the target', 4, 9],
  ])('keeps the further mark when both have a row: %s is further', async (_who, sourceMark, targetMark) => {
    const [c, source, target] = [await channel(), await user('f-src'), await user('f-tgt')];
    await member(c.id, { userId: source.id }, { lastSeenSeq: sourceMark, channelIncarnation: sourceMark });
    const kept = await member(c.id, { userId: target.id }, { lastSeenSeq: targetMark, channelIncarnation: targetMark, notify: 'NONE' });
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    const after = await db.channelMember.findMany({ orderBy: { id: 'asc' } });
    expect(after).toHaveLength(1);
    // The target's row survives with its own settings; only the mark (and the incarnation it belongs to) is the further one.
    expect(after[0]).toMatchObject({ id: kept.id, userId: target.id, notify: 'NONE', lastSeenSeq: 9, channelIncarnation: 9 });
  });

  it('does not lose a live membership to a target who left by themselves: the target is a member again, mark kept', async () => {
    const [c, source, target] = [await channel(), await user('l-src'), await user('l-tgt')];
    await member(c.id, { userId: source.id }, { lastSeenSeq: 5 });
    await member(c.id, { userId: target.id }, { lastSeenSeq: 2, removedAt: new Date(), removedBy: target.id });
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    const [only] = await db.channelMember.findMany({ orderBy: { id: 'asc' } });
    expect(only).toMatchObject({ userId: target.id, lastSeenSeq: 5, removedAt: null, removedBy: null });
  });

  it('revives a target whose own leave named no remover: removed_by NULL is a self-leave too (#9180)', async () => {
    const [c, source, target] = [await channel(), await user('n-src'), await user('n-tgt')];
    await member(c.id, { userId: source.id }, { lastSeenSeq: 5 });
    await member(c.id, { userId: target.id }, { lastSeenSeq: 2, removedAt: new Date(), removedBy: null });
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    const [only] = await db.channelMember.findMany({ orderBy: { id: 'asc' } });
    expect(only).toMatchObject({ userId: target.id, lastSeenSeq: 5, removedAt: null, removedBy: null });
  });

  it('never undoes a removal someone else made: a target a moderator removed stays removed, with the further mark', async () => {
    const [c, source, target, moderator] = [await channel(), await user('x-src'), await user('x-tgt'), await user('x-mod')];
    await member(c.id, { userId: source.id }, { lastSeenSeq: 5 });
    const removedAt = new Date();
    await member(c.id, { userId: target.id }, { lastSeenSeq: 2, removedAt, removedBy: moderator.id });
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    const [only] = await db.channelMember.findMany({ orderBy: { id: 'asc' } });
    expect(only).toMatchObject({ userId: target.id, lastSeenSeq: 5, removedBy: moderator.id });
    expect(only.removedAt).not.toBeNull();
  });

  it('leaves a target who is a member, and a source who had left, as the target is', async () => {
    const [c, source, target] = [await channel(), await user('r-src'), await user('r-tgt')];
    await member(c.id, { userId: source.id }, { lastSeenSeq: 8, removedAt: new Date(), removedBy: source.id });
    await member(c.id, { userId: target.id }, { lastSeenSeq: 2 });
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    const [only] = await db.channelMember.findMany({ orderBy: { id: 'asc' } });
    expect(only).toMatchObject({ userId: target.id, lastSeenSeq: 8, removedAt: null });
  });

  it('moves the audit stamps to the survivor, and leaves a Worker\'s row alone', async () => {
    const [c, source, target, w] = [await channel(), await user('s-src'), await user('s-tgt'), await worker()];
    await member(c.id, { workerId: w.id }, { addedBy: source.id, removedAt: new Date(), removedBy: source.id });
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    expect(await db.channelMember.findFirstOrThrow()).toMatchObject({ workerId: w.id, userId: null, addedBy: target.id, removedBy: target.id });
  });
});

describe('#9212 a merge never ends a pause someone else made (security seat AT50.24.1.3, P2-1 and P3-1)', () => {
  const only = async () => (await db.channelMember.findMany({ orderBy: { id: 'asc' } }))[0];

  it('a source paused by a moderator, merged into a target that is an active member: the survivor is paused by the moderator', async () => {
    const [c, source, target, moderator] = [await channel(), await user('p-src'), await user('p-tgt'), await user('p-mod')];
    await member(c.id, { userId: source.id }, { active: false, pausedBy: moderator.id });
    const kept = await member(c.id, { userId: target.id });
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    expect(await only()).toMatchObject({ id: kept.id, userId: target.id, active: false, pausedBy: moderator.id, pausedByWorkerId: null });
  });

  it('a pause with no record (before #9212) is someone else\'s too, and carries', async () => {
    const [c, source, target] = [await channel(), await user('q-src'), await user('q-tgt')];
    await member(c.id, { userId: source.id }, { active: false });
    await member(c.id, { userId: target.id });
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    expect(await only()).toMatchObject({ userId: target.id, active: false, pausedBy: null });
  });

  it('a target already paused by someone else keeps its own record', async () => {
    const [c, source, target, m1, m2] = [await channel(), await user('k-src'), await user('k-tgt'), await user('k-m1'), await user('k-m2')];
    await member(c.id, { userId: source.id }, { active: false, pausedBy: m1.id });
    await member(c.id, { userId: target.id }, { active: false, pausedBy: m2.id });
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    expect(await only()).toMatchObject({ userId: target.id, active: false, pausedBy: m2.id });
  });

  it('a target that paused itself takes the moderator\'s pause', async () => {
    const [c, source, target, moderator] = [await channel(), await user('t-src'), await user('t-tgt'), await user('t-mod')];
    await member(c.id, { userId: source.id }, { active: false, pausedBy: moderator.id });
    await member(c.id, { userId: target.id }, { active: false, pausedBy: target.id });
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    expect(await only()).toMatchObject({ userId: target.id, active: false, pausedBy: moderator.id });
  });

  it('a source that paused itself does not pause an active target: the target\'s row keeps its own settings', async () => {
    const [c, source, target] = [await channel(), await user('o-src'), await user('o-tgt')];
    await member(c.id, { userId: source.id }, { active: false, pausedBy: source.id });
    await member(c.id, { userId: target.id });
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    expect(await only()).toMatchObject({ userId: target.id, active: true, pausedBy: null });
  });

  it('a target who left by themselves comes back with the source\'s membership, and with the moderator\'s pause', async () => {
    const [c, source, target, moderator] = [await channel(), await user('b-src'), await user('b-tgt'), await user('b-mod')];
    await member(c.id, { userId: source.id }, { active: false, pausedBy: moderator.id });
    await member(c.id, { userId: target.id }, { removedAt: new Date(), removedBy: target.id });
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    expect(await only()).toMatchObject({ userId: target.id, removedAt: null, active: false, pausedBy: moderator.id });
  });

  it('who paused follows the survivor: a self-pause stays the member\'s own, and a pause the source made of a Worker names the target', async () => {
    const [c, source, target, w] = [await channel(), await user('a-src'), await user('a-tgt'), await worker()];
    const mine = await member(c.id, { userId: source.id }, { active: false, pausedBy: source.id });
    const theirs = await member(c.id, { workerId: w.id }, { active: false, pausedBy: source.id });
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    expect(await db.channelMember.findUniqueOrThrow({ where: { id: mine.id } })).toMatchObject({ userId: target.id, pausedBy: target.id });
    expect(await db.channelMember.findUniqueOrThrow({ where: { id: theirs.id } })).toMatchObject({ pausedBy: target.id });
  });
});
