/**
 * amalit-server#9745 — `CommentActorRef.urn` carries a person's canonical URN (`<scheme>:user:<handle>`, cor:urn:010:01; today `ama:user:<handle>`) built by the
 * shared builder (`userUrn`) from the SAME handle the ref returns, in the one place every user ref goes through (`loadCommentActor`).
 * Null for a handle that cannot form a URN, for an erased person, and for a caller the ref is withheld from. A worker, an Agent and an
 * App answer as before. Read on the two surfaces the portal uses: a comment's author and the App's question deciders.
 *
 * The invariant every row holds: a ref never gives out more than it did. The URN is a function of `ref.handle` and of nothing else, so
 * wherever the handle was hidden the URN is.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { loadCommentActor } from '../../../../core/api/graphql/schema/resolvers.comments.js';
import { userUrn } from '../../../../auth/lib/userHandle.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const ctx = (userId?: string, roles: Context['roles'] = ['READER']): Context => ({ workerCredential: null, db, userId, roles });
let n = 0;
let api: ApolloServer<Context>;
const who = {} as Record<'ada' | 'legacy' | 'erased' | 'caller' | 'outsider' | 'merged' | 'lookalike', { id: string; handle: string }>;
const ids = {} as Record<'app' | 'agent' | 'worker' | 'memory' | 'target', string>;
let adminCtx: Context;

const run = async (query: string, c: Context, variables: Record<string, unknown> = {}) => {
  const r = await api.executeOperation({ query, variables }, { contextValue: c });
  if (r.body.kind !== 'single') throw new Error('expected a single result');
  return r.body.singleResult;
};

beforeEach(async () => {
  await cleanDb(db);
  n = Math.floor(Math.random() * 1_000_000);
  let seq = 0;
  const user = (tag: string, handle: string, extra: Record<string, unknown> = {}) =>
    db.user.create({ data: { githubId: 974_500_000 + n * 100 + ++seq, githubUsername: `u9745-${tag}-${n}`, handle, name: tag, roles: ['READER'], ...extra } });
  who.ada = await user('ada', `ada-${n}`);
  // A grandfathered legacy handle that cannot form a URN (a space): the ref still returns it, as before.
  who.legacy = await user('legacy', `legacy handle ${n}`);
  // What erasure leaves behind (deleteUser.ts: the row is kept, handle `deleted-<12 hex>`, name null, deletedAt set).
  who.erased = await user('erased', `deleted-${(n + 0xabcdef000000).toString(16).slice(-12)}`, { name: null, deletedAt: new Date() });
  who.caller = await user('caller', `caller-${n}`);
  // #9764: a signed-in person who shares no organization with anyone above: the ref names Ada to them (a handle) but not her name.
  who.outsider = await user('outsider', `outsider-${n}`);
  // #9764: what a merge leaves of its source (mergeUsers.ts: handle `merged-<16 hex>`, NOT soft-deleted, a user_merges row), and a live person
  // whose handle only looks like it (no merge row), which keeps its URN.
  const hex16 = (k: number) => (n * 10 + k).toString(16).padStart(16, '0');
  who.merged = await user('merged', `merged-${hex16(1)}`, { name: null });
  who.lookalike = await user('lookalike', `merged-${hex16(2)}`);
  await db.userMerge.create({ data: { sourceUserId: who.merged.id, targetUserId: who.ada.id } });
  const org = await db.organization.create({ data: { id: generateId(), name: 'U9745', urn: `u9745-${n}.example` } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: who.ada.id, role: 'ADMIN' },
    { organizationId: org.id, userId: who.legacy.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: who.caller.id, role: 'READER' },
  ] });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App 9745', urn: `u9745-${n}.example:app`,
    questionDefaultDeciders: [who.ada.id, who.legacy.id] } });
  const memory = await M.createMemory(null, { orgRef: org.id, name: 'discussion' }, ctx(who.ada.id));
  await db.memory.update({ where: { id: memory.id }, data: { visibility: 'PUBLIC' } });
  const appMemory = await M.createMemory(null, { orgRef: org.id, name: 'app-shared' }, ctx(who.ada.id));
  await db.memory.update({ where: { id: appMemory.id }, data: { appId: app.id, class: 'app', visibility: null } });
  await db.appMember.createMany({ data: [who.ada, who.caller].map((u) => ({ appId: app.id, userId: u.id, role: 'member' })) });
  const target = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'e:1', name: 'T', abstract: 'a', content: 'b' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Agent 9745' }, ctx(who.ada.id));
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Worker 9745', slug: 'w9745' } });
  Object.assign(ids, { app: app.id, agent: agent.id, worker: worker.id, memory: memory.id, target: target.id });
  adminCtx = ctx(who.ada.id);
  api = new ApolloServer<Context>({ typeDefs, resolvers });
  await api.start();
});

afterEach(async () => { await api?.stop(); });

describe('#9745 the person ref carries the user URN, from the handle it returns and nothing else', () => {
  it('a person with a handle: the canonical user URN, the same value the shared builder gives', async () => {
    const ref = await loadCommentActor(ctx(who.caller.id), 'user', who.ada.id);
    expect(ref).toMatchObject({ id: who.ada.id, handle: who.ada.handle, urn: `ama:user:${who.ada.handle}` });
    expect(ref?.urn).toBe(userUrn(ref?.handle));
  });

  it('a handle that cannot form a URN (a legacy row): the handle comes back as before, the URN is null', async () => {
    expect(userUrn(who.legacy.handle), 'harness control: the legacy handle is not URN-legal').toBeNull();
    const ref = await loadCommentActor(ctx(who.caller.id), 'user', who.legacy.id);
    expect(ref).toMatchObject({ id: who.legacy.id, handle: who.legacy.handle, urn: null });
  });

  it('an erased person: null, though the kept row still has a handle that would form a URN', async () => {
    expect(userUrn(who.erased.handle), 'harness control: the tombstone handle alone WOULD form a URN').not.toBeNull();
    const ref = await loadCommentActor(ctx(who.caller.id), 'user', who.erased.id);
    expect(ref?.id).toBe(who.erased.id);
    expect(ref?.urn).toBeNull();
  });

  // #9764 (the portal relies on this): the URN follows the handle, not the name. Whoever is told the handle is told the URN, whether or not they may see the name.
  it('a signed-in person who cannot see the name (no shared organization) still gets the handle and the URN, the name null', async () => {
    const ref = await loadCommentActor(ctx(who.outsider.id), 'user', who.ada.id);
    expect(ref).toEqual({ id: who.ada.id, name: null, handle: who.ada.handle, urn: `ama:user:${who.ada.handle}` });
  });

  it('an App-key caller (no user) likewise: the handle and the URN, the name null', async () => {
    const ref = await loadCommentActor({ workerCredential: null, db, appId: ids.app, roles: [] } as Context, 'user', who.ada.id);
    expect(ref).toEqual({ id: who.ada.id, name: null, handle: who.ada.handle, urn: `ama:user:${who.ada.handle}` });
  });

  it('a co-member sees the name too, and the URN is the same value (the name does not decide it)', async () => {
    const ref = await loadCommentActor(ctx(who.caller.id), 'user', who.ada.id);
    expect(ref).toEqual({ id: who.ada.id, name: 'ada', handle: who.ada.handle, urn: `ama:user:${who.ada.handle}` });
  });

  // #9764: a merge leaves its source as a tombstone like an erased person (handle `merged-<16 hex>`, name null), but does not soft-delete it:
  // the merge row is what says it. Its URN would name a dead account, so it is withheld as an erased person's is; the handle still comes back.
  it('a person emptied by a merge: the handle comes back, the URN is null (the tombstone is the merge row, not the deletedAt)', async () => {
    const row = await db.user.findUniqueOrThrow({ where: { id: who.merged.id } });
    expect(row.deletedAt, 'harness control: a merge does not soft-delete the source').toBeNull();
    expect(userUrn(who.merged.handle), 'harness control: the tombstone handle alone WOULD form a URN').not.toBeNull();
    const ref = await loadCommentActor(ctx(who.caller.id), 'user', who.merged.id);
    expect(ref).toEqual({ id: who.merged.id, name: null, handle: who.merged.handle, urn: null });
  });

  it('a live person whose handle only looks like a merge tombstone (no merge row) keeps the URN', async () => {
    const ref = await loadCommentActor(ctx(who.caller.id), 'user', who.lookalike.id);
    expect(ref).toMatchObject({ handle: who.lookalike.handle, urn: `ama:user:${who.lookalike.handle}` });
  });

  it('a caller the ref is withheld from (no user, no App key) is told nothing: no ref, so no URN', async () => {
    expect(await loadCommentActor(ctx(undefined, []), 'user', who.ada.id)).toBeNull();
  });

  it('a worker, an Agent and an App answer as before: the URN of their own read, the handle null', async () => {
    const worker = await loadCommentActor(adminCtx, 'worker', ids.worker);
    const agent = await loadCommentActor(adminCtx, 'agent', ids.agent);
    const app = await loadCommentActor(adminCtx, 'app', ids.app);
    expect(worker).toMatchObject({ id: ids.worker, handle: null });
    expect(worker?.urn).toMatch(/^ama:worker:/);
    expect(agent).toMatchObject({ id: ids.agent, handle: null });
    expect(agent?.urn).toMatch(/^ama:agent:/);
    expect(app).toMatchObject({ id: ids.app, handle: null });
    expect(app?.urn).toMatch(/^ama:app:/);
  });
});

describe('#9745 on the two surfaces, through the executed schema', () => {
  it('the App\'s question deciders: a person with a handle shows the URN; the legacy handle shows none; the rest is as before', async () => {
    const r = await run(`query($a:ID!){ appQuestionDeciders(appRef:$a){ deciders { id handle name urn } } }`, ctx(who.caller.id), { a: ids.app });
    expect(r.errors).toBeUndefined();
    const deciders = (r.data as any).appQuestionDeciders.deciders as Array<{ id: string; handle: string; urn: string | null }>;
    const byId = new Map(deciders.map((d) => [d.id, d]));
    expect(byId.get(who.ada.id)).toMatchObject({ handle: who.ada.handle, urn: `ama:user:${who.ada.handle}` });
    expect(byId.get(who.legacy.id)).toMatchObject({ handle: who.legacy.handle, urn: null });
  });

  it('a comment author: the same, and an erased author shows no URN', async () => {
    const made = await M.createComment(null, { targetRef: ids.target, body: 'Looks off' }, ctx(who.ada.id));
    const q = `query($t:ID!){ commentThreads(targetRef:$t){ items { root { id author { kind user { id handle urn } } } } } }`;
    const authorOf = async (c: Context) => {
      const r = await run(q, c, { t: ids.target });
      expect(r.errors).toBeUndefined();
      return (r.data as any).commentThreads.items.find((i: any) => i.root.id === made.id).root.author.user;
    };
    expect(await authorOf(ctx(who.caller.id))).toEqual({ id: who.ada.id, handle: who.ada.handle, urn: `ama:user:${who.ada.handle}` });
    // The author is erased afterwards (the row is kept; the handle becomes the tombstone): the comment still names the row, with no URN.
    await db.user.update({ where: { id: who.ada.id }, data: { handle: 'deleted-aaaaaaaaaaaa', name: null, deletedAt: new Date() } });
    const after = await authorOf(ctx(who.caller.id));
    expect(after.id).toBe(who.ada.id);
    expect(after.urn).toBeNull();
  });
});
