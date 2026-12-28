/**
 * hadron-server#7101 — the world the database-operation budget is measured in, and the requests it measures.
 *
 * THE SEED (its size is part of the baseline: change it and the baseline is rebuilt by hand, with the reason in the PR):
 * - one organization with one team App, which installs two Agents of the organization; a second organization with one
 *   Agent neither caller manages (since #7039 that is what makes a platform admin's read gate build the whole access map);
 * - WORKERS workers of the App (20, then 40 for the per-worker rows), all registered on one host; the platform admin
 *   holds two of them, the member one, the rest are held by no one;
 * - the App's team channel, which every worker watches, with CHAT_MESSAGES messages: every fifth one mentions the
 *   member's worker, the others mention the workers in turn (so every worker has a delivery batch due);
 * - TASKS tasks, every fourth one assigned to a worker in turn (their creation writes the team events the event read
 *   pages through);
 * - a knowledge memory with a small node, and a large one (LARGE_EDGES outgoing edges, LARGE_COMMENTS open comment
 *   threads, DEEP_LEVELS levels below it).
 *
 * THE CALLERS: a platform ADMIN who is a member of the App and holds workers, and a plain member of the organization and
 * the App who holds one worker, each through a user API key; the same member as a WORKER SESSION (#7188: that key plus
 * the `X-Amalit-Session` header naming an open session bound to the member's worker, the way an agent's CLI sends every
 * request, so the session binding of `bindPresentedSession` is counted); and the host's App key (scopes attention:deliver and
 * host:operate), the only caller of the host poller's reads in production. Every request goes through the real
 * credential path and the production schema, resolvers and request-cache plugin, inside a work scope; the count is that
 * scope's `dbOps` (#7097: Prisma operations, not SQL statements), the number each request line logs.
 */
import { createHash, randomBytes } from 'node:crypto';
import { ApolloServer } from '@apollo/server';
import type { Request } from 'express';
import { db } from '../../shared/integrations/db/client.js';
import { drainNodeUsage } from '../../shared/lib/pendingUsageWrites.js';
import { newWorkScope, runInWorkScope } from '../../shared/lib/telemetry/workScope.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../modules/auth/middleware/auth.js';
import { ensureChannelWithRoot } from '../../modules/platform/lib/channels.js';
import { appendChatMessage } from '../../modules/platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../modules/core/lib/nodeCrypto.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { joinHostForKey } from '../../modules/team/test/agentTeamHost.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { testContext } from '../../modules/core/test/testContext.js';
import { resolveAuthContextWithStatus } from '../../modules/platform/lib/requestSessionBinding.js';
import { requestReadCachesPlugin } from '../api/graphql/requestReadCachesPlugin.js';
import { COMMENT_SUMMARIES, GET_NODE, LIVE_REVISIONS, RESOLVE_URN } from './nodeGetStatements7053.fixture.js';
import { expandRulesToMembers } from '../../modules/platform/test/expandRules.js';
import {
  ACK_DELIVERY_BATCHES, CHAT_READ_HEAD, CHAT_READ_PAGE, DELIVERY_BATCHES, DUE_WAKES, EVENTS_PAGE, TASK_LIST, TEAM_ROSTER,
} from './dbOpsBudget7101.documents.js';

export const WORKERS = 20;
export const MORE_WORKERS = 20;
export const CHAT_MESSAGES = 300;
export const TASKS = 200;
export const LARGE_EDGES = 60;
export const LARGE_COMMENTS = 20;
export const DEEP_LEVELS = 6;
/** The host poller's page sizes (hadron-cli internal/cmd/team/host_wakes.go and host_delivery.go). */
const POLLER_PAGE = 200;
const WAKE_ACCEPTS = ['MENTION', 'TICK', 'TASK', 'STOP'];

const M = resolvers.Mutation as any;
const id = (name: string) => createHash('sha256').update(`7101:${name}`).digest('hex').slice(0, 32);
const ORG = 'org7101';
const SMALL_URN = `hrn:node:${ORG}:notes:docs:small`;
const LARGE_URN = `hrn:node:${ORG}:notes:docs:large`;

export type Caller = 'platform-admin' | 'member' | 'member-session' | 'host-key';

export interface World {
  appId: string;
  keys: Record<Caller, string>;
  /** The session a caller names in `X-Amalit-Session`, for the callers that are worker sessions (#7188). */
  sessions: Partial<Record<Caller, string>>;
  /** The worker whose mentions the caller reads (`team chat read --mentions-me`). */
  ownWorker: Record<'platform-admin' | 'member' | 'member-session', string>;
  workers: number;
  /** Messages the session acknowledgement has added to the channel (each needs an id of its own). */
  mentionsMade: number;
}

const userKey = (who: string) => `hdr_user_${createHash('sha256').update(`7101:key:${who}`).digest('hex')}`;

async function apiUser(who: string, roles: string[]): Promise<{ userId: string; key: string }> {
  const userId = id(`user:${who}`);
  await db.user.create({ data: { id: userId, handle: `u7101-${who}`, name: who, email: `${who}@test.invalid`, roles: roles as never } });
  const key = userKey(who);
  await db.userApiKey.create({ data: {
    id: id(`key:${who}`), userId, keyHash: createHash('sha256').update(key).digest('hex'), keyPreview: key.slice(-4),
    oauthScopes: [], label: 'dbops', issuedVia: 'portal', createdBy: userId,
  } });
  return { userId, key };
}

type Channel = { id: string; memoryId: string; loc: string; chatRootNodeId: string };

/** One message of the team channel, from a person, mentioning `mentions` (worker tokens). */
async function say(ch: Channel, n: number, mentions: string[]): Promise<void> {
  const enc = await getMemoryEncryptionInfo(db, ch.memoryId);
  await appendChatMessage(db, { id: ch.chatRootNodeId, memoryId: ch.memoryId, loc: ch.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({ data: {
      id: id(`message:${n}`), memoryId: ch.memoryId, loc: `${ch.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq,
      messageChannelId: ch.id, content: `message ${n} ${mentions.map((m) => `@${m}`).join(' ')}`,
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, n)), data: { authorName: 'Ada', mentions },
    } }), { asChannel: true });
}

/** The seeded worker the plain member holds, and whose session the `member-session` caller sends. */
const MEMBER_WORKER = 2;
const workerName = (i: number) => `W${String(i).padStart(2, '0')}`;
const tokenOf = (i: number) => workerName(i).toLowerCase();

/** Builds the world at {@link WORKERS} workers. */
export async function seedWorld(): Promise<World> {
  const admin = await apiUser('admin', ['ADMIN']);
  const member = await apiUser('member', ['READER']);
  const org = id('org');
  await db.organization.create({ data: { id: org, urn: ORG, name: 'Org 7101' } });
  for (const u of [admin, member]) await db.orgMember.create({ data: { id: id(`orgMember:${u.userId}`), organizationId: org, userId: u.userId, role: 'READER' } });
  const app = id('app');
  await db.app.create({ data: { id: app, organizationId: org, urn: `${ORG}:team`, name: 'team' } });
  for (const u of [admin, member]) await db.appMember.create({ data: { appId: app, userId: u.userId, role: 'member' } });

  const memory = (name: string, data: Record<string, unknown>) => db.memory.create({ data: {
    id: id(`memory:${name}`), organizationId: org, urn: `${ORG}:${name}`, name, ...data,
  } as never });
  for (const agent of ['first', 'second']) {
    await memory(`${agent}-system`, { class: 'system' });
    await db.agent.create({ data: { id: id(`agent:${agent}`), organizationId: org, urn: `${ORG}:${agent}`, name: agent, systemMemoryId: id(`memory:${agent}-system`) } });
    await db.appAgent.create({ data: { appId: app, agentId: id(`agent:${agent}`), createdAt: new Date(agent === 'first' ? 1 : 2) } });
  }
  // The #7039 trigger: a live Agent the platform admin does not manage.
  const foreign = id('org:foreign');
  await db.organization.create({ data: { id: foreign, urn: 'org7101-foreign', name: 'Foreign' } });
  await db.memory.create({ data: { id: id('memory:foreign-system'), organizationId: foreign, urn: 'org7101-foreign:system', name: 'system', class: 'system' } as never });
  await db.agent.create({ data: { id: id('agent:foreign'), organizationId: foreign, urn: 'org7101-foreign:agent', name: 'foreign', systemMemoryId: id('memory:foreign-system') } });

  // The host and its key.
  const hostKey = `${APP_KEY_PREFIX}${createHash('sha256').update('7101:host').digest('hex')}`;
  await db.appKey.create({ data: { id: id('appKey'), appId: app, keyHash: hashAppKey(hostKey), keyPreview: hostKey.slice(-4), label: 'orca1' } });
  await joinHostForKey(db, id('appKey'), 'orca1');
  const orgAdmin = await apiUser('org-admin', ['READER']);
  await db.orgMember.create({ data: { id: id('orgMember:org-admin'), organizationId: org, userId: orgAdmin.userId, role: 'ADMIN' } });
  const asOrgAdmin = testContext(db, { userId: orgAdmin.userId, roles: ['READER'] });
  await M.grantAppKeyScope({}, { id: id('appKey'), scope: 'attention:deliver' }, asOrgAdmin);
  await M.grantAppKeyScope({}, { id: id('appKey'), scope: 'host:operate', hostId: 'orca1' }, asOrgAdmin);

  // The team channel every worker watches.
  await memory('team-shared', { class: 'app', appId: app, sharedMemoryOfAgentId: id('agent:first') });
  const made = await ensureChannelWithRoot(db, { memoryId: id('memory:team-shared'), loc: 'chats:team', name: 'team', createdBy: orgAdmin.userId });
  const channel: Channel = { id: made.channel.id, memoryId: id('memory:team-shared'), loc: 'chats:team', chatRootNodeId: made.rootId };

  const world: World = {
    appId: app,
    keys: { 'platform-admin': admin.key, member: member.key, 'member-session': member.key, 'host-key': hostKey },
    sessions: {},
    ownWorker: {
      'platform-admin': id(`worker:${workerName(0)}`), member: id(`worker:${workerName(MEMBER_WORKER)}`), 'member-session': id(`worker:${workerName(MEMBER_WORKER)}`),
    },
    workers: 0,
    mentionsMade: 0,
  };
  const holderOf = (i: number) => (i === 0 || i === 1 ? admin.userId : i === MEMBER_WORKER ? member.userId : null);
  await addWorkers(world, WORKERS, holderOf);
  // #8887: a rule becomes member rows for the Workers that exist when it is written (a seeded Worker is not cast), so the team rule follows them.
  await db.registerEntry.create({ data: { id: id('register:team'), appId: app, channelId: channel.id, role: 'BOTH' } });
  // #7188: the member's worker session, open and bound to the member's own worker (the session binding reads this row).
  world.sessions['member-session'] = id('session:member');
  await db.session.create({ data: { id: id('session:member'), appId: app, userId: member.userId, workerId: world.ownWorker.member, agentId: id('agent:first') } });

  for (let n = 0; n < CHAT_MESSAGES; n++) await say(channel, n, [n % 5 === 0 ? tokenOf(MEMBER_WORKER) : tokenOf(n % WORKERS)]);

  const asAdmin = testContext(db, { userId: admin.userId, roles: ['ADMIN'] });
  for (let t = 0; t < TASKS; t++) {
    await M.createAgentTask({}, { input: {
      appRef: app, title: `task ${t}`, ...(t % 4 === 0 ? { assignee: { worker: id(`worker:${workerName((t / 4) % WORKERS)}`) } } : {}),
    } }, asAdmin);
  }

  await db.memory.create({ data: { id: id('memory:notes'), organizationId: org, urn: `${ORG}:notes`, name: 'notes', class: 'knowledge', visibility: 'ORGANIZATION' } as never });
  const node = (key: string, loc: string, extra: Record<string, unknown> = {}) =>
    db.node.create({ data: { id: id(`node:${key}`), memoryId: id('memory:notes'), loc, name: key, content: `${key} node`, ...extra } as never });
  await node('small', 'docs:small');
  await node('large', 'docs:large', { content: 'x'.repeat(20_000) });
  for (let i = 0; i < LARGE_EDGES; i++) {
    await node(`target${i}`, `docs:target${i}`);
    await db.edge.create({ data: { id: id(`edge:${i}`), memoryId: id('memory:notes'), loc: `docs:large:to${i}`, sourceId: id('node:large'), targetId: id(`node:target${i}`), name: `to ${i}` } });
  }
  for (let i = 0; i < LARGE_COMMENTS; i++) {
    await db.$transaction(async (tx) => {
      await tx.node.create({ data: { id: id(`comment:${i}`), memoryId: id('memory:notes'), loc: `comment-${i}`, name: 'Comment', nodeType: 'comment', content: 'x' } });
      await tx.commentMeta.create({ data: { nodeId: id(`comment:${i}`), targetNodeId: id('node:large'), threadState: 'OPEN', authorKey: `u:author${i}` } });
      await tx.edge.create({ data: {
        id: id(`anchor:${i}`), memoryId: id('memory:notes'), sourceId: id(`comment:${i}`), targetId: id('node:large'), loc: `comment-${i}-anchor`,
        name: 'comment-anchor', governedKind: 'COMMENT_ANCHOR', anchorRevNo: 1, anchorApprovalHash: 'a'.repeat(64),
      } });
    });
  }
  for (let d = 1; d <= DEEP_LEVELS; d++) await node(`deep${d}`, ['docs:large', ...Array.from({ length: d }, (_, i) => `l${i}`)].join(':'));
  return world;
}

const teamChannel = async (): Promise<Channel> =>
  await db.channel.findFirstOrThrow({ where: { memoryId: id('memory:team-shared') }, select: { id: true, memoryId: true, loc: true, chatRootNodeId: true } }) as unknown as Channel;

/** Adds `count` workers (held as `holderOf` says), registers all of them on the host, and mentions each new one 5 times. */
export async function addWorkers(world: World, count: number, holderOf: (i: number) => string | null = () => null): Promise<void> {
  const from = world.workers;
  for (let i = from; i < from + count; i++) {
    const name = workerName(i);
    await db.memory.create({ data: { id: id(`memory:worker:${name}`), organizationId: id('org'), urn: `${ORG}:worker-${name.toLowerCase()}`, name: `worker-${name}`, class: 'app', appId: world.appId } as never });
    await db.worker.create({ data: {
      ...WORKER_SIGNATURE_DEFAULTS, id: id(`worker:${name}`), appId: world.appId, agentId: id('agent:first'), name, slug: name.toLowerCase(),
      memoryId: id(`memory:worker:${name}`), heldByUserId: holderOf(i), heldAt: holderOf(i) ? new Date(Date.UTC(2026, 11, 1)) : null,
    } });
  }
  world.workers = from + count;
  await expandRulesToMembers(db); // #8887: the Workers that join after the team rule is written are members of what it names
  const keyCtx = await contextOf(world.keys['host-key']);
  await M.registerHost({}, { input: {
    appRef: world.appId, label: 'Orca 1', pollIntervalSeconds: 60,
    workers: Array.from({ length: world.workers }, (_, i) => ({ worker: id(`worker:${workerName(i)}`), family: 'claude', worktrees: [] })),
  } }, keyCtx);
  if (from > 0) {
    const channel = await teamChannel();
    for (let i = from; i < from + count; i++) for (let k = 0; k < 5; k++) await say(channel, 100_000 + i * 10 + k, [tokenOf(i)]);
  }
}

async function contextOf(key: string, sessionId?: string): Promise<Context> {
  const req = { headers: { authorization: `Bearer ${key}`, ...(sessionId ? { 'x-amalit-session': sessionId } : {}) } } as unknown as Request;
  // The production steps as one call (credential, then the `X-Amalit-Session` binding), so their order and arguments cannot drift from the real transports.
  const { auth } = await resolveAuthContextWithStatus(req, db as never);
  // A session that did not bind would silently measure the plain-key path: refuse, loudly.
  if (sessionId && (auth.sessionBindingRefused || auth.sessionId !== sessionId)) throw new Error(`the session ${sessionId} did not bind to its caller`);
  return { ...auth, db } as Context;
}

export const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [requestReadCachesPlugin] });

/**
 * One request: its credential resolution (and, for a worker session, the binding of its session) and its execution, in one
 * work scope. Returns the scope's dbOps and the data.
 */
export async function ask(key: string, query: string, variables: Record<string, unknown>, sessionId?: string): Promise<{ ops: number; data: Record<string, any> }> {
  const scope = newWorkScope('graphql');
  const data = await runInWorkScope(scope, async () => {
    const response = await server.executeOperation({ query, variables }, { contextValue: await contextOf(key, sessionId) });
    if (response.body.kind !== 'single') throw new Error('incremental response');
    const { errors, data } = response.body.singleResult;
    if (errors?.length) throw new Error(`GraphQL errors: ${JSON.stringify(errors)}`);
    return data as Record<string, any>;
  });
  // Work the request started and did not await still counts in its scope, when it finishes: the key's last-use stamp, the
  // usage insert of a node read, DueWakes' alarm work. Each is registered with the usage-write tracker (#7223), so wait for
  // exactly that work, not for the count to stand still: a commit slower than any quiet window was missed (#7216).
  await drainNodeUsage(db);
  return { ops: scope.dbOps, data };
}

/** A measured request: one or more GraphQL requests, as the CLI sends them for one command. */
export interface Request7101 {
  name: string;
  callers: Caller[];
  /** Measured again at WORKERS + MORE_WORKERS workers (Logan, #7101 plan OK, team chat #189586). */
  perWorker: boolean;
  /** The requests of one ask; a mutation that changes state takes the ask's index. */
  steps: (world: World, caller: Caller, ask: number) => Promise<Array<{ name: string; query: string; variables: Record<string, unknown> }>>;
}

const nodeGet = (urn: string, nodeId: string) => async () => [
  { name: 'ResolveUrn', query: RESOLVE_URN, variables: { urn } },
  { name: 'LiveRevisions (urn)', query: LIVE_REVISIONS, variables: { refs: [urn] } },
  { name: 'GetNode', query: GET_NODE, variables: { ref: nodeId } },
  { name: 'LiveRevisions (id)', query: LIVE_REVISIONS, variables: { refs: [nodeId] } },
  { name: 'CommentSummaries', query: COMMENT_SUMMARIES, variables: { refs: [nodeId] } },
];

const USERS: Caller[] = ['platform-admin', 'member'];
/** The callers of a request an agent sends: the two people, and the member as a worker session (#7188). */
const AGENTS: Caller[] = [...USERS, 'member-session'];

/** The batches due now for `caller`, as the poller reads them: a batch is issued to whoever reads it, and only that caller may acknowledge it. */
async function dueBatches(world: World, caller: Caller): Promise<string[]> {
  const { data } = await ask(world.keys[caller], DELIVERY_BATCHES, { appRef: world.appId, first: POLLER_PAGE }, world.sessions[caller]);
  return (data.deliveryBatches.batches as Array<{ id: string }>).map((b) => b.id);
}

export const REQUESTS: Request7101[] = [
  { name: 'node get (small)', callers: AGENTS, perWorker: false, steps: nodeGet(SMALL_URN, id('node:small')) },
  { name: 'node get (large)', callers: AGENTS, perWorker: false, steps: nodeGet(LARGE_URN, id('node:large')) },
  { name: 'task list', callers: AGENTS, perWorker: false, steps: async (w) => [{ name: 'AgentTaskList', query: TASK_LIST, variables: { appRef: w.appId, limit: 20 } }] },
  {
    name: 'chat read', callers: AGENTS, perWorker: false, steps: async (w, caller) => [
      { name: 'TeamChatReadHead', query: CHAT_READ_HEAD, variables: { appRef: w.appId } },
      { name: 'TeamChatReadPage', query: CHAT_READ_PAGE, variables: { appRef: w.appId, sinceSeq: 0, mentionsRef: w.ownWorker[caller as 'member' | 'member-session'], limit: 20 } },
    ],
  },
  { name: 'event read', callers: AGENTS, perWorker: false, steps: async (w) => [{ name: 'AgentTeamEventsPage', query: EVENTS_PAGE, variables: { appRef: w.appId, limit: 20 } }] },
  { name: 'team roster', callers: AGENTS, perWorker: true, steps: async (w) => [{ name: 'TeamRoster', query: TEAM_ROSTER, variables: { appRef: w.appId } }] },
  { name: 'wake poll', callers: ['host-key', 'member-session'], perWorker: true, steps: async (w) => [{ name: 'DueWakes', query: DUE_WAKES, variables: { appRef: w.appId, first: POLLER_PAGE, accepts: WAKE_ACCEPTS } }] },
  { name: 'delivery-batch read', callers: ['host-key', 'member-session'], perWorker: true, steps: async (w) => [{ name: 'DeliveryBatches', query: DELIVERY_BATCHES, variables: { appRef: w.appId, first: POLLER_PAGE } }] },
  {
    // One batch per acknowledgement, as the poller sends it; each ask acknowledges a batch no ask before it touched.
    name: 'acknowledgement', callers: ['host-key', 'member-session'], perWorker: true, steps: async (w, caller) => {
      // A worker session is given its own worker's batch only, and one acknowledgement uses it up: mention that worker again.
      if (w.sessions[caller]) await say(await teamChannel(), 200_000 + w.mentionsMade++, [tokenOf(MEMBER_WORKER)]);
      const [batch] = await dueBatches(w, caller);
      if (!batch) throw new Error('no delivery batch is due: the seed must leave one for every acknowledgement');
      return [{ name: 'AcknowledgeDeliveryBatches', query: ACK_DELIVERY_BATCHES, variables: { batchIds: [batch] } }];
    },
  },
];
