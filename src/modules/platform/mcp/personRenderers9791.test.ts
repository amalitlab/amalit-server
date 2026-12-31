/**
 * amalit-server#9791 — the MCP person renderers name a person by the ref's own `urn` and never rebuild one from its handle.
 *
 * #9785 makes `CommentActorRef.urn` null for an erased person and for one emptied by a merge, and still returns their tombstone handle
 * (`deleted-<12 hex>`, `merged-<16 hex>`), which on its own WOULD form a URN. The three renderers (`commentTools.ts` `actorLabel` and `authorLabelOfRef`,
 * `questionTools.ts` `refLabel`) used to compose `userUrn(ref.handle)` themselves, so they printed `user ama:user:merged-<hex>` for a person GraphQL says has
 * no URN. Each renderer has a row for a normal, a merged and an erased person, fed the ref `loadCommentActor` really emits; the comment rows also go through
 * `renderComment`, the way a tool call reads. Mutant: restore `userUrn(ref.handle)` in any one renderer, and its merged and erased rows go red.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { loadCommentActor } from '../../core/api/graphql/schema/resolvers.comments.js';
import { actorLabel, authorLabelOfRef, renderComment } from '../../core/mcp/commentTools.js';
import { refLabel } from './questionTools.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const ctx = (userId?: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

type P = { id: string; handle: string };
const who = {} as Record<'normal' | 'merged' | 'erased' | 'legacy' | 'reader', P>;
let target: string;
let n = 0;

beforeEach(async () => {
  await cleanDb(db);
  n = Math.floor(Math.random() * 1_000_000);
  let seq = 0;
  const user = (tag: string, handle: string, extra: Record<string, unknown> = {}) =>
    db.user.create({ data: { githubId: 979_100_000 + n * 100 + ++seq, githubUsername: `u9791-${tag}-${n}`, handle, name: tag, roles: ['READER'], ...extra } });
  who.normal = await user('normal', `normal-${n}`);
  who.merged = await user('merged', `normal-m-${n}`);
  who.erased = await user('erased', `normal-e-${n}`);
  who.legacy = await user('legacy', `legacy handle ${n}`);
  who.reader = await user('reader', `reader-${n}`);
  const org = await db.organization.create({ data: { id: generateId(), name: 'U9791', urn: `u9791-${n}.example` } });
  await db.orgMember.createMany({ data: [who.normal, who.merged, who.erased, who.legacy, who.reader].map((u) => ({ organizationId: org.id, userId: u.id, role: u === who.reader ? 'READER' as const : 'ADMIN' as const })) });
  const memory = await M.createMemory(null, { orgRef: org.id, name: 'discussion' }, ctx(who.normal.id));
  await db.memory.update({ where: { id: memory.id }, data: { visibility: 'PUBLIC' } });
  target = (await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'e:1', name: 'T', abstract: 'a', content: 'b' } })).id;
});

/** What the two kinds of tombstone leave behind (mergeUsers.ts, deleteUser.ts), after the person has acted. */
async function tombstone(): Promise<{ mergedHandle: string; erasedHandle: string }> {
  const hex16 = (n * 10 + 1).toString(16).padStart(16, '0');
  const mergedHandle = `merged-${hex16}`;
  const erasedHandle = `deleted-${(n + 0xabcdef000000).toString(16).slice(-12)}`;
  await db.user.update({ where: { id: who.merged.id }, data: { handle: mergedHandle, name: null } });
  await db.userMerge.create({ data: { sourceUserId: who.merged.id, targetUserId: who.normal.id } });
  await db.user.update({ where: { id: who.erased.id }, data: { handle: erasedHandle, name: null, deletedAt: new Date() } });
  return { mergedHandle, erasedHandle };
}

const refOf = async (id: string) => {
  const ref = await loadCommentActor(ctx(who.reader.id), 'user', id);
  if (!ref) throw new Error('harness: the ref is withheld');
  return ref;
};

describe('#9791 the comment renderers: actorLabel (an author) and authorLabelOfRef (who resolved the thread)', () => {
  /** One comment per person, authored and resolved by that person, then the tombstones; read the way the tool does. */
  const rendered = async (p: P) => {
    const made = await M.createComment(null, { targetRef: target, body: `by ${p.id}` }, ctx(p.id));
    await M.resolveCommentThread(null, { commentRef: made.id, expectedRevision: made.revSeq }, ctx(p.id));
    return made.id as string;
  };
  const read = async (id: string) => renderComment((await Q.comment({}, { ref: id }, ctx(who.reader.id))), ctx(who.reader.id));

  it('a normal person: the URN, as the author and as the one who resolved it', async () => {
    const id = await rendered(who.normal);
    const text = await read(id);
    expect(text).toContain(`user ama:user:${who.normal.handle} `);
    expect(text).toContain(`RESOLVED by user ama:user:${who.normal.handle}`);
  });

  it('a person emptied by a merge: no merged-<hex> and no URN anywhere, the id instead, for both', async () => {
    const id = await rendered(who.merged);
    const { mergedHandle } = await tombstone();
    expect(((await refOf(who.merged.id)).urn), 'harness: GraphQL withholds the URN').toBeNull();
    const text = await read(id);
    expect(text).not.toContain(mergedHandle);
    expect(text).not.toContain('ama:user:');
    expect(text).toContain(`user ${who.merged.id} `);
    expect(text).toContain(`RESOLVED by user ${who.merged.id}`);
  });

  it('an erased person: no deleted-<hex> and no URN anywhere, the id instead, for both', async () => {
    const id = await rendered(who.erased);
    const { erasedHandle } = await tombstone();
    expect(((await refOf(who.erased.id)).urn), 'harness: GraphQL withholds the URN').toBeNull();
    const text = await read(id);
    expect(text).not.toContain(erasedHandle);
    expect(text).not.toContain('ama:user:');
    expect(text).toContain(`user ${who.erased.id} `);
    expect(text).toContain(`RESOLVED by user ${who.erased.id}`);
  });

  it('the labels on a ref as it is emitted: URN, else the name, else the id; never the handle', async () => {
    const { mergedHandle, erasedHandle } = await tombstone();
    for (const label of [(r: Awaited<ReturnType<typeof refOf>>) => actorLabel(r, 'user'), authorLabelOfRef]) {
      expect(label(await refOf(who.normal.id))).toBe(`user ama:user:${who.normal.handle}`);
      // A legacy handle cannot form a URN: the name, not the handle.
      expect(label(await refOf(who.legacy.id))).toBe('user legacy');
      for (const [p, handle] of [[who.merged, mergedHandle], [who.erased, erasedHandle]] as const) {
        const text = label(await refOf(p.id));
        expect(text).toBe(`user ${p.id}`);
        expect(text).not.toContain(handle);
      }
    }
  });

  it('a worker ref keeps its name and URN, and an absent ref is a former person', async () => {
    expect(actorLabel({ id: 'w1', name: 'Wendy', handle: null, urn: 'ama:worker:x:y' }, 'worker')).toBe('worker Wendy (ama:worker:x:y)');
    expect(authorLabelOfRef({ id: 'w1', name: 'Wendy', handle: null, urn: 'ama:worker:x:y' })).toBe('Wendy (ama:worker:x:y)');
    expect(actorLabel(null, 'user')).toBe('a former user');
  });
});

describe('#9791 the question renderer: refLabel', () => {
  it('a normal, a merged and an erased person, and a legacy handle, on the ref as emitted', async () => {
    const { mergedHandle, erasedHandle } = await tombstone();
    expect(refLabel(await refOf(who.normal.id), 'user', who.normal.id)).toBe(`user ama:user:${who.normal.handle}`);
    expect(refLabel(await refOf(who.legacy.id), 'user', who.legacy.id)).toBe('user legacy');
    for (const [p, handle] of [[who.merged, mergedHandle], [who.erased, erasedHandle]] as const) {
      const text = refLabel(await refOf(p.id), 'user', p.id);
      expect(text).toBe(`user ${p.id}`);
      expect(text).not.toContain(handle);
    }
  });

  it('no ref at all: the id, then unknown; an App and a worker keep their name and URN', () => {
    expect(refLabel(null, 'user', 'u1')).toBe('user u1');
    expect(refLabel(null, 'user', null)).toBe('user unknown');
    expect(refLabel({ id: 'a1', name: 'App', handle: null, urn: 'ama:app:x:y' }, 'app', 'a1')).toBe('app App (ama:app:x:y)');
  });
});
