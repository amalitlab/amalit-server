/**
 * #9263 (test only; from the reviews of #9204 / #8887): `changeWorkerAgent` calls `channel_member_resync_worker`, so a Worker moved to
 * another Agent becomes a member of the Channels the rules give its NEW Agent (a new row starting at the Channel's head) and leaves the
 * Channels only its OLD Agent's rules gave it. Before this file, removing that call left every test green.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { appendChatMessage } from '../../../platform/lib/chatRoot.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { addInstallWorker } from '../../../platform/test/installWorker.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { getMemoryEncryptionInfo } from '../../../core/lib/nodeCrypto.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
const M = resolvers.Mutation as any;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let org: { id: string; urn: string };
let app: { id: string; urn: string };
let agentId: string;
let manager: { id: string };
let kit: { id: string };
let rook: { id: string };
let team: { id: string; memoryId: string; loc: string; chatRootNodeId: string };
let other: { id: string };
let n = 0;

const earlier = (ms: number) => new Date(Date.now() - ms);
const worker = (name: string | null, extra: Record<string, unknown> = {}, forApp = app.id, forAgent = agentId) =>
  db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: forApp, agentId: forAgent, name, slug: name ? name.toLowerCase() : generateId(), ...extra },
    select: { id: true },
  });
const memberOf = (workerId: string, channelId = team.id) => db.channelMember.findFirst({ where: { channelId, workerId } });
const rule = (data: Record<string, unknown>) => db.registerEntry.create({ data: { id: generateId(), channelId: other.id, ...data } as any });
const channelsOf = async (workerId: string) =>
  (await db.channelMember.findMany({ where: { workerId, removedAt: null, active: true }, select: { channelId: true } })).map((m) => m.channelId).sort();

async function say(body: string, mentions: string[] = []) {
  const enc = await getMemoryEncryptionInfo(db, team.memoryId);
  return appendChatMessage(db, { id: team.chatRootNodeId, memoryId: team.memoryId, loc: team.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({ data: { id: generateId(), memoryId: team.memoryId, loc: `${team.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: team.id, content: body, tags: [], data: { mentions } } }),
    { asChannel: true });
}

beforeEach(async () => {
  await cleanDb(db);
  n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Reg', urn: `reg-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 87_000_000 + n, githubUsername: `rg-m-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent', personaRole: 'server-engineer' }, ctx(manager.id))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId } });
  kit = await worker('Kit', { createdAt: earlier(2 * 3600_000) });
  rook = await worker('Rook', { createdAt: earlier(3600_000) });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agentId } });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: manager.id, asDefaultOfAppId: app.id });
  team = { id: made.channel.id, memoryId: memory.id, loc: 'chats:team', chatRootNodeId: made.rootId };
  other = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:other', name: 'other', createdBy: manager.id })).channel;
  // Start with no rules and no members: the default Channel's install row (written when it is made) and what it covered are not under test.
  await db.registerEntry.deleteMany();
  await db.channelMember.deleteMany();
});

describe('#9263 changeWorkerAgent resyncs the moved Worker\'s Channel memberships to the new Agent\'s rules', () => {
  it('gains the new Agent\'s rule Channels at their head, leaves those only the old Agent\'s rules gave it, and keeps the shared ones', async () => {
    const second = (await M.createAgent({}, { orgRef: org.id, name: 'Second', personaRole: 'server-engineer' }, ctx(manager.id))).id as string;
    await db.appAgent.create({ data: { appId: app.id, agentId: second } });
    await addInstallWorker(db, app.id, agentId); // the old install keeps a Worker when Kit moves (WORKER_LAST_OF_INSTALL)
    const third = (await ensureChannelWithRoot(db, { memoryId: team.memoryId, loc: 'chats:third', name: 'third', createdBy: manager.id })).channel;
    // `team` has a head to start at; no rule covers Kit there yet.
    await say('one'); await say('two'); await say('three');
    const head = (await db.channel.findUniqueOrThrow({ where: { id: team.id } })).lastSeq;
    expect(head).toBeGreaterThan(0);
    await rule({ appId: app.id, channelId: other.id, attendeeAgentId: agentId }); // only the old Agent's rule
    await rule({ appId: app.id, channelId: third.id }); // everyone: both Agents' Workers
    await rule({ appId: app.id, channelId: team.id, attendeeAgentId: second }); // only the new Agent's rule
    expect(await channelsOf(kit.id)).toEqual([other.id, third.id].sort());

    await M.changeWorkerAgent({}, { workerRef: kit.id, agentRef: second }, ctx(manager.id));

    expect(await channelsOf(kit.id)).toEqual([team.id, third.id].sort());
    expect(await memberOf(kit.id, team.id)).toMatchObject({ active: true, removedAt: null, lastSeenSeq: head });
    const left = await memberOf(kit.id, other.id);
    expect(left?.removedAt).not.toBeNull();
    expect(await memberOf(kit.id, third.id)).toMatchObject({ active: true, removedAt: null });
  });
});
