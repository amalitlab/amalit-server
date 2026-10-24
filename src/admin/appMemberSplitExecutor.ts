import { mintMemoryUrnV2 } from '../lib/mintMemoryUrnV2.js';
import { participantAppWhere } from '../lib/auth/appParticipation.js';
import { isAgentInstalledAndLicensed } from '../lib/appAgent.js';
import { resetEmbeddingObligations } from '../services/embedding/obligation.js';
import { memoryIsVectorIndexed } from '../lib/embedding/indexing.js';
import { resyncDerivedIncludesForNodes } from '../lib/includes/writeIncludes.js';
import { Prisma, type PrismaClient } from '../generated/prisma/index.js';
import { buildMemberSplitManifest, splitProofHash, splitRowSetHash, normalizedSplitProofs, type SplitInventory, type SplitProof, type SplitManifest } from './appMemberSplitManifest.js';
import { generateId } from '../lib/id.js';
import { lockAppMemberHolding, lockAppMemberHoldingUser } from '../lib/appMemberHolding.js';
import { moveNodeSubtree } from '../lib/nodeSubtreeMove.js';
import { issueMemberSplitMove, splitMoveFields } from '../lib/memberSplitMove.js';
import { encryptNodeFieldsWithKey, decryptNodeFieldsWithKey } from '../lib/nodeCrypto.js';
import { makeKeyVerifier, verifyDataKey } from '../lib/memoryUnlock.js';
import { decryptStorageKey, encryptStorageKeyForMemory } from '../lib/asset/encryption.js';
import type { EncryptionKey } from '../lib/crypto.js';
import { acquireLockSet, ancestorLocs } from '../lib/nodeSubtreeLock.js';

type Tx=Prisma.TransactionClient;
export interface SplitGroupInput {
  ownerUserId:string;
  proofs:SplitProof[];
  /** Explicit keys keyed by source/destination memory id; new targets use app:<id>. Never serialized. */
  keys?:ReadonlyMap<string,EncryptionKey>;
}
export interface SplitApplyInput extends SplitGroupInput {
  expectedProofHash:string;
  /** Fault-injection/observation hook for the offline operator; never a public request input. */
  onStage?:(stage:'locked'|'destinations'|'moved'|'promoted')=>void|Promise<void>;
}
const fail=(code:string):never=>{throw new Error(code);};
function memoryKey(input:SplitGroupInput,m:{id:string;isEncrypted:boolean;keyVerifier:string|null}):EncryptionKey|undefined {
  if(!m.isEncrypted)return undefined;
  const key=input.keys?.get(m.id);
  if(!key || !m.keyVerifier || !verifyDataKey(m.keyVerifier,key))return fail('SPLIT_KEY_REQUIRED');
  return key;
}

async function collect(tx:Tx,input:SplitGroupInput){
  const owner=await tx.user.findUnique({where:{id:input.ownerUserId}});
  if(!owner || owner.deletedAt)return fail('SPLIT_OWNER_UNAVAILABLE');
  const memories=await tx.memory.findMany({where:{userId:input.ownerUserId,deletedAt:null,appId:{not:null},userMemoryOfAgentId:{not:null},class:{in:['personal','private']}},orderBy:{id:'asc'}});
  const sources=memories.filter(m=>!m.appMemberHolding),ids=memories.map(m=>m.id),sourceIds=sources.map(m=>m.id);
  const nodes=await tx.node.findMany({where:{memoryId:{in:ids}},orderBy:{id:'asc'}});
  const nodeIds=nodes.map(n=>n.id);
  const [edges,revisions,assets,channels,sessions,pending,historyRefs]=await Promise.all([
    tx.edge.findMany({where:{OR:[{memoryId:{in:ids}},{sourceId:{in:nodeIds}},{targetId:{in:nodeIds}}]},orderBy:{id:'asc'}}),
    tx.nodeRevision.findMany({where:{nodeId:{in:nodeIds},OR:[{memoryId:{in:ids}},{memoryId:null}]},orderBy:{id:'asc'}}),
    tx.asset.findMany({where:{memoryId:{in:ids}},orderBy:{id:'asc'}}),
    tx.channel.findMany({where:{OR:[{memoryId:{in:ids}},{chatRootNodeId:{in:nodeIds}}]},orderBy:{id:'asc'}}),
    tx.session.findMany({where:{memoryId:{in:ids}},orderBy:{id:'asc'}}),
    tx.pendingEdge.findMany({where:{sourceId:{in:nodeIds}},orderBy:{id:'asc'}}),
    tx.nodeRevision.findMany({where:{OR:[{memoryId:{in:ids}},{nodeId:{in:nodeIds}}]},select:{id:true,nodeId:true,memoryId:true},orderBy:{id:'asc'}}),
  ]);
  // A reference can live outside its asset's memory. Scan reference metadata
  // across the endpoint; an opaque foreign encrypted payload is not evidence
  // that it contains no reference. Such an asset group stays BLOCKED.
  const sourceAssets=assets.filter(a=>sourceIds.includes(a.memoryId??''));
  const sourceAssetIds=sourceAssets.map(a=>a.id);
  // Foreign payloads stay in PostgreSQL: project reference fields and a digest,
  // never the unrelated JSON body. Own encrypted fields use verified keys.
  const referenceCensus=sourceAssets.length?await tx.$queryRaw<Array<{id:string;memoryId:string;isEncrypted:boolean;assetId:string|null;flatAssetId:string|null;dataHash:string}>>`
    SELECT n.id, n.memory_id AS "memoryId", m.is_encrypted AS "isEncrypted",
      n.data #>> '{asset,id}' AS "assetId", n.data ->> 'assetId' AS "flatAssetId",
      encode(sha256(convert_to(n.data::text,'UTF8')),'hex') AS "dataHash"
    FROM nodes n JOIN memories m ON m.id=n.memory_id
    WHERE n.data IS NOT NULL AND (
      (n.data #>> '{asset,id}') = ANY(${sourceAssetIds}::text[])
      OR (n.data ->> 'assetId') = ANY(${sourceAssetIds}::text[])
      OR (m.is_encrypted AND NOT (n.memory_id = ANY(${ids}::text[]))))
    ORDER BY n.id
  `:[];
  const decodedCensus=sourceAssets.length?nodes.map(n=>{
    const memory=memories.find(m=>m.id===n.memoryId)!;
    return memory.isEncrypted?{...n,...decryptNodeFieldsWithKey({data:n.data},memoryKey(input,memory)!)}:n;
  }):[];
  const ownExternalReferences=decodedCensus.filter(n=>!sourceIds.includes(n.memoryId)).filter(n=>{
    const data=n.data as {asset?:{id?:unknown};assetId?:unknown}|null;
    return sourceAssets.some(a=>data?.asset?.id===a.id || data?.assetId===a.id);
  });
  const externalReferences=[...referenceCensus.filter(n=>!ids.includes(n.memoryId) &&
    sourceAssets.some(a=>n.assetId===a.id || n.flatAssetId===a.id)),...ownExternalReferences];

  const opaqueCandidates=referenceCensus.filter(n=>!ids.includes(n.memoryId) && n.isEncrypted);
  const readableForeign=new Set<string>();
  const decryptedForeignReferences:Array<{id:string}>=[];
  const foreignMemories=opaqueCandidates.length?await tx.memory.findMany({where:{id:{in:[...new Set(opaqueCandidates.map(n=>n.memoryId))].filter(id=>input.keys?.has(id))}},select:{id:true,keyVerifier:true}}):[];
  for(const memory of foreignMemories){
    const key=input.keys?.get(memory.id);
    if(!key || !memory.keyVerifier || !verifyDataKey(memory.keyVerifier,key))continue;
    // Whole foreign payloads are fetched only after explicit supplied-key
    // capability verifies. Their plaintext never enters the report/receipt.
    const rows=await tx.node.findMany({where:{id:{in:opaqueCandidates.filter(n=>n.memoryId===memory.id).map(n=>n.id)}},select:{id:true,memoryId:true,data:true}});
    for(const row of rows){
      const plain=decryptNodeFieldsWithKey({...row},key);
      const data=plain.data as {asset?:{id?:unknown};assetId?:unknown}|null;
      if(sourceAssets.some(a=>data?.asset?.id===a.id || data?.assetId===a.id))decryptedForeignReferences.push({id:row.id});
    }
    readableForeign.add(memory.id);
  }
  const opaqueReferences=opaqueCandidates.filter(n=>!readableForeign.has(n.memoryId));
  const [shares,configs]=await Promise.all([
    tx.memoryShare.findMany({where:{memoryId:{in:sourceIds}}}),
    tx.memoryConfig.findMany({where:{memoryId:{in:sourceIds}}}),
  ]);
  const comments=await tx.commentMeta.findMany({where:{OR:[{targetNodeId:{in:nodeIds}},{nodeId:{in:nodeIds}}]}});
  const channelIds=channels.map(c=>c.id);
  const [registers,readStates,defaultApps]=await Promise.all([
    tx.registerEntry.findMany({where:{channelId:{in:channelIds}}}),
    tx.channelReadState.findMany({where:{channelId:{in:channelIds}}}),
    tx.app.findMany({where:{defaultChannelId:{in:channelIds}},select:{id:true,defaultChannelId:true}}),
  ]);
  const inventories:SplitInventory[]=sources.map(memory=>{
    const ownNodes=nodes.filter(n=>n.memoryId===memory.id),key=memoryKey(input,memory);
    const plaintext=ownNodes.map(n=>memory.isEncrypted?decryptNodeFieldsWithKey({...n},key!):n);
    const ownAssets=assets.filter(a=>a.memoryId===memory.id);
    return {
      memory,
      comments:comments.filter(c=>ownNodes.some(n=>n.id===c.nodeId)).map(c=>({nodeId:c.nodeId,targetNodeId:c.targetNodeId})),
      nodes:plaintext.map(n=>({id:n.id,loc:n.loc,nodeType:n.nodeType,data:n.data && typeof n.data==='object' && !Array.isArray(n.data)?{scope:(n.data as {scope?:unknown}).scope}:null,revisionContentHash:n.revisionContentHash,updatedAt:n.updatedAt?.toISOString()??n.createdAt.toISOString()})),
      edges:edges.filter(e=>ownNodes.some(n=>n.id===e.sourceId)),
      revisions:revisions.filter(r=>ownNodes.some(n=>n.id===r.nodeId)),
      assets:ownAssets.map(a=>({id:a.id,referenceNodeIds:decodedCensus.filter(n=>sourceIds.includes(n.memoryId)).filter(n=>{
        const data=n.data as {asset?:{id?:unknown};assetId?:unknown}|null;
        return data?.asset?.id===a.id || data?.assetId===a.id;
      }).map(n=>n.id)})),
      persistedHash:splitRowSetHash({memory,ownNodes,edges,revisions,assets,channels,sessions,pending,registers,readStates,defaultApps,comments,referenceCensus,historyRefs,shares,configs}),
    };
  });
  const manifest=buildMemberSplitManifest(inventories,input.proofs);
  // Incoming edges have a foreign source and are absent from source-owned
  // inventories. Resolve endpoint App metadata without reading foreign bodies.
  const externalEndpointIds=[...new Set(edges.flatMap(e=>[e.sourceId,e.targetId]))].filter(id=>!nodeIds.includes(id));
  const externalEndpoints=externalEndpointIds.length?await tx.node.findMany({where:{id:{in:externalEndpointIds}},select:{id:true,memory:{select:{appId:true,appMemberHolding:true,class:true}}}}):[];
  const endpointApp=(id:string)=>manifest.nodes.find(n=>n.nodeId===id)?.appId ?? (()=>{
    const memory=externalEndpoints.find(n=>n.id===id)?.memory;
    return memory && (memory.appMemberHolding || memory.class==='app')?memory.appId:null;
  })();
  for(const edge of edges){
    const sourceAppId=endpointApp(edge.sourceId),targetAppId=endpointApp(edge.targetId);
    if(!sourceAppId || !targetAppId){
      if(!manifest.blockers.some(b=>b.code==='EDGE_ENDPOINT_DISPOSITION_REQUIRED' && b.ids.includes(edge.id)))manifest.blockers.push({code:'EDGE_ENDPOINT_DISPOSITION_REQUIRED',ids:[edge.id]});
      continue;
    }
    manifest.blockers=manifest.blockers.filter(b=>!(b.code==='EDGE_ENDPOINT_DISPOSITION_REQUIRED' && b.ids.includes(edge.id)));
    if(sourceAppId!==targetAppId && !manifest.removedEdges.some(e=>e.edgeId===edge.id))manifest.removedEdges.push({edgeId:edge.id,sourceNodeId:edge.sourceId,targetNodeId:edge.targetId,sourceAppId,targetAppId});
  }
  manifest.removedEdges.sort((a,b)=>a.edgeId.localeCompare(b.edgeId));

  // Canonical rows participate in the proof even though they are not legacy
  // sources. Existing contents, destinations and dependents cannot drift unseen.
  manifest.proofHash=splitRowSetHash({manifestHash:manifest.proofHash,owner,memories,nodes,edges,revisions,assets,channels,sessions,pending,registers,readStates,defaultApps,comments,referenceCensus,historyRefs,shares,configs,externalEndpoints,removedEdges:manifest.removedEdges});
  const block=(code:string,affected:string[])=>manifest.blockers.push({code,ids:affected.sort()});
  const participation=await participantAppWhere(tx,{userId:input.ownerUserId},{includeMemberships:true});
  const eligibleApps=participation?await tx.app.findMany({where:{AND:[participation],id:{in:manifest.appIds},deletedAt:null,uninstalledAt:null},select:{id:true}}):[];
  for(const appId of manifest.appIds){
    const assigned=sources.filter(source=>manifest.nodes.some(n=>n.sourceMemoryId===source.id && n.appId===appId) || input.proofs.some(p=>p.sourceMemoryId===source.id && p.provenance.creatingApp?.appId===appId));
    if(!eligibleApps.some(a=>a.id===appId) || (await Promise.all(assigned.map(source=>source.userMemoryOfAgentId?isAgentInstalledAndLicensed(tx,appId,source.userMemoryOfAgentId):false))).some(ok=>!ok))block('APP_NOT_ELIGIBLE',[appId]);
  }

  for(const c of comments){
    const node=nodes.find(n=>n.id===c.nodeId),target=nodes.find(n=>n.id===c.targetNodeId);
    if(!node || !target || node.memoryId!==target.memoryId)block('COMMENT_SOURCE_DISPOSITION_REQUIRED',[c.nodeId]);
    const appId=manifest.nodes.find(n=>n.nodeId===c.targetNodeId)?.appId;
    if(appId && (memories.some(m=>m.appMemberHolding && m.appId===appId && m.class==='private') || sources.some(s=>s.isEncrypted && manifest.nodes.some(n=>n.sourceMemoryId===s.id && n.appId===appId))))block('COMMENT_DESTINATION_UNCOMMENTABLE',[c.nodeId]);
    if(node && target && node.loc.startsWith(`${target.loc}:`))block('COMMENT_SUBTREE_LAYOUT_REQUIRED',[c.nodeId]);
  }
  if(externalReferences.length || decryptedForeignReferences.length)block('ASSET_EXTERNAL_REFERENCE_DISPOSITION_REQUIRED',[...new Set([...externalReferences,...decryptedForeignReferences].map(n=>n.id))]);
  if(opaqueReferences.length)block('ASSET_OPAQUE_REFERENCE_CENSUS_REQUIRED',sourceAssets.map(a=>a.id));
  if(shares.length)block('SOURCE_SHARE_DISPOSITION_REQUIRED',sourceIds);
  if(configs.length)block('SOURCE_CONFIG_DISPOSITION_REQUIRED',sourceIds);
  for(const s of sources){
    if(s.source || s.schema || s.requiresLicense || s.listedOnMarketplace)block('SOURCE_POLICY_DISPOSITION_REQUIRED',[s.id]);
  }
  for(const r of historyRefs)if(sourceIds.includes(nodes.find(n=>n.id===r.nodeId)?.memoryId??'') && r.memoryId!==null && r.memoryId!==nodes.find(n=>n.id===r.nodeId)?.memoryId)block('HISTORY_CAPTURE_DISPOSITION_REQUIRED',[r.id]);
  for(const r of historyRefs)if(sourceIds.includes(r.memoryId??'') && !nodeIds.includes(r.nodeId))block('HISTORY_CAPTURE_DISPOSITION_REQUIRED',[r.id]);
  // Tombstoned nodes remain data and history, not an excuse to skip a row. The
  // shared mover excludes them, so they need explicit disposition before apply.
  for(const n of nodes)if(sourceIds.includes(n.memoryId) && n.deletedAt)block('DELETED_NODE_DISPOSITION_REQUIRED',[n.id]);
  for(const s of sessions)if(sourceIds.includes(s.memoryId??'') && (!s.appId || !manifest.appIds.includes(s.appId)))block('SESSION_APP_DISPOSITION_REQUIRED',[s.id]);
  for(const c of channels)if(sourceIds.includes(c.memoryId)){
    const mapping=manifest.nodes.find(n=>n.nodeId===c.chatRootNodeId);
    if(!mapping)block('CHANNEL_ROOT_DISPOSITION_REQUIRED',[c.id]);
    else {
      const foreignRegisters=registers.filter(r=>r.channelId===c.id && (r.organizationId!==null || r.appId!==mapping.appId));
      const foreignReads=readStates.filter(r=>r.channelId===c.id && r.appId!==null && r.appId!==mapping.appId);
      const foreignDefaults=defaultApps.filter(a=>a.defaultChannelId===c.id && a.id!==mapping.appId);
      if(foreignRegisters.length || foreignReads.length || foreignDefaults.length)block('CHANNEL_CONTEXT_DISPOSITION_REQUIRED',[c.id]);
    }
  }
  for(const p of pending)if(!p.deletedAt && sourceIds.includes(nodes.find(n=>n.id===p.sourceId)?.memoryId??''))block('PENDING_EDGE_DISPOSITION_REQUIRED',[p.id]);
  for(const n of nodes.filter(n=>sourceIds.includes(n.memoryId))){
    const memory=sources.find(m=>m.id===n.memoryId)!;
    const plain=memory.isEncrypted?decryptNodeFieldsWithKey({...n},memoryKey(input,memory)!):n;
    const data=plain.data as {scope?:unknown;appId?:unknown}|null;
    const mapped=manifest.nodes.find(x=>x.nodeId===n.id);
    if(data?.scope==='shared')block('CHAT_SCOPE_DISPOSITION_REQUIRED',[n.id]);
    if((n.nodeType==='chat' || data?.scope==='private') && typeof data?.appId==='string' && data.appId!==mapped?.appId)block('CHAT_PERSISTED_APP_CONFLICT',[n.id]);
  }
  manifest.proofHash=splitProofHash({proofHash:manifest.proofHash,blockers:manifest.blockers});
  return {manifest,sources,memories,nodes,edges,revisions,assets,channels,sessions,pending,comments};
}

/** Offline metadata-only output. Read-only preview decrypts only with explicitly supplied verified keys. */
export async function previewMemberSplitGroup(db:PrismaClient,input:SplitGroupInput){
  return db.$transaction(async tx=>({manifest:(await collect(tx,input)).manifest}),{isolationLevel:'RepeatableRead',timeout:30_000});
}

/**
 * One complete user's promotion is one DB transaction. The user advisory fence
 * may wait; dependency table fences are fail-fast:
 * operator execution never waits behind a half-finished application write.
 * Ordinary read-only queries retain MVCC access to the pre-commit snapshot.
 */
export async function applyMemberSplitGroup(db:PrismaClient,input:SplitApplyInput):Promise<{proofHash:string;destinations:Array<{appId:string;memoryId:string}>;removedEdges:SplitManifest['removedEdges']}> {
  if(!/^[a-f0-9]{64}$/.test(input.expectedProofHash))return fail('STALE_SPLIT_PROOF');
  return db.$transaction(async tx=>{
    await lockAppMemberHoldingUser(tx,input.ownerUserId);
    // Global table fencing is deliberate for this OFFLINE operator operation,
    // not used on runtime provisioning. Fail rather than queue behind writers.
    // This also fences inserts into dependencies that row locks cannot cover.
    await tx.$executeRawUnsafe('LOCK TABLE app_member_split_runs, apps, app_agents, app_members, agent_subscriptions, agent_org_grants, agents, organizations, org_members, assets, channel_read_states, channels, comment_meta, edges, memories, memory_shares, memory_configs, node_revisions, nodes, pending_edges, register_entries, sessions, users IN EXCLUSIVE MODE NOWAIT');
    const completed=await tx.appMemberSplitRun.findUnique({where:{proofHash:input.expectedProofHash}});
    if(completed){
      if(completed.ownerUserId!==input.ownerUserId)return fail('STALE_SPLIT_PROOF');
      const saved=completed.manifest as unknown as {destinations:Array<{appId:string;memoryId:string}>;resultIds:string[];inputProofHash:string;removedEdges:SplitManifest['removedEdges']};
      if(saved.inputProofHash!==splitProofHash({ownerUserId:input.ownerUserId,proofs:normalizedSplitProofs(input.proofs)}))return fail('STALE_SPLIT_PROOF');
      const current=await resultSnapshot(tx,saved.resultIds);
      if(splitRowSetHash(current)!==completed.resultHash)return fail('SPLIT_COMPLETED_RESULT_DRIFT');
      return {proofHash:completed.proofHash,destinations:saved.destinations,removedEdges:saved.removedEdges};
    }
    const state=await collect(tx,input),m=state.manifest;
    if(m.proofHash!==input.expectedProofHash)return fail('STALE_SPLIT_PROOF');
    if(m.blockers.length)return fail('SPLIT_BLOCKED');
    if(!state.sources.length)return fail('SPLIT_SOURCE_REQUIRED');
    // Hash-space order, not App lexical order: pair keys can collide (#1214).
    const ordered=await Promise.all(m.appIds.map(async appId=>({appId,key:(await tx.$queryRaw<Array<{key:number}>>`SELECT hashtext(${JSON.stringify([appId,input.ownerUserId])}) AS key`)[0].key})));
    ordered.sort((a,b)=>a.key-b.key);
    for(const p of ordered)await lockAppMemberHolding(tx,p.appId,input.ownerUserId);
    await input.onStage?.('locked');
    const destinations=new Map<string,typeof state.sources[number]>();
    const historyCapture:Array<{revisionId:string;nodeId:string;appId:string;captureMemoryId:string|null}>=[];
    for(const appId of m.appIds){
      const app=await tx.app.findUniqueOrThrow({where:{id:appId}});
      if(app.deletedAt || app.uninstalledAt)return fail('SPLIT_DESTINATION_UNAVAILABLE');
      let target=state.memories.find(x=>x.appMemberHolding && x.appId===appId);
      const assignedSources=state.sources.filter(s=>m.nodes.some(n=>n.sourceMemoryId===s.id && n.appId===appId) || input.proofs.some(p=>p.sourceMemoryId===s.id && p.provenance.creatingApp?.appId===appId));
      const needsEncryption=assignedSources.some(s=>s.isEncrypted);

      if(target && needsEncryption && !target.isEncrypted)return fail('SPLIT_DESTINATION_ENCRYPTION_CONFLICT');
      if(!target){
        const origin=assignedSources[0]??state.sources[0];
        const key=input.keys?.get(`app:${appId}`);
        if(needsEncryption && !key)return fail('SPLIT_DESTINATION_KEY_REQUIRED');
        // A new target inherits no shares, subscriptions, integrations or
        // license grants from an uncertain source. Identity and provenance only.
        const id=generateId();
        const root=app.organizationId?(await tx.organization.findUniqueOrThrow({where:{id:app.organizationId}})).urn:(await tx.user.findUniqueOrThrow({where:{id:app.ownerUserId!}})).handle;
        if(!root)return fail('SPLIT_DESTINATION_ROOT_REQUIRED');
        const urn=await mintMemoryUrnV2(tx,{root,desiredSlug:id,authorRoot:'member'});
        target=await tx.memory.create({data:{id,urn,name:'Member memory',class:needsEncryption?'private':'personal',appId,userId:input.ownerUserId,organizationId:app.organizationId,ownerUserId:app.ownerUserId,createdBy:input.ownerUserId,userMemoryOfAgentId:origin.userMemoryOfAgentId,isEncrypted:needsEncryption,keyVerifier:key?makeKeyVerifier(key):null,vectorIndexEnabled:needsEncryption?false:origin.vectorIndexEnabled,embeddingSource:origin.embeddingSource,appMemberHolding:false}});
      }
      if(target.isEncrypted){const key=input.keys?.get(target.id)??input.keys?.get(`app:${appId}`);if(!key || !target.keyVerifier || !verifyDataKey(target.keyVerifier,key))return fail('SPLIT_DESTINATION_KEY_REQUIRED');}
      destinations.set(appId,target);
    }
    await input.onStage?.('destinations');
    // R203: exactly the reviewed cross-App set, in the same rollback boundary.
    const removed=await tx.edge.deleteMany({where:{id:{in:m.removedEdges.map(e=>e.edgeId)}}});
    if(removed.count!==m.removedEdges.length)return fail('SPLIT_EDGE_REMOVAL_DRIFT');
    // Declare the entire loc lock set before invoking any subtree mover. The
    // mover then re-enters these same keys, retaining normal schema/role gates.
    await acquireLockSet(tx,m.nodes.flatMap(n=>{
      const source=state.nodes.find(x=>x.id===n.nodeId)!;
      return [...ancestorLocs(source.loc),source.loc].map(loc=>({memoryId:n.sourceMemoryId,loc})).concat([...ancestorLocs(n.destLoc),n.destLoc].map(loc=>({memoryId:destinations.get(n.appId)!.id,loc})));
    }));
    for(const source of state.sources){
      const mapped=m.nodes.filter(n=>n.sourceMemoryId===source.id);
      const roots=mapped.filter(n=>!state.comments.some(c=>c.nodeId===n.nodeId)).filter(n=>!mapped.some(p=>p.nodeId!==n.nodeId && state.nodes.find(x=>x.id===n.nodeId)!.loc.startsWith(`${state.nodes.find(x=>x.id===p.nodeId)!.loc}:`)));
      // If an ordinary parent contains chats for different Apps, move each
      // destination-homogeneous subtree independently, deepest roots first.
      const visit=async(nodeId:string):Promise<void>=>{
        const row=await tx.node.findUniqueOrThrow({where:{id:nodeId}});
        const group=mapped.filter(n=>{const r=state.nodes.find(x=>x.id===n.nodeId)!;return r.loc===row.loc || r.loc.startsWith(`${row.loc}:`);});
        const own=group.find(n=>n.nodeId===nodeId)!;
        const foreign=group.filter(n=>n.appId!==own.appId);
        if(foreign.length){
          const descendants=group.filter(n=>n.nodeId!==nodeId).filter(n=>!group.some(p=>p.nodeId!==nodeId && p.nodeId!==n.nodeId && state.nodes.find(x=>x.id===n.nodeId)!.loc.startsWith(`${state.nodes.find(x=>x.id===p.nodeId)!.loc}:`)));
          for(const n of descendants)await visit(n.nodeId);
        }
        const target=destinations.get(own.appId)!;
        if(row.memoryId===target.id)return;
        const remaining=await tx.node.findMany({where:{memoryId:source.id,deletedAt:null,OR:[{id:nodeId},{loc:{startsWith:`${row.loc}:`}}]}});
        for(const comment of state.comments.filter(c=>remaining.some(n=>n.id===c.targetNodeId))){
          const row=await tx.node.findUniqueOrThrow({where:{id:comment.nodeId}});
          if(row.memoryId!==source.id)return fail('COMMENT_SOURCE_DISPOSITION_REQUIRED');
          remaining.push(row);
        }
        if(remaining.some(n=>mapped.find(x=>x.nodeId===n.id)?.appId!==own.appId))return fail('SPLIT_SUBTREE_MAPPING_CONFLICT');
        // No overwrite or automatic renumbering: an occupied slot needs an
        // explicit new reviewed mapping rather than a silent merge.
        if(await tx.node.count({where:{memoryId:target.id,loc:{in:remaining.map(n=>m.nodes.find(x=>x.nodeId===n.id)!.destLoc)}}}))return fail('SPLIT_DESTINATION_COLLISION');
        if(remaining.some(n=>!state.comments.some(c=>c.nodeId===n.id) && m.nodes.find(x=>x.nodeId===n.id)!.destLoc!==own.destLoc+n.loc.slice(row.loc.length)))return fail('SPLIT_PLACEMENT_SUBTREE_CONFLICT');
        const cap=issueMemberSplitMove({ownerUserId:input.ownerUserId,appId:own.appId,nodeIds:new Set(remaining.map(n=>n.id)),sourceKey:memoryKey(input,source),destinationKey:target.isEncrypted?(input.keys?.get(target.id)??input.keys?.get(`app:${own.appId}`)):undefined});
        await moveNodeSubtree(tx,{source:row,destLoc:own.destLoc,destMemoryId:target.id,editor:{userId:input.ownerUserId,info:'offline-member-split'},memberSplit:cap});
        // The mover snapshots under the OLD memory. Re-key every snapshot of
        // these stable nodes and retain its original capture id in the receipt.
        const history=await tx.nodeRevision.findMany({where:{nodeId:{in:remaining.map(n=>n.id)}}});
        for(const r of history){
          if(r.memoryId!==null && r.memoryId!==source.id)return fail('HISTORY_CAPTURE_DISPOSITION_REQUIRED');
          historyCapture.push({revisionId:r.id,nodeId:r.nodeId,appId:own.appId,captureMemoryId:r.memoryId});
          const fields=splitMoveFields({content:r.content,abstract:r.abstract,data:r.data},cap,source.isEncrypted,target.isEncrypted);
          await tx.nodeRevision.update({where:{id:r.id},data:{memoryId:target.id,content:fields.content,abstract:fields.abstract,data:fields.data===null?Prisma.DbNull:fields.data as Prisma.InputJsonValue}});
        }
        for(const channel of state.channels.filter(c=>remaining.some(n=>n.id===c.chatRootNodeId))){
          const mapped=m.nodes.find(n=>n.nodeId===channel.chatRootNodeId)!;
          await tx.channel.update({where:{id:channel.id},data:{memoryId:target.id,loc:mapped.destLoc}});
        }
      };
      for(const root of roots)await visit(root.nodeId);
    }
    // Legacy chat data predates per-chat Agent identity. Stamp only proven
    // roots, under the destination key, before any canonical promotion.
    for(const mapping of m.nodes){
      const original=state.nodes.find(n=>n.id===mapping.nodeId)!;
      const source=state.sources.find(s=>s.id===mapping.sourceMemoryId)!;
      const plain=source.isEncrypted?decryptNodeFieldsWithKey({...original},memoryKey(input,source)!):original;
      const data=plain.data as Record<string,unknown>|null;
      if(original.nodeType!=='chat' && !(original.nodeType==='record' && data?.scope==='private'))continue;
      const target=destinations.get(mapping.appId)!;
      const stamped={data:{...data,agentId:source.userMemoryOfAgentId!,appId:mapping.appId}};
      const fields=target.isEncrypted?encryptNodeFieldsWithKey(stamped,(input.keys?.get(target.id)??input.keys?.get(`app:${mapping.appId}`))!):stamped;
      await tx.node.update({where:{id:original.id},data:{data:fields.data as Prisma.InputJsonValue}});
    }
    for(const a of m.assets){
      const asset=state.assets.find(x=>x.id===a.assetId)!,source=state.sources.find(x=>x.id===a.sourceMemoryId)!,target=destinations.get(a.appId)!;
      if(target.id===source.id)continue;
      // Existing asset encryption wraps the storage-key COLUMN, not object
      // bytes. Moving an exclusively attributed asset requires no external write.
      const plain=decryptStorageKey(asset.storageKey,memoryKey(input,source)??null);
      const key=target.isEncrypted?(input.keys?.get(target.id)??input.keys?.get(`app:${a.appId}`)):undefined;
      await tx.asset.update({where:{id:asset.id},data:{memoryId:target.id,storageKey:target.isEncrypted?encryptStorageKeyForMemory(plain,target,key!):plain}});
    }
    for(const s of state.sessions)if(state.sources.some(x=>x.id===s.memoryId))await tx.session.update({where:{id:s.id},data:{memoryId:destinations.get(s.appId!)!.id}});
    const destinationKeys=new Map<string,EncryptionKey>();
    for(const [appId,t] of destinations)if(t.isEncrypted)destinationKeys.set(t.id,(input.keys?.get(t.id)??input.keys?.get(`app:${appId}`))!);
    await resyncDerivedIncludesForNodes(tx,m.nodes.map(n=>n.nodeId),destinationKeys);
    for(const [appId,target] of destinations){
      const ids=m.nodes.filter(n=>n.appId===appId).map(n=>n.nodeId);
      await tx.nodeEmbedding.deleteMany({where:{nodeId:{in:ids}}});
      await resetEmbeddingObligations(tx,ids,memoryIsVectorIndexed(target));
    }
    await input.onStage?.('moved');
    for(const [appId,target] of destinations){
      await tx.memory.update({where:{id:target.id},data:{appId,appMemberHolding:true}});
    }
    const destinationIds=[...destinations.values()].map(x=>x.id);
    for(const s of state.sources)if(!destinationIds.includes(s.id)){
      if(await tx.node.count({where:{memoryId:s.id}}) || await tx.asset.count({where:{memoryId:s.id}}))return fail('SPLIT_INCOMPLETE');
      await tx.memory.update({where:{id:s.id},data:{deletedAt:new Date(),appMemberHolding:false}});
    }
    for(const n of m.nodes){
      const row=await tx.node.findUniqueOrThrow({where:{id:n.nodeId},select:{memoryId:true,loc:true}});
      if(row.memoryId!==destinations.get(n.appId)!.id || row.loc!==n.destLoc)return fail('SPLIT_POSTCONDITION_FAILED');
    }
    for(const a of m.assets)if((await tx.asset.findUniqueOrThrow({where:{id:a.assetId},select:{memoryId:true}})).memoryId!==destinations.get(a.appId)!.id)return fail('SPLIT_POSTCONDITION_FAILED');
    await input.onStage?.('promoted');
    const result={proofHash:m.proofHash,removedEdges:m.removedEdges,destinations:[...destinations].map(([appId,t])=>({appId,memoryId:t.id}))};
    const resultIds=[...new Set([...state.memories.map(x=>x.id),...destinationIds])].sort();
    const snapshot=await resultSnapshot(tx,resultIds);
    await tx.appMemberSplitRun.create({data:{id:generateId(),ownerUserId:input.ownerUserId,proofHash:m.proofHash,manifest:{...m,...result,resultIds,historyCapture,inputProofHash:splitProofHash({ownerUserId:input.ownerUserId,proofs:normalizedSplitProofs(input.proofs)})} as unknown as Prisma.InputJsonValue,resultHash:splitRowSetHash(snapshot)}});
    return result;
  },{isolationLevel:'ReadCommitted',timeout:60_000,maxWait:1000});
}
async function resultSnapshot(tx:Tx,ids:string[]){
  const memories=await tx.memory.findMany({where:{id:{in:ids}}});
  const nodes=await tx.node.findMany({where:{memoryId:{in:ids}}});
  const nodeIds=nodes.map(n=>n.id);
  const [edges,revisions,assets,channels,sessions]=await Promise.all([
    tx.edge.findMany({where:{OR:[{sourceId:{in:nodeIds}},{targetId:{in:nodeIds}}]}}),
    tx.nodeRevision.findMany({where:{nodeId:{in:nodeIds}}}),tx.asset.findMany({where:{memoryId:{in:ids}}}),
    tx.channel.findMany({where:{memoryId:{in:ids}}}),tx.session.findMany({where:{memoryId:{in:ids}}}),
  ]);
  return {memories,nodes,edges,revisions,assets,channels,sessions};
}
