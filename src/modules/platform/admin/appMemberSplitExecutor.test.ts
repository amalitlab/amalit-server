import { createHash } from 'node:crypto';
import { canonicalChatAgent } from '../lib/auth/canonicalChatAgent.js';
import { encryptStorageKeyForMemory, decryptStorageKey } from '../../core/lib/asset/encryption.js';
import { resolvers } from '../../../composition/api/graphql/schema/resolvers.js';
import { generateDataKey } from '../../../shared/lib/crypto.js';
import { encryptNodeFieldsWithKey, decryptNodeFieldsWithKey } from '../../core/lib/nodeCrypto.js';
import { makeKeyVerifier } from '../../core/lib/memoryUnlock.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { waitUntilTablesUnlocked } from '../../../shared/test/tableLocks.js';
import { generateId } from '../../../shared/lib/id.js';
import { previewMemberSplitGroup, applyMemberSplitGroup as applySplitRaw, SPLIT_LOCKED_TABLES, sourceAgentOf } from './appMemberSplitExecutor.js';
import { withSplitRefusalReport } from '../../../shared/test/splitApplyReport.js';
import { findOrCreateAppMemberHolding } from '../lib/appMemberHolding.js';
import { emitAssetUrnV2 } from '../../../shared/lib/urnEmit.js';

// #9356: every apply here reports the lock holders (and the Prisma code) on a failure; see withSplitRefusalReport.
const applyMemberSplitGroup=withSplitRefusalReport(applySplitRaw,SPLIT_LOCKED_TABLES);
let owner: string, source: string, a: string, b: string, root: string, child: string;
let proofs: any[];
beforeEach(async()=>{
 await cleanDb(db);
 await waitUntilTablesUnlocked(db,SPLIT_LOCKED_TABLES);
 const user=await db.user.create({data:{githubId:Math.floor(Math.random()*10000000),githubUsername:generateId(),handle:`u-${generateId()}`}});owner=user.id;
 const org=await db.organization.create({data:{name:'Split',urn:`s-${generateId()}.example`}});
 const agent=await db.agent.create({data:{name:'Agent',urn:`${org.urn}:agent`,organizationId:org.id,createdBy:owner}});
 const app=async(name:string)=>(await db.app.create({data:{name,urn:`${org.urn}:${name}`,organizationId:org.id}})).id;
 a=await app('a');b=await app('b');
 for(const appId of [a,b]){
  await db.appAgent.create({data:{appId,agentId:agent.id}});
  await db.appMember.create({data:{appId,userId:owner,role:'member'}});
 }
 const memory=await db.memory.create({data:{name:'legacy',urn:`${org.urn}:legacy`,class:'personal',organizationId:org.id,userId:owner,createdBy:owner,appId:a,userMemoryOfAgentId:agent.id}});source=memory.id;
 root=(await db.node.create({data:{memoryId:source,loc:'chat:anywhere',name:'chat',nodeType:'record',data:{scope:'private'},createdBy:owner}})).id;
 child=(await db.node.create({data:{memoryId:source,loc:'chat:anywhere:msg',name:'message',content:'private B message',createdBy:owner}})).id;
 await db.node.create({data:{memoryId:source,loc:'note',name:'ordinary A',content:'A note',createdBy:owner}});
 proofs=[{sourceMemoryId:source,provenance:{creatingApp:{appId:a,evidenceRef:'reviewed-source'},chats:[{rootNodeId:root,appId:b,evidenceRef:'reviewed-chat'}]}}];
});
describe('offline App/member split executor',()=>{
 it('owns a user-owned App member holding exactly as the runtime does: the Agent organization, not the App owner (blind1 F1)',async()=>{
  const appOwner=await db.user.create({data:{handle:`ao-${generateId()}`}});
  const agentRow=await db.memory.findUniqueOrThrow({where:{id:source}});
  const agent=await db.agent.findUniqueOrThrow({where:{id:agentRow.userMemoryOfAgentId!}});
  await db.agent.update({where:{id:agent.id},data:{visibility:'PUBLIC'}});
  await db.app.updateMany({where:{id:{in:[a,b]}},data:{organizationId:null,ownerUserId:appOwner.id}});
  // A personal App serves another owner's Agent while its owner holds a live subscription to it.
  await db.agentSubscription.create({data:{userId:appOwner.id,agentId:agent.id,activatedAt:new Date()}});
  const preview=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
  expect(preview.manifest.blockers).toEqual([]);
  await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:preview.manifest.proofHash});
  const split=await db.memory.findFirstOrThrow({where:{appId:b,userId:owner,appMemberHolding:true}});
  const other=await db.user.create({data:{handle:`m-${generateId()}`}});
  const runtime=await db.$transaction(tx=>findOrCreateAppMemberHolding(tx,{appId:b,userId:other.id,agentId:agent.id}));
  const org=await db.organization.findUniqueOrThrow({where:{id:agent.organizationId!}});
  for(const row of [split,runtime]){
   expect({organizationId:row.organizationId,ownerUserId:row.ownerUserId}).toEqual({organizationId:agent.organizationId,ownerUserId:null});
   expect(row.urn.startsWith(`${org.urn}:`)).toBe(true);
  }
 });
 it('with two Agents of different organizations on one user-owned App, both writers own a holding under the provisioning Agent\'s organization',async()=>{
  const appOwner=await db.user.create({data:{handle:`ao-${generateId()}`}});
  const first=await db.agent.findUniqueOrThrow({where:{id:(await db.memory.findUniqueOrThrow({where:{id:source}})).userMemoryOfAgentId!}});
  const org2=await db.organization.create({data:{name:'Split two',urn:`s2-${generateId()}.example`}});
  const second=await db.agent.create({data:{name:'Agent two',urn:`${org2.urn}:agent`,organizationId:org2.id,createdBy:owner,visibility:'PUBLIC'}});
  await db.agent.update({where:{id:first.id},data:{visibility:'PUBLIC'}});
  await db.app.updateMany({where:{id:{in:[a,b]}},data:{organizationId:null,ownerUserId:appOwner.id}});
  for(const ag of [first,second]){
   await db.agentSubscription.create({data:{userId:appOwner.id,agentId:ag.id,activatedAt:new Date()}});
   for(const appId of [a,b])await db.appAgent.upsert({where:{appId_agentId:{appId,agentId:ag.id}},create:{appId,agentId:ag.id},update:{}});
  }
  // The legacy source names the Agent that sorts LAST by id, so an executor that took the first installed Agent would pick the other one.
  const [early,late]=[first,second].sort((x,y)=>x.id<y.id?-1:1);
  await db.memory.update({where:{id:source},data:{userMemoryOfAgentId:late.id}});
  const preview=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
  expect(preview.manifest.blockers).toEqual([]);
  await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:preview.manifest.proofHash});
  const split=await db.memory.findFirstOrThrow({where:{appId:b,userId:owner,appMemberHolding:true}});
  const m1=await db.user.create({data:{handle:`m1-${generateId()}`}});
  const m2=await db.user.create({data:{handle:`m2-${generateId()}`}});
  const viaLate=await db.$transaction(tx=>findOrCreateAppMemberHolding(tx,{appId:b,userId:m1.id,agentId:late.id}));
  const viaEarly=await db.$transaction(tx=>findOrCreateAppMemberHolding(tx,{appId:b,userId:m2.id,agentId:early.id}));
  const orgOf=(row:{organizationId:string|null;ownerUserId:string|null})=>({organizationId:row.organizationId,ownerUserId:row.ownerUserId});
  // The executor and the runtime agree for the same Agent; the other Agent's organization is a different tenant, never the App owner's.
  expect(orgOf(split)).toEqual({organizationId:late.organizationId,ownerUserId:null});
  expect(orgOf(viaLate)).toEqual(orgOf(split));
  expect(orgOf(viaEarly)).toEqual({organizationId:early.organizationId,ownerUserId:null});
  expect(viaEarly.organizationId).not.toBe(viaLate.organizationId);
 });
 it('refuses a malformed expected proof hash as stale before it reads the database',async()=>{
  // The check is the first line of applyMemberSplitGroup: a database that was touched would fail differently.
  for(const bad of ['','xyz','A'.repeat(64),'0'.repeat(63),'0'.repeat(65),` ${'0'.repeat(63)}`])
   await expect(applyMemberSplitGroup({} as never,{ownerUserId:owner,proofs,expectedProofHash:bad}),JSON.stringify(bad)).rejects.toThrow('STALE_SPLIT_PROOF');
  // Control: a well-formed hash passes the check and goes on to need the database.
  await expect(applyMemberSplitGroup({} as never,{ownerUserId:owner,proofs,expectedProofHash:'0'.repeat(64)})).rejects.not.toThrow('STALE_SPLIT_PROOF');
 });
 it('defaults to dry preview and rejects a changed or missing proof before mutation',async()=>{
  const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
  expect(p.manifest.blockers).toEqual([]);
  expect(await db.memory.count({where:{appMemberHolding:true}})).toBe(0);
  await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:'0'.repeat(64)})).rejects.toThrow('STALE_SPLIT_PROOF');
  expect((await db.node.findUniqueOrThrow({where:{id:child}})).memoryId).toBe(source);
 });
 it('atomically maps a group; retry recognizes the exact completed receipt',async()=>{
  const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
  const r=await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash});
  const target=await db.memory.findFirstOrThrow({where:{appId:b,userId:owner,appMemberHolding:true}});
  expect((await db.node.findUniqueOrThrow({where:{id:child}})).memoryId).toBe(target.id);
  expect((await db.node.findUniqueOrThrow({where:{id:root}})).memoryId).toBe(target.id);
  expect(await db.memory.count({where:{appMemberHolding:true,userId:owner}})).toBe(2);
  expect(await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash})).toEqual(r);
 });
 it('rolls back an injected mid-group failure and resumes without duplicates',async()=>{
  const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
  await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash,onStage:stage=>{if(stage==='moved')throw new Error('injected');}})).rejects.toThrow('injected');
  expect((await db.node.findUniqueOrThrow({where:{id:child}})).memoryId).toBe(source);
  expect(await db.memory.count({where:{appMemberHolding:true}})).toBe(0);
  await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash});
  expect(await db.memory.count({where:{appMemberHolding:true}})).toBe(2);
 });
 it('previews and atomically reports R203 cross-App link removal',async()=>{
  const note=await db.node.findFirstOrThrow({where:{memoryId:source,loc:'note'}});
  const edge=await db.edge.create({data:{memoryId:source,loc:'cross',name:'links',sourceId:child,targetId:note.id,createdBy:owner}});
  const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
  expect(p.manifest.blockers).toEqual([]);
  expect(p.manifest.removedEdges).toContainEqual({edgeId:edge.id,sourceNodeId:child,targetNodeId:note.id,sourceAppId:b,targetAppId:a});
  await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash,onStage:stage=>{if(stage==='moved')throw new Error('rollback');}})).rejects.toThrow('rollback');
  expect(await db.edge.findUnique({where:{id:edge.id}})).not.toBeNull();
  const result=await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash});
  expect(result.removedEdges).toEqual(p.manifest.removedEdges);
  expect(await db.edge.findUnique({where:{id:edge.id}})).toBeNull();
  expect(await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash})).toEqual(result);
 });
});

describe('encrypted migration capability',()=>{
 it('requires verified keys and re-keys live fields and snapshots without plaintext at rest',async()=>{
  const oldKey=generateDataKey(),newKey=generateDataKey();
  const objectKey='owned-encrypted/'+generateId();
  const asset=await db.asset.create({data:{memoryId:source,filename:'encrypted.bin',mimeType:'application/octet-stream',sizeBytes:4,storageKey:encryptStorageKeyForMemory(objectKey,{isEncrypted:true},oldKey),scanStatus:'CLEAN',uploadedBy:owner}});
  await db.node.update({where:{id:child},data:{data:{asset:{id:asset.id}}}});
  for(const n of await db.node.findMany({where:{memoryId:source}})){
   const enc=encryptNodeFieldsWithKey({content:n.content,abstract:n.abstract,data:n.data},oldKey);
   await db.node.update({where:{id:n.id},data:{content:enc.content,abstract:enc.abstract,data:enc.data as any}});
  }
  await db.memory.update({where:{id:source},data:{class:'private',isEncrypted:true,keyVerifier:makeKeyVerifier(oldKey),vectorIndexEnabled:false}});
  await expect(previewMemberSplitGroup(db,{ownerUserId:owner,proofs})).rejects.toThrow('SPLIT_KEY_REQUIRED');
  await expect(previewMemberSplitGroup(db,{ownerUserId:owner,proofs,keys:new Map([[source,newKey]])})).rejects.toThrow('SPLIT_KEY_REQUIRED');
  const keys=new Map([[source,oldKey],[`app:${a}`,oldKey],[`app:${b}`,newKey]]);
  const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs,keys});
  await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,keys,expectedProofHash:p.manifest.proofHash});
  const n=await db.node.findUniqueOrThrow({where:{id:child}});
  expect(n.content).toMatch(/^enc:v1:/);
  expect(decryptNodeFieldsWithKey({...n},newKey).content).toBe('private B message');
  expect(()=>decryptNodeFieldsWithKey({...n},oldKey)).toThrow();
  const movedAsset=await db.asset.findUniqueOrThrow({where:{id:asset.id}});
  expect(movedAsset.memoryId).toBe(n.memoryId);
  expect(decryptStorageKey(movedAsset.storageKey,newKey)).toBe(objectKey);
  expect(()=>decryptStorageKey(movedAsset.storageKey,oldKey)).toThrow();
  const history=await db.nodeRevision.findMany({where:{nodeId:child}});
  expect(history.length).toBeGreaterThan(0);
  for(const r of history){expect(r.memoryId).toBe(n.memoryId);expect(decryptNodeFieldsWithKey({...r},newKey).content).toBe('private B message');}
 });
 // amalit-server#8859 P2: the Agent stamp on a chat root is written under the DESTINATION key (the plaintext case is pinned in
 // 'lists and resolves the Agent of a migrated legacy chat').
 it('stamps the chat Agent and App of an encrypted source chat under the destination key, never in plaintext',async()=>{
  const oldKey=generateDataKey(),newKey=generateDataKey();
  for(const n of await db.node.findMany({where:{memoryId:source}})){
   const enc=encryptNodeFieldsWithKey({content:n.content,abstract:n.abstract,data:n.data},oldKey);
   await db.node.update({where:{id:n.id},data:{content:enc.content,abstract:enc.abstract,data:enc.data as any}});
  }
  await db.memory.update({where:{id:source},data:{class:'private',isEncrypted:true,keyVerifier:makeKeyVerifier(oldKey),vectorIndexEnabled:false}});
  const sourceRow=await db.memory.findUniqueOrThrow({where:{id:source}});
  const keys=new Map([[source,oldKey],[`app:${a}`,oldKey],[`app:${b}`,newKey]]);
  const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs,keys});
  await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,keys,expectedProofHash:p.manifest.proofHash});
  const row=await db.node.findUniqueOrThrow({where:{id:root}});
  expect((await db.memory.findUniqueOrThrow({where:{id:row.memoryId}})).isEncrypted).toBe(true);
  // Stored encrypted: no plaintext Agent or App id anywhere in the row, and the data is only the `__enc` envelope.
  expect(Object.keys(row.data as object)).toEqual(['__enc']);
  expect(JSON.stringify(row.data)).not.toContain(sourceRow.userMemoryOfAgentId!);
  expect(JSON.stringify(row.data)).not.toContain(b);
  // The stamp decrypts under the destination key and was written with that key only.
  expect(decryptNodeFieldsWithKey({...row},newKey).data).toMatchObject({scope:'private',agentId:sourceRow.userMemoryOfAgentId,appId:b});
  expect(()=>decryptNodeFieldsWithKey({...row},oldKey)).toThrow();
 });
 it('moves channel identity and its address reservation together',async()=>{
  await db.node.update({where:{id:root},data:{nodeType:'chat',data:{}}});
  const channel=await db.channel.create({data:{memoryId:source,loc:'chat:anywhere',name:'channel',chatRootNodeId:root,createdBy:owner}});
  const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
  await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash});
  expect((await db.channel.findUniqueOrThrow({where:{id:channel.id}})).memoryId).toBe((await db.node.findUniqueOrThrow({where:{id:root}})).memoryId);
 });
});

describe('same-App consolidation and recorded replay proof',()=>{
 it('requires an explicit placement for a colliding legacy node and preserves both ids',async()=>{
  const original=await db.memory.findUniqueOrThrow({where:{id:source}});
  const second=await db.memory.create({data:{name:'second',urn:original.urn+'-second',class:'personal',organizationId:original.organizationId,userId:owner,createdBy:owner,appId:a,userMemoryOfAgentId:original.userMemoryOfAgentId}});
  const extra=await db.node.create({data:{memoryId:second.id,loc:'note',name:'second note',content:'second value',createdBy:owner}});
  const p2:any={sourceMemoryId:second.id,provenance:{creatingApp:{appId:a,evidenceRef:'reviewed second'},chats:[]}};
  proofs.push(p2);
  expect((await previewMemberSplitGroup(db,{ownerUserId:owner,proofs})).manifest.blockers.map(x=>x.code)).toContain('NODE_DESTINATION_COLLISION');
  p2.placements=[{rootNodeId:extra.id,destinationLoc:'legacy:second-note',evidenceRef:'reviewed collision placement'}];
  const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});expect(p.manifest.blockers).toEqual([]);
  const r=await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash});
  const target=r.destinations.find(x=>x.appId===a)!;
  expect((await db.node.findUniqueOrThrow({where:{id:extra.id}}))).toMatchObject({memoryId:target.memoryId,loc:'legacy:second-note',content:'second value'});
  expect(await db.node.count({where:{memoryId:target.memoryId}})).toBe(2);
  expect((await db.memory.findUniqueOrThrow({where:{id:second.id}})).deletedAt).not.toBeNull();
 });
 it('rejects proof substitution and completed-result drift on retry',async()=>{
  const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
  await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash});
  const changed=structuredClone(proofs);changed[0].provenance.creatingApp.evidenceRef='substitute';
  await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs:changed,expectedProofHash:p.manifest.proofHash})).rejects.toThrow('STALE_SPLIT_PROOF');
  await db.node.update({where:{id:child},data:{content:'post-migration activity'}});
  await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash})).rejects.toThrow('SPLIT_COMPLETED_RESULT_DRIFT');
 });
});

describe('atomic boundaries and first-use concurrency',()=>{
 it('rolls back failures at every durable boundary',async()=>{
  const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
  for(const boundary of ['locked','destinations','moved','promoted']){
   await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash,onStage:stage=>{if(stage===boundary)throw new Error('fault-'+boundary);}})).rejects.toThrow('fault-'+boundary);
   expect(await db.memory.count({where:{appMemberHolding:true,userId:owner}})).toBe(0);
   expect((await db.node.findUniqueOrThrow({where:{id:child}})).memoryId).toBe(source);
   expect(await db.appMemberSplitRun.count({where:{proofHash:p.manifest.proofHash}})).toBe(0);
  }
  await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash});
 });
 it('refuses SPLIT_INCOMPLETE, and keeps the source, when a node is still in a source at the last step',async()=>{
  const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
  await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash,onStage:async(stage,tx)=>{
   if(stage==='moved')await tx.node.create({data:{memoryId:source,loc:'late',name:'late',content:'written after the manifest',createdBy:owner}});
  }})).rejects.toThrow('SPLIT_INCOMPLETE');
  expect((await db.memory.findUniqueOrThrow({where:{id:source}})).deletedAt).toBeNull();
  expect(await db.node.count({where:{memoryId:source,loc:'late'}})).toBe(0);
  expect(await db.appMemberSplitRun.count({where:{proofHash:p.manifest.proofHash}})).toBe(0);
 });
 it('serializes first-use provisioning behind the same user fence',async()=>{
  const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
  const sourceRow=await db.memory.findUniqueOrThrow({where:{id:source}});
  let announce!:()=>void,release!:()=>void;
  const entered=new Promise<void>(r=>{announce=r;}),gate=new Promise<void>(r=>{release=r;});
  const apply=applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash,onStage:async stage=>{if(stage==='locked'){announce();await gate;}}});
  await entered;
  const provision=db.$transaction(tx=>findOrCreateAppMemberHolding(tx,{appId:b,userId:owner,agentId:sourceRow.userMemoryOfAgentId!}),{timeout:10000});
  try{
   const until=Date.now()+3000;let observed=false;
   while(Date.now()<until){
    const [q]=await db.$queryRaw<Array<{waiting:bigint}>>`SELECT count(*) AS waiting FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory' AND query LIKE '%app-member-holding-user%'`;
    if(Number(q.waiting)>0){observed=true;break;}
    await new Promise(r=>setTimeout(r,10));
   }
   expect(observed,'observed PostgreSQL advisory waiter').toBe(true);
  }finally{release();}
  const [r,holding]=await Promise.all([apply,provision]);
  expect(holding.id).toBe(r.destinations.find(x=>x.appId===b)!.memoryId);
  expect(await db.memory.count({where:{appMemberHolding:true,userId:owner}})).toBe(2);
 });
 it('fails fast against an in-flight source write and requires a new proof after it commits',async()=>{
  const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
  let announce!:()=>void,release!:()=>void;
  const entered=new Promise<void>(r=>{announce=r;}),gate=new Promise<void>(r=>{release=r;});
  const writer=db.$transaction(async tx=>{await tx.node.update({where:{id:child},data:{content:'concurrent'}});announce();await gate;},{timeout:10000});
  await entered;
  try{await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash})).rejects.toThrow();}
  finally{release();await writer;}
  expect(await db.memory.count({where:{appMemberHolding:true,userId:owner}})).toBe(0);
  await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash})).rejects.toThrow('STALE_SPLIT_PROOF');
 });
});

it('moves exclusively attributed asset metadata while retaining the storage object key',async()=>{
 const asset=await db.asset.create({data:{memoryId:source,filename:'private.bin',mimeType:'application/octet-stream',sizeBytes:4,storageKey:'owned-test/'+generateId(),scanStatus:'CLEAN',uploadedBy:owner}});
 await db.node.update({where:{id:child},data:{data:{asset:{id:asset.id}}}});
 const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});expect(p.manifest.blockers).toEqual([]);
 const r=await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash});
 expect(await db.asset.findUniqueOrThrow({where:{id:asset.id}})).toMatchObject({memoryId:r.destinations.find(x=>x.appId===b)!.memoryId,storageKey:asset.storageKey});
});
it.each([false,true])('copies R203 shared files into independent per-App rows and objects with encryption=%s',async(encrypted)=>{
 const asset=await db.asset.create({data:{memoryId:source,filename:'shared.bin',mimeType:'application/octet-stream',sizeBytes:4,storageKey:'owned-test/'+generateId(),scanStatus:'CLEAN',uploadedBy:owner,publicLinkEnabled:true}});
 for(const n of await db.node.findMany({where:{memoryId:source,nodeType:{not:'record'}}}))await db.node.update({where:{id:n.id},data:{data:{asset:{id:asset.id}}}});
 const note=await db.node.findFirstOrThrow({where:{memoryId:source,loc:'note'}});
 const revision=await db.nodeRevision.create({data:{nodeId:note.id,memoryId:source,loc:'note',name:'note',data:{asset:{id:asset.id}}}});
 await db.node.update({where:{id:note.id},data:{data:{unrelated:'current note has no file'}}});
 const bytes=new Map<string,Buffer>([[asset.storageKey,Buffer.from('data')]]);
 const objects={
  digest:async(key:string)=>{const body=bytes.get(key);return body?{sha256:createHash('sha256').update(body).digest('hex'),size:body.length}:null;},
  copy:async(from:string,to:string)=>{if(!bytes.has(from))throw new Error('missing');bytes.set(to,Buffer.from(bytes.get(from)!));},
  remove:async(key:string)=>{bytes.delete(key);},
 };
 const oldKey=generateDataKey(),aKey=generateDataKey(),bKey=generateDataKey();
 if(encrypted){
  for(const node of await db.node.findMany({where:{memoryId:source}})){
   const fields=encryptNodeFieldsWithKey({content:node.content,abstract:node.abstract,data:node.data},oldKey);
   await db.node.update({where:{id:node.id},data:{...fields,data:fields.data as never}});
  }
  const revisionFields=encryptNodeFieldsWithKey({data:{asset:{id:asset.id}}},oldKey);
  await db.nodeRevision.update({where:{id:revision.id},data:{data:revisionFields.data as never}});
  await db.asset.update({where:{id:asset.id},data:{storageKey:encryptStorageKeyForMemory(asset.storageKey,{isEncrypted:true},oldKey)}});
  await db.memory.update({where:{id:source},data:{class:'private',isEncrypted:true,keyVerifier:makeKeyVerifier(oldKey),vectorIndexEnabled:false}});
 }
 const keys=new Map([[source,oldKey],[`app:${a}`,aKey],[`app:${b}`,bKey]]);
 const input={ownerUserId:owner,proofs,objects,keys};
 const p=await previewMemberSplitGroup(db,input);
 expect(p.manifest.blockers).toEqual([]);
 expect(p.manifest.assetCopies.map(c=>c.appId).sort()).toEqual([a,b].sort());
 await expect(applyMemberSplitGroup(db,{...input,expectedProofHash:p.manifest.proofHash,onStage:stage=>{if(stage==='promoted')throw new Error('stop');}})).rejects.toThrow('stop');
 expect(await db.asset.count({where:{memoryId:{not:source}}})).toBe(0);
 expect((await db.asset.findUniqueOrThrow({where:{id:asset.id}})).deletedAt).toBeNull();
 const result=await applyMemberSplitGroup(db,{...input,expectedProofHash:p.manifest.proofHash});
 expect(result.assetCopies).toHaveLength(2);
 const copies=await db.asset.findMany({where:{id:{in:result.assetCopies.map(c=>c.destinationAssetId)}}});
 expect(new Set(copies.map(c=>c.storageKey)).size).toBe(2);
 for(const copy of copies){
  const mapping=result.assetCopies.find(c=>c.destinationAssetId===copy.id)!;
  const key=mapping.appId===a?aKey:bKey;
  expect(bytes.get(decryptStorageKey(copy.storageKey,encrypted?key:null))).toEqual(Buffer.from('data'));
  if(encrypted)expect(()=>decryptStorageKey(copy.storageKey,oldKey)).toThrow();
  expect(copy.publicLinkEnabled).toBe(false);
 }
 expect(await db.asset.findUniqueOrThrow({where:{id:asset.id}})).toMatchObject({publicLinkEnabled:false});
 expect((await db.asset.findUniqueOrThrow({where:{id:asset.id}})).deletedAt).not.toBeNull();
 for(const node of await db.node.findMany({where:{id:child}})){
  const copy=copies.find(c=>c.memoryId===node.memoryId)!;
  const mapping=result.assetCopies.find(c=>c.destinationAssetId===copy.id)!;
  const data=encrypted?decryptNodeFieldsWithKey({...node},mapping.appId===a?aKey:bKey).data:node.data;
  expect(data).toMatchObject({asset:{id:copy.id}});
 }
 const movedRevision=await db.nodeRevision.findUniqueOrThrow({where:{id:revision.id}});
 const revisionData=encrypted?decryptNodeFieldsWithKey({...movedRevision},aKey).data:movedRevision.data;
 expect(revisionData).toMatchObject({asset:{id:result.assetCopies.find(c=>c.appId===a)!.destinationAssetId}});
 expect(await applyMemberSplitGroup(db,{...input,expectedProofHash:p.manifest.proofHash})).toEqual(result);
 const mapping=result.assetCopies[0],copied=copies.find(c=>c.id===mapping.destinationAssetId)!;
 const final=decryptStorageKey(copied.storageKey,encrypted?(mapping.appId===a?aKey:bKey):null);
 bytes.set(final,Buffer.from('drift'));
 await expect(applyMemberSplitGroup(db,{...input,expectedProofHash:p.manifest.proofHash})).rejects.toThrow('SPLIT_COMPLETED_OBJECT_DRIFT');
});

// #7852: a reference stored before the server wrote `ama:` is `hrn:`; the apply rewrites it to the copy's URN as it does an `ama:` one.
it.each(['ama','hrn'])('rewrites a %s: file reference in the moved node to the copy\'s URN on apply',async(scheme)=>{
 const origin=await db.memory.findUniqueOrThrow({where:{id:source}});
 const asset=await db.asset.create({data:{memoryId:source,filename:'rewrite.bin',mimeType:'application/octet-stream',sizeBytes:4,storageKey:'owned-test/'+generateId(),scanStatus:'CLEAN',uploadedBy:owner}});
 const oldUrn=`${scheme}:asset:${origin.urn}:assets:${asset.id}`;
 for(const n of await db.node.findMany({where:{memoryId:source,nodeType:{not:'record'}}}))await db.node.update({where:{id:n.id},data:{data:{asset:{id:asset.id}},content:`File ${oldUrn}`}});
 const bytes=new Map<string,Buffer>([[asset.storageKey,Buffer.from('data')]]);
 const objects={
  digest:async(key:string)=>{const body=bytes.get(key);return body?{sha256:createHash('sha256').update(body).digest('hex'),size:body.length}:null;},
  copy:async(from:string,to:string)=>{bytes.set(to,Buffer.from(bytes.get(from)!));},
  remove:async(key:string)=>{bytes.delete(key);},
 };
 const input={ownerUserId:owner,proofs,objects};
 const p=await previewMemberSplitGroup(db,input);
 expect(p.manifest.blockers).toEqual([]);
 const result=await applyMemberSplitGroup(db,{...input,expectedProofHash:p.manifest.proofHash});
 const node=await db.node.findUniqueOrThrow({where:{id:child}});
 const copy=await db.asset.findFirstOrThrow({where:{memoryId:node.memoryId,id:{in:result.assetCopies.map(c=>c.destinationAssetId)}}});
 const target=await db.memory.findUniqueOrThrow({where:{id:node.memoryId}});
 expect(node.content).toBe(`File ${emitAssetUrnV2(target.urn,copy.id)}`);
 expect(node.content).not.toContain(asset.id);
});

it('carries a comment thread and its captured history with the target App',async()=>{
 const comment=await (resolvers.Mutation as any).createComment(null,{targetRef:child,body:'target-dependent feedback'},{db,userId:owner,roles:[]});
 // createComment enqueues the node's embedding after it returns (a fire-and-forget write on nodes); the executor's table
 // lock refuses rather than queues, so wait until that write has finished (the same retry an operator would make).
 await waitUntilTablesUnlocked(db,SPLIT_LOCKED_TABLES);
 const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});expect(p.manifest.blockers).toEqual([]);
 expect(p.manifest.nodes.find(n=>n.nodeId===comment.id)?.appId).toBe(b);
 const r=await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash});
 const target=r.destinations.find(x=>x.appId===b)!.memoryId;
 expect((await db.node.findUniqueOrThrow({where:{id:comment.id}})).memoryId).toBe(target);
 expect((await db.edge.findFirstOrThrow({where:{sourceId:comment.id}})).memoryId).toBe(target);
 expect((await db.commentMeta.findUniqueOrThrow({where:{nodeId:comment.id}})).targetNodeId).toBe(child);
});

it('keys destination ownership on userId rather than the legacy creator',async()=>{
 const creator=await db.user.create({data:{githubId:Math.floor(Math.random()*10000000),githubUsername:generateId()}});
 await db.memory.update({where:{id:source},data:{createdBy:creator.id}});
 const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 const r=await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash});
 for(const d of r.destinations)expect((await db.memory.findUniqueOrThrow({where:{id:d.memoryId}})).userId).toBe(owner);
 expect(await db.memory.count({where:{userId:creator.id,appMemberHolding:true}})).toBe(0);
});
it('records complete node/App capture mapping for snapshots CREATED by the move',async()=>{
 const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash});
 const receipt=await db.appMemberSplitRun.findUniqueOrThrow({where:{proofHash:p.manifest.proofHash}});
 const mapping=(receipt.manifest as any).historyCapture as any[];
 const history=await db.nodeRevision.findMany({where:{nodeId:child}});
 expect(history.length).toBeGreaterThan(0);
 for(const r of history)expect(mapping.find(x=>x.revisionId===r.id)).toEqual({revisionId:r.id,nodeId:child,appId:b,captureMemoryId:source});
});

it('blocks foreign asset references and hashes their changes without exposing payloads',async()=>{
 const asset=await db.asset.create({data:{memoryId:source,filename:'private.bin',mimeType:'application/octet-stream',sizeBytes:4,storageKey:'owned-test/'+generateId(),scanStatus:'CLEAN',uploadedBy:owner}});
 await db.node.update({where:{id:child},data:{data:{asset:{id:asset.id}}}});
 const foreignOwner=await db.user.create({data:{githubUsername:generateId(),handle:`u-${generateId()}`}});
 const foreign=await db.memory.create({data:{name:'foreign',urn:`foreign-${generateId()}.example:private`,class:'private',ownerUserId:foreignOwner.id,userId:foreignOwner.id,createdBy:foreignOwner.id}});
 const ref=await db.node.create({data:{memoryId:foreign.id,loc:'reference',name:'foreign',data:{assetId:asset.id,unrelated:'foreign-secret-one'},createdBy:foreignOwner.id}});
 const before=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(before.manifest.blockers).toContainEqual({code:'ASSET_EXTERNAL_REFERENCE_DISPOSITION_REQUIRED',ids:[ref.id]});
 expect(JSON.stringify(before)).not.toContain('foreign-secret-one');
 await db.node.update({where:{id:ref.id},data:{data:{assetId:asset.id,unrelated:'foreign-secret-two'}}});
 const after=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(after.manifest.proofHash).not.toBe(before.manifest.proofHash);
 await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:after.manifest.proofHash})).rejects.toThrow('SPLIT_BLOCKED');
 expect((await db.asset.findUniqueOrThrow({where:{id:asset.id}})).memoryId).toBe(source);
});

it('blocks snapshots captured outside the owning-user inventory',async()=>{
 const revision=await db.nodeRevision.create({data:{nodeId:child,memoryId:generateId(),loc:'former:private',name:'former',content:'foreign-history-sentinel',tags:[]}});
 const preview=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(preview.manifest.blockers).toContainEqual({code:'HISTORY_CAPTURE_DISPOSITION_REQUIRED',ids:[revision.id]});
 expect(JSON.stringify(preview)).not.toContain('foreign-history-sentinel');
 await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:preview.manifest.proofHash})).rejects.toThrow('SPLIT_BLOCKED');
 expect((await db.node.findUniqueOrThrow({where:{id:child}})).memoryId).toBe(source);
});

it('lists and resolves the Agent of a migrated legacy chat',async()=>{
 const sourceRow=await db.memory.findUniqueOrThrow({where:{id:source}});
 await db.node.update({where:{id:root},data:{loc:'chats:legacy'}});
 await db.node.update({where:{id:child},data:{loc:'chats:legacy:messages:one'}});
 const preview=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(preview.manifest.blockers).toEqual([]);
 await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:preview.manifest.proofHash});
 const row=await db.node.findUniqueOrThrow({where:{id:root}});
 const memory=await db.memory.findUniqueOrThrow({where:{id:row.memoryId}});
 const listed=await resolvers.Query.myChats({}, {agentRef:sourceRow.userMemoryOfAgentId!},{db,userId:owner,appId:b,roles:[],workerCredential:null});
 expect(listed.map(n=>n.id)).toContain(root);
 expect((await canonicalChatAgent(db,memory,row.data as Record<string,unknown>,root))!.id).toBe(sourceRow.userMemoryOfAgentId);
 expect(row.data).toMatchObject({appId:b,agentId:sourceRow.userMemoryOfAgentId});
});

it('refuses a proof destination without a licensed Agent installation',async()=>{
 await db.appAgent.deleteMany({where:{appId:b}});
 const preview=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(preview.manifest.blockers.map(b=>b.code)).toContain('APP_NOT_ELIGIBLE');
 await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:preview.manifest.proofHash})).rejects.toThrow('SPLIT_BLOCKED');
 expect((await db.node.findUniqueOrThrow({where:{id:root}})).memoryId).toBe(source);
});

it('clears the opaque census only with a verified foreign key and no asset reference',async()=>{
 const asset=await db.asset.create({data:{memoryId:source,filename:'private.bin',mimeType:'application/octet-stream',sizeBytes:4,storageKey:'owned-test/'+generateId(),scanStatus:'CLEAN',uploadedBy:owner}});
 await db.node.update({where:{id:child},data:{data:{asset:{id:asset.id}}}});
 const other=await db.user.create({data:{handle:`u-${generateId()}`}});
 const key=generateDataKey();
 const foreign=await db.memory.create({data:{name:'foreign',urn:`foreign-${generateId()}.example:encrypted`,class:'private',ownerUserId:other.id,userId:other.id,isEncrypted:true,keyVerifier:makeKeyVerifier(key),vectorIndexEnabled:false}});
 const encrypted=encryptNodeFieldsWithKey({data:{unrelated:'private census sentinel'}},key);
 const foreignNode=await db.node.create({data:{memoryId:foreign.id,loc:'private',name:'private',data:encrypted.data as never}});
 const missing=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(missing.manifest.blockers.map(b=>b.code)).toContain('ASSET_OPAQUE_REFERENCE_CENSUS_REQUIRED');
 const wrong=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs,keys:new Map([[foreign.id,generateDataKey()]])});
 expect(wrong.manifest.blockers.map(b=>b.code)).toContain('ASSET_OPAQUE_REFERENCE_CENSUS_REQUIRED');
 const input={ownerUserId:owner,proofs,keys:new Map([[foreign.id,key]])};
 const readable=await previewMemberSplitGroup(db,input);
 expect(readable.manifest.blockers).toEqual([]);
 expect(JSON.stringify(readable)).not.toContain('private census sentinel');
 const referenced=encryptNodeFieldsWithKey({data:{assetId:asset.id}},key);
 await db.node.update({where:{id:foreignNode.id},data:{data:referenced.data as never}});
 const conflicting=await previewMemberSplitGroup(db,input);
 expect(conflicting.manifest.blockers.map(b=>b.code)).toContain('ASSET_EXTERNAL_REFERENCE_DISPOSITION_REQUIRED');
 await expect(applyMemberSplitGroup(db,{...input,expectedProofHash:conflicting.manifest.proofHash})).rejects.toThrow('SPLIT_BLOCKED');
 await db.node.update({where:{id:foreignNode.id},data:{data:encrypted.data as never}});
 const restored=await previewMemberSplitGroup(db,input);
 await applyMemberSplitGroup(db,{...input,expectedProofHash:restored.manifest.proofHash});
 expect((await db.asset.findUniqueOrThrow({where:{id:asset.id}})).memoryId).not.toBe(source);
});

it('reports incoming cross-App links whose source is outside the migrating group',async()=>{
 const outsider=await db.user.create({data:{handle:`outside-${generateId()}`}});
 const original=await db.memory.findUniqueOrThrow({where:{id:source}});
 const org=original.organizationId!;
 const foreign=await db.memory.create({data:{urn:`outside-${generateId()}.example:holding`,name:'foreign',organizationId:org,appId:a,userId:outsider.id,userMemoryOfAgentId:original.userMemoryOfAgentId,class:'personal',appMemberHolding:true}});
 const node=await db.node.create({data:{memoryId:foreign.id,loc:'note',name:'note'}});
 const edge=await db.edge.create({data:{memoryId:foreign.id,loc:'incoming',sourceId:node.id,targetId:child}});
 const preview=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(preview.manifest.blockers).toEqual([]);
 expect(preview.manifest.removedEdges).toContainEqual({edgeId:edge.id,sourceNodeId:node.id,targetNodeId:child,sourceAppId:a,targetAppId:b});
 await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:preview.manifest.proofHash});
 expect(await db.edge.findUnique({where:{id:edge.id}})).toBeNull();
 expect(await db.node.findUnique({where:{id:node.id}})).not.toBeNull();
});

it('pins the persisted chat App conflict before any promotion',async()=>{
 await db.node.update({where:{id:root},data:{data:{scope:'private',appId:a}}});
 const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(p.manifest.blockers.map(b=>b.code)).toContain('CHAT_PERSISTED_APP_CONFLICT');
 await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash})).rejects.toThrow('SPLIT_BLOCKED');
 expect((await db.node.findUniqueOrThrow({where:{id:root}})).memoryId).toBe(source);
});

// #8859 D1: a chat whose persisted data.agentId differs from its source home's Agent is a blocker in the
// preview, as a differing persisted App is. Nothing is restamped silently; the operator resolves the conflict and previews again.
it.each([['another Agent id','agent-other'],['a value that is not an id',42]])('blocks the preview when a chat persists %s as data.agentId, and applies nothing',async(_label,persisted)=>{
 await db.node.update({where:{id:root},data:{data:{scope:'private',agentId:persisted} as never}});
 const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(p.manifest.blockers).toContainEqual(expect.objectContaining({code:'CHAT_PERSISTED_AGENT_CONFLICT',ids:[root]}));
 expect(p.manifest.blockers.map(b=>b.code)).not.toContain('CHAT_PERSISTED_APP_CONFLICT');
 await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash})).rejects.toThrow('SPLIT_BLOCKED');
 const kept=await db.node.findUniqueOrThrow({where:{id:root}});
 expect(kept.memoryId).toBe(source);
 expect(kept.data).toEqual({scope:'private',agentId:persisted});
 expect(await db.memory.count({where:{userId:owner,appMemberHolding:true}})).toBe(0);
 expect(await db.chatRootCounter.count({where:{chatRootNodeId:root}})).toBe(0);
});

it('blocks a persisted Agent conflict on a chat-typed root, and previews clean once the operator resolves it',async()=>{
 await db.node.update({where:{id:root},data:{nodeType:'chat',data:{agentId:'agent-other'}}});
 const blocked=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(blocked.manifest.blockers).toContainEqual(expect.objectContaining({code:'CHAT_PERSISTED_AGENT_CONFLICT',ids:[root]}));
 const agentId=(await db.memory.findUniqueOrThrow({where:{id:source}})).userMemoryOfAgentId!;
 expect(agentId).toBeTruthy();
 await db.node.update({where:{id:root},data:{data:{agentId}}});
 const again=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(again.manifest.blockers).toEqual([]);
 expect(again.manifest.proofHash).not.toBe(blocked.manifest.proofHash);
});

it('splits as today a chat whose persisted data.agentId is its source home\'s Agent,',async()=>{
 const agentId=(await db.memory.findUniqueOrThrow({where:{id:source}})).userMemoryOfAgentId!;
 expect(agentId).toBeTruthy();
 await db.node.update({where:{id:root},data:{data:{scope:'private',agentId}}});
 const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(p.manifest.blockers).toEqual([]);
 await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash});
 expect((await db.node.findUniqueOrThrow({where:{id:root}})).data).toMatchObject({appId:b,agentId});
 expect((await db.chatRootCounter.findUniqueOrThrow({where:{chatRootNodeId:root}})).agentId).toBe(agentId);
});

it.each([['no agentId',{scope:'private'}],['a null agentId',{scope:'private',agentId:null}]])('treats a chat with %s as a legacy chat: no blocker, and the apply stamps the source home\'s Agent',async(_label,persisted)=>{
 await db.node.update({where:{id:root},data:{data:persisted as never}});
 const agentId=(await db.memory.findUniqueOrThrow({where:{id:source}})).userMemoryOfAgentId!;
 expect(agentId).toBeTruthy();
 const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(p.manifest.blockers).toEqual([]);
 await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash});
 expect((await db.node.findUniqueOrThrow({where:{id:root}})).data).toMatchObject({appId:b,agentId});
});

it('blocks a persisted Agent conflict inside an encrypted source chat (the decrypted value is judged)',async()=>{
 const oldKey=generateDataKey(),newKey=generateDataKey();
 for(const n of await db.node.findMany({where:{memoryId:source}})){
  const data=n.id===root?{scope:'private',agentId:'agent-other'}:n.data;
  const enc=encryptNodeFieldsWithKey({content:n.content,abstract:n.abstract,data},oldKey);
  await db.node.update({where:{id:n.id},data:{content:enc.content,abstract:enc.abstract,data:enc.data as any}});
 }
 await db.memory.update({where:{id:source},data:{class:'private',isEncrypted:true,keyVerifier:makeKeyVerifier(oldKey),vectorIndexEnabled:false}});
 const keys=new Map([[source,oldKey],[`app:${a}`,oldKey],[`app:${b}`,newKey]]);
 const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs,keys});
 expect(p.manifest.blockers).toContainEqual(expect.objectContaining({code:'CHAT_PERSISTED_AGENT_CONFLICT',ids:[root]}));
 // No plaintext Agent id in what the operator reads.
 expect(JSON.stringify(p.manifest)).not.toContain('agent-other');
 await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,keys,expectedProofHash:p.manifest.proofHash})).rejects.toThrow('SPLIT_BLOCKED');
 expect((await db.node.findUniqueOrThrow({where:{id:root}})).memoryId).toBe(source);
});

it.each(['deletedAt','uninstalledAt'] as const)('refuses a destination with %s set',async(field)=>{
 await db.app.update({where:{id:b},data:{[field]:new Date()}});
 const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(p.manifest.blockers.map(b=>b.code)).toContain('APP_NOT_ELIGIBLE');
 await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash})).rejects.toThrow('SPLIT_BLOCKED');
 expect(await db.memory.count({where:{userId:owner,appMemberHolding:true}})).toBe(0);
});

it('verifies an existing encrypted destination key even for assets-only promotion',async()=>{
 await db.node.deleteMany({where:{memoryId:source,loc:'note'}});
 const origin=await db.memory.findUniqueOrThrow({where:{id:source}});
 const key=generateDataKey();
 const target=await db.memory.create({data:{name:'encrypted target',urn:`target-${generateId()}.example:holding`,organizationId:origin.organizationId,appId:a,userId:owner,userMemoryOfAgentId:origin.userMemoryOfAgentId,class:'private',appMemberHolding:true,isEncrypted:true,keyVerifier:makeKeyVerifier(key),vectorIndexEnabled:false}});
 const asset=await db.asset.create({data:{memoryId:source,filename:'unreferenced.bin',mimeType:'application/octet-stream',sizeBytes:4,storageKey:'owned-test/'+generateId(),scanStatus:'CLEAN',uploadedBy:owner}});
 const input={ownerUserId:owner,proofs,keys:new Map([[target.id,generateDataKey()]])};
 const p=await previewMemberSplitGroup(db,input);
 expect(p.manifest.blockers).toEqual([]);
 await expect(applyMemberSplitGroup(db,{...input,expectedProofHash:p.manifest.proofHash})).rejects.toThrow('SPLIT_DESTINATION_KEY_REQUIRED');
 expect((await db.asset.findUniqueOrThrow({where:{id:asset.id}})).memoryId).toBe(source);
});

it('removes R203 derived include tags so deleted links cannot regenerate',async()=>{
 const note=await db.node.findFirstOrThrow({where:{memoryId:source,loc:'note'}});
 await db.node.update({where:{id:child},data:{content:'Before {{> note }} after'}});
 const edge=await db.edge.create({data:{memoryId:source,loc:'includes:cross',name:'includes',sourceId:child,targetId:note.id,governedKind:'INCLUDE'}});
 const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(p.manifest.removedEdges.map(e=>e.edgeId)).toContain(edge.id);
 await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash});
 expect((await db.node.findUniqueOrThrow({where:{id:child}})).content).toBe('Before  after');
 expect((await db.nodeRevision.findMany({where:{nodeId:child}})).every(r=>!r.content?.includes('{{> note }}'))).toBe(true);
 expect(await db.edge.count({where:{sourceId:child,targetId:note.id}})).toBe(0);
});

it('never resurrects a deleted shared asset',async()=>{
 const asset=await db.asset.create({data:{memoryId:source,filename:'deleted.bin',mimeType:'application/octet-stream',sizeBytes:4,storageKey:'owned-test/'+generateId(),scanStatus:'CLEAN',uploadedBy:owner,deletedAt:new Date()}});
 for(const node of await db.node.findMany({where:{memoryId:source,nodeType:{not:'record'}}}))await db.node.update({where:{id:node.id},data:{data:{asset:{id:asset.id}}}});
 let copies=0;
 const objects={digest:async()=>({sha256:'a'.repeat(64),size:4}),copy:async()=>{copies++;},remove:async()=>{}};
 const input={ownerUserId:owner,proofs,objects};
 const preview=await previewMemberSplitGroup(db,input);
 expect(preview.manifest.blockers.map(b=>b.code)).toContain('DELETED_ASSET_DISPOSITION_REQUIRED');
 await expect(applyMemberSplitGroup(db,{...input,expectedProofHash:preview.manifest.proofHash})).rejects.toThrow('SPLIT_BLOCKED');
 expect(copies).toBe(0);
 expect(await db.asset.count({where:{deletedAt:null}})).toBe(0);
});

it('refuses shared-file source bytes whose length disagrees with the asset row',async()=>{
 const asset=await db.asset.create({data:{memoryId:source,filename:'size.bin',mimeType:'application/octet-stream',sizeBytes:4,storageKey:'owned-test/'+generateId(),scanStatus:'CLEAN',uploadedBy:owner}});
 for(const node of await db.node.findMany({where:{memoryId:source,nodeType:{not:'record'}}}))await db.node.update({where:{id:node.id},data:{data:{asset:{id:asset.id}}}});
 let copies=0;
 const objects={digest:async()=>({sha256:'a'.repeat(64),size:5}),copy:async()=>{copies++;},remove:async()=>{}};
 await expect(previewMemberSplitGroup(db,{ownerUserId:owner,proofs,objects})).rejects.toThrow('SPLIT_SOURCE_OBJECT_UNAVAILABLE');
 expect(copies).toBe(0);
 expect(await db.asset.count({where:{memoryId:{not:source}}})).toBe(0);
});

it('includes content-only file references in R203 copying and foreign-reference census',async()=>{
 const origin=await db.memory.findUniqueOrThrow({where:{id:source}});
 const asset=await db.asset.create({data:{memoryId:source,filename:'content.bin',mimeType:'application/octet-stream',sizeBytes:4,storageKey:'owned-test/'+generateId(),scanStatus:'CLEAN',uploadedBy:owner}});
 const urn=`hrn:asset:${origin.urn}:assets:${asset.id}`;
 const note=await db.node.findFirstOrThrow({where:{memoryId:source,loc:'note'}});
 await db.node.updateMany({where:{id:{in:[child,note.id]}},data:{content:`File ${urn}`}});
 const objects={digest:async()=>({sha256:'a'.repeat(64),size:4}),copy:async()=>{},remove:async()=>{}};
 const preview=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs,objects});
 expect(preview.manifest.assetCopies.map(c=>c.appId).sort()).toEqual([a,b].sort());
 const other=await db.user.create({data:{handle:`outside-${generateId()}`}});
 const foreign=await db.memory.create({data:{name:'foreign',urn:`foreign-${generateId()}.example:private`,class:'private',userId:other.id,ownerUserId:other.id}});
 const ref=await db.node.create({data:{memoryId:foreign.id,loc:'reference',name:'reference',content:`Foreign content sentinel ${urn}`}});
 const blocked=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs,objects});
 expect(blocked.manifest.blockers).toContainEqual({code:'ASSET_EXTERNAL_REFERENCE_DISPOSITION_REQUIRED',ids:[ref.id]});
 expect(JSON.stringify(blocked)).not.toContain('Foreign content sentinel');
});

// #7852: the server writes `ama:` now, while a reference stored before is `hrn:`; the census and the rewrite find both spellings.
it.each(['ama','hrn'])('finds a foreign file reference spelled %s: in the census',async(scheme)=>{
 const origin=await db.memory.findUniqueOrThrow({where:{id:source}});
 const asset=await db.asset.create({data:{memoryId:source,filename:`scheme-${scheme}.bin`,mimeType:'application/octet-stream',sizeBytes:4,storageKey:'owned-test/'+generateId(),scanStatus:'CLEAN',uploadedBy:owner}});
 const urn=`${scheme}:asset:${origin.urn}:assets:${asset.id}`;
 const note=await db.node.findFirstOrThrow({where:{memoryId:source,loc:'note'}});
 await db.node.updateMany({where:{id:{in:[child,note.id]}},data:{content:`File ${urn}`}});
 const objects={digest:async()=>({sha256:'a'.repeat(64),size:4}),copy:async()=>{},remove:async()=>{}};
 const other=await db.user.create({data:{handle:`outside-${generateId()}`}});
 const foreign=await db.memory.create({data:{name:'foreign',urn:`foreign-${generateId()}.example:private`,class:'private',userId:other.id,ownerUserId:other.id}});
 const ref=await db.node.create({data:{memoryId:foreign.id,loc:'reference',name:'reference',content:`Foreign ${urn}`}});
 const blocked=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs,objects});
 expect(blocked.manifest.blockers).toContainEqual({code:'ASSET_EXTERNAL_REFERENCE_DISPOSITION_REQUIRED',ids:[ref.id]});
});

it('refuses a destination App where the owner is no longer a participant even though the Agent stays licensed',async()=>{
 await db.appMember.deleteMany({where:{appId:b,userId:owner}});
 expect(await db.appAgent.count({where:{appId:b}})).toBe(1);
 const preview=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
 expect(preview.manifest.blockers).toContainEqual({code:'APP_NOT_ELIGIBLE',ids:[b]});
 await expect(applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:preview.manifest.proofHash})).rejects.toThrow('SPLIT_BLOCKED');
 expect((await db.node.findUniqueOrThrow({where:{id:root}})).memoryId).toBe(source);
});

it('counts a content-only file reference inside a verified encrypted foreign memory',async()=>{
 const origin=await db.memory.findUniqueOrThrow({where:{id:source}});
 const asset=await db.asset.create({data:{memoryId:source,filename:'private.bin',mimeType:'application/octet-stream',sizeBytes:4,storageKey:'owned-test/'+generateId(),scanStatus:'CLEAN',uploadedBy:owner}});
 await db.node.update({where:{id:child},data:{data:{asset:{id:asset.id}}}});
 const other=await db.user.create({data:{handle:`u-${generateId()}`}});
 const key=generateDataKey();
 const foreign=await db.memory.create({data:{name:'foreign',urn:`foreign-${generateId()}.example:encrypted`,class:'private',ownerUserId:other.id,userId:other.id,isEncrypted:true,keyVerifier:makeKeyVerifier(key),vectorIndexEnabled:false}});
 const urn=`hrn:asset:${origin.urn}:assets:${asset.id}`;
 const fields=encryptNodeFieldsWithKey({content:`Foreign content sentinel ${urn}`,abstract:null,data:{unrelated:'x'}},key);
 const row=await db.node.create({data:{memoryId:foreign.id,loc:'private',name:'private',content:fields.content,abstract:fields.abstract,data:fields.data as never}});
 const preview=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs,keys:new Map([[foreign.id,key]])});
 expect(preview.manifest.blockers).toContainEqual({code:'ASSET_EXTERNAL_REFERENCE_DISPOSITION_REQUIRED',ids:[row.id]});
 expect(JSON.stringify(preview)).not.toContain('Foreign content sentinel');
});

// amalit-server#8859 P1: the second half of M6. The asset's URN is only in the encrypted `abstract` of the foreign node.
it('counts an abstract-only file reference inside a verified encrypted foreign memory',async()=>{
 const origin=await db.memory.findUniqueOrThrow({where:{id:source}});
 const asset=await db.asset.create({data:{memoryId:source,filename:'private.bin',mimeType:'application/octet-stream',sizeBytes:4,storageKey:'owned-test/'+generateId(),scanStatus:'CLEAN',uploadedBy:owner}});
 await db.node.update({where:{id:child},data:{data:{asset:{id:asset.id}}}});
 const other=await db.user.create({data:{handle:`u-${generateId()}`}});
 const key=generateDataKey();
 const foreign=await db.memory.create({data:{name:'foreign',urn:`foreign-${generateId()}.example:encrypted`,class:'private',ownerUserId:other.id,userId:other.id,isEncrypted:true,keyVerifier:makeKeyVerifier(key),vectorIndexEnabled:false}});
 const urn=`hrn:asset:${origin.urn}:assets:${asset.id}`;
 const fields=encryptNodeFieldsWithKey({content:null,abstract:`Foreign abstract sentinel ${urn}`,data:{unrelated:'x'}},key);
 expect(fields.abstract).not.toContain('Foreign abstract sentinel');
 const row=await db.node.create({data:{memoryId:foreign.id,loc:'private',name:'private',content:fields.content,abstract:fields.abstract,data:fields.data as never}});
 const preview=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs,keys:new Map([[foreign.id,key]])});
 expect(preview.manifest.blockers).toContainEqual({code:'ASSET_EXTERNAL_REFERENCE_DISPOSITION_REQUIRED',ids:[row.id]});
 expect(JSON.stringify(preview)).not.toContain('Foreign abstract sentinel');
});

describe('#9356 a refused table lock names its holders',()=>{
 it('reports who holds the table when the apply is refused SPLIT_TABLES_BUSY, a second connection holding org_members',async()=>{
  const p=await previewMemberSplitGroup(db,{ownerUserId:owner,proofs});
  let release!:()=>void;const released=new Promise<void>(r=>{release=r;});let ready!:()=>void;const isReady=new Promise<void>(r=>{ready=r;});
  const holder=db.$transaction(async tx=>{await tx.$executeRawUnsafe('LOCK TABLE org_members IN ROW EXCLUSIVE MODE');ready();await released;},{timeout:30_000,maxWait:10_000});
  await isReady;
  let err:any;
  try{await applyMemberSplitGroup(db,{ownerUserId:owner,proofs,expectedProofHash:p.manifest.proofHash});}catch(e){err=e;}finally{release();await holder;}
  expect(err).toBeInstanceOf(Error);
  expect(err.message).toMatch(/^SPLIT_TABLES_BUSY\n/);
  expect(err.message).toContain('lock holders on ');
  expect(err.message).toContain('LOCK TABLE org_members');
  expect(err.cause).toBeDefined();
 },30_000);
});

// #9565: the split's "a source home always has an Agent" assumption (the source query selects userMemoryOfAgentId not null, and
// chk_memory_personal_agent_id requires it on an App-scoped personal or private memory) is asserted where the Agent is read, so it
// cannot go stale: a null Agent is a loud error naming the memory, never a conflict judged against null or a stamp of null.
describe('#9565 a source home with no Agent is refused loudly',()=>{
 it('returns the source home\'s Agent',()=>{
  expect(sourceAgentOf({id:'mem-1',userMemoryOfAgentId:'agent-1'})).toBe('agent-1');
 });
 it.each([null,undefined,''])('throws SPLIT_SOURCE_AGENT_MISSING, naming the memory, for %j',(missing)=>{
  expect(()=>sourceAgentOf({id:'mem-1',userMemoryOfAgentId:missing as never})).toThrow(/SPLIT_SOURCE_AGENT_MISSING.*mem-1/);
 });
});
