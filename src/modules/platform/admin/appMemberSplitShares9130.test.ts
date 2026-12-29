import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { waitUntilTablesUnlocked } from '../../../shared/test/tableLocks.js';
import { generateId } from '../../../shared/lib/id.js';
import { findLiveMemoryShare } from '../../core/lib/memoryShareEnd.js';
import { granteeShareAccess } from '../../core/lib/auth/granteeShareAccess.js';
import { findOrCreateAppMemberHolding } from '../lib/appMemberHolding.js';
import { withSplitRefusalReport } from '../../../shared/test/splitApplyReport.js';
import { previewMemberSplitGroup, applyMemberSplitGroup as applySplitRaw, SPLIT_LOCKED_TABLES } from './appMemberSplitExecutor.js';

// #9356: every apply here reports the lock holders (and the Prisma code) on a failure; see withSplitRefusalReport.
const applyMemberSplitGroup = withSplitRefusalReport(applySplitRaw, SPLIT_LOCKED_TABLES);

vi.mock('../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

// #9130 row 8 (QAKP "creating", cor:cht:010:02): when an old memory is split, a share stays only on the memory of the
// App that created the old one. Every other App's new memory starts unshared. A group with a share no longer refuses.
let owner: string, ben: string, org: { id: string; urn: string }, agentId: string, source: string, a: string, b: string, chatRoot: string;
let proofs: any[];
const NEXT_YEAR = new Date(Date.now() + 365 * 86_400_000);
const LAST_YEAR = new Date(Date.now() - 365 * 86_400_000);

async function user() {
  return (await db.user.create({ data: { githubId: Math.floor(Math.random() * 1e8), githubUsername: generateId(), handle: `u-${generateId()}` } })).id;
}
async function share(memoryId: string, granteeId: string, role: 'reader' | 'writer', endsAt: Date | null = null) {
  await db.memoryShare.create({ data: { memoryId, granteeId, grantorId: owner, role, endsAt, createdBy: owner } });
}
const holdingOf = (appId: string) => db.memory.findFirstOrThrow({ where: { appId, userId: owner, appMemberHolding: true } });

beforeEach(async () => {
  await cleanDb(db);
  await waitUntilTablesUnlocked(db, SPLIT_LOCKED_TABLES);
  owner = await user();
  ben = await user();
  org = await db.organization.create({ data: { name: 'Split', urn: `s-${generateId()}.example` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: ben, role: 'READER' } });
  agentId = (await db.agent.create({ data: { name: 'Agent', urn: `${org.urn}:agent`, organizationId: org.id, createdBy: owner } })).id;
  const app = async (name: string) => (await db.app.create({ data: { name, urn: `${org.urn}:${name}`, organizationId: org.id } })).id;
  a = await app('a');
  b = await app('b');
  for (const appId of [a, b]) {
    await db.appAgent.create({ data: { appId, agentId } });
    await db.appMember.create({ data: { appId, userId: owner, role: 'member' } });
  }
  source = (await db.memory.create({ data: { name: 'legacy', urn: `${org.urn}:legacy`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, userMemoryOfAgentId: agentId } })).id;
  chatRoot = (await db.node.create({ data: { memoryId: source, loc: 'chat:anywhere', name: 'chat', nodeType: 'record', data: { scope: 'private' }, createdBy: owner } })).id;
  await db.node.create({ data: { memoryId: source, loc: 'chat:anywhere:msg', name: 'message', content: 'B message', createdBy: owner } });
  await db.node.create({ data: { memoryId: source, loc: 'note', name: 'note', content: 'A note', createdBy: owner } });
  proofs = [{ sourceMemoryId: source, provenance: { creatingApp: { appId: a, evidenceRef: 'reviewed-source' }, chats: [{ rootNodeId: chatRoot, appId: b, evidenceRef: 'reviewed-chat' }] } }];
});

const apply = async () => {
  const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
  return { p, r: await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash }) };
};
const reads = async (memoryId: string, userId = ben) => {
  const m = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
  return granteeShareAccess(db, userId, m);
};

describe('#9130 row 8 (QAKP "creating", QANW): a share survives a split only where nobody sees more than before', () => {
  const decisionOf = async (appId: string) => (await previewMemberSplitGroup(db, { ownerUserId: owner, proofs })).manifest.shares.find(s => s.appId === appId && s.granteeId === ben);
  async function secondSource(creatingAppId: string, chatApp?: string) {
    const agent2 = (await db.agent.create({ data: { name: 'Agent2', urn: `${org.urn}:agent2`, organizationId: org.id, createdBy: owner } })).id;
    for (const appId of [a, b]) await db.appAgent.create({ data: { appId, agentId: agent2 } });
    const s2 = (await db.memory.create({ data: { name: 'legacy2', urn: `${org.urn}:legacy2`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: creatingAppId, userMemoryOfAgentId: agent2 } })).id;
    await db.node.create({ data: { memoryId: s2, loc: 'note2', name: 'note2', content: 'never shared', createdBy: owner } });
    const chats: any[] = [];
    if (chatApp) {
      const r = (await db.node.create({ data: { memoryId: s2, loc: 'chat:two', name: 'chat2', nodeType: 'record', data: { scope: 'private' }, createdBy: owner } })).id;
      chats.push({ rootNodeId: r, appId: chatApp, evidenceRef: 'reviewed-chat2' });
    }
    proofs.push({ sourceMemoryId: s2, provenance: { creatingApp: { appId: creatingAppId, evidenceRef: 'reviewed-source2' }, chats } });
    return s2;
  }
  const holdingRow = (extra: object = {}) => db.memory.create({ data: { name: 'held', urn: `${org.urn}:held`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, appMemberHolding: true, userMemoryOfAgentId: agentId, ...extra } });
  /** Applies the split and returns what Ben reaches on the App-A memory. */
  const applyAndRead = async () => { await apply(); const mA = await holdingOf(a); return { mA, row: await db.memoryShare.findUnique({ where: { memoryId_granteeId: { memoryId: mA.id, granteeId: ben } } }), reads: await reads(mA.id) }; };

  it('a group with a share does not refuse (SOURCE_SHARE_DISPOSITION_REQUIRED is gone)', async () => {
    await share(source, ben, 'reader');
    expect((await previewMemberSplitGroup(db, { ownerUserId: owner, proofs })).manifest.blockers).toEqual([]);
  });

  it('one old memory, shared, split over two Apps: Ben reads the creating App\'s memory with the same role, nothing from the other', async () => {
    await share(source, ben, 'writer');
    await apply();
    const [mA, mB] = [await holdingOf(a), await holdingOf(b)];
    expect(await findLiveMemoryShare(db, mA.id, ben)).toEqual({ role: 'writer' });
    expect(await granteeShareAccess(db, ben, mA, { requireWrite: true })).toBe(true);
    expect(await reads(mB.id)).toBe(false);
    expect(await db.memoryShare.count({ where: { memoryId: mB.id } })).toBe(0);
  });

  it('the copy keeps the grantor, the role, the end time and the creator; the old memory\'s own row stays', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    const { mA, row } = await applyAndRead();
    expect(row).toMatchObject({ grantorId: owner, role: 'reader', endsAt: NEXT_YEAR, createdBy: owner });
    expect(await db.memoryShare.count({ where: { memoryId: source, granteeId: ben } })).toBe(1);
    expect((await db.memory.findUniqueOrThrow({ where: { id: source } })).deletedAt).not.toBeNull();
    expect(await reads(mA.id)).toBe(true);
  });

  it('an ended share is carried as ended (cor:dmo:060:08): the new memory has it with the same end time and Ben reaches nothing', async () => {
    await share(source, ben, 'reader', LAST_YEAR);
    expect(await decisionOf(a)).toMatchObject({ outcome: 'kept', endsAt: LAST_YEAR.toISOString() });
    const { row, reads: r } = await applyAndRead();
    expect(row).toMatchObject({ role: 'reader', endsAt: LAST_YEAR });
    expect(r).toBe(false);
  });

  it('two old memories, one share live and one ended: one share, ended', async () => {
    const s2 = await secondSource(a);
    await share(source, ben, 'reader', NEXT_YEAR);
    await share(s2, ben, 'reader', LAST_YEAR);
    expect(await decisionOf(a)).toMatchObject({ outcome: 'narrowed', endsAt: LAST_YEAR.toISOString() });
    const { mA, row, reads: r } = await applyAndRead();
    expect(row).toMatchObject({ endsAt: LAST_YEAR });
    expect(await db.memoryShare.count({ where: { memoryId: mA.id, granteeId: ben } })).toBe(1);
    expect(r).toBe(false);
  });

  it('an existing App memory that nothing arrives in keeps its shares exactly as they are, ended ones included', async () => {
    const carol = await user();
    await db.orgMember.create({ data: { organizationId: org.id, userId: carol, role: 'READER' } });
    // App b is named (the old memory was created there) but everything in it goes to App a: its chat, and no ordinary node
    await db.node.delete({ where: { id: (await db.node.findFirstOrThrow({ where: { memoryId: source, loc: 'note' } })).id } });
    proofs = [{ sourceMemoryId: source, provenance: { creatingApp: { appId: b, evidenceRef: 'reviewed-source' }, chats: [{ rootNodeId: chatRoot, appId: a, evidenceRef: 'reviewed-chat' }] } }];
    const hB = await db.memory.create({ data: { name: 'heldB', urn: `${org.urn}:heldb`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: b, appMemberHolding: true, userMemoryOfAgentId: agentId } });
    await share(hB.id, carol, 'reader', NEXT_YEAR);
    await share(hB.id, ben, 'reader', LAST_YEAR);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers).toEqual([]);
    expect(p.manifest.appIds).toContain(b);
    expect(p.manifest.shares.filter(s => s.appId === b)).toEqual([]);
    await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
    expect(await db.memoryShare.findUniqueOrThrow({ where: { memoryId_granteeId: { memoryId: hB.id, granteeId: carol } } })).toMatchObject({ role: 'reader', endsAt: NEXT_YEAR });
    expect(await db.memoryShare.findUniqueOrThrow({ where: { memoryId_granteeId: { memoryId: hB.id, granteeId: ben } } })).toMatchObject({ endsAt: LAST_YEAR });
  });

  it('a person with a shared memory is split and can then start in each App', async () => {
    await share(source, ben, 'reader');
    await apply();
    for (const appId of [a, b]) {
      const h = await findOrCreateAppMemberHolding(db as never, { appId, userId: owner, agentId, encrypted: false } as never);
      expect(h.appId).toBe(appId);
    }
  });

  it('the preview lists the decision: the share, the App that keeps it, the Apps whose memory Ben no longer reaches', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.shares).toEqual([{ appId: a, granteeId: ben, outcome: 'kept', role: 'reader', endsAt: NEXT_YEAR.toISOString(), grantorId: owner, sourceMemoryIds: [source], droppedAppIds: [b] }]);
  });

  it('a retry returns the same receipt and creates no second share row', async () => {
    await share(source, ben, 'reader');
    const { p, r } = await apply();
    expect(await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash })).toEqual(r);
    expect(await db.memoryShare.count({ where: { granteeId: ben } })).toBe(2); // the old row and the one copy
  });

  it('a share changed after the preview makes the proof stale', async () => {
    await share(source, ben, 'reader');
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    await db.memoryShare.update({ where: { memoryId_granteeId: { memoryId: source, granteeId: ben } }, data: { role: 'writer' } });
    await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash })).rejects.toThrow('STALE_SPLIT_PROOF');
    expect(await db.memory.count({ where: { appMemberHolding: true } })).toBe(0);
  });

  it('a failure after the share was written rolls it back with the rest', async () => {
    await share(source, ben, 'reader');
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash, onStage: s => { if (s === 'promoted') throw new Error('injected'); } })).rejects.toThrow('injected');
    expect(await db.memoryShare.count({ where: { granteeId: ben } })).toBe(1);
    expect(await db.memory.count({ where: { appMemberHolding: true } })).toBe(0);
  });

  it('every old memory that lands there shared on identical terms: the share stays, one row', async () => {
    const s2 = await secondSource(a);
    await share(source, ben, 'reader', NEXT_YEAR);
    await share(s2, ben, 'reader', NEXT_YEAR);
    expect(await decisionOf(a)).toMatchObject({ outcome: 'kept' });
    const { row } = await applyAndRead();
    expect(row).toMatchObject({ role: 'reader', endsAt: NEXT_YEAR });
  });

  it('all shared with the person on different roles: the share stays on the lower role', async () => {
    const s2 = await secondSource(a);
    await share(source, ben, 'writer', NEXT_YEAR);
    await share(s2, ben, 'reader', NEXT_YEAR);
    expect(await decisionOf(a)).toMatchObject({ outcome: 'narrowed', role: 'reader' });
    const { mA, row } = await applyAndRead();
    expect(row).toMatchObject({ role: 'reader' });
    expect(await granteeShareAccess(db, ben, mA, { requireWrite: true })).toBe(false);
  });

  it('all shared, one with no end and one with a date: the share stays on the earlier end time', async () => {
    const s2 = await secondSource(a);
    await share(source, ben, 'reader', null);
    await share(s2, ben, 'reader', NEXT_YEAR);
    expect(await decisionOf(a)).toMatchObject({ outcome: 'narrowed', endsAt: NEXT_YEAR.toISOString() });
    expect((await applyAndRead()).row).toMatchObject({ endsAt: NEXT_YEAR });
  });

  it('all shared, two different end dates: the share stays on the earlier one', async () => {
    const s2 = await secondSource(a);
    const soon = new Date(Date.now() + 30 * 86_400_000);
    await share(source, ben, 'reader', NEXT_YEAR);
    await share(s2, ben, 'reader', soon);
    expect(await decisionOf(a)).toMatchObject({ outcome: 'narrowed', endsAt: soon.toISOString() });
    expect((await applyAndRead()).row).toMatchObject({ endsAt: soon });
  });

  it('two grantors, same role and end time: the share stays (the first old memory\'s grantor)', async () => {
    const s2 = await secondSource(a);
    const other = await user();
    await share(source, ben, 'reader', NEXT_YEAR);
    await db.memoryShare.create({ data: { memoryId: s2, granteeId: ben, grantorId: other, role: 'reader', endsAt: NEXT_YEAR, createdBy: owner } });
    expect(await decisionOf(a)).toMatchObject({ outcome: 'kept' });
  });

  it('two old memories of one App, only one shared: no share, the split goes through and Ben reads nothing new', async () => {
    await secondSource(a);
    await share(source, ben, 'reader', NEXT_YEAR);
    expect(await decisionOf(a)).toMatchObject({ outcome: 'dropped', reason: 'NOT_SHARED_BY_ALL' });
    const { row, reads: r } = await applyAndRead();
    expect(row).toBeNull();
    expect(r).toBe(false);
  });

  it('an unshared old memory of another App whose chat moves into the creating App\'s memory: no share', async () => {
    await secondSource(b, a);
    await share(source, ben, 'reader', NEXT_YEAR);
    expect(await decisionOf(a)).toMatchObject({ outcome: 'dropped', reason: 'NOT_SHARED_BY_ALL' });
  });

  it('a contributor from another App shared on different terms (reader against writer): the lower role', async () => {
    const s2 = await secondSource(b, a);
    await share(source, ben, 'writer', NEXT_YEAR);
    await share(s2, ben, 'reader', NEXT_YEAR);
    expect(await decisionOf(a)).toMatchObject({ outcome: 'narrowed', role: 'reader' });
  });

  it('an existing App memory that holds content and is not shared: no share', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    const h = await holdingRow();
    await db.node.create({ data: { memoryId: h.id, loc: 'already', name: 'already', content: 'content of the App memory', createdBy: owner } });
    expect(await decisionOf(a)).toMatchObject({ outcome: 'dropped', reason: 'NOT_SHARED_BY_ALL' });
  });

  it('an existing empty App memory does not count: the share stays', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    await holdingRow();
    expect(await decisionOf(a)).toMatchObject({ outcome: 'kept' });
  });

  it('an existing App memory that holds only a file and is not shared: no share', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    const h = await holdingRow();
    await db.asset.create({ data: { memoryId: h.id, filename: 'f.bin', mimeType: 'application/octet-stream', sizeBytes: 1, storageKey: `t/${generateId()}`, scanStatus: 'CLEAN', uploadedBy: owner } });
    expect(await decisionOf(a)).toMatchObject({ outcome: 'dropped', reason: 'NOT_SHARED_BY_ALL' });
  });

  it('an existing App memory already shared on a wider role: its row is narrowed to the carried terms', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    const h = await holdingRow();
    await share(h.id, ben, 'writer', NEXT_YEAR);
    expect(await decisionOf(a)).toMatchObject({ outcome: 'narrowed', role: 'reader' });
    expect((await applyAndRead()).row).toMatchObject({ role: 'reader' });
  });

  it('an existing App memory shared with someone else takes chats of an old memory not shared with them: that row is removed', async () => {
    const carol = await user();
    await db.orgMember.create({ data: { organizationId: org.id, userId: carol, role: 'READER' } });
    const h = await holdingRow();
    await share(h.id, carol, 'reader', NEXT_YEAR);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.shares).toContainEqual(expect.objectContaining({ appId: a, granteeId: carol, outcome: 'dropped', reason: 'NOT_SHARED_BY_ALL' }));
    await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
    expect(await db.memoryShare.count({ where: { memoryId: h.id, granteeId: carol } })).toBe(0);
  });

  it('a new memory that would be private takes no share', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    await holdingRow({ class: 'private', isEncrypted: true, keyVerifier: 'v' });
    expect(await decisionOf(a)).toMatchObject({ outcome: 'dropped', reason: 'PRIVATE_MEMORY' });
  });

  it('another organization\'s memory takes no share (it could turn from inert to live)', async () => {
    const org2 = await db.organization.create({ data: { name: 'Other', urn: `o-${generateId()}.example` } });
    await db.orgMember.create({ data: { organizationId: org2.id, userId: ben, role: 'READER' } });
    await db.app.update({ where: { id: a }, data: { organizationId: org2.id } });
    await share(source, ben, 'reader', NEXT_YEAR);
    expect(await decisionOf(a)).toMatchObject({ outcome: 'dropped', reason: 'OTHER_ORGANIZATION' });
  });

  it('the preview names as dropped only the Apps that take this old memory\'s nodes, not every other App', async () => {
    const c = (await db.app.create({ data: { name: 'c', urn: `${org.urn}:c`, organizationId: org.id } })).id;
    await db.appAgent.create({ data: { appId: c, agentId } });
    await db.appMember.create({ data: { appId: c, userId: owner, role: 'member' } });
    // App c is part of the group through a second old memory created there; the shared old memory sends nothing to it
    await secondSource(c);
    await share(source, ben, 'reader', NEXT_YEAR);
    const d = await decisionOf(a);
    expect(d).toMatchObject({ appId: a, droppedAppIds: [b] });
  });

  it('a share added to an existing App memory after the preview makes the proof stale', async () => {
    const h = await holdingRow();
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    await share(h.id, ben, 'reader', NEXT_YEAR);
    await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash })).rejects.toThrow('STALE_SPLIT_PROOF');
  });

  it('an unshared old memory whose file is copied into the creating App\'s memory (a note of each old memory uses it): no share', async () => {
    const s2 = await secondSource(b);
    const asset = await db.asset.create({ data: { memoryId: s2, filename: 'shared.bin', mimeType: 'application/octet-stream', sizeBytes: 4, storageKey: `t/${generateId()}`, scanStatus: 'CLEAN', uploadedBy: owner } });
    // the shared old memory's own note (it goes to App A) and the other old memory's note (App B) both use the file
    for (const n of await db.node.findMany({ where: { memoryId: { in: [s2, source] }, loc: { in: ['note', 'note2'] } } })) await db.node.update({ where: { id: n.id }, data: { data: { asset: { id: asset.id } } } });
    await share(source, ben, 'reader', NEXT_YEAR);
    const bytes = new Map<string, Buffer>([[asset.storageKey, Buffer.from('data')]]);
    const objects = {
      digest: async (key: string) => { const b2 = bytes.get(key); return b2 ? { sha256: createHash('sha256').update(b2).digest('hex'), size: b2.length } : null; },
      copy: async (from: string, to: string) => { bytes.set(to, Buffer.from(bytes.get(from)!)); },
      remove: async (key: string) => { bytes.delete(key); },
    };
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs, objects } as never);
    expect(p.manifest.assetCopies.length).toBeGreaterThan(0);
    expect(p.manifest.shares).toContainEqual(expect.objectContaining({ appId: a, granteeId: ben, outcome: 'dropped', reason: 'NOT_SHARED_BY_ALL' }));
  });

  it('memory configuration rows still refuse, naming the code', async () => {
    await db.memoryConfig.create({ data: { memoryId: source } });
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers).toContainEqual({ code: 'SOURCE_CONFIG_DISPOSITION_REQUIRED', ids: [source] });
  });
});
