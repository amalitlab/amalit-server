import { describe, expect, it } from 'vitest';
import { previewMemberSplit, type MemberSplitInventory, type MemberSplitProvenance } from './appMemberSplitPlan.js';

const inventory = (): MemberSplitInventory => ({
  memory: { id: 'legacy', userId: 'owner', createdBy: 'different-creator', appId: 'current-app', class: 'personal', isEncrypted: false },
  nodes: ['chats:a', 'chats:a:messages:1', 'chats:b', 'chats:b:messages:1', 'notes'].map((loc, i) => ({ id: `n${i}`, loc, revisionContentHash: `h${i}`, updatedAt: '2026-10-21T00:00:00Z' })),
  edges: [{ id: 'edge', sourceId: 'n0', targetId: 'n2' }],
  revisions: [{ id: 'history', nodeId: 'n3' }],
  assets: [{ id: 'asset', referenceNodeIds: ['n3'] }],
});
const provenance = (): MemberSplitProvenance => ({ creatingApp: { appId: 'A', evidenceRef: 'approved-origin-record' }, chats: [{ rootNodeId: 'n0', appId: 'A', evidenceRef: 'persisted-session-proof-A' }, { rootNodeId: 'n2', appId: 'B', evidenceRef: 'persisted-session-proof-B' }] });

describe('member split inventory preview', () => {
  it('maps descendants, edges, history and assets without guessing from current App or creator', () => {
    const p = previewMemberSplit(inventory(), provenance());
    expect(p.ownerUserId).toBe('owner');
    expect(p.nodes).toEqual([{ nodeId: 'n0', appId: 'A' }, { nodeId: 'n1', appId: 'A' }, { nodeId: 'n2', appId: 'B' }, { nodeId: 'n3', appId: 'B' }, { nodeId: 'n4', appId: 'A' }]);
    expect(p.edges).toEqual([{ edgeId: 'edge', appId: 'A' }]);
    expect(p.revisions).toEqual([{ revisionId: 'history', nodeId: 'n3', appId: 'B', captureMemoryId: 'legacy' }]);
    expect(p.assets).toEqual([{ assetId: 'asset', appId: 'B' }]);
    expect(p.blockers).toEqual([{ code: 'EDGE_CROSS_APP_DISPOSITION_REQUIRED', ids: ['edge'] }, { code: 'CHAT_SPLIT_MOVE_CAPABILITY_REQUIRED', ids: ['n0', 'n2'] }]);
  });
  it('does not infer creating App or unknown chat provenance', () => {
    const p = previewMemberSplit(inventory(), { creatingApp: null, chats: [] });
    expect(p.nodes).toEqual([]);
    expect(p.blockers.map(b => b.code)).toContain('CREATING_APP_DISPOSITION_REQUIRED');
    expect(p.blockers.map(b => b.code)).toContain('CHAT_APP_DISPOSITION_REQUIRED');
  });
  it('refuses conflicting chat proofs and multi-App assets', () => {
    const i = inventory(); i.assets[0].referenceNodeIds = ['n1', 'n3'];
    expect(previewMemberSplit(i, provenance()).blockers.map(b => b.code)).toContain('MULTI_APP_ASSET_DISPOSITION_REQUIRED');
    const p = provenance(); p.chats.push({ rootNodeId: 'n0', appId: 'B', evidenceRef: 'conflicting-proof' });
    expect(previewMemberSplit(i, p).blockers.map(b => b.code)).toContain('CHAT_APP_CONFLICT');
  });
  it('surfaces encrypted movement and keeps preview deterministic and side-effect free', () => {
    const i = inventory(); i.memory.isEncrypted = true;
    const original = structuredClone(i);
    const first = previewMemberSplit(i, provenance());
    expect(first.blockers.map(b => b.code)).toContain('ENCRYPTED_SPLIT_CAPABILITY_REQUIRED');
    expect(i).toEqual(original);
    expect(previewMemberSplit({ ...i, nodes: [...i.nodes].reverse() }, provenance()).inventoryHash).toBe(first.inventoryHash);
    i.nodes[0].revisionContentHash = 'changed';
    expect(previewMemberSplit(i, provenance()).inventoryHash).not.toBe(first.inventoryHash);
  });
});
