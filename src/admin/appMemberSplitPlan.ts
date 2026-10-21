import { createHash } from 'node:crypto';

/** A synthetic/exported inventory; no plaintext is included in a plan or its blockers. */
export interface MemberSplitInventory {
  memory: { id: string; userId: string | null; appId: string | null; createdBy: string | null; isEncrypted: boolean; class: string };
  nodes: Array<{ id: string; loc: string; revisionContentHash: string | null; updatedAt: string }>;
  edges: Array<{ id: string; sourceId: string; targetId: string }>;
  revisions: Array<{ id: string; nodeId: string }>;
  assets: Array<{ id: string; referenceNodeIds: string[] }>;
}

/** Explicit operator-reviewed provenance references, never inferred from membership or an Agent install. */
export interface MemberSplitProvenance {
  creatingApp: { appId: string; evidenceRef: string } | null;
  chats: Array<{ rootNodeId: string; appId: string; evidenceRef: string }>;
}

export interface MemberSplitPlan {
  version: 1;
  sourceMemoryId: string;
  ownerUserId: string | null;
  inventoryHash: string;
  blockers: Array<{ code: string; ids: string[] }>;
  nodes: Array<{ nodeId: string; appId: string }>;
  edges: Array<{ edgeId: string; appId: string }>;
  revisions: Array<{ revisionId: string; nodeId: string; appId: string; captureMemoryId: string }>;
  assets: Array<{ assetId: string; appId: string }>;
}

/**
 * Preview the complete split mapping without touching a DB or storage.
 * The hash pins the inventory/provenance for a future executor; a blocked plan
 * is not an executable migration. Source-to-destination movement remains under
 * the shared mover, key, snapshot and indexing invariants.
 */
export function previewMemberSplit(inventory: MemberSplitInventory, provenance: MemberSplitProvenance): MemberSplitPlan {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]));
    return value;
  };
  const plan: MemberSplitPlan = {
    version: 1, sourceMemoryId: inventory.memory.id, ownerUserId: inventory.memory.userId,
    inventoryHash: createHash('sha256').update(JSON.stringify(canonical({ inventory, provenance }))).digest('hex'),
    blockers: [], nodes: [], edges: [], revisions: [], assets: [],
  };
  const block = (code: string, ids: string[]) => plan.blockers.push({ code, ids: [...new Set(ids)].sort() });
  if (!inventory.memory.userId || !['personal', 'private'].includes(inventory.memory.class)) block('OWNER_IDENTITY_REQUIRED', [inventory.memory.id]);
  if (!provenance.creatingApp?.appId || !provenance.creatingApp.evidenceRef) block('CREATING_APP_DISPOSITION_REQUIRED', [inventory.memory.id]);
  // Do not read/decrypt encrypted content or rewrite ciphertext through a raw
  // move. The operator supplies the approved key/movement capability separately.
  if (inventory.memory.isEncrypted) block('ENCRYPTED_SPLIT_CAPABILITY_REQUIRED', [inventory.memory.id]);
  const roots = inventory.nodes.filter(n => /^chats:[^:]+$/.test(n.loc));
  const byNode = new Map<string, string>();
  for (const node of inventory.nodes) {
    const root = roots.find(r => node.loc === r.loc || node.loc.startsWith(`${r.loc}:`));
    let appId: string | undefined;
    if (root) {
      const evidence = provenance.chats.filter(p => p.rootNodeId === root.id && p.appId && p.evidenceRef);
      const apps = [...new Set(evidence.map(p => p.appId))];
      if (apps.length !== 1) block(apps.length > 1 ? 'CHAT_APP_CONFLICT' : 'CHAT_APP_DISPOSITION_REQUIRED', [root.id]);
      else appId = apps[0];
    } else appId = provenance.creatingApp?.evidenceRef ? provenance.creatingApp.appId : undefined;
    if (appId) { byNode.set(node.id, appId); plan.nodes.push({ nodeId: node.id, appId }); }
  }
  for (const evidence of provenance.chats) if (!roots.some(r => r.id === evidence.rootNodeId)) block('UNKNOWN_CHAT_PROVENANCE', [evidence.rootNodeId]);
  for (const edge of inventory.edges) {
    const appId = byNode.get(edge.sourceId);
    const targetAppId = byNode.get(edge.targetId);
    if (!targetAppId) block('EDGE_TARGET_DISPOSITION_REQUIRED', [edge.id]);
    else if (appId && appId !== targetAppId) block('EDGE_CROSS_APP_DISPOSITION_REQUIRED', [edge.id]);
    if (appId) plan.edges.push({ edgeId: edge.id, appId });
    else block('EDGE_SOURCE_DISPOSITION_REQUIRED', [edge.id]);
  }
  for (const revision of inventory.revisions) {
    const appId = byNode.get(revision.nodeId);
    if (appId) plan.revisions.push({ revisionId: revision.id, nodeId: revision.nodeId, appId, captureMemoryId: inventory.memory.id });
    else block('REVISION_NODE_DISPOSITION_REQUIRED', [revision.id]);
  }
  for (const asset of inventory.assets) {
    const apps = [...new Set(asset.referenceNodeIds.map(id => byNode.get(id)).filter((v): v is string => v !== undefined))];
    if (asset.referenceNodeIds.some(id => !byNode.has(id))) block('ASSET_REFERENCE_DISPOSITION_REQUIRED', [asset.id]);
    if (apps.length > 1) block('MULTI_APP_ASSET_DISPOSITION_REQUIRED', [asset.id]);
    else {
      const appId = apps[0] ?? (provenance.creatingApp?.evidenceRef ? provenance.creatingApp.appId : undefined);
      if (appId) plan.assets.push({ assetId: asset.id, appId });
      else block('ASSET_APP_DISPOSITION_REQUIRED', [asset.id]);
    }
  }
  // Existing moveNodeSubtree intentionally refuses chat roots at any class.
  // No preview is misrepresented as executable until that prerequisite is gated.
  if (roots.length) block('CHAT_SPLIT_MOVE_CAPABILITY_REQUIRED', roots.map(r => r.id));
  plan.blockers = plan.blockers.filter((b, i, all) => all.findIndex(x => x.code === b.code && JSON.stringify(x.ids) === JSON.stringify(b.ids)) === i);
  return plan;
}
