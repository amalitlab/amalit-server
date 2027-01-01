import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../modules/platform/lib/channels.js';
import { appendChatMessage } from '../../modules/platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../modules/core/lib/nodeCrypto.js';
import { deriveEdgeLoc } from '../../modules/core/lib/edgeLoc.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';

// #8892 (#6382 slice C7a; QAFQ = a; D-2026-12-11-002 and -004): a memory's Channels go with the memory's own acts.
// Delete soft-deletes them; merge moves them with their nodes (same Channel id, members kept) after refusing what the
// target cannot take; transfer carries them; clone copies the Channel rows without members.

const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
const as = (id: string): Context => ({ workerCredential: null, db, userId: id, roles: [], clientId: `github:${id}` }) as Context;

let org: { id: string; urn: string };
let beta: { id: string; urn: string };
let admin: { id: string };
let other: { id: string };
let src: { id: string; urn: string };
let tgt: { id: string; urn: string };

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'OK';
  } catch (e) {
    return String((e as { extensions?: { code?: string } }).extensions?.code ?? (e as Error).message);
  }
}

const mkNode = (memoryId: string, loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, ...extra } });

/** A message posted the way the Channel operation posts one: a `chat-message` with the Channel's next `seq`. */
async function post(memoryId: string, rootId: string, loc: string) {
  return appendChatMessage(db, { id: rootId, memoryId, loc }, await getMemoryEncryptionInfo(db, memoryId), async ({ tx, seq, msgNum }) =>
    tx.node.create({ data: { id: generateId(), memoryId, loc: `${loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq } }),
  { asChannel: true });
}

async function channelIn(memoryId: string, loc = 'chats:team') {
  const { channel } = await ensureChannelWithRoot(db, { memoryId, loc, name: loc.split(':').pop()!, createdBy: admin.id });
  await post(memoryId, channel.chatRootNodeId, loc);
  await db.channelMember.create({ data: { channelId: channel.id, userId: admin.id } });
  return channel;
}

/** A Worker of an Agent installed in an App of the org, added as a member of the Channel (a member that is not a person). */
async function workerMember(channelId: string) {
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'w', urn: `${org.urn}:w${generateId().slice(-6)}` } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'a', urn: `${org.urn}:a${generateId().slice(-6)}`, visibility: 'ORGANIZATION' } });
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Wren', slug: 'wren' } });
  await db.channelMember.create({ data: { channelId, workerId: worker.id } });
  return worker;
}

const knowledge = (organizationId: string, slug: string) =>
  db.memory.create({ data: { id: generateId(), organizationId, urn: `${org.urn}:${slug}`, name: slug, class: 'knowledge', visibility: 'ORGANIZATION' } });

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'c7a', urn: `c7a-${t}` } });
  beta = await db.organization.create({ data: { id: generateId(), name: 'c7b', urn: `c7b-${t}` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 889201, githubUsername: `c7a-admin-${t}` } });
  other = await db.user.create({ data: { id: generateId(), githubId: 889202, githubUsername: `c7a-other-${t}` } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: beta.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: other.id, role: 'CONTRIBUTOR' },
  ] });
  src = await knowledge(org.id, 'src');
  tgt = await knowledge(org.id, 'tgt');
});

describe('delete', () => {
  it('deleting a memory with a live team Channel succeeds; the Channel and its root read deleted', async () => {
    const ch = await channelIn(src.id);
    expect(await M.deleteMemory({}, { ref: src.id }, as(admin.id))).toBe(true);
    const row = await db.channel.findUniqueOrThrow({ where: { id: ch.id } });
    expect(row.deletedAt).not.toBeNull();
    expect(row.deletedBy).toBe(admin.id);
    expect((await db.node.findUniqueOrThrow({ where: { id: ch.chatRootNodeId } })).deletedAt).not.toBeNull();
    expect((await db.memory.findUniqueOrThrow({ where: { id: src.id } })).deletedAt).not.toBeNull();
  });

  it('a refused delete leaves the Channel live', async () => {
    const ch = await channelIn(src.id);
    expect(await codeOf(M.deleteMemory({}, { ref: src.id }, as(other.id)))).not.toBe('OK');
    expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).deletedAt).toBeNull();
  });
});

describe('merge', () => {
  const merge = (source: string, target: string, by = admin.id, deleteSourceMem = true) =>
    M.mergeMemories({}, { input: { source, target, deleteSourceMem } }, as(by));

  it('moves a source Channel to the target with the same id, its subtree and its members', async () => {
    const ch = await channelIn(src.id);
    await mkNode(src.id, 'plain');
    await mkNode(tgt.id, 'mine');
    expect(await codeOf(merge(src.id, tgt.id))).toBe('OK');
    const row = await db.channel.findUniqueOrThrow({ where: { id: ch.id } });
    expect(row).toMatchObject({ memoryId: tgt.id, loc: 'chats:team', deletedAt: null, chatRootNodeId: ch.chatRootNodeId });
    expect((await db.node.findUniqueOrThrow({ where: { id: ch.chatRootNodeId } })).memoryId).toBe(tgt.id);
    const msgs = await db.node.findMany({ where: { memoryId: { in: [src.id, tgt.id] }, nodeType: 'chat-message' } });
    expect(msgs.map((m) => [m.memoryId, m.seq])).toEqual([[tgt.id, 1]]);
    expect(await db.channelMember.count({ where: { channelId: ch.id, userId: admin.id, removedAt: null } })).toBe(1);
    expect(await db.channel.count({ where: { memoryId: src.id } })).toBe(0);
    expect((await db.memory.findUniqueOrThrow({ where: { id: src.id } })).deletedAt).not.toBeNull();
    // The moved Channel takes the next post in the target, in order.
    expect((await post(tgt.id, ch.chatRootNodeId, 'chats:team')).seq).toBe(2);
    expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).lastSeq).toBe(2);
  });

  it('a target that hosts a Channel away from every source address takes the merge', async () => {
    const theirs = await channelIn(tgt.id, 'chats:theirs');
    await mkNode(src.id, 'plain');
    expect(await codeOf(merge(src.id, tgt.id))).toBe('OK');
    expect((await db.channel.findUniqueOrThrow({ where: { id: theirs.id } })).memoryId).toBe(tgt.id);
  });

  it('refuses when a source Channel loc equals a target Channel loc, and nothing moves', async () => {
    const mine = await channelIn(src.id);
    await channelIn(tgt.id);
    await mkNode(src.id, 'plain');
    expect(await codeOf(merge(src.id, tgt.id))).toBe('CHANNEL_ADDRESS_TAKEN');
    expect((await db.channel.findUniqueOrThrow({ where: { id: mine.id } })).memoryId).toBe(src.id);
    expect(await db.node.count({ where: { memoryId: src.id, loc: 'plain' } })).toBe(1);
    expect((await db.memory.findUniqueOrThrow({ where: { id: src.id } })).deletedAt).toBeNull();
  });

  it('refuses when a target tombstoned Channel holds the address', async () => {
    await channelIn(src.id);
    const dead = await channelIn(tgt.id);
    await db.channel.update({ where: { id: dead.id }, data: { deletedAt: new Date() } });
    await db.node.update({ where: { id: dead.chatRootNodeId }, data: { deletedAt: new Date() } });
    expect(await codeOf(merge(src.id, tgt.id))).toBe('CHANNEL_ADDRESS_TAKEN');
  });

  it('refuses when a plain target node sits at a source chat root, and nothing moves (FIT 2)', async () => {
    const mine = await channelIn(src.id, 'chats:a');
    await mkNode(src.id, 'plain');
    await mkNode(tgt.id, 'chats:a');
    expect(await codeOf(merge(src.id, tgt.id))).toBe('CHANNEL_ADDRESS_TAKEN');
    expect((await db.channel.findUniqueOrThrow({ where: { id: mine.id } })).memoryId).toBe(src.id);
    expect(await db.node.count({ where: { memoryId: src.id, loc: 'plain' } })).toBe(1);
  });

  it('refuses when a target node (a tombstone too) sits under a source Channel address', async () => {
    await channelIn(src.id, 'chats:a');
    await mkNode(tgt.id, 'chats:a:messages:old', { deletedAt: new Date() });
    expect(await codeOf(merge(src.id, tgt.id))).toBe('CHANNEL_ADDRESS_TAKEN');
  });

  it('refuses when a source node would land at a target Channel address, before anything moves', async () => {
    await channelIn(tgt.id, 'chats:a');
    await mkNode(src.id, 'aaa-first');
    await mkNode(src.id, 'chats:a');
    expect(await codeOf(merge(src.id, tgt.id))).toBe('LOC_PROTECTED');
    expect(await db.node.count({ where: { memoryId: src.id, loc: 'aaa-first' } })).toBe(1);
  });

  it('carries an edge from a Channel message to an ordinary node: both ends and the edge land in the target (F2)', async () => {
    const ch = await channelIn(src.id);
    const plain = await mkNode(src.id, 'plain');
    const msg = await db.node.findFirstOrThrow({ where: { memoryId: src.id, nodeType: 'chat-message' } });
    const edge = await db.edge.create({ data: {
      id: generateId(), memoryId: src.id, sourceId: msg.id, targetId: plain.id, loc: deriveEdgeLoc(msg.loc, 'cites', plain.loc), name: 'cites',
    } });
    expect(await codeOf(merge(src.id, tgt.id))).toBe('OK');
    expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).memoryId).toBe(tgt.id);
    expect(await db.edge.findUniqueOrThrow({ where: { id: edge.id } })).toMatchObject({ memoryId: tgt.id, deletedAt: null });
    expect((await db.node.findUniqueOrThrow({ where: { id: plain.id } })).memoryId).toBe(tgt.id);
  });

  it('judges the target as it is when the Channel moves: a target made private after the preflight refuses, and the report names what moved (F1, F3)', async () => {
    const ch = await channelIn(src.id);
    await db.channelMember.create({ data: { channelId: ch.id, userId: other.id } });
    await mkNode(src.id, 'plain');
    // The node pages run first (`plain` and the Channel's `chats` parent: 2 relocated), each in a transaction; the
    // target turns private (owner: admin) once they have run, just before the Channel phase opens its own.
    const transaction = db.$transaction.bind(db);
    let flipped = false;
    const spy = vi.spyOn(db, '$transaction').mockImplementation((async (...a: unknown[]) => {
      if (!flipped && (await db.node.count({ where: { memoryId: src.id, loc: 'plain' } })) === 0) {
        flipped = true;
        await db.memory.update({ where: { id: tgt.id }, data: { class: 'private', userId: admin.id, visibility: null } });
      }
      return (transaction as (...x: unknown[]) => unknown)(...a);
    }) as never);
    let error: { extensions?: Record<string, unknown> } | undefined;
    try { await merge(src.id, tgt.id); } catch (e) { error = e as typeof error; } finally { spy.mockRestore(); }
    expect(flipped).toBe(true);
    expect(error?.extensions).toMatchObject({
      code: 'CHANNEL_MEMBERS_NOT_ADMITTED', channelId: ch.id, partialMerge: { applied: true, relocated: 2 },
    });
    // The Channel did not move, nor any of its subtree; a re-run after the members are settled finishes the merge.
    expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).memoryId).toBe(src.id);
    expect((await db.node.findUniqueOrThrow({ where: { id: ch.chatRootNodeId } })).memoryId).toBe(src.id);
    expect((await db.memory.findUniqueOrThrow({ where: { id: src.id } })).deletedAt).toBeNull();
    await db.channelMember.updateMany({ where: { channelId: ch.id, userId: other.id }, data: { removedAt: new Date() } });
    expect(await codeOf(merge(src.id, tgt.id))).toBe('OK');
    expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).memoryId).toBe(tgt.id);
  });

  describe('into a private memory (D-004)', () => {
    let priv: { id: string };
    beforeEach(async () => {
      priv = await db.memory.create({ data: { id: generateId(), urn: `${org.urn}:priv`, name: 'priv', class: 'private', organizationId: org.id, userId: admin.id } });
    });

    it('refuses a source Channel with a person member other than the target owner, and nothing moves', async () => {
      const ch = await channelIn(src.id);
      await db.channelMember.create({ data: { channelId: ch.id, userId: other.id } });
      await mkNode(src.id, 'plain');
      expect(await codeOf(merge(src.id, priv.id))).toBe('CHANNEL_MEMBERS_NOT_ADMITTED');
      expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).memoryId).toBe(src.id);
      expect(await db.node.count({ where: { memoryId: src.id, loc: 'plain' } })).toBe(1);
    });

    it('takes a Channel whose members are the owner and a Worker (a participant of an Agent, D-004)', async () => {
      const ch = await channelIn(src.id);
      const w = await workerMember(ch.id);
      expect(await codeOf(merge(src.id, priv.id))).toBe('OK');
      expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).memoryId).toBe(priv.id);
      expect(await db.channelMember.count({ where: { channelId: ch.id, workerId: w.id, removedAt: null } })).toBe(1);
    });

    it('takes a Channel whose only live person member is the owner (a removed member does not count)', async () => {
      const ch = await channelIn(src.id);
      await db.channelMember.create({ data: { channelId: ch.id, userId: other.id, removedAt: new Date() } });
      expect(await codeOf(merge(src.id, priv.id))).toBe('OK');
      expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).memoryId).toBe(priv.id);
    });
  });

  it('still refuses an encrypted source that holds a Channel (FIT 3)', async () => {
    await channelIn(src.id);
    await db.memory.update({ where: { id: src.id }, data: { isEncrypted: true } });
    expect(await codeOf(merge(src.id, tgt.id))).toBe('ENCRYPTED_MEMORY_MERGE_UNSUPPORTED');
  });

  it('still refuses an encrypted target, and moves no source Channel (FIT 3)', async () => {
    const ch = await channelIn(src.id);
    await db.memory.update({ where: { id: tgt.id }, data: { isEncrypted: true } });
    expect(await codeOf(merge(src.id, tgt.id))).toBe('ENCRYPTED_MEMORY_MERGE_UNSUPPORTED');
    expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).memoryId).toBe(src.id);
  });
});

describe('transfer', () => {
  const transfer = (input: Record<string, unknown>) =>
    M.transferMemoryOwnership(null, { memoryRef: src.id, ...input }, as(admin.id));

  it('carries the Channel: the transfer succeeds and the Channel stays with the memory', async () => {
    const ch = await channelIn(src.id);
    const preview = await transfer({ orgRef: beta.id, targetClass: 'knowledge', dryRun: true });
    expect(preview.dependents).toContainEqual({ kind: 'Channels', count: 1, handling: 'CARRY' });
    expect(await transfer({ orgRef: beta.id, targetClass: 'knowledge' })).toMatchObject({ applied: true });
    expect(await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).toMatchObject({ memoryId: src.id, deletedAt: null });
    expect(await db.channelMember.count({ where: { channelId: ch.id } })).toBe(1);
    expect((await db.memory.findUniqueOrThrow({ where: { id: src.id } })).organizationId).toBe(beta.id);
  });

  it('into a private class refuses a Channel with another person member, and moves nothing (FIT 1)', async () => {
    const ch = await channelIn(src.id);
    await db.channelMember.create({ data: { channelId: ch.id, userId: other.id } });
    expect(await codeOf(transfer({ userRef: admin.id, targetClass: 'private' }))).toBe('CHANNEL_MEMBERS_NOT_ADMITTED');
    expect((await db.memory.findUniqueOrThrow({ where: { id: src.id } })).organizationId).toBe(org.id);
  });

  it('into a private class takes a Channel whose only person member is the new owner, a Worker beside it', async () => {
    const ch = await channelIn(src.id);
    await workerMember(ch.id);
    expect(await transfer({ userRef: admin.id, targetClass: 'private' })).toMatchObject({ applied: true });
  });
});

describe('clone', () => {
  it('copies the Channel row for the copied chat root, without members', async () => {
    const ch = await channelIn(src.id);
    const copy = await M.cloneMemory({}, { ref: src.id, targetUrn: `hrn:mem:${org.urn}:copy` }, as(admin.id));
    const rows = await db.channel.findMany({ where: { memoryId: copy.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ loc: 'chats:team', name: ch.name, deletedAt: null });
    expect(rows[0].id).not.toBe(ch.id);
    const root = await db.node.findUniqueOrThrow({ where: { id: rows[0].chatRootNodeId } });
    expect(root).toMatchObject({ memoryId: copy.id, loc: 'chats:team' });
    expect(await db.channelMember.count({ where: { channelId: rows[0].id } })).toBe(0);
    // The source keeps its own Channel and members.
    expect(await db.channelMember.count({ where: { channelId: ch.id } })).toBe(1);
  });

  it('does not copy a deleted Channel', async () => {
    const ch = await channelIn(src.id);
    await db.channel.update({ where: { id: ch.id }, data: { deletedAt: new Date() } });
    await db.node.update({ where: { id: ch.chatRootNodeId }, data: { deletedAt: new Date() } });
    const copy = await M.cloneMemory({}, { ref: src.id, targetUrn: `hrn:mem:${org.urn}:copy2` }, as(admin.id));
    expect(await db.channel.count({ where: { memoryId: copy.id } })).toBe(0);
  });
});
