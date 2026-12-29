import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { waitUntilTablesUnlocked } from '../../../shared/test/tableLocks.js';
import { generateId } from '../../../shared/lib/id.js';
import { findLiveMemoryShare } from '../../core/lib/memoryShareEnd.js';
import { granteeShareAccess } from '../../core/lib/auth/granteeShareAccess.js';
import { findOrCreateAppMemberHolding } from '../lib/appMemberHolding.js';
import { previewMemberSplitGroup, applyMemberSplitGroup, SPLIT_LOCKED_TABLES } from './appMemberSplitExecutor.js';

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

describe('#9130 row 8: a share survives a split only on the memory of the App that created the old memory', () => {
  it('a group with a share no longer refuses with SOURCE_SHARE_DISPOSITION_REQUIRED', async () => {
    await share(source, ben, 'reader');
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers).toEqual([]);
  });

  it('Ben reads the creating App\'s memory with the same role and gets nothing from the other App\'s memory', async () => {
    await share(source, ben, 'writer');
    await apply();
    const [mA, mB] = [await holdingOf(a), await holdingOf(b)];
    expect(await findLiveMemoryShare(db, mA.id, ben)).toEqual({ role: 'writer' });
    expect(await reads(mA.id)).toBe(true);
    expect(await granteeShareAccess(db, ben, mA, { requireWrite: true })).toBe(true);
    expect(await findLiveMemoryShare(db, mB.id, ben)).toBeNull();
    expect(await reads(mB.id)).toBe(false);
    expect(await db.memoryShare.count({ where: { memoryId: mB.id } })).toBe(0);
  });

  it('the copy keeps the grantor, the role and the end time; the old memory\'s own row is left as it was', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    await apply();
    const mA = await holdingOf(a);
    expect(await db.memoryShare.findUniqueOrThrow({ where: { memoryId_granteeId: { memoryId: mA.id, granteeId: ben } } }))
      .toMatchObject({ grantorId: owner, role: 'reader', endsAt: NEXT_YEAR, createdBy: owner });
    expect(await db.memoryShare.count({ where: { memoryId: source, granteeId: ben } })).toBe(1);
    expect((await db.memory.findUniqueOrThrow({ where: { id: source } })).deletedAt).not.toBeNull();
  });

  it('a share whose end time has passed stays ended', async () => {
    await share(source, ben, 'reader', LAST_YEAR);
    await apply();
    const mA = await holdingOf(a);
    expect(await db.memoryShare.findUniqueOrThrow({ where: { memoryId_granteeId: { memoryId: mA.id, granteeId: ben } } })).toMatchObject({ endsAt: LAST_YEAR });
    expect(await findLiveMemoryShare(db, mA.id, ben)).toBeNull();
    expect(await reads(mA.id)).toBe(false);
  });

  it('a person with a shared memory is split and can then start in each App', async () => {
    await share(source, ben, 'reader');
    await apply();
    for (const appId of [a, b]) {
      const h = await findOrCreateAppMemberHolding(db as never, { appId, userId: owner, agentId, encrypted: false } as never);
      expect(h.appId).toBe(appId);
    }
  });

  it('the preview lists each share, the memory that keeps it and the Apps whose memory the grantee no longer reaches', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.shares).toEqual([{ sourceMemoryId: source, granteeId: ben, role: 'reader', endsAt: NEXT_YEAR.toISOString(), keptOnAppId: a, droppedAppIds: [b] }]);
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

  it('a failure after the copy rolls the copy back with the rest', async () => {
    await share(source, ben, 'reader');
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash, onStage: s => { if (s === 'promoted') throw new Error('injected'); } })).rejects.toThrow('injected');
    expect(await db.memoryShare.count({ where: { granteeId: ben } })).toBe(1);
    expect(await db.memory.count({ where: { appMemberHolding: true } })).toBe(0);
  });

  it('two old memories shared with one person that would land on one memory with different terms refuse SOURCE_SHARE_CONFLICT', async () => {
    const agent2 = (await db.agent.create({ data: { name: 'Agent2', urn: `${org.urn}:agent2`, organizationId: org.id, createdBy: owner } })).id;
    await db.appAgent.create({ data: { appId: a, agentId: agent2 } });
    const source2 = (await db.memory.create({ data: { name: 'legacy2', urn: `${org.urn}:legacy2`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, userMemoryOfAgentId: agent2 } })).id;
    await db.node.create({ data: { memoryId: source2, loc: 'note2', name: 'note2', content: 'another', createdBy: owner } });
    proofs.push({ sourceMemoryId: source2, provenance: { creatingApp: { appId: a, evidenceRef: 'reviewed-source2' }, chats: [] } });
    await share(source, ben, 'reader');
    await share(source2, ben, 'writer');
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers).toContainEqual({ code: 'SOURCE_SHARE_CONFLICT', ids: expect.arrayContaining([source, source2]) });
  });

  it('two old memories shared on identical terms collapse into one share on the creating App\'s memory', async () => {
    const agent2 = (await db.agent.create({ data: { name: 'Agent2', urn: `${org.urn}:agent2`, organizationId: org.id, createdBy: owner } })).id;
    await db.appAgent.create({ data: { appId: a, agentId: agent2 } });
    const source2 = (await db.memory.create({ data: { name: 'legacy2', urn: `${org.urn}:legacy2`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, userMemoryOfAgentId: agent2 } })).id;
    await db.node.create({ data: { memoryId: source2, loc: 'note2', name: 'note2', content: 'another', createdBy: owner } });
    proofs.push({ sourceMemoryId: source2, provenance: { creatingApp: { appId: a, evidenceRef: 'reviewed-source2' }, chats: [] } });
    await share(source, ben, 'reader', NEXT_YEAR);
    await share(source2, ben, 'reader', NEXT_YEAR);
    await apply();
    const mA = await holdingOf(a);
    expect(await db.memoryShare.count({ where: { memoryId: mA.id } })).toBe(1);
  });

  // Victor's interim ruling on #9346 (QANW decides the wider rule): a live share is carried only when everything that lands
  // on that memory, and everything already on it, was shared with the same person on the same terms.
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
  const refused = async () => {
    const holdingsBefore = await db.memory.count({ where: { appMemberHolding: true } });
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers.map(x => x.code)).toContain('SOURCE_SHARE_CONFLICT');
    await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash })).rejects.toThrow('SPLIT_BLOCKED');
    expect(await db.memory.count({ where: { appMemberHolding: true } })).toBe(holdingsBefore);
    expect(await db.memory.findUniqueOrThrow({ where: { id: source } })).toMatchObject({ deletedAt: null });
    return p;
  };

  it('two old memories of one App, only one of them shared: refused, so the grantee reads nothing new', async () => {
    await secondSource(a);
    await share(source, ben, 'reader', NEXT_YEAR);
    await refused();
  });

  it('an unshared old memory of another App whose chat moves into the creating App\'s memory: refused', async () => {
    await secondSource(b, a);
    await share(source, ben, 'reader', NEXT_YEAR);
    await refused();
  });

  it('an existing App memory that holds content and is not shared: refused', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    const holding = await db.memory.create({ data: { name: 'held', urn: `${org.urn}:held`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, appMemberHolding: true, userMemoryOfAgentId: agentId } });
    await db.node.create({ data: { memoryId: holding.id, loc: 'already', name: 'already', content: 'content of the App memory', createdBy: owner } });
    await refused();
  });

  it('an existing empty App memory does not block a share of a single old memory', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    await db.memory.create({ data: { name: 'held', urn: `${org.urn}:held`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, appMemberHolding: true, userMemoryOfAgentId: agentId } });
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers).toEqual([]);
  });

  it('every memory that lands there shared with the same person on the same terms: goes through', async () => {
    const s2 = await secondSource(a);
    await share(source, ben, 'reader', NEXT_YEAR);
    await share(s2, ben, 'reader', NEXT_YEAR);
    await apply();
    expect(await reads((await holdingOf(a)).id)).toBe(true);
  });

  it('an ended share beside an unshared memory gives no access, so it is carried as it stands and nothing refuses', async () => {
    await secondSource(a);
    await share(source, ben, 'reader', LAST_YEAR);
    await apply();
    expect(await reads((await holdingOf(a)).id)).toBe(false);
  });

  it('a live share beside an ended one of the same person is a conflict (the ended one counts as no share)', async () => {
    const s2 = await secondSource(a);
    await share(source, ben, 'reader', NEXT_YEAR);
    await share(s2, ben, 'reader', LAST_YEAR);
    await refused();
  });

  it('a share to a memory that would be private is refused, not listed as kept', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    await db.memory.create({ data: { name: 'held', urn: `${org.urn}:held`, class: 'private', isEncrypted: true, keyVerifier: 'v', organizationId: org.id, userId: owner, createdBy: owner, appId: a, appMemberHolding: true, userMemoryOfAgentId: agentId } });
    await refused();
  });

  it('a share is not carried into another organization\'s memory (it could turn from inert to live)', async () => {
    const org2 = await db.organization.create({ data: { name: 'Other', urn: `o-${generateId()}.example` } });
    await db.orgMember.create({ data: { organizationId: org2.id, userId: ben, role: 'READER' } });
    await db.app.update({ where: { id: a }, data: { organizationId: org2.id } });
    await share(source, ben, 'reader', NEXT_YEAR);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers.map(x => x.code)).toContain('SOURCE_SHARE_CONFLICT');
  });

  it('an existing empty App memory that already holds a different share for the person: refused', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    const h = await db.memory.create({ data: { name: 'held', urn: `${org.urn}:held`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, appMemberHolding: true, userMemoryOfAgentId: agentId } });
    await share(h.id, ben, 'writer', NEXT_YEAR);
    await refused();
  });

  it('two old memories shared with one person differing only in the grantor are refused', async () => {
    const s2 = await secondSource(a);
    const other = await user();
    await share(source, ben, 'reader', NEXT_YEAR);
    await db.memoryShare.create({ data: { memoryId: s2, granteeId: ben, grantorId: other, role: 'reader', endsAt: NEXT_YEAR, createdBy: owner } });
    await refused();
  });

  it('two old memories shared with one person differing only in the end time (none against a date) are refused', async () => {
    const s2 = await secondSource(a);
    await share(source, ben, 'reader', null);
    await share(s2, ben, 'reader', NEXT_YEAR);
    await refused();
  });

  it('a share added to, or changed on, an existing App memory after the preview makes the proof stale', async () => {
    const h = await db.memory.create({ data: { name: 'held', urn: `${org.urn}:held`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, appMemberHolding: true, userMemoryOfAgentId: agentId } });
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    await share(h.id, ben, 'reader', NEXT_YEAR);
    await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash })).rejects.toThrow('STALE_SPLIT_PROOF');
  });

  it('the preview names only the Apps that take this memory\'s nodes as the ones the grantee no longer reaches', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    await secondSource(b);
    await share((await db.memory.findFirstOrThrow({ where: { name: 'legacy2' } })).id, ben, 'reader', NEXT_YEAR);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.shares.find(s => s.sourceMemoryId === source)).toMatchObject({ keptOnAppId: a, droppedAppIds: [b] });
    expect(p.manifest.shares.find(s => s.sourceMemoryId !== source)).toMatchObject({ keptOnAppId: b, droppedAppIds: [] });
  });

  it('an existing App memory already shared with someone else takes nothing from an old memory not shared with that person', async () => {
    const carol = await user();
    await db.orgMember.create({ data: { organizationId: org.id, userId: carol, role: 'READER' } });
    const h = await db.memory.create({ data: { name: 'held', urn: `${org.urn}:held`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, appMemberHolding: true, userMemoryOfAgentId: agentId } });
    await share(h.id, carol, 'reader', NEXT_YEAR);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers.map(x => x.code)).toContain('SOURCE_SHARE_CONFLICT');
    await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash })).rejects.toThrow('SPLIT_BLOCKED');
  });

  it('an old memory that brings only a file to the creating App\'s memory, and is not shared, is refused', async () => {
    const agent2 = (await db.agent.create({ data: { name: 'Agent2', urn: `${org.urn}:agent2`, organizationId: org.id, createdBy: owner } })).id;
    await db.appAgent.create({ data: { appId: a, agentId: agent2 } });
    const s2 = (await db.memory.create({ data: { name: 'legacy2', urn: `${org.urn}:legacy2`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, userMemoryOfAgentId: agent2 } })).id;
    await db.asset.create({ data: { memoryId: s2, filename: 'f.bin', mimeType: 'application/octet-stream', sizeBytes: 1, storageKey: `t/${generateId()}`, scanStatus: 'CLEAN', uploadedBy: owner } });
    proofs.push({ sourceMemoryId: s2, provenance: { creatingApp: { appId: a, evidenceRef: 'reviewed-source2' }, chats: [] } });
    await share(source, ben, 'reader', NEXT_YEAR);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers.map(x => x.code)).toContain('SOURCE_SHARE_CONFLICT');
  });

  it('a contributor from another App shared on different terms (reader against writer) is refused', async () => {
    const s2 = await secondSource(b, a);
    await share(source, ben, 'writer', NEXT_YEAR);
    await share(s2, ben, 'reader', NEXT_YEAR);
    await refused();
  });

  it('an existing App memory that holds only a file and is not shared: refused', async () => {
    await share(source, ben, 'reader', NEXT_YEAR);
    const h = await db.memory.create({ data: { name: 'held', urn: `${org.urn}:held`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, appMemberHolding: true, userMemoryOfAgentId: agentId } });
    await db.asset.create({ data: { memoryId: h.id, filename: 'f.bin', mimeType: 'application/octet-stream', sizeBytes: 1, storageKey: `t/${generateId()}`, scanStatus: 'CLEAN', uploadedBy: owner } });
    await refused();
  });

  it('an unshared old memory whose file is copied into the creating App\'s memory (a note of each old memory uses it): refused', async () => {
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
    expect(p.manifest.blockers.map(x => x.code)).toContain('SOURCE_SHARE_CONFLICT');
  });

  it('memory configuration rows still refuse, naming the code', async () => {
    await db.memoryConfig.create({ data: { memoryId: source } });
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers).toContainEqual({ code: 'SOURCE_CONFIG_DISPOSITION_REQUIRED', ids: [source] });
  });
});
