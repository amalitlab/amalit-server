/**
 * #8793, on the real read: a team-chat page charges the request's URN-text budget for what the client sent, not once per
 * message it serves.
 *
 * Each message's `urn` is emitted from its row's stored memory urn. While emission was counted, the charge grew with the
 * page, so a read of enough messages ran the budget out and every later message logged "needs repair". This is also the
 * builder's stop rule: if the charge still grew with the page once emission is uncounted, client text alone could spend
 * the budget on a read served today, and the rethrow in `safeEmit` would turn that read into a refusal.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { LIST_PAGE_MAX } from '../../shared/api/graphql/listTake.js';
import { urnTextUsed, withUrnTextBudget } from '../../shared/lib/urnTextBudget.js';
import { ensureChannelWithRoot } from '../../modules/platform/lib/channels.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let reader: { id: string };
let app: { id: string };
let memoryUrn: string;
let warn: MockInstance<typeof console.warn>;

const QUERY = 'query($app:ID!,$limit:Int){teamChatMessages(appRef:$app,limit:$limit,advanceReadState:false){items{seq urn}}}';

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'b8793', urn: `b8793-${suffix}.com` } });
  reader = await db.user.create({ data: { id: generateId(), githubId: 879_300, githubUsername: `b8793-${suffix}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: reader.id, role: 'ADMIN' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  memoryUrn = `${org.urn}:team-shared`;
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: memoryUrn, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id } });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: reader.id, asDefaultOfAppId: app.id });
  await db.node.createMany({
    data: Array.from({ length: LIST_PAGE_MAX }, (_, i) => ({
      id: generateId(), memoryId: memory.id, loc: `chats:team:messages:b${i + 1}`, name: `b${i + 1}`, nodeType: 'chat-message',
      seq: i + 1, messageChannelId: made.channel.id, content: `m${i + 1}`, data: { authorUserId: reader.id, authorName: 'bulk', mentions: [] },
    })) as never,
  });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

async function read(limit: number, budget: number): Promise<{ used: number; urns: string[]; errors: unknown }> {
  const api = new ApolloServer<Context>({ typeDefs, resolvers });
  try {
    let used = -1;
    const res = await withUrnTextBudget(budget, async () => {
      const r = await api.executeOperation({ query: QUERY, variables: { app: app.id, limit } }, { contextValue: { db, userId: reader.id, roles: ['READER'] } as Context });
      used = urnTextUsed() ?? -1;
      return r;
    });
    if (res.body.kind !== 'single') throw new Error('unexpected response');
    const items = (res.body.singleResult.data?.teamChatMessages as { items: Array<{ urn: string | null }> } | undefined)?.items ?? [];
    return { used, urns: items.map((m) => m.urn ?? ''), errors: res.body.singleResult.errors };
  } finally {
    await api.stop();
  }
}

describe('#8793: a team-chat page charges what the client sent, not once per message', () => {
  it(`a page of ${LIST_PAGE_MAX} messages charges exactly what a page of 2 does`, async () => {
    const small = await read(2, 1e9);
    const full = await read(LIST_PAGE_MAX, 1e9);
    expect(small.urns).toHaveLength(2);
    expect(full.urns).toHaveLength(LIST_PAGE_MAX);
    expect(full.used).toBe(small.used);
  });

  it('under a budget just above that charge, the full page is served with every urn strict and no log line', async () => {
    const { used } = await read(2, 1e9);
    const full = await read(LIST_PAGE_MAX, used + 1);
    expect(full.errors).toBeUndefined();
    expect(full.urns).toHaveLength(LIST_PAGE_MAX);
    for (const urn of full.urns) expect(urn).toMatch(new RegExp(`^hrn:node:${memoryUrn.replace(/\./g, '\\.')}:chats:team:messages:b\\d+$`));
    expect(warn.mock.calls.filter((c) => /safeUrnEmit|needs repair/.test(c.map(String).join(' ')))).toEqual([]);
  });
});
