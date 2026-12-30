import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { waitUntilTablesUnlocked } from '../../../shared/test/tableLocks.js';
import { generateId } from '../../../shared/lib/id.js';
import { collectPersonMemoryAssetKeys, erasePersonMemories } from '../../core/controller/operations/erasePersonMemories.js';
import { withSplitRefusalReport } from '../../../shared/test/splitApplyReport.js';
import { previewMemberSplitGroup, applyMemberSplitGroup as applySplitRaw, SPLIT_LOCKED_TABLES } from './appMemberSplitExecutor.js';

// #9356 / #9465: every apply here reports the lock holders on a failure; see withSplitRefusalReport.
const applyMemberSplitGroup = withSplitRefusalReport(applySplitRaw, SPLIT_LOCKED_TABLES);

// #9372 (follow-ups to #9371 / #9350). Item 1: a node deleted or undeleted between the preview and the apply changes the
// row set the proof hash covers, so the apply answers STALE_SPLIT_PROOF. Item 2: erasing a person reaches the memory the split
// RETIRED (soft-deleted, still the person's) and every row it holds, soft-deleted nodes included.
let owner: string, source: string, a: string, b: string, agentId: string, org: { id: string; urn: string };
let liveChat: string, liveChild: string, delNote: string, liveNote: string, proofs: any[];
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
  const mk = (loc: string, extra: object = {}) => db.node.create({ data: { memoryId: source, loc, name: loc, content: `content of ${loc}`, createdBy: owner, ...extra } }).then(n => n.id);
  liveChat = await mk('chat:live', { nodeType: 'record', data: { scope: 'private' } });
  liveChild = await mk('chat:live:msg');
  delNote = await mk('note:gone', { deletedAt: new Date(Date.now() - DAY) });
  liveNote = await mk('note');
  proofs = [{ sourceMemoryId: source, provenance: { creatingApp: { appId: a, evidenceRef: 'reviewed-source' }, chats: [
    { rootNodeId: liveChat, appId: b, evidenceRef: 'reviewed-live' }] } }];
});

const preview = () => previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
const apply = (expectedProofHash: string) => applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash });

describe('#9372 item 1: a node deleted or undeleted between the preview and the apply', () => {
  it('control: with nothing changed the same proof applies', async () => {
    const p = await preview();
    await expect(apply(p.manifest.proofHash)).resolves.toMatchObject({ proofHash: p.manifest.proofHash });
  });

  it('a live node soft-deleted after the preview makes the apply answer STALE_SPLIT_PROOF, and nothing is moved', async () => {
    const p = await preview();
    await db.node.update({ where: { id: liveNote }, data: { deletedAt: new Date() } });
    await expect(apply(p.manifest.proofHash)).rejects.toThrow('STALE_SPLIT_PROOF');
    expect((await db.node.findUniqueOrThrow({ where: { id: liveChild } })).memoryId).toBe(source);
    expect((await db.memory.findUniqueOrThrow({ where: { id: source } })).deletedAt).toBeNull();
  });

  it('a soft-deleted node undeleted after the preview makes the apply answer STALE_SPLIT_PROOF, and nothing is moved', async () => {
    const p = await preview();
    await db.node.update({ where: { id: delNote }, data: { deletedAt: null } });
    await expect(apply(p.manifest.proofHash)).rejects.toThrow('STALE_SPLIT_PROOF');
    expect((await db.node.findUniqueOrThrow({ where: { id: liveChild } })).memoryId).toBe(source);
    expect((await db.memory.findUniqueOrThrow({ where: { id: source } })).deletedAt).toBeNull();
  });

  it('a fresh preview after the change applies', async () => {
    const stale = await preview();
    await db.node.update({ where: { id: delNote }, data: { deletedAt: null } });
    await expect(apply(stale.manifest.proofHash)).rejects.toThrow('STALE_SPLIT_PROOF');
    const fresh = await preview();
    expect(fresh.manifest.proofHash).not.toBe(stale.manifest.proofHash);
    await expect(apply(fresh.manifest.proofHash)).resolves.toMatchObject({ proofHash: fresh.manifest.proofHash });
  });
});

describe('#9372 item 2: erasing a person reaches the memory a split retired, and its soft-deleted nodes', () => {
  it('the retired memory, its soft-deleted nodes, revisions, edges, comments and files are all erased with the person', async () => {
    // A history for the soft-deleted node: a revision, an edge to a second soft-deleted node, and a comment on it
    const delOther = (await db.node.create({ data: { memoryId: source, loc: 'note:gone2', name: 'note:gone2', content: 'x', createdBy: owner, deletedAt: new Date(Date.now() - DAY) } })).id;
    const rev = await db.nodeRevision.create({ data: { nodeId: delNote, memoryId: source, loc: 'note:gone', name: 'note:gone', content: 'old' } as never });
    const edge = await db.edge.create({ data: { memoryId: source, sourceId: delNote, targetId: delOther, loc: 'e9372', name: 'e9372', createdBy: owner } as never });
    // Retire the memory the way the split does.
    const p = await preview();
    expect(p.manifest.blockers).toEqual([]);
    await apply(p.manifest.proofHash);
    const retired = await db.memory.findUniqueOrThrow({ where: { id: source } });
    expect(retired.deletedAt).not.toBeNull();
    expect(retired.userId).toBe(owner);
    // A comment on the soft-deleted node (the split refuses to move one, so it is written onto the retired memory afterwards).
    const commentId = generateId();
    await db.$transaction(async (tx) => {
      await tx.node.create({ data: { id: commentId, memoryId: source, loc: 'note:gone:cmt', name: 'comment', nodeType: 'comment', content: 'a comment on a deleted node', deletedAt: new Date(Date.now() - DAY) } });
      await tx.commentMeta.create({ data: { nodeId: commentId, targetNodeId: delNote, threadState: 'OPEN', authorKey: `u:${owner}` } });
      await tx.edge.create({ data: { memoryId: source, sourceId: commentId, targetId: delNote, loc: 'cmt-anchor-9372', name: 'comment-anchor', governedKind: 'COMMENT_ANCHOR', anchorRevNo: 1, anchorApprovalHash: 'a'.repeat(64) } });
    });

    // Premise: everything below is really there, on the retired memory, before the erasure.
    const asset = await db.asset.create({ data: { memoryId: source, filename: 'f.bin', mimeType: 'application/octet-stream', sizeBytes: 1, storageKey: `t/${generateId()}`, scanStatus: 'CLEAN', uploadedBy: owner } });
    const held = () => Promise.all([
      db.memory.count({ where: { id: source } }),
      db.node.count({ where: { memoryId: source } }),
      db.node.count({ where: { memoryId: source, deletedAt: { not: null } } }),
      db.nodeRevision.count({ where: { id: rev.id } }),
      db.edge.count({ where: { memoryId: source } }),
      db.commentMeta.count({ where: { nodeId: commentId } }),
      db.asset.count({ where: { id: asset.id } }),
    ]);
    const before = await held();
    expect(before.every((n) => n > 0)).toBe(true);
    expect(await db.edge.count({ where: { id: edge.id } })).toBe(1);

    // The same two calls, in the same order, as the account deletion makes them: keys first, then the erasure.
    const keys = await db.$transaction((tx) => collectPersonMemoryAssetKeys(tx, owner));
    expect(keys.keys).toContain(asset.storageKey);
    await db.$transaction((tx) => erasePersonMemories(tx, owner));

    expect(await held()).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(await db.edge.count({ where: { id: edge.id } })).toBe(0);
  });

  it('control: another person\'s retired memory is not touched by this person\'s erasure', async () => {
    const other = (await db.user.create({ data: { githubId: Math.floor(Math.random() * 1e8), githubUsername: generateId(), handle: `u-${generateId()}` } })).id;
    const theirs = (await db.memory.create({ data: { name: 'theirs', urn: `${org.urn}:theirs`, class: 'personal', organizationId: org.id, userId: other, createdBy: other, appId: a, userMemoryOfAgentId: agentId, deletedAt: new Date() } })).id;
    await db.node.create({ data: { memoryId: theirs, loc: 'n', name: 'n', content: 'x', createdBy: other, deletedAt: new Date() } });
    await db.$transaction((tx) => erasePersonMemories(tx, owner));
    expect(await db.memory.count({ where: { id: theirs } })).toBe(1);
    expect(await db.node.count({ where: { memoryId: theirs } })).toBe(1);
  });
});

// #9419 (follow-ups to #9400). Items 2 and 3: the two clauses of `erasePersonMemories` and
// `collectPersonMemoryAssetKeys` the cases above leave unpinned. Item 5: the runbook's remedy for
// ASSET_REFERENCE_DISPOSITION_REQUIRED, followed step by step.
describe('#9419 items 2 and 3: the erasure takes a memory the person owns as tenant and leaves another person\'s strict-owner memory', () => {
  const user = async () => (await db.user.create({ data: { githubId: Math.floor(Math.random() * 1e8), githubUsername: generateId(), handle: `u-${generateId()}` } })).id;
  const file = (memoryId: string, uploadedBy: string) => db.asset.create({ data: { memoryId, filename: 'f.bin', mimeType: 'application/octet-stream', sizeBytes: 1, storageKey: `t/${generateId()}`, scanStatus: 'CLEAN', uploadedBy } });
  const erase = async () => {
    const keys = await db.$transaction((tx) => collectPersonMemoryAssetKeys(tx, owner));
    await db.$transaction((tx) => erasePersonMemories(tx, owner));
    return keys.keys;
  };

  it('item 3: a retired memory the person owns only as tenant (ownerUserId, no userId) is erased with its nodes, and its file key is collected', async () => {
    const tenant = (await db.memory.create({ data: { name: 'tenant', urn: `t-${generateId()}:tenant`, class: 'knowledge', ownerUserId: owner, createdBy: owner, deletedAt: new Date() } })).id;
    await db.node.create({ data: { memoryId: tenant, loc: 'n', name: 'n', content: 'x', createdBy: owner, deletedAt: new Date() } });
    const asset = await file(tenant, owner);
    // Premise: only the ownerUserId clause reaches it.
    const row = await db.memory.findUniqueOrThrow({ where: { id: tenant } });
    expect([row.userId, row.organizationId, row.appId, row.ownerUserId]).toEqual([null, null, null, owner]);

    expect(await erase()).toContain(asset.storageKey);
    expect(await db.memory.count({ where: { id: tenant } })).toBe(0);
    expect(await db.node.count({ where: { memoryId: tenant } })).toBe(0);
    expect(await db.asset.count({ where: { id: asset.id } })).toBe(0);
  });

  // #9458: the private class too, so narrowing foreignStrictOwner to 'personal' (mutant M5) fails in either function.
  it.each(['personal', 'private'] as const)('item 2: another person\'s %s memory that carries this person\'s ownerUserId stays, with its nodes and file, and its file key is not collected', async (cls) => {
    const other = await user();
    const theirs = (await db.memory.create({ data: { name: 'theirs', urn: `t-${generateId()}:theirs`, class: cls, userId: other, ownerUserId: owner, createdBy: other, deletedAt: new Date() } })).id;
    await db.node.create({ data: { memoryId: theirs, loc: 'n', name: 'n', content: 'x', createdBy: other } });
    const asset = await file(theirs, other);
    // Premise: the ownerUserId clause matches it, so only the foreignStrictOwner exclusion keeps it.
    expect(await db.memory.count({ where: { id: theirs, ownerUserId: owner } })).toBe(1);

    expect(await erase()).not.toContain(asset.storageKey);
    expect(await db.memory.count({ where: { id: theirs } })).toBe(1);
    expect(await db.node.count({ where: { memoryId: theirs } })).toBe(1);
    expect(await db.asset.count({ where: { id: asset.id } })).toBe(1);
  });
});

describe('#9419 item 5: the runbook\'s remedy for ASSET_REFERENCE_DISPOSITION_REQUIRED', () => {
  let asset: { id: string };
  const blockers = async () => (await preview()).manifest.blockers;

  beforeEach(async () => {
    asset = await db.asset.create({ data: { memoryId: source, filename: 'f.bin', mimeType: 'application/octet-stream', sizeBytes: 1, storageKey: `t/${generateId()}`, scanStatus: 'CLEAN', uploadedBy: owner } });
    await db.node.update({ where: { id: delNote }, data: { data: { asset: { id: asset.id } } } });
    expect(await blockers()).toEqual([{ code: 'ASSET_REFERENCE_DISPOSITION_REQUIRED', ids: [asset.id] }]);
  });

  it('restore the node, preview again: the block is gone, the proof changed, the old proof is refused and the new one applies', async () => {
    const stale = await preview();
    await db.node.update({ where: { id: delNote }, data: { deletedAt: null } });
    const fresh = await preview();
    expect(fresh.manifest.blockers).toEqual([]);
    expect(fresh.manifest.proofHash).not.toBe(stale.manifest.proofHash);
    await expect(apply(stale.manifest.proofHash)).rejects.toThrow('STALE_SPLIT_PROOF');
    await expect(apply(fresh.manifest.proofHash)).resolves.toMatchObject({ proofHash: fresh.manifest.proofHash });
  });

  it('delete the file: it still blocks, also as DELETED_ASSET_DISPOSITION_REQUIRED, until the janitor purges its row, then a fresh preview applies', async () => {
    // Deleting a file soft-deletes it (softDeleteAsset): the reference block stays, and the split also refuses a
    // soft-deleted source file.
    await db.asset.update({ where: { id: asset.id }, data: { deletedAt: new Date() } });
    expect(await blockers()).toEqual([
      { code: 'ASSET_REFERENCE_DISPOSITION_REQUIRED', ids: [asset.id] },
      { code: 'DELETED_ASSET_DISPOSITION_REQUIRED', ids: [asset.id] },
    ]);
    // The asset janitor (runAssetJanitor) removes the row 24 hours later; the bytes are its business, not the split's.
    await db.asset.delete({ where: { id: asset.id } });
    const fresh = await preview();
    expect(fresh.manifest.blockers).toEqual([]);
    await expect(apply(fresh.manifest.proofHash)).resolves.toMatchObject({ proofHash: fresh.manifest.proofHash });
  });
});
