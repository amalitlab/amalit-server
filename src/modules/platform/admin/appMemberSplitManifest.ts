import { validateLoc } from '../../core/lib/validateLoc.js';
import { createHash } from 'node:crypto';
import type { MemberSplitInventory, MemberSplitProvenance } from './appMemberSplitPlan.js';

/** Metadata only. The collector hashes complete persisted rows separately. */
export interface SplitInventory extends Omit<MemberSplitInventory, 'nodes'> {
  nodes: Array<MemberSplitInventory['nodes'][number] & {
    nodeType: string;
    /** Only the scope discriminator is exported; content/data values stay out of manifests. */
    data: { scope?: unknown } | null;
    /** Soft-deleted (#9350): the node stays on the retired old memory; it is listed, never moved. */
    deleted?: boolean;
  }>;
  /** Digest of complete persisted dependencies, including ciphertext, never their values. */
  persistedHash?: string;
  comments?: Array<{nodeId:string;targetNodeId:string}>;
}
export interface SplitProof {
  sourceMemoryId: string;
  provenance: MemberSplitProvenance;
  /** Reviewed root relocations for same-App slot collisions; never an overwrite. */
  placements?: Array<{rootNodeId:string;destinationLoc:string;evidenceRef:string}>;
}
export function normalizedSplitProofs(proofs:readonly SplitProof[]):SplitProof[] {
  return [...proofs].sort((a,b)=>a.sourceMemoryId.localeCompare(b.sourceMemoryId)).map(p=>({...p,
    provenance:{...p.provenance,chats:[...p.provenance.chats].sort((a,b)=>a.rootNodeId.localeCompare(b.rootNodeId))},
    ...(p.placements?{placements:[...p.placements].sort((a,b)=>a.rootNodeId.localeCompare(b.rootNodeId))}:{}),
  }));
}
export interface SplitManifest {
  version: 1;
  ownerUserId: string | null;
  proofHash: string;
  sourceMemoryIds: string[];
  appIds: string[];
  blockers: Array<{code: string; ids: string[]}>;
  nodes: Array<{sourceMemoryId: string; nodeId: string; appId: string; destLoc:string}>;
  edges: Array<{sourceMemoryId: string; edgeId: string; appId: string}>;
  removedEdges: Array<{edgeId:string;sourceNodeId:string;targetNodeId:string;sourceAppId:string;targetAppId:string}>;
  revisions: Array<{sourceMemoryId: string; revisionId: string; nodeId: string; appId: string; captureMemoryId: string}>;
  assets: Array<{sourceMemoryId: string; assetId: string; appId: string}>;
  assetCopies:Array<{sourceMemoryId:string;sourceAssetId:string;appId:string;destinationAssetId:string;sourceSha256?:string;size?:number}>;
  /**
   * One decision per (App, person) for a share of an old memory (QAKP "creating", QANW): the App's new memory keeps the share,
   * keeps it on narrower terms, or has none (`reason` says why). `droppedAppIds` are the other Apps that take nodes of those old
   * memories and whose new memory the person does not reach.
   */
  shares:Array<{appId:string;granteeId:string;outcome:'kept'|'narrowed'|'dropped';reason?:string;role:string|null;endsAt:string|null;grantorId:string|null;sourceMemoryIds:string[];droppedAppIds:string[]}>;
  /** Soft-deleted nodes (#9350, QAOC = A): left on the retired old memory, not moved, deleted or altered. `appId` is the App each would have gone to (null when no proof names it). */
  deletedNodes:Array<{sourceMemoryId:string;nodeId:string;appId:string|null}>;
  /** #6332 A6 (QAOG): per moved chat, how many of its chatbot values move with it to `appId`'s memory. A count only: no key, no value. */
  /** #6332 A6: per moved chat, the values that move (`count`) and how many of them change App, from `fromAppId` (the source memory's) to `appId` (the chat's mapped App). Counts only. */
  movedChatValues:Array<{sourceMemoryId:string;channelId:string;fromAppId:string;appId:string;count:number;restamped:number}>;
  /**
   * #10046 F5: the chatbot values the split leaves kept with each source memory, by scope: the memory's own (`APP`, `TASK`, `user.`)
   * and those of any chat that does not move. They stay with the retired old memory; a reviewer reads them here, never in a
   * docstring. Counts only (no key, place or value). ADDITIVE: a reader that predates it ignores it, and a run stored before it has
   * none. Not part of the proof: a value written after the preview changes the count the apply stores, and nothing moves on it.
   */
  leftChatbotValues:Array<{sourceMemoryId:string;scope:'APP'|'TASK'|'CHANNEL';count:number}>;
}

/** Stable value digest; JSON array order is significant. Never emits its input. */
export function splitProofHash(value: unknown): string {
  const canonical = (v: unknown): unknown => {
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map(canonical);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>[k,canonical(x)]));
    return v;
  };
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}
export function isSplitChatRoot(n: SplitInventory['nodes'][number]): boolean {
  return n.nodeType === 'chat' || n.data?.scope === 'private' || n.data?.scope === 'shared';
}

/**
 * Full-group metadata mapping. A proof is an operator-reviewed disposition,
 * not a claim inferred from an Agent install or the legacy row's current App.
 * Execution still verifies this digest under its write fences.
 */
export function buildMemberSplitManifest(inventories: readonly SplitInventory[], proofs: readonly SplitProof[]): SplitManifest {
  const ownerIds = [...new Set(inventories.map(i=>i.memory.userId))];
  const m: SplitManifest = {
    version:1,ownerUserId:ownerIds.length===1?ownerIds[0]:null,
    proofHash:splitProofHash({
      inventories:[...inventories].sort((a,b)=>a.memory.id.localeCompare(b.memory.id)).map(i=>({...i,
        nodes:[...i.nodes].sort((a,b)=>a.id.localeCompare(b.id)),edges:[...i.edges].sort((a,b)=>a.id.localeCompare(b.id)),
        revisions:[...i.revisions].sort((a,b)=>a.id.localeCompare(b.id)),
        assets:[...i.assets].sort((a,b)=>a.id.localeCompare(b.id)).map(a=>({...a,referenceNodeIds:[...a.referenceNodeIds].sort()})),
      })),
      proofs:normalizedSplitProofs(proofs),
    }),sourceMemoryIds:inventories.map(i=>i.memory.id).sort(),appIds:[],
    blockers:[],nodes:[],edges:[],removedEdges:[],revisions:[],assets:[],assetCopies:[],shares:[],deletedNodes:[],movedChatValues:[],leftChatbotValues:[],
  };
  const block=(code:string,ids:string[])=>m.blockers.push({code,ids:[...new Set(ids)].sort()});
  if (!inventories.length || ownerIds.length!==1 || !ownerIds[0]) block('SINGLE_OWNER_GROUP_REQUIRED',m.sourceMemoryIds);
  const seenSources=new Set<string>();
  const byNode=new Map<string,string>();
  const allNodeIds=new Set<string>();
  const deletedIds=new Set(inventories.flatMap(i=>i.nodes.filter(n=>n.deleted).map(n=>n.id)));
  for (const i of inventories) {
    const id=i.memory.id;
    if (seenSources.has(id)) block('DUPLICATE_SOURCE',[id]);
    seenSources.add(id);
    if (!['personal','private'].includes(i.memory.class) || !i.memory.userId || !i.memory.appId) block('SOURCE_HOLDING_REQUIRED',[id]);
    const candidates=proofs.filter(p=>p.sourceMemoryId===id);
    if(candidates.length!==1){block('SOURCE_PROOF_REQUIRED',[id]);continue;}
    const proof=candidates[0],p=proof.provenance;
    const placements=proof.placements??[];
    const placed=new Set<string>();
    for(const x of placements){
      let valid=true;
      try{validateLoc(x.destinationLoc);}catch{valid=false;}
      if(!valid || placed.has(x.rootNodeId) || !x.evidenceRef || !i.nodes.some(n=>n.id===x.rootNodeId))block('PLACEMENT_DISPOSITION_REQUIRED',[x.rootNodeId]);
      placed.add(x.rootNodeId);
    }
    const creating=p.creatingApp?.appId && p.creatingApp.evidenceRef ? p.creatingApp.appId : undefined;
    if(!creating)block('CREATING_APP_DISPOSITION_REQUIRED',[id]);
    const roots=i.nodes.filter(isSplitChatRoot);
    const rootApps=new Map<string,string>();
    for(const root of roots){
      const evidence=p.chats.filter(c=>c.rootNodeId===root.id);
      if(evidence.length!==1 || !evidence[0].appId || !evidence[0].evidenceRef){
        // A deleted chat root stays behind: its App is listed when the proof names it, and is needed only when a live node sits under it.
        if(root.deleted && !i.nodes.some(n=>!n.deleted && n.id!==root.id && (n.loc===root.loc || n.loc.startsWith(`${root.loc}:`))))continue;
        block('CHAT_APP_DISPOSITION_REQUIRED',[root.id]);continue;
      }
      rootApps.set(root.id,evidence[0].appId);
    }
    for(const c of p.chats)if(!roots.some(r=>r.id===c.rootNodeId))block('UNKNOWN_CHAT_PROVENANCE',[c.rootNodeId]);
    for(const n of i.nodes){
      if(allNodeIds.has(n.id))block('DUPLICATE_NODE',[n.id]);allNodeIds.add(n.id);
      const containing=roots.filter(r=>n.loc===r.loc || n.loc.startsWith(`${r.loc}:`));
      const apps=[...new Set(containing.map(r=>rootApps.get(r.id)))];
      if(apps.length>1){block('NESTED_CHAT_APP_CONFLICT',containing.map(r=>r.id));continue;}
      const appId=containing.length ? apps[0] : creating;
      if(n.deleted){m.deletedNodes.push({sourceMemoryId:id,nodeId:n.id,appId:appId??null});continue;}
      if(appId){byNode.set(n.id,appId);const choices=placements.filter(x=>{const root=i.nodes.find(r=>r.id===x.rootNodeId);return root && (n.loc===root.loc || n.loc.startsWith(`${root.loc}:`));}).sort((a,b)=>i.nodes.find(r=>r.id===b.rootNodeId)!.loc.length-i.nodes.find(r=>r.id===a.rootNodeId)!.loc.length);
        const choice=choices[0],root=choice?i.nodes.find(r=>r.id===choice.rootNodeId):undefined;
        const destLoc=choice && root?choice.destinationLoc+n.loc.slice(root.loc.length):n.loc;
        m.nodes.push({sourceMemoryId:id,nodeId:n.id,appId,destLoc});}
    }
  }
  // Comment threads follow their target, independently of their id-derived
  // loc. They are never ordinary creating-App notes.
  for(const i of inventories)for(const c of i.comments??[]){
    const targetApp=byNode.get(c.targetNodeId),node=m.nodes.find(n=>n.nodeId===c.nodeId);
    if(!targetApp || !node)block('COMMENT_TARGET_DISPOSITION_REQUIRED',[c.nodeId]);
    else{node.appId=targetApp;byNode.set(c.nodeId,targetApp);}
  }
  for(const p of proofs)if(!seenSources.has(p.sourceMemoryId))block('UNKNOWN_SOURCE_PROOF',[p.sourceMemoryId]);
  for(const i of inventories){
    const sourceMemoryId=i.memory.id;
    for(const e of i.edges){
      if(deletedIds.has(e.sourceId) && deletedIds.has(e.targetId))continue; // between deleted nodes: stays where it is
      const a=byNode.get(e.sourceId),b=byNode.get(e.targetId);
      if(!a || !b)block('EDGE_ENDPOINT_DISPOSITION_REQUIRED',[e.id]);
      else if(a!==b)m.removedEdges.push({edgeId:e.id,sourceNodeId:e.sourceId,targetNodeId:e.targetId,sourceAppId:a,targetAppId:b});
      else m.edges.push({sourceMemoryId,edgeId:e.id,appId:a});
    }
    for(const r of i.revisions){
      if(deletedIds.has(r.nodeId))continue; // a deleted node's history stays with it
      const appId=byNode.get(r.nodeId);
      if(appId)m.revisions.push({sourceMemoryId,revisionId:r.id,nodeId:r.nodeId,appId,captureMemoryId:sourceMemoryId});
      else block('REVISION_NODE_DISPOSITION_REQUIRED',[r.id]);
    }
    for(const a of i.assets){
      const liveRefs=a.referenceNodeIds.filter(id=>!deletedIds.has(id));
      // A file only deleted nodes use must not surface in a live memory: it keeps needing a disposition.
      if(a.referenceNodeIds.length && !liveRefs.length)block('ASSET_REFERENCE_DISPOSITION_REQUIRED',[a.id]);
      const apps=[...new Set(liveRefs.map(id=>byNode.get(id)))];
      if(apps.includes(undefined))block('ASSET_REFERENCE_DISPOSITION_REQUIRED',[a.id]);
      if(apps.length>1){
        for(const appId of apps)if(appId)m.assetCopies.push({sourceMemoryId,sourceAssetId:a.id,appId,destinationAssetId:splitProofHash({kind:'member-split-asset',sourceMemoryId,assetId:a.id,appId}).slice(0,32)});
      }
      else{
        const appId=apps[0] ?? proofs.find(p=>p.sourceMemoryId===sourceMemoryId)?.provenance.creatingApp?.appId;
        if(appId)m.assets.push({sourceMemoryId,assetId:a.id,appId});else block('ASSET_APP_DISPOSITION_REQUIRED',[a.id]);
      }
    }
  }
  const slots=new Map<string,string>();
  for(const n of m.nodes){const key=JSON.stringify([n.appId,n.destLoc]);const prior=slots.get(key);if(prior)block('NODE_DESTINATION_COLLISION',[prior,n.nodeId]);else slots.set(key,n.nodeId);}
  m.appIds=[...new Set([...m.nodes.map(n=>n.appId),...m.assets.map(a=>a.appId),...m.assetCopies.map(a=>a.appId),...proofs.map(p=>p.provenance.creatingApp?.appId).filter((v):v is string=>!!v)])].sort();
  for(const key of ['nodes','edges','revisions','assets'] as const)m[key].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
  m.assetCopies.sort((a,b)=>a.destinationAssetId.localeCompare(b.destinationAssetId));
  m.removedEdges.sort((a,b)=>a.edgeId.localeCompare(b.edgeId));
  m.deletedNodes.sort((a,b)=>a.nodeId.localeCompare(b.nodeId));
  m.blockers.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return m;
}

/** Sort ONLY database row sets. Nested JSON arrays retain their original order. */
export function splitRowSetHash(record:Record<string,unknown>):string {
  return splitProofHash(Object.fromEntries(Object.entries(record).map(([key,value])=>[key,
    Array.isArray(value)?[...value].sort((a,b)=>String(a?.id??JSON.stringify(a)).localeCompare(String(b?.id??JSON.stringify(b)))):value,
  ])));
}
