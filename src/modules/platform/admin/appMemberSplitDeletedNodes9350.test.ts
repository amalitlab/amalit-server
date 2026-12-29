import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { waitUntilTablesUnlocked } from '../../../shared/test/tableLocks.js';
import { generateId } from '../../../shared/lib/id.js';
import { withSplitRefusalReport } from '../../../shared/test/splitApplyReport.js';
import { previewMemberSplitGroup, applyMemberSplitGroup as applySplitRaw, SPLIT_LOCKED_TABLES } from './appMemberSplitExecutor.js';

// #9356: every apply here reports the lock holders (and the Prisma code) on a failure; see withSplitRefusalReport.
const applyMemberSplitGroup = withSplitRefusalReport(applySplitRaw, SPLIT_LOCKED_TABLES);

vi.mock('../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

// #9350 (QAOC = A, QAOD = a): soft-deleted nodes of an old memory stay on the retired old memory. The plan no longer blocks
// on them; the preview lists them; they are not moved, deleted or altered; no new memory holds one.
let owner: string, source: string, a: string, b: string, agentId: string, org: { id: string; urn: string };
let liveChat: string, liveChild: string, delChat: string, delChild: string, delNote: string, proofs: any[];
const DAY = 86_400_000;

beforeEach(async () => {
  await cleanDb(db);
  await waitUntilTablesUnlocked(db, SPLIT_LOCKED_TABLES);
  owner = (await db.user.create({ data: { githubId: Math.floor(Math.random() * 1e8), githubUsername: generateId(), handle: `u-${generateId()}` } })).id;
  org = await db.organization.create({ data: { name: 'Split', urn: `s-${generateId()}.example` } });
  agentId = (await db.agent.create({ data: { name: 'Agent', urn: `${org.urn}:agent`, organizationId: org.id, createdBy: owner } })).id;
  const app = async (name: string) => (await db.app.create({ data: { name, urn: `${org.urn}:${name}`, organizationId: org.id } })).id;
  a = await app('a');
  b = await app('b');
  for (const appId of [a, b]) {
    await db.appAgent.create({ data: { appId, agentId } });
    await db.appMember.create({ data: { appId, userId: owner, role: 'member' } });
  }
  source = (await db.memory.create({ data: { name: 'legacy', urn: `${org.urn}:legacy`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, userMemoryOfAgentId: agentId } })).id;
  const when = new Date(Date.now() - DAY);
  const mk = (loc: string, extra: object = {}) => db.node.create({ data: { memoryId: source, loc, name: loc, content: `content of ${loc}`, createdBy: owner, ...extra } }).then(n => n.id);
  liveChat = await mk('chat:live', { nodeType: 'record', data: { scope: 'private' } });
  liveChild = await mk('chat:live:msg');
  delChat = await mk('chat:gone', { nodeType: 'record', data: { scope: 'private' }, deletedAt: when });
  delChild = await mk('chat:live:old', { deletedAt: when });
  delNote = await mk('note:gone', { deletedAt: when });
  await mk('note');
  proofs = [{ sourceMemoryId: source, provenance: { creatingApp: { appId: a, evidenceRef: 'reviewed-source' }, chats: [
    { rootNodeId: liveChat, appId: b, evidenceRef: 'reviewed-live' }, { rootNodeId: delChat, appId: b, evidenceRef: 'reviewed-deleted' }] } }];
});

const preview = () => previewMemberSplitGroup(db, { ownerUserId: owner, proofs });

describe('#9350 soft-deleted nodes stay on the retired old memory', () => {
  it('a soft-deleted chat root, a soft-deleted child of a live chat and a soft-deleted note no longer block, and apply cleanly', async () => {
    const p = await preview();
    expect(p.manifest.blockers).toEqual([]);
    const r = await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
    const hB = r.destinations.find(d => d.appId === b)!.memoryId;
    const hA = r.destinations.find(d => d.appId === a)!.memoryId;
    expect((await db.node.findUniqueOrThrow({ where: { id: liveChat } })).memoryId).toBe(hB);
    expect((await db.node.findUniqueOrThrow({ where: { id: liveChild } })).memoryId).toBe(hB);
    expect(await db.node.count({ where: { memoryId: hA, loc: 'note' } })).toBe(1);
  });

  it('the preview lists each deleted node with the App it would have gone to, and no code names a deletion block', async () => {
    const p = await preview();
    expect(p.manifest.blockers.map(x => x.code)).not.toContain('DELETED_NODE_DISPOSITION_REQUIRED');
    expect(p.manifest.deletedNodes).toEqual([
      { sourceMemoryId: source, nodeId: delChat, appId: b },
      { sourceMemoryId: source, nodeId: delChild, appId: b },
      { sourceMemoryId: source, nodeId: delNote, appId: a },
    ].sort((x, y) => x.nodeId.localeCompare(y.nodeId)));
  });

  it('the deleted nodes stay on the retired memory, unaltered and still deleted, and no new memory holds one', async () => {
    const before = await db.node.findMany({ where: { id: { in: [delChat, delChild, delNote] } }, orderBy: { id: 'asc' } });
    const p = await preview();
    const r = await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
    const after = await db.node.findMany({ where: { id: { in: [delChat, delChild, delNote] } }, orderBy: { id: 'asc' } });
    expect(after).toEqual(before);
    expect(after.every(n => n.memoryId === source && n.deletedAt !== null)).toBe(true);
    expect((await db.memory.findUniqueOrThrow({ where: { id: source } })).deletedAt).not.toBeNull();
    const holdings = r.destinations.map(d => d.memoryId);
    expect(await db.node.count({ where: { memoryId: { in: holdings }, deletedAt: { not: null } } })).toBe(0);
  });

  it('a live node still in the old memory at the last step ends in SPLIT_INCOMPLETE, deleted nodes or not', async () => {
    const p = await preview();
    await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash, onStage: async (stage, tx) => {
      if (stage === 'moved') await tx.node.create({ data: { memoryId: source, loc: 'late', name: 'late', content: 'written after the manifest', createdBy: owner } });
    } })).rejects.toThrow('SPLIT_INCOMPLETE');
    expect((await db.memory.findUniqueOrThrow({ where: { id: source } })).deletedAt).toBeNull();
  });

  it('a retry returns the same receipt', async () => {
    const p = await preview();
    const r = await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
    expect(await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash })).toEqual(r);
  });

  it('a deleted chat root needs no proof entry when no live node sits under it', async () => {
    proofs[0].provenance.chats = proofs[0].provenance.chats.filter((c: any) => c.rootNodeId !== delChat);
    const p = await preview();
    expect(p.manifest.blockers).toEqual([]);
    expect(p.manifest.deletedNodes.find(n => n.nodeId === delChat)).toMatchObject({ appId: null });
  });

  it('a deleted chat root with a live node under it and no proof entry still needs its App', async () => {
    proofs[0].provenance.chats = proofs[0].provenance.chats.filter((c: any) => c.rootNodeId !== delChat);
    await db.node.create({ data: { memoryId: source, loc: 'chat:gone:msg', name: 'msg', content: 'live under a deleted root', createdBy: owner } });
    const p = await preview();
    expect(p.manifest.blockers).toContainEqual({ code: 'CHAT_APP_DISPOSITION_REQUIRED', ids: [delChat] });
  });

  it('a proof entry naming a node that is not a chat root of this memory is still refused', async () => {
    proofs[0].provenance.chats.push({ rootNodeId: delNote, appId: b, evidenceRef: 'wrong' });
    const p = await preview();
    expect(p.manifest.blockers).toContainEqual({ code: 'UNKNOWN_CHAT_PROVENANCE', ids: [delNote] });
  });

  it('an edge between two deleted nodes stays where it is; an edge between a live and a deleted node still needs a disposition', async () => {
    await db.edge.create({ data: { memoryId: source, sourceId: delChild, targetId: delNote, loc: 'e1', name: 'e1', createdBy: owner } as never });
    expect((await preview()).manifest.blockers).toEqual([]);
    await db.edge.create({ data: { memoryId: source, sourceId: liveChild, targetId: delNote, loc: 'e2', name: 'e2', createdBy: owner } as never });
    const p = await preview();
    expect(p.manifest.blockers.map(x => x.code)).toContain('EDGE_ENDPOINT_DISPOSITION_REQUIRED');
  });

  it('a revision of a deleted node stays with it', async () => {
    const rev = await db.nodeRevision.create({ data: { nodeId: delNote, memoryId: source, loc: 'note:gone', name: 'note:gone', content: 'old' } as never });
    const p = await preview();
    expect(p.manifest.blockers).toEqual([]);
    await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
    expect((await db.nodeRevision.findUniqueOrThrow({ where: { id: rev.id } })).memoryId).toBe(source);
  });

  it('a file used only by a deleted node still needs a disposition (a deleted attachment must not surface in a live memory)', async () => {
    const asset = await db.asset.create({ data: { memoryId: source, filename: 'f.bin', mimeType: 'application/octet-stream', sizeBytes: 1, storageKey: `t/${generateId()}`, scanStatus: 'CLEAN', uploadedBy: owner } });
    await db.node.update({ where: { id: delNote }, data: { data: { asset: { id: asset.id } } } });
    const p = await preview();
    expect(p.manifest.blockers).toContainEqual({ code: 'ASSET_REFERENCE_DISPOSITION_REQUIRED', ids: [asset.id] });
  });

  it('a file used by a live node and a deleted node goes with the live node\'s App and does not block', async () => {
    const asset = await db.asset.create({ data: { memoryId: source, filename: 'f.bin', mimeType: 'application/octet-stream', sizeBytes: 1, storageKey: `t/${generateId()}`, scanStatus: 'CLEAN', uploadedBy: owner } });
    await db.node.update({ where: { id: delNote }, data: { data: { asset: { id: asset.id } } } });
    await db.node.update({ where: { id: liveChild }, data: { data: { asset: { id: asset.id } } } });
    const p = await preview();
    expect(p.manifest.blockers).toEqual([]);
    expect(p.manifest.assets).toEqual([{ sourceMemoryId: source, assetId: asset.id, appId: b }]);
  });

  it('a person with no deleted node previews and applies as before, with an empty list', async () => {
    await db.node.deleteMany({ where: { id: { in: [delChat, delChild, delNote] } } });
    proofs[0].provenance.chats = proofs[0].provenance.chats.filter((c: any) => c.rootNodeId === liveChat);
    const p = await preview();
    expect(p.manifest.deletedNodes).toEqual([]);
    expect(p.manifest.blockers).toEqual([]);
  });
});
