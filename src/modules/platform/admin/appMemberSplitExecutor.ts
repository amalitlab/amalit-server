import { locateIncludeTags } from '../../core/lib/includes/parseIncludeTags.js';
import { includeUrnTarget } from '../../core/lib/includes/includeUrnTarget.js';
import { revisionStateHashRefreshMarker } from '../../core/lib/nodeRevisionSnapshot.js';
import { splitObjectStore, stageSplitObject, type SplitObjectStore } from './memberSplitObjects.js';
import { buildStorageKey } from '../../core/lib/asset/storageKey.js';
import { emitAssetUrnV2 } from '../../../shared/lib/urnEmit.js';
import { inEachCurrentScheme } from '../../../shared/lib/urnScheme.js';
import { mintMemoryUrnV2 } from '../../core/lib/mintMemoryUrnV2.js';
import { participantAppWhere } from '../lib/auth/appParticipation.js';
import { isAgentInstalledAndLicensed } from '../lib/appAgent.js';
import { resetEmbeddingObligations } from '../../core/services/embedding/obligation.js';
import { memoryIsVectorIndexed } from '../../core/lib/embedding/indexing.js';
import { resyncDerivedIncludesForNodes } from '../../core/lib/includes/writeIncludes.js';
import { Prisma, type PrismaClient } from '../../../generated/prisma/index.js';
import { buildMemberSplitManifest, splitProofHash, splitRowSetHash, normalizedSplitProofs, type SplitInventory, type SplitProof, type SplitManifest } from './appMemberSplitManifest.js';
import { setMemoryShare, removeMemoryShare } from '../../core/lib/memoryShareCopy.js';
import { generateId } from '../../../shared/lib/id.js';
import { memberHoldingTenant } from '../lib/appMemberHolding.js';
import { lockAppMemberHolding, lockAppMemberHoldingUser } from '../../core/lib/appMemberHolding.js';
import { moveNodeSubtree } from '../../core/lib/nodeSubtreeMove.js';
import { issueMemberSplitMove, splitMoveFields } from '../../core/lib/memberSplitMove.js';
import { encryptNodeFieldsWithKey, decryptNodeFieldsWithKey, isAuthenticatedDataEnvelope } from '../../core/lib/nodeCrypto.js';
import { countChatbotValuesLeftWithSplitSources, chatbotValuesOfSplitChats, moveChatbotValuesOfSplitChat } from '../lib/chatbotValues/store.js';
import { makeKeyVerifier, verifyDataKey } from '../../core/lib/memoryUnlock.js';
import { decryptStorageKey, encryptStorageKeyForMemory } from '../../core/lib/asset/encryption.js';
import type { EncryptionKey } from '../../../shared/lib/crypto.js';
import { acquireLockSet, ancestorLocs } from '../../core/lib/nodeSubtreeLock.js';

type Tx=Prisma.TransactionClient;
export interface SplitGroupInput {
  ownerUserId:string;
  proofs:SplitProof[];
  /** Explicit keys keyed by source/destination memory id; new targets use app:<id>. Never serialized. */
  keys?:ReadonlyMap<string,EncryptionKey>;
  /** Internal object-store capability, never accepted from public requests. */
  objects?:SplitObjectStore;
}
/** The tables the apply locks exclusively, without waiting (it refuses rather than queues behind a writer). A test waits on this list. */
export const SPLIT_LOCKED_TABLES:readonly string[]=['app_member_split_runs', 'apps', 'app_agents', 'app_members', 'agent_subscriptions', 'agent_org_grants', 'agents', 'organizations', 'org_members', 'assets', 'channel_read_states', 'channels', 'chatbot_values', 'comment_meta', 'edges', 'memories', 'memory_shares', 'memory_configs', 'node_revisions', 'nodes', 'pending_edges', 'register_entries', 'sessions', 'users'];
/**
 * The apply is one transaction per person: a failed split changes nothing and nobody reads a half-split home. The application is
 * stopped during a run (the runbook), so a long transaction blocks nobody extra. Measured on the maps (#9266): see the runbook.
 */
export const SPLIT_APPLY_TIMEOUT_MS=600_000;
/**
 * #9565: the Agent of a source home. Every source has one: the source query selects `userMemoryOfAgentId: {not: null}` and
 * `chk_memory_personal_agent_id` requires it on an App-scoped personal or private memory. The split judges a chat's persisted
 * Agent against it and stamps it, so a null here is a broken invariant and stops the split loudly, never a conflict judged against
 * null or a stamp of null.
 */
export function sourceAgentOf(memory:{id:string;userMemoryOfAgentId:string|null}):string{
  if(!memory.userMemoryOfAgentId)throw new Error(`SPLIT_SOURCE_AGENT_MISSING: source memory ${memory.id} has no Agent`);
  return memory.userMemoryOfAgentId;
}
/** The preview's estimate of the apply's cost per node: above the measured 10 to 15 ms with the lookups as maps (#9266), so it errs high. */
const SPLIT_APPLY_MS_PER_NODE=50;
/** The preview's sizing: how many nodes the apply moves, what it is estimated to cost, and whether that is above the limit. */
export function splitSizing(nodes:number,limitMs:number=SPLIT_APPLY_TIMEOUT_MS){
  const estimatedApplySeconds=Math.ceil(nodes*SPLIT_APPLY_MS_PER_NODE/1000),applyTimeoutSeconds=limitMs/1000;
  return {nodes,estimatedApplySeconds,applyTimeoutSeconds,mayExceedTimeout:estimatedApplySeconds>applyTimeoutSeconds};
}
/** The transaction limit of one apply: the call's own (a test lowers it) or SPLIT_APPLY_TIMEOUT_MS. */
export function splitApplyTimeoutMs(input:{timeoutMs?:number}):number{return input.timeoutMs??SPLIT_APPLY_TIMEOUT_MS;}
/** True when some loc of `locs` is a proper ancestor of `loc` (the old test: `loc.startsWith(p + ':')` for each member p). */
export function hasAncestorIn(locs:ReadonlySet<string>,loc:string):boolean{return ancestorLocs(loc).some(a=>locs.has(a));}
/**
 * The nodes of one source that are not a comment and have no mapped ancestor: each is moved with its subtree. Linear in the
 * node count (the first version searched the whole list for every pair and grew with its cube, #9266).
 */
export function splitRoots<N extends {nodeId:string}>(mapped:readonly N[],locOf:(nodeId:string)=>string,isComment:(nodeId:string)=>boolean):N[]{
  const mappedLocs=new Set(mapped.map(n=>locOf(n.nodeId)));
  return mapped.filter(n=>!isComment(n.nodeId)).filter(n=>!hasAncestorIn(mappedLocs,locOf(n.nodeId)));
}
export interface SplitApplyInput extends SplitGroupInput {
  expectedProofHash:string;
  /** The transaction's time limit; a test lowers it. Default SPLIT_APPLY_TIMEOUT_MS. */
  timeoutMs?:number;
  /** Fault-injection/observation hook for the offline operator; never a public request input. */
  onStage?:(stage:'locked'|'destinations'|'moved'|'promoted',tx:Prisma.TransactionClient)=>void|Promise<void>;
}
const fail=(code:string):never=>{throw new Error(code);};
/** Postgres 55P03 (lock_not_available) as the driver reports it: Prisma's raw-query error carries it in `meta.code` (or `code`); never the message text. */
const isLockNotAvailable=(e:unknown):boolean=>{const d=e as {code?:unknown;meta?:{code?:unknown}}|null;return d?.code==='55P03'||d?.meta?.code==='55P03';};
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
  // A reference stored before the server wrote `ama:` (#7852) is spelled `hrn:`: look for every current spelling of each asset's URN.
  const sourceAssetUrnSets=sourceAssets.map(a=>inEachCurrentScheme(emitAssetUrnV2(sources.find(m=>m.id===a.memoryId)!.urn,a.id)));
  const censusAssetIds=sourceAssets.flatMap((a,i)=>sourceAssetUrnSets[i].map(()=>a.id));
  const sourceAssetUrns=sourceAssetUrnSets.flat();
  const referencesAsset=(node:{data:unknown;content?:string|null;abstract?:string|null},asset:typeof sourceAssets[number])=>{
    const data=node.data as {asset?:{id?:unknown};assetId?:unknown}|null;
    const urns=sourceAssetUrnSets[sourceAssetIds.indexOf(asset.id)];
    return data?.asset?.id===asset.id || data?.assetId===asset.id ||
      urns.some(urn=>node.content?.includes(urn) || node.abstract?.includes(urn) || JSON.stringify(node.data)?.includes(urn));
  };
  // Foreign bodies stay in PostgreSQL unless an explicit foreign key verifies.
  const referenceCensus=sourceAssets.length?await tx.$queryRaw<Array<{id:string;memoryId:string;isEncrypted:boolean;assetId:string|null;flatAssetId:string|null;urnAssetIds:string[];dataHash:string}>>`
    SELECT n.id, n.memory_id AS "memoryId", m.is_encrypted AS "isEncrypted",
      n.data #>> '{asset,id}' AS "assetId", n.data ->> 'assetId' AS "flatAssetId",
      ARRAY(SELECT ref.asset_id FROM unnest(${censusAssetIds}::text[],${sourceAssetUrns}::text[]) AS ref(asset_id,urn)
        WHERE strpos(coalesce(n.content,''),ref.urn)>0 OR strpos(coalesce(n.abstract,''),ref.urn)>0 OR strpos(coalesce(n.data::text,''),ref.urn)>0) AS "urnAssetIds",
      encode(sha256(convert_to(jsonb_build_object('data',n.data,'content',n.content,'abstract',n.abstract)::text,'UTF8')),'hex') AS "dataHash"
    FROM nodes n JOIN memories m ON m.id=n.memory_id
    WHERE (n.data IS NOT NULL OR n.content IS NOT NULL OR n.abstract IS NOT NULL) AND (
      (n.data #>> '{asset,id}') = ANY(${sourceAssetIds}::text[])
      OR (n.data ->> 'assetId') = ANY(${sourceAssetIds}::text[])
      OR (m.is_encrypted AND NOT (n.memory_id = ANY(${ids}::text[])))
      OR EXISTS(SELECT 1 FROM unnest(${sourceAssetUrns}::text[]) AS ref(urn)
        WHERE strpos(coalesce(n.content,''),ref.urn)>0 OR strpos(coalesce(n.abstract,''),ref.urn)>0 OR strpos(coalesce(n.data::text,''),ref.urn)>0))
    ORDER BY n.id
  `:[];
  const decodedCensus=sourceAssets.length?nodes.map(n=>{
    const memory=memories.find(m=>m.id===n.memoryId)!;
    return memory.isEncrypted?decryptNodeFieldsWithKey({...n},memoryKey(input,memory)!):n;
  }):[];
  const ownExternalReferences=decodedCensus.filter(n=>!sourceIds.includes(n.memoryId)).filter(n=>sourceAssets.some(a=>referencesAsset(n,a)));
  const externalReferences=[...referenceCensus.filter(n=>!ids.includes(n.memoryId) &&
    sourceAssets.some(a=>n.assetId===a.id || n.flatAssetId===a.id || n.urnAssetIds.includes(a.id))),...ownExternalReferences];

  const opaqueCandidates=referenceCensus.filter(n=>!ids.includes(n.memoryId) && n.isEncrypted);
  const readableForeign=new Set<string>();
  const decryptedForeignReferences:Array<{id:string}>=[];
  const foreignMemories=opaqueCandidates.length?await tx.memory.findMany({where:{id:{in:[...new Set(opaqueCandidates.map(n=>n.memoryId))].filter(id=>input.keys?.has(id))}},select:{id:true,keyVerifier:true}}):[];
  for(const memory of foreignMemories){
    const key=input.keys?.get(memory.id);
    if(!key || !memory.keyVerifier || !verifyDataKey(memory.keyVerifier,key))continue;
    // Whole foreign payloads are fetched only after explicit supplied-key
    // capability verifies. Their plaintext never enters the report/receipt.
    const rows=await tx.node.findMany({where:{id:{in:opaqueCandidates.filter(n=>n.memoryId===memory.id).map(n=>n.id)}},select:{id:true,memoryId:true,data:true,content:true,abstract:true}});
    for(const row of rows){
      const plain=decryptNodeFieldsWithKey({...row},key);
      if(sourceAssets.some(a=>referencesAsset(plain,a)))decryptedForeignReferences.push({id:row.id});
    }
    readableForeign.add(memory.id);
  }
  const opaqueReferences=opaqueCandidates.filter(n=>!readableForeign.has(n.memoryId));
  const holdingIds=memories.filter(m=>m.appMemberHolding).map(m=>m.id);
  const [shares,configs,destShares]=await Promise.all([
    tx.memoryShare.findMany({where:{memoryId:{in:sourceIds}},orderBy:[{memoryId:'asc'},{granteeId:'asc'}]}),
    tx.memoryConfig.findMany({where:{memoryId:{in:sourceIds}}}),
    tx.memoryShare.findMany({where:{memoryId:{in:holdingIds}},orderBy:[{memoryId:'asc'},{granteeId:'asc'}]}),
  ]);
  const comments=await tx.commentMeta.findMany({where:{OR:[{targetNodeId:{in:nodeIds}},{nodeId:{in:nodeIds}}]}});
  const channelIds=channels.map(c=>c.id);
  const [registers,readStates,defaultApps]=await Promise.all([
    tx.registerEntry.findMany({where:{channelId:{in:channelIds}}}),
    tx.channelReadState.findMany({where:{channelId:{in:channelIds}}}),
    tx.app.findMany({where:{defaultChannelId:{in:channelIds}},select:{id:true,defaultChannelId:true}}),
  ]);
  // #6332 A6 (QAOG): the chatbot values kept with these memories for their chats. The proof hashes them whole (a sealed value
  // as its ciphertext), so a value written after the preview makes it stale; the manifest shows only counts.
  const splitChatValues=await chatbotValuesOfSplitChats(tx,{channelIds,memoryIds:ids});

  const historyCensus=revisions.flatMap(revision=>{
    const node=nodes.find(n=>n.id===revision.nodeId);
    if(!node || !sourceIds.includes(node.memoryId) || (revision.memoryId!==null && revision.memoryId!==node.memoryId))return [];
    const memory=memories.find(m=>m.id===node.memoryId)!;
    const fields=memory.isEncrypted?decryptNodeFieldsWithKey({data:revision.data,content:revision.content,abstract:revision.abstract},memoryKey(input,memory)!):revision;
    return [{id:node.id,memoryId:node.memoryId,data:fields.data,content:fields.content,abstract:fields.abstract}];
  });
  const inventories:SplitInventory[]=sources.map(memory=>{
    const ownNodes=nodes.filter(n=>n.memoryId===memory.id),key=memoryKey(input,memory);
    const plaintext=ownNodes.map(n=>memory.isEncrypted?decryptNodeFieldsWithKey({...n},key!):n);
    const ownAssets=assets.filter(a=>a.memoryId===memory.id);
    return {
      memory,
      comments:comments.filter(c=>ownNodes.some(n=>n.id===c.nodeId)).map(c=>({nodeId:c.nodeId,targetNodeId:c.targetNodeId})),
      nodes:plaintext.map(n=>({id:n.id,loc:n.loc,nodeType:n.nodeType,deleted:!!n.deletedAt,data:n.data && typeof n.data==='object' && !Array.isArray(n.data)?{scope:(n.data as {scope?:unknown}).scope}:null,revisionContentHash:n.revisionContentHash,updatedAt:n.updatedAt?.toISOString()??n.createdAt.toISOString()})),
      edges:edges.filter(e=>ownNodes.some(n=>n.id===e.sourceId)),
      revisions:revisions.filter(r=>ownNodes.some(n=>n.id===r.nodeId)),
      assets:ownAssets.map(a=>({id:a.id,referenceNodeIds:[...decodedCensus,...historyCensus].filter(n=>sourceIds.includes(n.memoryId)).filter(n=>{
        return referencesAsset(n,a);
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
  const deletedNodeIds=new Set(nodes.filter(n=>n.deletedAt && sourceIds.includes(n.memoryId)).map(n=>n.id));
  for(const edge of edges){
    if(deletedNodeIds.has(edge.sourceId) && deletedNodeIds.has(edge.targetId))continue; // between deleted nodes: stays on the retired memory
    const sourceAppId=endpointApp(edge.sourceId),targetAppId=endpointApp(edge.targetId);
    if(!sourceAppId || !targetAppId){
      if(!manifest.blockers.some(b=>b.code==='EDGE_ENDPOINT_DISPOSITION_REQUIRED' && b.ids.includes(edge.id)))manifest.blockers.push({code:'EDGE_ENDPOINT_DISPOSITION_REQUIRED',ids:[edge.id]});
      continue;
    }
    manifest.blockers=manifest.blockers.filter(b=>!(b.code==='EDGE_ENDPOINT_DISPOSITION_REQUIRED' && b.ids.includes(edge.id)));
    if(sourceAppId!==targetAppId && !manifest.removedEdges.some(e=>e.edgeId===edge.id))manifest.removedEdges.push({edgeId:edge.id,sourceNodeId:edge.sourceId,targetNodeId:edge.targetId,sourceAppId,targetAppId});
  }
  manifest.removedEdges.sort((a,b)=>a.edgeId.localeCompare(b.edgeId));


  // A shared file's immutable byte digest is reviewed in preview and re-read
  // under the apply fences. No staging writes occur during preview.
  for(const copy of manifest.assetCopies){
    const asset=assets.find(a=>a.id===copy.sourceAssetId)!;
    if(asset.deletedAt)continue; // explicit blocker below; no read of purged bytes.
    const memory=sources.find(m=>m.id===copy.sourceMemoryId)!;
    const objectKey=decryptStorageKey(asset.storageKey,memoryKey(input,memory)??null);
    const digest=await (input.objects??splitObjectStore).digest(objectKey);
    if(!digest || digest.size!==asset.sizeBytes)return fail('SPLIT_SOURCE_OBJECT_UNAVAILABLE');
    copy.sourceSha256=digest.sha256;copy.size=digest.size;
    copy.destinationAssetId=splitProofHash({kind:'member-split-file-copy',manifestHash:manifest.proofHash,sourceAssetId:copy.sourceAssetId,appId:copy.appId,digest}).slice(0,32);
  }
  // Canonical rows participate in the proof even though they are not legacy
  // sources. Existing contents, destinations and dependents cannot drift unseen.
  manifest.proofHash=splitRowSetHash({manifestHash:manifest.proofHash,owner,memories,nodes,edges,revisions,assets,channels,splitChatValues,sessions,pending,registers,readStates,defaultApps,comments,referenceCensus,historyRefs,shares,destShares,configs,externalEndpoints,removedEdges:manifest.removedEdges,assetCopies:manifest.assetCopies});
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
  for(const asset of sourceAssets)if(asset.deletedAt)block('DELETED_ASSET_DISPOSITION_REQUIRED',[asset.id]);
  if(externalReferences.length || decryptedForeignReferences.length)block('ASSET_EXTERNAL_REFERENCE_DISPOSITION_REQUIRED',[...new Set([...externalReferences,...decryptedForeignReferences].map(n=>n.id))]);
  if(opaqueReferences.length)block('ASSET_OPAQUE_REFERENCE_CENSUS_REQUIRED',sourceAssets.map(a=>a.id));
  // QAKP "creating" + QANW "nobody sees more than before" (cor:cht:010:02): a share of an old memory is a candidate only on
  // the memory of the App that created it. An App has ONE new memory per person, so the person keeps a share on it only when
  // EVERY old memory that lands there (nodes, files, files copied in), and the existing App memory when it has content or
  // its own share, was shared with that person and the share is live now. Different terms narrow it (the lower role, the
  // earlier end time; an ended share is carried as ended, cor:dmo:060:08). Otherwise the share is dropped: the split goes through and the
  // owner can share again. A private memory or another organization's memory takes no share. The preview lists every decision.
  const roleRank:Record<string,number>={reader:0,writer:1};
  const candidates=new Map<string,{appId:string;granteeId:string;fromSources:string[]}>();
  for(const s of shares){
    const creating=input.proofs.find(p=>p.sourceMemoryId===s.memoryId)?.provenance.creatingApp;
    const appId=creating?.appId && creating.evidenceRef?creating.appId:undefined;
    if(!appId)continue; // CREATING_APP_DISPOSITION_REQUIRED already blocks this group
    const key=`${appId}:${s.granteeId}`;
    if(!candidates.has(key))candidates.set(key,{appId,granteeId:s.granteeId,fromSources:[]});
    candidates.get(key)!.fromSources.push(s.memoryId);
  }
  for(const d of destShares){
    const holding=memories.find(m=>m.id===d.memoryId);
    if(!holding?.appId || !manifest.appIds.includes(holding.appId))continue;
    const key=`${holding.appId}:${d.granteeId}`;
    if(!candidates.has(key))candidates.set(key,{appId:holding.appId,granteeId:d.granteeId,fromSources:[]});
  }
  for(const [,c] of [...candidates].sort(([x],[y])=>x.localeCompare(y))){
    const holding=memories.find(m=>m.appMemberHolding && m.appId===c.appId);
    const holdingRow=holding?destShares.find(d=>d.memoryId===holding.id && d.granteeId===c.granteeId):undefined;
    const holdingHasContent=!!holding && (nodes.some(n=>n.memoryId===holding.id) || assets.some(a=>a.memoryId===holding.id));
    const landing=[...new Set<string>([...c.fromSources,
      ...manifest.nodes.filter(n=>n.appId===c.appId).map(n=>n.sourceMemoryId),
      ...manifest.assets.filter(x=>x.appId===c.appId).map(x=>x.sourceMemoryId),
      ...manifest.assetCopies.filter(x=>x.appId===c.appId).map(x=>x.sourceMemoryId)])].sort();
    // Nothing arrives in an existing App memory and no old memory is shared into it: its shares stay exactly as they are.
    if(!c.fromSources.length && !landing.length)continue;
    const memberRows=landing.map(id=>shares.find(x=>x.memoryId===id && x.granteeId===c.granteeId));
    if(holding && (holdingHasContent || holdingRow))memberRows.push(holdingRow);
    let reason:string|undefined;
    if(memberRows.some(r=>!r))reason='NOT_SHARED_BY_ALL';
    // The tenant and encryption of the new memory come from the same sources the apply step uses (nodes or the creating App).
    const assigned=sources.filter(s=>manifest.nodes.some(n=>n.sourceMemoryId===s.id && n.appId===c.appId) || input.proofs.some(p=>p.sourceMemoryId===s.id && p.provenance.creatingApp?.appId===c.appId));
    if(!reason && (assigned.some(s=>s.isEncrypted) || holding?.isEncrypted || holding?.class==='private'))reason='PRIVATE_MEMORY';
    if(!reason){
      const app=await tx.app.findUnique({where:{id:c.appId},select:{organizationId:true,ownerUserId:true}});
      const origin=assigned[0]??sources[0];
      // A tenant that cannot be read means no share, never a thrown preview.
      const destOrg=holding?holding.organizationId:(app && origin.userMemoryOfAgentId?await memberHoldingTenant(tx,app,origin.userMemoryOfAgentId).then(x=>x.organizationId,()=>undefined):undefined);
      if(destOrg===undefined)reason='TENANT_UNREADABLE';
      else if(landing.some(id=>sources.find(s=>s.id===id)?.organizationId!==destOrg))reason='OTHER_ORGANIZATION';
    }
    const droppedAppIds=[...new Set(manifest.nodes.filter(n=>c.fromSources.includes(n.sourceMemoryId) && n.appId!==c.appId).map(n=>n.appId))].sort();
    if(reason){
      manifest.shares.push({appId:c.appId,granteeId:c.granteeId,outcome:'dropped',reason,role:null,endsAt:null,grantorId:null,sourceMemoryIds:landing.filter(id=>c.fromSources.includes(id)),droppedAppIds});
      continue;
    }
    const rows=memberRows as typeof shares;
    const role=rows.reduce((lo,r)=>roleRank[r.role]<roleRank[lo]?r.role:lo,rows[0].role);
    const ends=rows.map(r=>r.endsAt);
    const endsAt=ends.some(e=>e===null)&&ends.every(e=>e===null)?null:ends.filter((e):e is Date=>e!==null).reduce((lo,e)=>e<lo?e:lo);
    const same=rows.every(r=>r.role===role && (r.endsAt?.getTime()??null)===(endsAt?.getTime()??null));
    manifest.shares.push({appId:c.appId,granteeId:c.granteeId,outcome:same?'kept':'narrowed',reason:undefined,role,endsAt:endsAt?endsAt.toISOString():null,grantorId:rows[0].grantorId,sourceMemoryIds:landing.filter(id=>c.fromSources.includes(id)),droppedAppIds});
  }
  manifest.shares.sort((a,b)=>a.appId.localeCompare(b.appId) || a.granteeId.localeCompare(b.granteeId));
  // The decisions belong to the proof, so what the preview showed is what the apply writes.
  if(manifest.shares.length)manifest.proofHash=splitRowSetHash({manifestHash:manifest.proofHash,shareDecisions:manifest.shares});
  if(configs.length)block('SOURCE_CONFIG_DISPOSITION_REQUIRED',sourceIds);
  for(const s of sources){
    if(s.source || s.schema || s.requiresLicense || s.listedOnMarketplace)block('SOURCE_POLICY_DISPOSITION_REQUIRED',[s.id]);
  }
  for(const r of historyRefs)if(sourceIds.includes(nodes.find(n=>n.id===r.nodeId)?.memoryId??'') && r.memoryId!==null && r.memoryId!==nodes.find(n=>n.id===r.nodeId)?.memoryId)block('HISTORY_CAPTURE_DISPOSITION_REQUIRED',[r.id]);
  for(const r of historyRefs)if(sourceIds.includes(r.memoryId??'') && !nodeIds.includes(r.nodeId))block('HISTORY_CAPTURE_DISPOSITION_REQUIRED',[r.id]);
  // Tombstoned nodes (#9350, QAOC = A) stay on the retired old memory: the plan lists them and does not move, delete or alter them.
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
    const data=plain.data as {scope?:unknown;appId?:unknown;agentId?:unknown}|null;
    const mapped=manifest.nodes.find(x=>x.nodeId===n.id);
    if(data?.scope==='shared')block('CHAT_SCOPE_DISPOSITION_REQUIRED',[n.id]);
    const isChat=n.nodeType==='chat' || data?.scope==='private';
    if(isChat && typeof data?.appId==='string' && data.appId!==mapped?.appId)block('CHAT_PERSISTED_APP_CONFLICT',[n.id]);
    // #8859 D1: the apply stamps the chat with its source home's Agent. A chat that already persists a different Agent
    // (or a value that is not an Agent id) is refused here, never restamped silently; the operator resolves it and previews again.
    // An absent or null agentId is a legacy chat and takes the stamp, as before. The source's Agent is asserted (`sourceAgentOf`, #9565).
    if(isChat && data?.agentId!==undefined && data.agentId!==null && data.agentId!==sourceAgentOf(memory))block('CHAT_PERSISTED_AGENT_CONFLICT',[n.id]);
  }
  // #6332 A6 (QAOG): a moved chat's values move with it, re-sealed under the destination key. Counted per chat (never a key or
  // a value); a sealed value that does not open under its source's key cannot be re-sealed, so it blocks the group, by row id.
  // A turn stamps a value with the App of the chat's memory, so a value kept with the source carries the source's App; the move
  // restamps it with the chat's mapped App (Ruth SECURITY F1, Peter #221813), counted here and proven below. A value of any other
  // App is one no turn in this memory wrote: it is refused by row id, never restamped (#8859 D1; Victor, #9973 comment 8278169396).
  // This rests on turns being the only writers of a chat's values. Once an App can save values with its key (Slice C), the
  // source's App may be the right App for such a value and the stamp alone cannot tell: Slice C must revisit this restamp.
  // A row of a moved chat already kept with its destination would collide with, or silently join, the arriving values; a row
  // of a moved chat kept with no memory is not the split's to place. Both are refused by row id (Jamir BLIND P2-2, P2-3).
  const unreadable:string[]=[],foreignApp:string[]=[],occupied:string[]=[],unkept:string[]=[],movedPairs:Array<{memoryId:string;channelId:string}>=[];
  for(const channel of channels){
    const mapped=channel.chatRootNodeId===null?undefined:manifest.nodes.find(n=>n.nodeId===channel.chatRootNodeId);
    if(!mapped)continue;
    movedPairs.push({memoryId:mapped.sourceMemoryId,channelId:channel.id});
    const destination=memories.find(x=>x.appMemberHolding && x.appId===mapped.appId);
    for(const v of splitChatValues)if(v.channelId===channel.id && ((destination && v.memoryId===destination.id) || v.memoryId===null))(v.memoryId===null?unkept:occupied).push(v.id);
    const rows=splitChatValues.filter(v=>v.channelId===channel.id && v.memoryId===mapped.sourceMemoryId);
    if(!rows.length)continue;
    const memory=sources.find(m=>m.id===mapped.sourceMemoryId)!;
    for(const row of rows)if(row.appId!==memory.appId)foreignApp.push(row.id);
    const restamped=memory.appId===mapped.appId?0:rows.filter(r=>r.appId===memory.appId).length;
    manifest.movedChatValues.push({sourceMemoryId:mapped.sourceMemoryId,channelId:channel.id,fromAppId:memory.appId!,appId:mapped.appId,count:rows.length,restamped});
    const key=memoryKey(input,memory);
    for(const row of rows)if(row.isEncrypted && (!key || !isAuthenticatedDataEnvelope(row.value,key)))unreadable.push(row.id);
  }
  manifest.movedChatValues.sort((a,b)=>a.channelId.localeCompare(b.channelId));
  // #10046 F5: the values the split does NOT move stay with the retired source; the manifest reports how many, per source memory
  // and scope (counts only). Not hashed into the proof: the apply stores what it finds under its own table lock.
  manifest.leftChatbotValues=(await countChatbotValuesLeftWithSplitSources(tx,{memoryIds:sourceIds,moved:movedPairs})).map(g=>({sourceMemoryId:g.memoryId,scope:g.scope,count:g.count}));
  if(unreadable.length)block('CHATBOT_VALUE_UNREADABLE',unreadable);
  if(foreignApp.length)block('CHATBOT_VALUE_APP_CONFLICT',foreignApp.sort());
  if(occupied.length)block('CHATBOT_VALUE_DESTINATION_OCCUPIED',occupied.sort());
  if(unkept.length)block('CHATBOT_VALUE_UNKEPT',unkept.sort());
  // The restamp belongs to the proof, so what the preview counted is what the apply writes (absent when no chat has values,
  // so the proof of a split without values is unchanged).
  // `leftChatbotValues` is deliberately NOT hashed here (runbook, app-member-split.md): it only reports what stays.
  if(manifest.movedChatValues.length)manifest.proofHash=splitRowSetHash({manifestHash:manifest.proofHash,movedChatValues:manifest.movedChatValues});
  manifest.proofHash=splitProofHash({proofHash:manifest.proofHash,blockers:manifest.blockers});
  return {manifest,sources,memories,nodes,edges,revisions,assets,channels,sessions,pending,comments,shares,destShares};
}

/** Offline metadata-only output. Read-only preview decrypts only with explicitly supplied verified keys. */
export async function previewMemberSplitGroup(db:PrismaClient,input:SplitGroupInput){
  return db.$transaction(async tx=>{
    const {manifest}=await collect(tx,input);
    // The apply's cost grows with the node count and the preview does not run it: say how large it is and whether it is likely to hit the limit.
    return {manifest,sizing:splitSizing(manifest.nodes.length)};
  },{isolationLevel:'RepeatableRead',timeout:30_000});
}

/**
 * One complete user's promotion is one DB transaction. The user advisory fence
 * may wait; dependency table fences are fail-fast:
 * operator execution never waits behind a half-finished application write.
 * Ordinary read-only queries retain MVCC access to the pre-commit snapshot.
 */
export async function applyMemberSplitGroup(db:PrismaClient,input:SplitApplyInput):Promise<{proofHash:string;destinations:Array<{appId:string;memoryId:string}>;removedEdges:SplitManifest['removedEdges'];assetCopies:SplitManifest['assetCopies']}> {
  if(!/^[a-f0-9]{64}$/.test(input.expectedProofHash))return fail('STALE_SPLIT_PROOF');
  return db.$transaction(async tx=>{
    await lockAppMemberHoldingUser(tx,input.ownerUserId);
    // Global table fencing is deliberate for this OFFLINE operator operation,
    // not used on runtime provisioning. Fail rather than queue behind writers.
    // This also fences inserts into dependencies that row locks cannot cover.
    // #9361: a held table refuses here as the typed SPLIT_TABLES_BUSY (nothing was changed; retry when the writers are quiet) instead of
    // the raw 55P03. Only THIS statement is mapped, and the code is read from the driver error, never from its message text; any
    // other error, and a 55P03 from any later statement, passes through unchanged. Thrown out of the callback, so the transaction
    // rolls back. The lock stays NOWAIT: no retry and no wait here.
    try{await tx.$executeRawUnsafe(`LOCK TABLE ${SPLIT_LOCKED_TABLES.join(', ')} IN EXCLUSIVE MODE NOWAIT`);}
    catch(e){if(isLockNotAvailable(e))return fail('SPLIT_TABLES_BUSY');throw e;}
    const completed=await tx.appMemberSplitRun.findUnique({where:{proofHash:input.expectedProofHash}});
    if(completed){
      if(completed.ownerUserId!==input.ownerUserId)return fail('STALE_SPLIT_PROOF');
      const saved=completed.manifest as unknown as {destinations:Array<{appId:string;memoryId:string}>;resultIds:string[];inputProofHash:string;removedEdges:SplitManifest['removedEdges'];assetCopies:SplitManifest['assetCopies']};
      if(saved.inputProofHash!==splitProofHash({ownerUserId:input.ownerUserId,proofs:normalizedSplitProofs(input.proofs)}))return fail('STALE_SPLIT_PROOF');
      const current=await resultSnapshot(tx,saved.resultIds);
      if(splitRowSetHash(current)!==completed.resultHash)return fail('SPLIT_COMPLETED_RESULT_DRIFT');

      for(const copy of saved.assetCopies){
        const asset=current.assets.find(a=>a.id===copy.destinationAssetId);
        const target=current.memories.find(m=>m.id===asset?.memoryId);
        if(!asset || !target)return fail('SPLIT_COMPLETED_RESULT_DRIFT');
        const key=target.isEncrypted?(input.keys?.get(target.id)??input.keys?.get(`app:${copy.appId}`)):undefined;
        if(target.isEncrypted && (!key || !target.keyVerifier || !verifyDataKey(target.keyVerifier,key)))fail('SPLIT_DESTINATION_KEY_REQUIRED');
        const digest=await (input.objects??splitObjectStore).digest(decryptStorageKey(asset.storageKey,key??null));
        if(!digest || digest.sha256!==copy.sourceSha256 || digest.size!==copy.size)fail('SPLIT_COMPLETED_OBJECT_DRIFT');
      }
      return {proofHash:completed.proofHash,destinations:saved.destinations,removedEdges:saved.removedEdges,assetCopies:saved.assetCopies};
    }
    const state=await collect(tx,input),m=state.manifest;
    if(m.proofHash!==input.expectedProofHash)return fail('STALE_SPLIT_PROOF');
    if(m.blockers.length)return fail('SPLIT_BLOCKED');
    if(!state.sources.length)return fail('SPLIT_SOURCE_REQUIRED');
    // Hash-space order, not App lexical order: pair keys can collide (#1214).
    const ordered=await Promise.all(m.appIds.map(async appId=>({appId,key:(await tx.$queryRaw<Array<{key:number}>>`SELECT hashtext(${JSON.stringify([appId,input.ownerUserId])}) AS key`)[0].key})));
    ordered.sort((a,b)=>a.key-b.key);
    for(const p of ordered)await lockAppMemberHolding(tx,p.appId,input.ownerUserId);
    await input.onStage?.('locked',tx);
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
        const id=splitProofHash({kind:'member-split-holding',proofHash:m.proofHash,appId}).slice(0,32);
        // The runtime's tenant rule, one helper for both writers (blind1 F1 on 082cfefd).
        const tenant=await memberHoldingTenant(tx,app,sourceAgentOf(origin));
        if(!tenant.root)return fail('SPLIT_DESTINATION_ROOT_REQUIRED');
        const urn=await mintMemoryUrnV2(tx,{root:tenant.root,desiredSlug:id,authorRoot:'member'});
        target=await tx.memory.create({data:{id,urn,name:'Member memory',class:needsEncryption?'private':'personal',appId,userId:input.ownerUserId,organizationId:tenant.organizationId,ownerUserId:tenant.ownerUserId,createdBy:input.ownerUserId,userMemoryOfAgentId:origin.userMemoryOfAgentId,isEncrypted:needsEncryption,keyVerifier:key?makeKeyVerifier(key):null,vectorIndexEnabled:needsEncryption?false:origin.vectorIndexEnabled,embeddingSource:origin.embeddingSource,appMemberHolding:false}});
      }
      if(target.isEncrypted){const key=input.keys?.get(target.id)??input.keys?.get(`app:${appId}`);if(!key || !target.keyVerifier || !verifyDataKey(target.keyVerifier,key))return fail('SPLIT_DESTINATION_KEY_REQUIRED');}
      destinations.set(appId,target);
    }
    await input.onStage?.('destinations',tx);
    // The share half (QAKP "creating", QANW): the decision of the plan, written under the same locks. A share that is kept or
    // narrowed lands on the creating App's memory on the carried terms (an existing row is set to them); a dropped share
    // leaves no row there, an existing row of that person included (what lands on the memory was not all shared with them).
    for(const s of m.shares){
      const target=destinations.get(s.appId)!;
      if(s.outcome==='dropped')await removeMemoryShare(tx,target.id,s.granteeId);
      else{
        const source=state.shares.find(x=>x.memoryId===s.sourceMemoryIds[0] && x.granteeId===s.granteeId) ?? state.destShares.find(x=>x.granteeId===s.granteeId && destinations.get(s.appId)?.id===x.memoryId)!;
        await setMemoryShare(tx,target.id,{granteeId:s.granteeId,grantorId:s.grantorId!,role:s.role as 'reader'|'writer',endsAt:s.endsAt?new Date(s.endsAt):null,createdAt:source.createdAt,createdBy:source.createdBy});
      }
    }
    // R203: exactly the reviewed cross-App set, in the same rollback boundary.
    const removed=await tx.edge.deleteMany({where:{id:{in:m.removedEdges.map(e=>e.edgeId)}}});
    if(removed.count!==m.removedEdges.length)return fail('SPLIT_EDGE_REMOVAL_DRIFT');
    // Lookups by id, loc and memory are maps: a search of the whole list per node made the apply grow with the cube of the node count (#9266).
    const nodeById=new Map(state.nodes.map(x=>[x.id,x]));
    const nodeAt=new Map(state.nodes.map(x=>[`${x.memoryId}\u0000${x.loc}`,x]));
    const mappingById=new Map(m.nodes.map(x=>[x.nodeId,x]));
    const commentIds=new Set(state.comments.map(c=>c.nodeId));
    const sourceById=new Map(state.sources.map(s=>[s.id,s]));
    const edgeById=new Map(state.edges.map(e=>[e.id,e]));
    // Declare the entire loc lock set before invoking any subtree mover. The
    // mover then re-enters these same keys, retaining normal schema/role gates.
    await acquireLockSet(tx,m.nodes.flatMap(n=>{
      const source=nodeById.get(n.nodeId)!;
      return [...ancestorLocs(source.loc),source.loc].map(loc=>({memoryId:n.sourceMemoryId,loc})).concat([...ancestorLocs(n.destLoc),n.destLoc].map(loc=>({memoryId:destinations.get(n.appId)!.id,loc})));
    }));
    for(const source of state.sources){
      const mapped=m.nodes.filter(n=>n.sourceMemoryId===source.id);
      const mappedById=new Map(mapped.map(n=>[n.nodeId,n]));
      const roots=splitRoots(mapped,id=>nodeById.get(id)!.loc,id=>commentIds.has(id));
      // If an ordinary parent contains chats for different Apps, move each
      // destination-homogeneous subtree independently, deepest roots first.
      const visit=async(nodeId:string):Promise<void>=>{
        const row=await tx.node.findUniqueOrThrow({where:{id:nodeId}});
        const group=mapped.filter(n=>{const r=nodeById.get(n.nodeId)!;return r.loc===row.loc || r.loc.startsWith(`${row.loc}:`);});
        const own=group.find(n=>n.nodeId===nodeId)!;
        const foreign=group.filter(n=>n.appId!==own.appId);
        if(foreign.length){
          const groupLocs=new Set(group.filter(p=>p.nodeId!==nodeId).map(p=>nodeById.get(p.nodeId)!.loc));
          const descendants=group.filter(n=>n.nodeId!==nodeId).filter(n=>!hasAncestorIn(groupLocs,nodeById.get(n.nodeId)!.loc));
          for(const n of descendants)await visit(n.nodeId);
        }
        const target=destinations.get(own.appId)!;
        if(row.memoryId===target.id)return;
        const remaining=await tx.node.findMany({where:{memoryId:source.id,deletedAt:null,OR:[{id:nodeId},{loc:{startsWith:`${row.loc}:`}}]}});
        const remainingIds=new Set(remaining.map(n=>n.id));
        for(const comment of state.comments.filter(c=>remainingIds.has(c.targetNodeId))){
          const row=await tx.node.findUniqueOrThrow({where:{id:comment.nodeId}});
          if(row.memoryId!==source.id)return fail('COMMENT_SOURCE_DISPOSITION_REQUIRED');
          remaining.push(row);remainingIds.add(row.id);
        }
        if(remaining.some(n=>mappedById.get(n.id)?.appId!==own.appId))return fail('SPLIT_SUBTREE_MAPPING_CONFLICT');
        // No overwrite or automatic renumbering: an occupied slot needs an
        // explicit new reviewed mapping rather than a silent merge.
        if(await tx.node.count({where:{memoryId:target.id,loc:{in:remaining.map(n=>mappingById.get(n.id)!.destLoc)}}}))return fail('SPLIT_DESTINATION_COLLISION');
        if(remaining.some(n=>!commentIds.has(n.id) && mappingById.get(n.id)!.destLoc!==own.destLoc+n.loc.slice(row.loc.length)))return fail('SPLIT_PLACEMENT_SUBTREE_CONFLICT');
        const cap=issueMemberSplitMove({ownerUserId:input.ownerUserId,appId:own.appId,nodeIds:new Set(remaining.map(n=>n.id)),sourceKey:memoryKey(input,source),destinationKey:target.isEncrypted?(input.keys?.get(target.id)??input.keys?.get(`app:${own.appId}`)):undefined});
        await moveNodeSubtree(tx,{source:row,destLoc:own.destLoc,destMemoryId:target.id,editor:{userId:input.ownerUserId,info:'offline-member-split'},memberSplit:cap,principal:null,ownerLimitCaller:null});
        // The mover snapshots under the OLD memory. Re-key every snapshot of
        // these stable nodes and retain its original capture id in the receipt.
        const history=await tx.nodeRevision.findMany({where:{nodeId:{in:remaining.map(n=>n.id)}}});
        for(const r of history){
          if(r.memoryId!==null && r.memoryId!==source.id)return fail('HISTORY_CAPTURE_DISPOSITION_REQUIRED');
          historyCapture.push({revisionId:r.id,nodeId:r.nodeId,appId:own.appId,captureMemoryId:r.memoryId});
          const fields=splitMoveFields({content:r.content,abstract:r.abstract,data:r.data},cap,source.isEncrypted,target.isEncrypted);
          await tx.nodeRevision.update({where:{id:r.id},data:{memoryId:target.id,content:fields.content,abstract:fields.abstract,data:fields.data===null?Prisma.DbNull:fields.data as Prisma.InputJsonValue}});
        }
        for(const channel of state.channels.filter(c=>c.chatRootNodeId!==null && remainingIds.has(c.chatRootNodeId))){
          const mapped=mappingById.get(channel.chatRootNodeId!)!;
          await tx.channel.update({where:{id:channel.id},data:{memoryId:target.id,loc:mapped.destLoc}});
          // #6332 A6 (QAOG): the chat's values move with it, re-sealed under the destination key, in this transaction.
          const {moved}=await moveChatbotValuesOfSplitChat(tx,{channelId:channel.id,fromMemoryId:source.id,toMemoryId:target.id,sourceKey:cap.sourceKey,destination:{isEncrypted:target.isEncrypted,key:cap.destinationKey},app:{from:source.appId!,to:own.appId}});
          if(moved!==(m.movedChatValues.find(v=>v.channelId===channel.id)?.count??0))return fail('SPLIT_CHATBOT_VALUE_DRIFT');
        }
      };
      for(const root of roots)await visit(root.nodeId);
    }
    // Legacy chat data predates per-chat Agent identity. Stamp only proven
    // roots, under the destination key, before any canonical promotion.
    for(const mapping of m.nodes){
      const original=nodeById.get(mapping.nodeId)!;
      const source=sourceById.get(mapping.sourceMemoryId)!;
      const plain=source.isEncrypted?decryptNodeFieldsWithKey({...original},memoryKey(input,source)!):original;
      const data=plain.data as Record<string,unknown>|null;
      if(original.nodeType!=='chat' && !(original.nodeType==='record' && data?.scope==='private'))continue;
      const target=destinations.get(mapping.appId)!;
      const stamped={data:{...data,agentId:sourceAgentOf(source),appId:mapping.appId}};
      const fields=target.isEncrypted?encryptNodeFieldsWithKey(stamped,(input.keys?.get(target.id)??input.keys?.get(`app:${mapping.appId}`))!):stamped;
      await tx.node.update({where:{id:original.id},data:{data:fields.data as Prisma.InputJsonValue,revisionContentHash:revisionStateHashRefreshMarker()}});
      // #5027: a chat is attributed to an Agent by its root's counter row, and a canonical holding carries no per-Agent
      // pointer. Record the source home's Agent there; a chat that already recorded one keeps it.
      {
        await tx.chatRootCounter.upsert({where:{chatRootNodeId:original.id},create:{chatRootNodeId:original.id,agentId:sourceAgentOf(source)},update:{}});
        await tx.chatRootCounter.updateMany({where:{chatRootNodeId:original.id,agentId:null},data:{agentId:sourceAgentOf(source)}});
      }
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

    // R203: independent rows AND objects for every destination App. Stage and
    // verify privately before any DB reference is promoted; retries reuse only
    // this exact proof-owned namespace and re-hash every existing object.
    for(const copy of m.assetCopies){
      const asset=state.assets.find(a=>a.id===copy.sourceAssetId)!;
      const source=state.sources.find(s=>s.id===copy.sourceMemoryId)!;
      const target=destinations.get(copy.appId)!;
      if(await tx.asset.findUnique({where:{id:copy.destinationAssetId},select:{id:true}}))fail('SPLIT_DESTINATION_COLLISION');
      const sourceObject=decryptStorageKey(asset.storageKey,memoryKey(input,source)??null);
      const final=buildStorageKey({memoryUrn:target.urn,assetId:copy.destinationAssetId,filename:asset.filename});
      const stage=`staging/member-split/${m.proofHash}/${copy.destinationAssetId}`;
      await stageSplitObject(input.objects??splitObjectStore,sourceObject,stage,final,{sha256:copy.sourceSha256!,size:copy.size!});
      const key=target.isEncrypted?(input.keys?.get(target.id)??input.keys?.get(`app:${copy.appId}`)):undefined;
      // New public capability is always OFF; source publication does not copy.
      const {id:oldId,memoryId:oldMemory,storageKey:oldStorage,...metadata}=asset;
      await tx.asset.create({data:{...metadata,id:copy.destinationAssetId,memoryId:target.id,storageKey:target.isEncrypted?encryptStorageKeyForMemory(final,target,key!):final,publicLinkEnabled:false,deletedAt:null,bytesCheckedAt:null}});
      const oldUrns=inEachCurrentScheme(emitAssetUrnV2(source.urn,asset.id)),newUrn=emitAssetUrnV2(target.urn,copy.destinationAssetId);
      const replaceUrn=(text:string)=>oldUrns.reduce((t,old)=>t.split(old).join(newUrn),text);
      const rewrite=(fields:{content:string|null;abstract:string|null;data:unknown})=>{
        const replace=(v:unknown,parentKey?:string):unknown=>{
          if(typeof v==='string')return replaceUrn(v);
          if(Array.isArray(v))return v.map(value=>replace(value,parentKey));
          if(v && typeof v==='object')return Object.fromEntries(Object.entries(v).map(([k,value])=>[k,(k==='assetId' || (k==='id' && parentKey==='asset')) && value===asset.id?copy.destinationAssetId:replace(value,k)]));
          return v;
        };
        return {content:fields.content===null?null:replaceUrn(fields.content),abstract:fields.abstract===null?null:replaceUrn(fields.abstract),data:replace(fields.data)};
      };
      const mappedIds=m.nodes.filter(n=>n.appId===copy.appId).map(n=>n.nodeId);
      const rows=await tx.node.findMany({where:{id:{in:mappedIds}}});
      for(const row of rows){
        const plain=target.isEncrypted?decryptNodeFieldsWithKey({...row},key!):row;
        const fields=rewrite(plain);
        const stored=target.isEncrypted?encryptNodeFieldsWithKey(fields,key!):fields;
        await tx.node.update({where:{id:row.id},data:{content:stored.content,abstract:stored.abstract,data:stored.data===null?Prisma.DbNull:stored.data as Prisma.InputJsonValue,revisionContentHash:revisionStateHashRefreshMarker()}});
      }
      for(const row of await tx.nodeRevision.findMany({where:{nodeId:{in:mappedIds}}})){
        const plain=target.isEncrypted?decryptNodeFieldsWithKey({...row},key!):row;
        const fields=rewrite(plain),stored=target.isEncrypted?encryptNodeFieldsWithKey(fields,key!):fields;
        await tx.nodeRevision.update({where:{id:row.id},data:{content:stored.content,abstract:stored.abstract,data:stored.data===null?Prisma.DbNull:stored.data as Prisma.InputJsonValue}});
      }
    }
    // Preserve the original row/object as a tombstone for audit and manual
    // maintenance; live references now name the per-App copies explicitly.
    await tx.asset.updateMany({where:{id:{in:[...new Set(m.assetCopies.map(c=>c.sourceAssetId))]}},data:{deletedAt:new Date(),publicLinkEnabled:false}});

    // A derived INCLUDE edge is a projection of authored tags. R203 removes
    // the active tag as well, including its historical projection, or a later
    // resync could recreate the cross-App relationship. Literal code stays.
    for(const mapping of m.nodes){
      const removedTargets=new Set(m.removedEdges.filter(e=>e.sourceNodeId===mapping.nodeId && edgeById.get(e.edgeId)?.governedKind==='INCLUDE').map(e=>e.targetNodeId));
      if(!removedTargets.size)continue;
      const target=destinations.get(mapping.appId)!;
      const key=target.isEncrypted?(input.keys?.get(target.id)??input.keys?.get(`app:${mapping.appId}`)):undefined;
      const strip=async(content:string|null)=>{
        if(!content)return content;
        const removals:Array<{index:number;length:number}>=[];
        for(const tag of locateIncludeTags(content)){
          const id=tag.kind==='loc'?nodeAt.get(`${mapping.sourceMemoryId}\u0000${tag.target}`)?.id:(await includeUrnTarget(tx,tag.target))?.id;
          if(id && removedTargets.has(id))removals.push({index:tag.index,length:tag.raw.length});
        }
        for(const tag of removals.sort((a,b)=>b.index-a.index))content=content.slice(0,tag.index)+content.slice(tag.index+tag.length);
        return content;
      };
      const node=await tx.node.findUniqueOrThrow({where:{id:mapping.nodeId}});
      const plain=target.isEncrypted?decryptNodeFieldsWithKey({...node},key!):node;
      const content=await strip(plain.content);
      const fields=target.isEncrypted?encryptNodeFieldsWithKey({content},key!):{content};
      await tx.node.update({where:{id:node.id},data:{content:fields.content,revisionContentHash:revisionStateHashRefreshMarker()}});
      for(const revision of await tx.nodeRevision.findMany({where:{nodeId:node.id}})){
        const old=target.isEncrypted?decryptNodeFieldsWithKey({...revision},key!):revision;
        const content=await strip(old.content);
        const fields=target.isEncrypted?encryptNodeFieldsWithKey({content},key!):{content};
        await tx.nodeRevision.update({where:{id:revision.id},data:{content:fields.content}});
      }
    }
    for(const s of state.sessions)if(s.memoryId!==null && sourceById.has(s.memoryId))await tx.session.update({where:{id:s.id},data:{memoryId:destinations.get(s.appId!)!.id}});
    const destinationKeys=new Map<string,EncryptionKey>();
    for(const [appId,t] of destinations)if(t.isEncrypted)destinationKeys.set(t.id,(input.keys?.get(t.id)??input.keys?.get(`app:${appId}`))!);
    await resyncDerivedIncludesForNodes(tx,m.nodes.map(n=>n.nodeId),destinationKeys);
    for(const [appId,target] of destinations){
      const ids=m.nodes.filter(n=>n.appId===appId).map(n=>n.nodeId);
      await tx.nodeEmbedding.deleteMany({where:{nodeId:{in:ids}}});
      await resetEmbeddingObligations(tx,ids,memoryIsVectorIndexed(target));
    }
    await input.onStage?.('moved',tx);
    for(const [appId,target] of destinations){
      await tx.memory.update({where:{id:target.id},data:{appId,appMemberHolding:true}});
    }
    const destinationIds=[...destinations.values()].map(x=>x.id);
    for(const s of state.sources)if(!destinationIds.includes(s.id)){
      if(await tx.node.count({where:{memoryId:s.id,deletedAt:null}}) || await tx.asset.count({where:{memoryId:s.id,deletedAt:null}}))return fail('SPLIT_INCOMPLETE');
      await tx.memory.update({where:{id:s.id},data:{deletedAt:new Date(),appMemberHolding:false}});
    }
    for(const n of m.nodes){
      const row=await tx.node.findUniqueOrThrow({where:{id:n.nodeId},select:{memoryId:true,loc:true}});
      if(row.memoryId!==destinations.get(n.appId)!.id || row.loc!==n.destLoc)return fail('SPLIT_POSTCONDITION_FAILED');
    }
    for(const a of m.assets)if((await tx.asset.findUniqueOrThrow({where:{id:a.assetId},select:{memoryId:true}})).memoryId!==destinations.get(a.appId)!.id)return fail('SPLIT_POSTCONDITION_FAILED');
    if(await tx.edge.count({where:{id:{in:m.removedEdges.map(e=>e.edgeId)}}}))fail('SPLIT_EDGE_REMOVAL_DRIFT');
    const mappedApps=new Map(m.nodes.map(n=>[n.nodeId,n.appId]));
    for(const edge of await tx.edge.findMany({where:{sourceId:{in:[...mappedApps.keys()]},targetId:{in:[...mappedApps.keys()]}},select:{sourceId:true,targetId:true}})){
      if(mappedApps.get(edge.sourceId)!==mappedApps.get(edge.targetId))fail('SPLIT_CROSS_APP_EDGE_REGENERATED');
    }
    await input.onStage?.('promoted',tx);
    const result={proofHash:m.proofHash,removedEdges:m.removedEdges,assetCopies:m.assetCopies,destinations:[...destinations].map(([appId,t])=>({appId,memoryId:t.id}))};
    const resultIds=[...new Set([...state.memories.map(x=>x.id),...destinationIds])].sort();
    const snapshot=await resultSnapshot(tx,resultIds);
    await tx.appMemberSplitRun.create({data:{id:generateId(),ownerUserId:input.ownerUserId,proofHash:m.proofHash,manifest:{...m,...result,resultIds,historyCapture,inputProofHash:splitProofHash({ownerUserId:input.ownerUserId,proofs:normalizedSplitProofs(input.proofs)})} as unknown as Prisma.InputJsonValue,resultHash:splitRowSetHash(snapshot)}});
    return result;
  },{isolationLevel:'ReadCommitted',timeout:splitApplyTimeoutMs(input),maxWait:1000});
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
