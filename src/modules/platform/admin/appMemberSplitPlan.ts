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
