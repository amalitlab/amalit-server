/**
 * hadron-internal#139 — the same rule (cor:acl:070:01) read end to end, through the executed schema as a stranger:
 * a comment's author comes back with the handle and a null name, and no error (the ticker fields are pinned on the field
 * resolvers in resolvers.tickerActorName.internal139.test.ts: a stranger cannot read a team App's ticker through the schema).
 * A render check of the MCP ticker line (`renderTicker`, not the tool handler): it names a subscriber by its worker, never
 * by the creator's name (or the word null).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { teamChatMutations } from '../../../../platform/api/graphql/schema/resolvers.teamChat.js';
import { renderTicker } from '../../../mcp/tickerTools.js';

const M = resolvers.Mutation as any;
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ctx = (userId?: string, roles: Context['roles'] = ['READER']): Context => ({ workerCredential: null, db, userId, roles });
let n = 0;
let author: { id: string; handle: string };
let stranger: { id: string };
let memoryId: string;
let tickerId: string;
let api: ApolloServer<Context>;

const run = async (query: string, c: Context, variables: Record<string, unknown> = {}) => {
  const r = await api.executeOperation({ query, variables }, { contextValue: c });
  if (r.body.kind !== 'single') throw new Error('unexpected body');
  return r.body.singleResult;
};

beforeEach(async () => {
  await cleanDb(db);
  vi.spyOn(teamChatMutations, 'createTeamChatMessage').mockResolvedValue({} as never);
  n = Math.floor(Math.random() * 1_000_000);
  let seq = 0;
  const user = (tag: string, extra: Record<string, unknown> = {}) =>
    db.user.create({ data: { githubId: 820_000_000 + n * 100 + ++seq, githubUsername: `e139-${tag}-${n}`, roles: ['READER'], ...extra } });
  author = (await user('author', { handle: `author-${n}`, name: 'Ada Author' })) as never;
  stranger = await user('stranger');
  const org = await db.organization.create({ data: { id: generateId(), name: 'E139', urn: `e139-${n}.example` } });
  const other = await db.organization.create({ data: { id: generateId(), name: 'E139 other', urn: `e139o-${n}.example` } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: author.id, role: 'ADMIN' },
    { organizationId: other.id, userId: stranger.id, role: 'READER' },
  ] });
  // The memory is PUBLIC so the stranger can read it while sharing no organization with its author.
  const memory = await M.createMemory(null, { orgRef: org.id, name: 'discussion' }, ctx(author.id));
  await db.memory.update({ where: { id: memory.id }, data: { visibility: 'PUBLIC' } });
  memoryId = memory.id;
  // A ticker owned by the author, with one worker subscription the author created.
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(author.id));
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'E', urn: `${org.urn}:e` } });
  const worker = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Ada Worker', slug: 'ada-worker', heldByUserId: author.id, heldAt: new Date() },
    select: { id: true },
  });
  const ticker = await M.createTicker({}, { appRef: app.id, input: { name: 'Watched', cadenceSeconds: 600 } }, ctx(author.id));
  await M.subscribeWorker({}, { tickerRef: ticker.id, workerRef: worker.id }, ctx(author.id));
  tickerId = ticker.id;
  api = new ApolloServer<Context>({ typeDefs, resolvers });
  await api.start();
});

afterEach(async () => {
  // Mocks first, and `?.`: a setup that failed before the server started must neither hide its error nor leak the spy.
  vi.restoreAllMocks();
  await api?.stop();
});

describe('hadron-internal#139: end to end, as a stranger', () => {
  it('a comment author is returned with a null name, the handle, and no error', async () => {
    const target = await db.node.create({ data: { id: generateId(), memoryId, loc: 'e:1', name: 'T', abstract: 'a', content: 'b' } });
    const made = await M.createComment(null, { targetRef: target.id, body: 'Looks off' }, ctx(author.id));
    const q = `query($t:ID!){ commentThreads(targetRef:$t){ items { root { id author { kind user { id handle name } } } } } }`;
    const asStranger = await run(q, ctx(stranger.id), { t: target.id });
    expect(asStranger.errors).toBeUndefined();
    const item = (asStranger.data as any).commentThreads.items.find((i: any) => i.root.id === made.id);
    expect(item, 'the stranger is served the comment thread').toBeDefined();
    expect(item.root.author.kind).toBe('USER');
    expect(item.root.author.user).toEqual({ id: author.id, handle: author.handle, name: null });
    const asAuthor = await run(q, ctx(author.id), { t: target.id });
    expect(asAuthor.errors).toBeUndefined();
    expect((asAuthor.data as any).commentThreads.items.find((i: any) => i.root.id === made.id).root.author.user.name).toBe('Ada Author');
  });

  it('the rendered MCP ticker line names the subscriber by its worker, not by the creator, and never as null', async () => {
    const row = await db.ticker.findUniqueOrThrow({ where: { id: tickerId } });
    const line = await renderTicker(row as never, ctx(stranger.id));
    expect(line).toMatch(/subscribers: Ada Worker\b/);
    expect(line).not.toContain('Ada Author');
    expect(line).not.toMatch(/\bnull\b/);
    expect(line).toMatch(new RegExp(`owner hrn:user:${escapeRegExp(author.handle)}\\b`));
  });
});
