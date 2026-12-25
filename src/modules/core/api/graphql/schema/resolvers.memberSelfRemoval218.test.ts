/**
 * removeMemoryMember, the caller naming themself: the caller is judged on the memory before any exclusive anchor is
 * taken, and a caller who is not a member is answered with one FORBIDDEN, the same wording, whatever the memory is
 * (live and foreign, deleted, unknown, in a deleted organization). A member removing themself still succeeds.
 * hrn:node:hadronmemory.com:specs:cor:api:140:02, cor:api:140:03.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] });
let n = 0;

const user = (h: string) => db.user.create({ data: { id: generateId(), githubId: 8_218_000 + ++n, githubUsername: `${h}s218`, handle: `${h}-s218` } });
const org = (deletedAt: Date | null = null) =>
  db.organization.create({ data: { id: generateId(), name: `o${++n}`, urn: `s218.test${n}`, deletedAt } });
const group = async (organizationId: string, ownerId: string, deletedAt: Date | null = null) => {
  const m = await db.memory.create({ data: { id: generateId(), name: `g${++n}`, urn: `s218.test:g${n}`, createdBy: ownerId, organizationId, class: 'group', visibility: 'GROUP', deletedAt } });
  await db.memoryMember.create({ data: { memoryId: m.id, userId: ownerId, role: 'owner' } });
  return m;
};
const remove = (memoryRef: string, who: { id: string; handle: string | null }) =>
  M.removeMemoryMember({}, { memoryRef, userRef: who.handle }, ctx(who.id));
const refusal = async (p: Promise<unknown>) => (await p.then(() => null, (e: unknown) => e)) as { name: string; message: string; extensions?: { code: string } } | null;

describe('removeMemoryMember by the caller naming themself', () => {
  let stranger: { id: string; handle: string | null };
  let owner: { id: string; handle: string | null };
  let live: { id: string };
  let wording: string;

  beforeEach(async () => {
    await cleanDb(db);
    owner = await user('owner');
    stranger = await user('stranger');
    live = await group((await org()).id, owner.id);
    // The answer every other case must equal: a stranger on a live memory they do not belong to.
    wording = 'You are not authorized to manage members on this memory.';
  });

  it('a live foreign memory: FORBIDDEN, nothing removed', async () => {
    const e = await refusal(remove(live.id, stranger));
    expect(e?.extensions?.code).toBe('FORBIDDEN');
    expect(e?.message).toBe(wording);
    expect(await db.memoryMember.count({ where: { memoryId: live.id } })).toBe(1);
  });

  it('a deleted memory: the same FORBIDDEN, same wording', async () => {
    const gone = await group((await org()).id, owner.id, new Date());
    const e = await refusal(remove(gone.id, stranger));
    expect(e?.extensions?.code).toBe('FORBIDDEN');
    expect(e?.message).toBe(wording);
  });

  it('an unknown memory: the same FORBIDDEN, same wording', async () => {
    const e = await refusal(remove(generateId(), stranger));
    expect(e?.extensions?.code).toBe('FORBIDDEN');
    expect(e?.message).toBe(wording);
  });

  it('a live memory in a deleted organization: the same FORBIDDEN, same wording', async () => {
    const inGone = await group((await org(new Date())).id, owner.id);
    const e = await refusal(remove(inGone.id, stranger));
    expect(e?.extensions?.code).toBe('FORBIDDEN');
    expect(e?.message).toBe(wording);
  });

  it('the caller is judged before any anchor: a lock held on the memory does not delay the refusal', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${live.id} FOR UPDATE`;
      locked();
      await held;
    }, { timeout: 30_000 });
    await lockTaken;
    try {
      const outcome = await Promise.race([
        refusal(remove(live.id, stranger)).then((e) => e?.extensions?.code ?? 'SUCCEEDED'),
        new Promise<string>((resolve) => setTimeout(() => resolve('WAITED_ON_LOCK'), 2_000)),
      ]);
      expect(outcome).toBe('FORBIDDEN');
    } finally {
      release();
      await holder;
    }
  });

  // A malformed target reference is judged on its text alone, so it answers the same whatever the memory is.
  it.each([
    ['a blank', ''],
    ['a whitespace', '   '],
    ['a bare handle', 'someone'],
    ['a relative URN', 'user:someone'],
    ['a name with a NUL', 'some\u0000one'],
    ['an email-shaped name with a NUL', 'some\u0000one@example.test'],
    ['an email-shaped name with a lone surrogate', 'some\ud800one@example.test'],
  ])('%s userRef answers once, on a live, a deleted, an unknown and a deleted-organization memory', async (_name, userRef) => {
    const gone = await group((await org()).id, owner.id, new Date());
    const inGone = await group((await org(new Date())).id, owner.id);
    const answers = new Set<string>();
    for (const memoryRef of [live.id, gone.id, generateId(), inGone.id]) {
      const e = await refusal(M.removeMemoryMember({}, { memoryRef, userRef }, ctx(stranger.id)));
      answers.add(JSON.stringify([e ? (e.extensions?.code ?? e.name) : 'SUCCEEDED', e?.message]));
    }
    expect([...answers]).toHaveLength(1);
    expect(JSON.parse([...answers][0]!)[0]).not.toBe('SUCCEEDED');
  });

  it('a member of a deleted memory, or of a memory in a deleted organization, naming themself gets the same FORBIDDEN', async () => {
    const member = await user('member');
    const gone = await group((await org()).id, owner.id, new Date());
    const inGone = await group((await org(new Date())).id, owner.id);
    for (const m of [gone, inGone]) {
      await db.memoryMember.create({ data: { memoryId: m.id, userId: member.id, role: 'writer' } });
      const e = await refusal(remove(m.id, member));
      expect(e?.extensions?.code).toBe('FORBIDDEN');
      expect(e?.message).toBe(wording);
      expect(await db.memoryMember.count({ where: { memoryId: m.id, userId: member.id } })).toBe(1);
    }
  });

  it('a member removing themself still succeeds', async () => {
    const member = await user('member');
    await db.memoryMember.create({ data: { memoryId: live.id, userId: member.id, role: 'writer' } });
    await remove(live.id, member);
    expect(await db.memoryMember.count({ where: { memoryId: live.id, userId: member.id } })).toBe(0);
  });
});
