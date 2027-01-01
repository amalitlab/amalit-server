/**
 * #6211 (hrn:node:hadronmemory.com:specs:cor:agt:080:11, which reads the lifecycle through
 * hrn:node:hadronmemory.com:specs:cor:agt:050:10, "A worker's own lifecycle") — the due wakes and the ticker refusal read the worker's EFFECTIVE lifecycle (its own when
 * set, else its Agent's): a worker short-lived by its own lifecycle with no open session is handed no wake and may
 * not be subscribed to a ticker; one long-lived by its own lifecycle under a SHORT_LIVED Agent is woken and may be.
 *
 * The #4234 fixture: Byron is cast from a SHORT_LIVED Agent, Peter from a LONG_LIVED one; both attend the team chat.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { appendChatMessage } from '../../../platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../../core/lib/nodeCrypto.js';
import { computeDueWakes } from './dueWakes.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const MIN = 60_000;
const T0 = new Date();

let org: { id: string; urn: string };
let app: { id: string; organizationId: string | null; ownerUserId: string | null };
let user: { id: string };
let shortAgent: { id: string };
let longAgent: { id: string };
let channel: { id: string; memoryId: string; loc: string; chatRootNodeId: string };
const w: Record<string, { id: string }> = {};

const ctx = (): Context => ({ db, userId: user.id, roles: ['READER'] }) as Context;

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'sl-org', urn: `sl-${suffix}.com` } });
  user = await db.user.create({ data: { id: generateId(), githubId: 42_340_000 + Math.floor(Math.random() * 100_000), githubUsername: `sl-${suffix}`, roles: ['READER'] } });
  shortAgent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Engineer', urn: `${org.urn}:engineer`, visibility: 'ORGANIZATION', lifecycle: 'SHORT_LIVED' } });
  longAgent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Coordinator', urn: `${org.urn}:coordinator`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, organizationId: true, ownerUserId: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId: shortAgent.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: longAgent.id } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
  const memory = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: shortAgent.id },
  });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: user.id, asDefaultOfAppId: app.id });
  channel = { id: made.channel.id, memoryId: memory.id, loc: 'chats:team', chatRootNodeId: made.rootId };
  for (const [name, agentId] of [['Byron', shortAgent.id], ['Peter', longAgent.id]] as const) {
    w[name] = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId, name, slug: name.toLowerCase(), role: 'engineer', heldByUserId: user.id, heldAt: new Date() },
      select: { id: true },
    });
    await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: channel.id, attendeeWorkerId: w[name].id, role: 'BOTH' } });
  }
});

async function say(body: string, mentions: string[]) {
  const enc = await getMemoryEncryptionInfo(db, channel.memoryId);
  return appendChatMessage(db, { id: channel.chatRootNodeId, memoryId: channel.memoryId, loc: channel.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({ data: { id: generateId(), memoryId: channel.memoryId, loc: `${channel.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: channel.id, content: body, data: { mentions } } }),
    { asChannel: true });
}
/** A session for the worker: open (`ended` false) or ended a minute after it started (a finished stint). */
const session = (name: string, ended = false) => {
  const startedAt = new Date(T0.getTime() - 120 * MIN);
  return db.session.create({
    data: {
      id: generateId(), appId: app.id, userId: user.id, workerId: w[name].id, agentId: name === 'Byron' ? shortAgent.id : longAgent.id,
      type: 'DEVELOPER', startedAt, updatedAt: startedAt, ...(ended ? { endedAt: new Date(startedAt.getTime() + MIN) } : {}),
    },
  });
};
const assign = async (name: string) => {
  const t = await db.agentTask.create({ data: { appId: app.id, title: 'Build #4234', ownerUserId: user.id, assigneeWorkerId: w[name].id, assignedAt: new Date(T0.getTime() - 5 * MIN) } });
  await db.agentTeamEvent.create({ data: { appId: app.id, taskId: t.id, type: 'task.assigned', subjectWorkerId: w[name].id, actorUserId: user.id, createdAt: new Date(T0.getTime() - 5 * MIN) } });
  return t;
};
const due = (now = new Date()) =>
  computeDueWakes({ ctx: ctx(), app, reader: { manager: true, userId: user.id }, requester: { userId: user.id }, now });
const dueIds = async (now?: Date) => (await due(now)).wakes.map((x) => x.workerId).sort();

type Lifecycle = 'LONG_LIVED' | 'SHORT_LIVED';
const setOwn = (name: string, lifecycleOverride: Lifecycle | null) => db.worker.update({ where: { id: w[name]!.id }, data: { lifecycleOverride } });
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    return (e as GraphQLError).extensions?.code ?? null;
  }
};

describe('the due wakes (cor:agt:080:11, a stopped short-lived worker is due nothing)', () => {
  it('Byron, long-lived by its own lifecycle under a SHORT_LIVED Agent, with its session ended, is due for a mention', async () => {
    await setOwn('Byron', 'LONG_LIVED');
    await session('Byron', true);
    await say('@byron please look', ['byron']);
    expect(await dueIds(), 'the Agent\'s SHORT_LIVED withheld the wake').toEqual([w.Byron!.id]);
  });

  it('Peter, short-lived by its own lifecycle under a LONG_LIVED Agent, with its session ended, is due nothing', async () => {
    await setOwn('Peter', 'SHORT_LIVED');
    await session('Peter', true);
    await say('@peter please look', ['peter']);
    expect(await dueIds(), 'the override was not read: a stopped short-lived worker was handed a wake').toEqual([]);
  });

  it('cleared, each follows its Agent again', async () => {
    await setOwn('Byron', 'LONG_LIVED');
    await setOwn('Peter', 'SHORT_LIVED');
    await setOwn('Byron', null);
    await setOwn('Peter', null);
    await session('Byron', true);
    await session('Peter', true);
    await say('@byron @peter please look', ['byron', 'peter']);
    expect(await dueIds()).toEqual([w.Peter!.id]);
  });
});

describe('the ticker refusal (TICKER_ON_SHORT_LIVED)', () => {
  it('Peter, short-lived by its own lifecycle, is refused and nothing is written; Byron, long-lived by its own, subscribes', async () => {
    await setOwn('Peter', 'SHORT_LIVED');
    await setOwn('Byron', 'LONG_LIVED');
    const t = await M.createTicker({}, { appRef: app.id, input: { name: 'Engineering', cadenceSeconds: 600 } }, ctx());
    expect(await code(M.subscribeWorker({}, { tickerRef: t.id, workerRef: w.Peter!.id }, ctx()))).toBe('TICKER_ON_SHORT_LIVED');
    expect(await db.tickerSubscription.count({ where: { tickerId: t.id, workerId: w.Peter!.id } })).toBe(0);
    expect(await code(M.subscribeWorker({}, { tickerRef: t.id, workerRef: w.Byron!.id }, ctx())), 'the Agent\'s SHORT_LIVED refused a worker long-lived by its own lifecycle').toBeNull();
  });
});
