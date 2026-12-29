/**
 * #9342 (S6 of #2213, cor:api:120:04), PR 1: `CommentThread.repliesPage`. The old `replies` stops at the oldest 200 and
 * `replyCount` is exact; the page reads a thread to its last reply, and its `total` is `replyCount`.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { buildSchema, defaultFieldResolver, graphql } from 'graphql';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from './resolvers.js';
import { typeDefs } from './typeDefs.js';

const schema = buildSchema(typeDefs);
async function run(source: string, ctx: Context) {
  return graphql({
    schema, source, contextValue: ctx,
    fieldResolver: (parent, args, context, info) => {
      const fields = resolvers[info.parentType.name as keyof typeof resolvers] as Record<string, Function> | undefined;
      const resolver = fields?.[info.fieldName];
      return typeof resolver === 'function' ? resolver(parent, args, context, info) : defaultFieldResolver(parent, args, context, info);
    },
  });
}
const as = (userId: string): Context => ({ workerCredential: null, db, userId, roles: [] });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

let admin: string, writer: string, outsider: string;
let memoryId: string, targetId: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Replies Org', urn: 'replies9342.example' } });
  const user = async (n: number, name: string) => (await db.user.create({ data: { githubId: 934200 + n, githubUsername: name, handle: name, roles: [] } })).id;
  admin = await user(1, 'rp-admin');
  writer = await user(2, 'rp-writer');
  outsider = await user(3, 'rp-outsider');
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin, role: 'ADMIN' },
    { organizationId: org.id, userId: writer, role: 'CONTRIBUTOR' },
  ] });
  memoryId = (await M.createMemory(null, { orgRef: org.id, name: 'discussion' }, as(admin))).id;
  targetId = (await db.node.create({ data: { id: generateId(), memoryId, loc: 'target', name: 'Target', abstract: 'A', content: 'Body' } })).id;
});

/** Add `n` replies under a root with their own rows, oldest first, one millisecond apart. */
async function addReplies(rootId: string, n: number) {
  const base = Date.now() - 10_000_000;
  const rows = Array.from({ length: n }, (_, i) => ({ id: generateId(), i }));
  for (const chunk of [rows.slice(0, 100), rows.slice(100, 200), rows.slice(200)]) {
    for (const { id, i } of chunk) {
      const r = await M.replyToComment(null, { commentRef: rootId, body: `reply ${i}` }, as(writer));
      await db.node.update({ where: { id: r.id }, data: { createdAt: new Date(base + i) } });
      await db.commentMeta.update({ where: { nodeId: r.id }, data: { createdAt: new Date(base + i) } });
      void id;
    }
  }
}

const pageQuery = (limit: number | null, offset: number | null) => {
  const parts = [limit === null ? '' : `limit: ${limit}`, offset === null ? '' : `offset: ${offset}`].filter(Boolean);
  const args = parts.length ? `(${parts.join(', ')})` : '';
  return `{ commentThreads(targetRef: "${targetId}") { items { replyCount replies { id } repliesPage${args} { items { id body } total hasMore } } total } }`;
};

describe('#9342 CommentThread.repliesPage', () => {
  it('a thread with 250 replies reads to the last one; total equals replyCount; the first 200 equal the old field', async () => {
    const root = await M.createComment(null, { targetRef: targetId, body: 'root' }, as(writer));
    await addReplies(root.id, 250);
    const first = await run(pageQuery(200, 0), as(admin));
    expect(first.errors).toBeUndefined();
    const thread = (first.data as any).commentThreads.items[0];
    expect(thread.replyCount).toBe(250);
    expect(thread.replies).toHaveLength(200);
    expect(thread.repliesPage.total).toBe(250);
    expect(thread.repliesPage.hasMore).toBe(true);
    expect(thread.repliesPage.items.map((r: any) => r.id)).toEqual(thread.replies.map((r: any) => r.id));
    const rest = await run(pageQuery(200, 200), as(admin));
    const tail = (rest.data as any).commentThreads.items[0].repliesPage;
    expect(tail.items.map((r: any) => r.body)).toEqual(Array.from({ length: 50 }, (_, i) => `reply ${200 + i}`));
    expect([tail.total, tail.hasMore]).toEqual([250, false]);
  }, 120_000);

  it('the default page is 20 and limit 0 counts only', async () => {
    const root = await M.createComment(null, { targetRef: targetId, body: 'root' }, as(writer));
    await addReplies(root.id, 25);
    const def = (await run(pageQuery(null, null), as(admin)).then((r) => (r.data as any).commentThreads.items[0].repliesPage));
    expect([def.items.length, def.total, def.hasMore]).toEqual([20, 25, true]);
    const count = (await run(pageQuery(0, null), as(admin)).then((r) => (r.data as any).commentThreads.items[0].repliesPage));
    expect([count.items, count.total]).toEqual([[], 25]);
  }, 60_000);

  it('total equals replyCount with a deleted reply and a deleted-with-replies stub in the thread', async () => {
    const root = await M.createComment(null, { targetRef: targetId, body: 'root' }, as(writer));
    const r1 = await M.replyToComment(null, { commentRef: root.id, body: 'r1' }, as(admin));
    await M.replyToComment(null, { commentRef: root.id, body: 'r2' }, as(admin));
    await M.deleteComment(null, { commentRef: r1.id, expectedRevision: r1.revSeq }, as(admin));
    await M.deleteComment(null, { commentRef: root.id, expectedRevision: root.revSeq }, as(writer));
    const r = await run(pageQuery(50, 0), as(admin));
    expect(r.errors).toBeUndefined();
    const thread = (r.data as any).commentThreads.items[0];
    expect(thread.replyCount).toBe(1);
    expect(thread.repliesPage.total).toBe(thread.replyCount);
    expect(thread.repliesPage.items.map((x: any) => x.body)).toEqual(['r2']);
  });

  it('an unauthorized caller gets an empty page with total 0, never a reply', async () => {
    const root = await M.createComment(null, { targetRef: targetId, body: 'root' }, as(writer));
    await M.replyToComment(null, { commentRef: root.id, body: 'secret reply' }, as(admin));
    // The thread value a reader holds is only ever produced for a readable target; a page asked of one whose target the caller
    // may not read answers as the old field would have been unreachable: nothing.
    const CommentThread = (resolvers as unknown as { CommentThread: Record<string, (t: unknown, a: unknown, c: Context) => Promise<any>> }).CommentThread;
    const thread = { root: { id: root.id, memoryId, target: { id: targetId, memoryId } }, replies: [], replyCount: 1 };
    const page = await CommentThread.repliesPage!(thread, { limit: 20 }, as(outsider));
    expect(page).toEqual({ items: [], total: 0, hasMore: false });
    const ok = await CommentThread.repliesPage!(thread, { limit: 20 }, as(admin));
    expect(ok.total).toBe(1);
  });
});
