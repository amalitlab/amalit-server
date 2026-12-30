/** #1148 / ruling0235: current owner membership is a live licence condition, not a one-time install grant. */
import { beforeEach, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, chatNodeByLocOrThrow, createDbAgentImport, createDbAgentOrgGrant } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { isAgentInstalledAndLicensed, activeAppInstallLicenseIdsForAgent } from '../../../lib/appAgent.js';
import { installMemoryAudience, readableInstallMemoryIds, writableInstallMemoryIds } from '../../../lib/auth/installMemory.js';
import { serveChatPrompt } from './resolvers.mutation.chat.js';
import { resolveServedBootPrompt } from '../../../lib/bootPrompt/serve.js';
import { canReadMemory } from '../../../../core/mcp/access-control.js';
import { participantSystemMemoryFolds, getAppMemoryAccess } from '../../../lib/auth/appIdFold.js';
import { requirePersonalAppAgentInstall } from './resolvers.helpers.agentInstall.js';
import { sessionScopedMemoryIds } from '../../../lib/auth/sessionScopedMemoryIds.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';
import type { Request } from 'express';
import { sha256Hex } from '../../../lib/bootCompile/provenance.js';
import { APP_KEY_PREFIX, hashAppKey, mintUserApiKey, resolveCredentialContextWithStatus } from '../../../../auth/middleware/auth.js';
import { releaseMainAgent } from '../../../test/releaseMainAgent.js';
const mutation=resolvers.Mutation as any;
/** An explicit guard in place of a `!`: a null makes the test fail with a named reason instead of a later opaque error. */
function present<T>(value:T|null|undefined,what:string):T{ if(value===null||value===undefined) throw new Error(`expected ${what} to exist`); return value; }
let ownerId:string, outsiderId:string, orgId:string, agentId:string, appId:string, installMemoryId:string;
const context=(userId=ownerId):Context=>({ workerCredential: null, db,userId,roles:['READER']});
beforeEach(async()=>{
 await cleanDb(db);
 ownerId=(await db.user.create({data:{id:generateId(),handle:'personal-owner',roles:['READER']}})).id;
 outsiderId=(await db.user.create({data:{id:generateId(),handle:'outside-member',roles:['READER']}})).id;
 orgId=(await db.organization.create({data:{id:generateId(),name:'Publisher',urn:'publisher1148.test'}})).id;
 const otherOrg=await db.organization.create({data:{id:generateId(),name:'Other',urn:'other1148.test'}});
 await db.orgMember.create({data:{organizationId:orgId,userId:ownerId,role:'READER'}});
 await db.orgMember.create({data:{organizationId:otherOrg.id,userId:outsiderId,role:'READER'}});
 const memory=await db.memory.create({data:{class:'system',organizationId:orgId,name:'Agent system',urn:'publisher1148.test:system'}});
 agentId=(await db.agent.create({data:{id:generateId(),organizationId:orgId,name:'Assistant',urn:'publisher1148.test:assistant',visibility:'ORGANIZATION',systemMemoryId:memory.id}})).id;
 await db.agentSubscription.create({data:{userId:ownerId,agentId,activatedAt:new Date('2020-01-01')}});
 appId=(await db.app.create({data:{id:generateId(),ownerUserId:ownerId,name:'Personal',urn:'@personal-owner:personal'}})).id;
 await db.appAgent.create({data:{appId,agentId}});
 await db.appMember.createMany({data:[{appId,userId:ownerId,role:'owner'},{appId,userId:outsiderId,role:'member'}]});
 installMemoryId=(await db.memory.create({data:{class:'system',appId,ownerUserId:ownerId,isInstallMemory:true,installOfAgentId:agentId,name:'Install',urn:'@personal-owner:install'}})).id;
});
const installRow=()=>db.memory.findUniqueOrThrow({where:{id:installMemoryId}});
it('current member creates a personal App referencing the org-visible Agent',async()=>{
 await db.agentSubscription.deleteMany({where:{userId:ownerId,agentId}});
 const app=await mutation.createApp({}, {agentRef:agentId,name:'New personal'},context());
 expect(app).toMatchObject({ownerUserId:ownerId,organizationId:null});
 expect(await isAgentInstalledAndLicensed(db,app.id,agentId)).toBe(true);
 expect(await db.appAgent.findUnique({where:{appId_agentId:{appId:app.id,agentId}}})).not.toBeNull();
});
it('the same owner installs through the existing-App door',async()=>{
 await db.appAgent.delete({where:{appId_agentId:{appId,agentId}}});
 await db.agentSubscription.deleteMany({where:{userId:ownerId,agentId}});
 expect(await mutation.installAgentIntoApp({}, {appRef:appId,agentRef:agentId},context())).toMatchObject({appAgent:{agentId,appId}});
 expect(await isAgentInstalledAndLicensed(db,appId,agentId)).toBe(true);
});
it('owner membership revoke and rejoin changes live install readers without deleting anything',async()=>{
 expect(await isAgentInstalledAndLicensed(db,appId,agentId)).toBe(true);
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 expect(await isAgentInstalledAndLicensed(db,appId,agentId)).toBe(false);
 expect(await activeAppInstallLicenseIdsForAgent(db,agentId,[appId])).toEqual(new Set());
 expect((await installMemoryAudience(db,context(),await installRow())).read).toBe(false);
 expect(await readableInstallMemoryIds(db,context())).not.toContain(installMemoryId);
 expect(await db.appAgent.count({where:{appId,agentId}})).toBe(1);
 expect(await db.memory.count({where:{id:installMemoryId}})).toBe(1);
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:null}});
 expect(await isAgentInstalledAndLicensed(db,appId,agentId)).toBe(true);
});
it('an App participant outside the Agent org does not inherit the org text',async()=>{
 expect((await installMemoryAudience(db,context(outsiderId),await installRow())).read).toBe(false);
 expect(await readableInstallMemoryIds(db,context(outsiderId))).not.toContain(installMemoryId);
});
for(const state of ['revoked','expired','private'] as const) it(`retained install memory does not bypass ${state} licence`,async()=>{
 if(state==='private')await db.agent.update({where:{id:agentId},data:{visibility:'PERSONAL'}});
 else await db.agentSubscription.update({where:{userId_agentId:{userId:ownerId,agentId}},data:state==='revoked'?{revokedAt:new Date()}:{expiresAt:new Date('2020-01-01')}});
 expect(await isAgentInstalledAndLicensed(db,appId,agentId)).toBe(false);
 expect((await installMemoryAudience(db,context(),await installRow())).read).toBe(false);
});
for(const surface of ['bind','chat','run'] as const) it(`${surface} refuses a retained org install after owner membership ends`,async()=>{
 await serveAgentBootPrompt(db,agentId,'Synthetic served content.');
 expect((await resolveServedBootPrompt(db,{surface,appId,agent:{id:agentId,name:'Assistant'}})).content).toBeDefined();
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 await expect(resolveServedBootPrompt(db,{surface,appId,agent:{id:agentId,name:'Assistant'}})).rejects.toMatchObject({extensions:{code:'BOOT_PROMPT_INSTALL_LICENSE_INACTIVE'}});
});
it('PUBLIC personal creation remains available to a non-member',async()=>{
 await db.agent.update({where:{id:agentId},data:{visibility:'PUBLIC'}});
 expect(await mutation.createApp({}, {agentRef:agentId,name:'Public control'},context(outsiderId))).toMatchObject({ownerUserId:outsiderId,organizationId:null});
});
it('non-members and deleted Agents are concealed at install',async()=>{
 await expect(mutation.createApp({}, {agentRef:agentId,name:'No member'},context(outsiderId))).rejects.toMatchObject({code:'AGENT_NOT_FOUND'});
 await db.agent.update({where:{id:agentId},data:{deletedAt:new Date()}});
 await expect(mutation.createApp({}, {agentRef:agentId,name:'Gone'},context())).rejects.toMatchObject({code:'AGENT_NOT_FOUND'});
});
it('required and explicitly requested optional dependencies remain rejected before personal-App writes',async()=>{
 await db.agent.update({where:{id:agentId},data:{visibility:'PUBLIC'}});
 const dependency=await db.agent.create({data:{name:'Dependency',urn:'publisher1148.test:dependency',organizationId:orgId,visibility:'PUBLIC'}});
 await createDbAgentOrgGrant(db,orgId,dependency.id);
 await createDbAgentImport(db,agentId,dependency.id,{required:true,position:100});
 const count=await db.app.count();
 await expect(mutation.createApp({}, {agentRef:agentId,name:'Required'},context())).rejects.toMatchObject({extensions:{code:'BAD_USER_INPUT'}});
 await db.agentImport.update({where:{parentAgentId_importedAgentId:{parentAgentId:agentId,importedAgentId:dependency.id}},data:{required:false}});
 await expect(mutation.createApp({}, {agentRef:agentId,name:'Optional',installOptional:[dependency.id]},context())).rejects.toMatchObject({extensions:{code:'BAD_USER_INPUT'}});
 expect(await db.app.count()).toBe(count);
});

it('system-definition point and participant folds agree for current, foreign and revoked principals',async()=>{
 const agent=await db.agent.findUniqueOrThrow({where:{id:agentId},select:{systemMemoryId:true}});
 const id=present(agent.systemMemoryId,'the Agent system memory');
 expect(await canReadMemory(db,context(),id)).toBe(true);
 expect(await canReadMemory(db,context(outsiderId),id)).toBe(false);
 expect((await participantSystemMemoryFolds(db,context(outsiderId))).some(fold=>fold.map.has(id))).toBe(false);
 expect((await getAppMemoryAccess(db,appId,{callerUserId:outsiderId,memberAdmitted:true})).has(id)).toBe(false);
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 expect(await canReadMemory(db,context(),id)).toBe(false);
 expect((await participantSystemMemoryFolds(db,context())).some(fold=>fold.map.has(id))).toBe(false);
});
it('platform definition access without membership is not a personal-install licence',async()=>{
 await db.user.update({where:{id:outsiderId},data:{roles:['ADMIN']}});
 await expect(mutation.createApp({}, {agentRef:agentId,name:'No membership bypass'},{...context(outsiderId),roles:['ADMIN']} )).rejects.toMatchObject({extensions:{code:'ORGANIZATION_MISMATCH'}});
});
it('the owner own-Agent control needs no subscription',async()=>{
 const own=await mutation.createAgent({}, {name:'Own personal'},context());
 const created=await mutation.createApp({}, {agentRef:own.id,name:'Own App'},context());
 expect(created).toMatchObject({organizationId:null,ownerUserId:ownerId});
 expect(await isAgentInstalledAndLicensed(db,created.id,own.id)).toBe(true);
 expect(await db.agentSubscription.count({where:{agentId:own.id,userId:ownerId}})).toBe(0);
});

it('session App-key system-memory provenance still requires the individual current membership',async()=>{
 const id=present((await db.agent.findUniqueOrThrow({where:{id:agentId},select:{systemMemoryId:true}})).systemMemoryId,'the Agent system memory');
 const own=await db.session.create({data:{id:generateId(),appId,agentId,userId:ownerId}});
 const other=await db.session.create({data:{id:generateId(),appId,agentId,userId:outsiderId}});
 expect(await sessionScopedMemoryIds(db, appId, own.id, {})).toContain(id);
 expect(await sessionScopedMemoryIds(db, appId, other.id, {})).not.toContain(id);
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 expect(await sessionScopedMemoryIds(db, appId, own.id, {})).not.toContain(id);
});
it('the real chat entry refuses an owner whose retained personal install lost membership with the common licence code',async()=>{
 await serveAgentBootPrompt(db,agentId,'Synthetic served content.');
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 const before=await db.node.count();
 await expect(mutation.startChat({}, {agentRef: agentId,scope:'private',appRef:appId},context())).rejects.toMatchObject({extensions:{code:'BOOT_PROMPT_INSTALL_LICENSE_INACTIVE'}});
 expect(await db.node.count()).toBe(before);
});
it('a foreign outsider without an App participation still gets the concealed chat refusal',async()=>{
 await db.appMember.deleteMany({where:{appId,userId:outsiderId}});
 await expect(mutation.startChat({}, {agentRef: agentId,scope:'private',appRef:appId},context(outsiderId))).rejects.toMatchObject({code:'AGENT_NOT_FOUND'});
});
it('a scoped chat cannot use an owned install in another App as a refusal oracle',async()=>{
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 const other=await db.app.create({data:{id:generateId(),ownerUserId:ownerId,name:'Empty',urn:'@personal-owner:empty'}});
 await expect(mutation.startChat({}, {agentRef: agentId,scope:'private'},{...context(),appId:other.id})).rejects.toMatchObject({code:'AGENT_NOT_FOUND'});
});
it('a recorded worker briefing stops returning org text when the owner membership ends without ending the session',async()=>{
 await db.agent.update({where:{id:agentId},data:{personaRole:'engineer'}});
 await serveAgentBootPrompt(db,agentId,'PRIVATE ORGANIZATION BRIEFING');
 const made=await mutation.castWorker({}, {appRef:appId,agentRef:agentId,name:'Member'},context());
 const worker=await db.worker.findUniqueOrThrow({where:{id:made.id}});
 const open=await mutation.startSession({}, {input:{id:generateId(),tool:'vitest',appRef:appId,workerRef:worker.id,force:true}},context());
 const bound={...context(),sessionId:open.id};
 const {composeWorkerPrompt}=await import('./resolvers.worker.js');
 expect((await composeWorkerPrompt(bound,worker)).text).toContain('PRIVATE ORGANIZATION BRIEFING');
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 const refused=await composeWorkerPrompt(bound,worker);
 expect(refused.text).toBeNull();
 expect(refused.refusal).toBe('FORBIDDEN');
 expect((await db.session.findUniqueOrThrow({where:{id:open.id}})).endedAt).toBeNull();
});

async function seedChatConversation() {
 const memoryId=present((await db.agent.findUniqueOrThrow({where:{id:agentId}})).systemMemoryId,'the Agent system memory');
 const nodes=[
  {loc:'conversations',name:'conversations'},
  {loc:'conversations:research',name:'research',data:{stageOrder:['scope'],isSetup:false}},
  {loc:'conversations:research:scope',name:'scope',data:{promptRef:'prompts:research:scope'}},
  {loc:'prompts',name:'prompts'},
  {loc:'prompts:research',name:'research'},
  {loc:'prompts:research:scope',name:'scope',content:'Scope the research.'},
 ];
 for(const n of nodes) await db.node.create({data:{...n,id:generateId(),memoryId,nodeType:'system'}});
 await serveAgentBootPrompt(db,agentId,'PRIVATE ORG CHAT SENTINEL');
}
it('startChat never returns organization boot text to a non-member App participant',async()=>{
 await seedChatConversation();
 expect((await mutation.startChat({}, {agentRef: agentId,scope:'private'},{...context(),appId})).systemMessage).toContain('PRIVATE ORG CHAT SENTINEL');
 await expect(mutation.startChat({}, {agentRef: agentId,scope:'private'},{...context(outsiderId),appId}))
  .rejects.toMatchObject({code:'AGENT_NOT_FOUND'});
});
it('a later chat turn cannot re-serve org text after the individual participant loses membership',async()=>{
 await seedChatConversation();
 await db.orgMember.create({data:{organizationId:orgId,userId:outsiderId,role:'READER'}});
 const caller={...context(outsiderId),appId};
 const started=await mutation.startChat({}, {agentRef: agentId,scope:'private'},caller);
 expect(started.systemMessage).toContain('PRIVATE ORG CHAT SENTINEL');
 // Keep the licensed personal App and its tenant owner (ownerUserId); userId remains
 // outsiderId, the personal memory's strict owner, whose write right survives org removal.
 // This is createMemoryInApp's personal-App shape; App-less homes require managers (#4112).
 const chat=await chatNodeByLocOrThrow(db,started.chatId);
 await db.memory.update({where:{id:chat.memoryId},data:{organizationId:null,ownerUserId:ownerId}});
 // Pin the shape against the OTHER rows, not against the literals just written: the chat home must be the App's own
 // personal home (tenant = the App's owner, App = this App, strict owner = the participant), and the participant must be a
 // CURRENT member of the Agent's organisation at this point (ruling 0235: reach needs current membership while the licence holds).
 const home=await db.memory.findUniqueOrThrow({where:{id:chat.memoryId}});
 const app=await db.app.findUniqueOrThrow({where:{id:appId}});
 expect(home.class).toBe('personal');
 expect(home.organizationId).toBeNull();
 expect(home.appId).toBe(app.id);
 expect(home.ownerUserId).toBe(app.ownerUserId);
 expect(home.userId).toBe(outsiderId);
 expect(home.ownerUserId).not.toBe(home.userId);
 expect(await db.orgMember.findFirst({where:{organizationId:orgId,userId:outsiderId,deletedAt:null}})).not.toBeNull();
 expect((await mutation.sendChatMessage({}, {chatId:started.chatId,userMessage:'Member control'},caller)).systemMessage).toContain('PRIVATE ORG CHAT SENTINEL');
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:outsiderId}},data:{deletedAt:new Date()}});
 await expect(mutation.sendChatMessage({}, {chatId:started.chatId,userMessage:'Continue'},caller))
  .rejects.toMatchObject({code:'AGENT_NOT_FOUND'});
});
it('a missing personal owner cannot match a null Agent owner in the shared install predicate',async()=>{
 const agent=await db.agent.findUniqueOrThrow({where:{id:agentId}});
 await expect(requirePersonalAppAgentInstall(context(),agent,agentId,null))
  .rejects.toMatchObject({extensions:{code:'ORGANIZATION_MISMATCH'}});
});
it('the database excludes the dual-owned Agent assumed by the own-org licence finding',async()=>{
 await expect(db.agent.update({where:{id:agentId},data:{ownerUserId:ownerId}})).rejects.toThrow(/chk_agent_owner_xor/);
});
it('retained-install chat refusal does not disclose an unreadable Agent current name',async()=>{
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 await db.agent.update({where:{id:agentId},data:{name:'UNREADABLE CURRENT NAME'}});
 try {
  await mutation.startChat({}, {agentRef: agentId,scope:'private',appRef:appId},context());
  throw new Error('expected refusal');
 } catch(error) {
  expect(error).toMatchObject({extensions:{code:'BOOT_PROMPT_INSTALL_LICENSE_INACTIVE'}});
  expect(JSON.stringify(error)).not.toContain('UNREADABLE CURRENT NAME');
 }
});
it('install-memory write point and list agree for a non-member manager and after membership is granted',async()=>{
 await db.appMember.update({where:{appId_userId:{appId,userId:outsiderId}},data:{role:'owner'}});
 expect((await installMemoryAudience(db,context(outsiderId),await installRow())).write).toBe(false);
 expect(await writableInstallMemoryIds(db,context(outsiderId))).not.toContain(installMemoryId);
 await db.orgMember.create({data:{organizationId:orgId,userId:outsiderId,role:'READER'}});
 expect((await installMemoryAudience(db,context(outsiderId),await installRow())).write).toBe(true);
 expect(await writableInstallMemoryIds(db,context(outsiderId))).toContain(installMemoryId);
});

for(const state of ['deleted','personal'] as const) it(`retained chat ${state} visibility never discloses the current Agent name`,async()=>{
 if(state==='personal') await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 await db.agent.update({where:{id:agentId},data:{name:'UNREADABLE RENAMED AGENT',...(state==='deleted'?{deletedAt:new Date()}:{visibility:'PERSONAL'})}});
 try {
  await mutation.startChat({}, {agentRef: agentId,scope:'private',appRef:appId},context());
  throw new Error('expected refusal');
 } catch(error) {
  if(state==='deleted') expect(error).toMatchObject({code:'AGENT_NOT_FOUND'});
  else expect(error).toMatchObject({extensions:{code:'BOOT_PROMPT_INSTALL_LICENSE_INACTIVE'}});
  expect(JSON.stringify(error)).not.toContain('UNREADABLE RENAMED AGENT');
 }
});

for (const state of ['ex-member', 'personal'] as const) {
 for (const door of ['cast', 'preview'] as const) it(`${door} refuses a retained org install after ${state} licence loss`, async () => {
  await db.agent.update({where:{id:agentId},data:{personaRole:'researcher'}});
  if(state==='ex-member') await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
  else await db.agent.update({where:{id:agentId},data:{visibility:'PERSONAL'}});
  const args={appRef:appId,agentRef:agentId,name:'RefusedCast'};
  const call=door==='cast' ? mutation.castWorker({},args,context()) : (resolvers.Query as any).castWorkerPreview({},args,context());
  await expect(call).rejects.toMatchObject({extensions:{code:'BOOT_PROMPT_INSTALL_LICENSE_INACTIVE'}});
  expect(await db.worker.count({where:{appId}})).toBe(0);
 });
}
it('reusing a retired Agent name preserves the retained org-text install memory audience', async () => {
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{role:'ADMIN'}});
 await releaseMainAgent(db, appId, agentId); // #9011: the subject is the uninstall, not the main Agent
 await mutation.uninstallAgentFromApp({}, {appRef:appId,agentRef:agentId},context());
 expect(await mutation.deleteAgent({}, {ref:agentId},context())).toBe(true);
 // #5203 S3: the refusal answers a SUPPLIED slug; a derived one iterates past the retained identity and leaves it alone.
 await expect(mutation.createAgent({}, {orgRef: orgId,name:'Assistant',slug:'assistant',visibility:'ORGANIZATION'},context())).rejects.toMatchObject({extensions:{code:'AGENT_URN_TAKEN'}});
 expect((await installRow()).installOfAgentId).toBe(agentId);
 expect((await mutation.createAgent({}, {orgRef: orgId,name:'Assistant',visibility:'ORGANIZATION'},context())).urn).toBe('publisher1148.test:assistant-2');
 expect((await installRow()).installOfAgentId).toBe(agentId);
 expect((await installMemoryAudience(db,context(outsiderId),await installRow())).read).toBe(false);
 expect(await readableInstallMemoryIds(db,context(outsiderId))).not.toContain(installMemoryId);
});

it('the App-scoped chat serve refuses when the individual stays a member but the owner licence ends',async()=>{
 await seedChatConversation();
 await db.orgMember.create({data:{organizationId:orgId,userId:outsiderId,role:'READER'}});
 const agent=await db.agent.findUniqueOrThrow({where:{id:agentId}});
 const caller={...context(outsiderId),appId};
 expect((await serveChatPrompt(db,agent,appId,null,caller)).text).toContain('PRIVATE ORG CHAT SENTINEL');
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 expect(await db.orgMember.findFirst({where:{organizationId:orgId,userId:outsiderId,deletedAt:null}})).not.toBeNull();
 await expect(serveChatPrompt(db,agent,appId,null,caller)).rejects.toMatchObject({code:'AGENT_NOT_FOUND'});
});

it('a refused bind conceals the current name of an unreadable retained Agent',async()=>{
 await db.agent.update({where:{id:agentId},data:{personaRole:'engineer'}});
 await serveAgentBootPrompt(db,agentId,'PRIVATE ORGANIZATION BRIEFING');
 const worker=await mutation.castWorker({}, {appRef:appId,agentRef:agentId,name:'Retained'},context());
 await db.agent.update({where:{id:agentId},data:{name:'UNREADABLE CURRENT AGENT NAME',visibility:'PERSONAL'}});
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 await expect(mutation.startSession({}, {input:{id:generateId(),tool:'vitest',appRef:appId,workerRef:worker.id,force:true}},context()))
  .rejects.toMatchObject({extensions:{code:'BOOT_PROMPT_INSTALL_LICENSE_INACTIVE',surface:'bind',agentName:''}});
 expect(await db.session.count({where:{workerId:worker.id}})).toBe(0);
 expect(await db.servedPrompt.count({where:{workerId:worker.id}})).toBe(0);
});
// #3653 / cor:agt:040:10 (ruling 0235): serving checks the owner's licence, so while it holds a userless caller passes the
// gate and stops at the target memory with no text. Once it lapses it is refused as before. A run with this shape is
// synthetic: mintAppRun refuses a personal App.
for(const clientId of ['app-key','run:synthetic1148']) it(`userless ${clientId} gains no personal org chat text`,async()=>{
 await seedChatConversation();
 await expect(mutation.startChat({}, {agentRef: agentId,scope:'private'},{db,appId,clientId,roles:[]}))
  .rejects.toThrow('A user-owned App has no anonymous chats');
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 await expect(mutation.startChat({}, {agentRef: agentId,scope:'private'},{db,appId,clientId,roles:[]}))
  .rejects.toMatchObject({code:'AGENT_NOT_FOUND'});
});
it('fresh chat serving preserves PUBLIC and own-Agent controls outside the personal-org rule',async()=>{
 await serveAgentBootPrompt(db,agentId,'PUBLIC CONTROL');
 await db.agent.update({where:{id:agentId},data:{visibility:'PUBLIC'}});
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 const publicAgent=await db.agent.findUniqueOrThrow({where:{id:agentId}});
 expect((await serveChatPrompt(db,publicAgent,appId,null,context(outsiderId))).text).toContain('PUBLIC CONTROL');
 const own=await mutation.createAgent({}, {name:'Own control'},context());
 await serveAgentBootPrompt(db,own.id,'OWN CONTROL');
 expect((await serveChatPrompt(db,own,null,null,context())).text).toContain('OWN CONTROL');
});

// ---- #8318: pins for the survivors of the retained-install refusal guards. Each case below runs against its mutant (guard
// removed or weakened) and is red there; the table is on the pull request. Cases the file already pins are cited, not copied.

// Item 1. :276-284 ends the OWNER licence with the individual still a member, so a licence-only guard passes it. This one keeps
// the licence and takes the individual's membership away: a platform admin passes the Agent gate and is outside the organisation.
it('the App-scoped chat serve refuses a platform admin outside the Agent organisation while the owner licence holds',async()=>{
 await seedChatConversation();
 const adminId=(await db.user.create({data:{id:generateId(),handle:'platform-admin',roles:['ADMIN']}})).id;
 const agent=await db.agent.findUniqueOrThrow({where:{id:agentId}});
 const admin:Context={db,userId:adminId,roles:['ADMIN'],workerCredential:null};
 expect(await isAgentInstalledAndLicensed(db,appId,agentId)).toBe(true);
 expect(await db.orgMember.findFirst({where:{organizationId:orgId,userId:adminId}})).toBeNull();
 // The admin reaches the Agent itself (no App named), so the refusal below is the App guard's and not the Agent gate's.
 expect((await serveChatPrompt(db,agent,null,null,admin)).text).toContain('PRIVATE ORG CHAT SENTINEL');
 await expect(serveChatPrompt(db,agent,appId,null,admin)).rejects.toMatchObject({code:'AGENT_NOT_FOUND'});
 await db.orgMember.create({data:{organizationId:orgId,userId:adminId,role:'READER'}});
 expect((await serveChatPrompt(db,agent,appId,null,admin)).text).toContain('PRIVATE ORG CHAT SENTINEL');
});

// Item 2. :132 pins the owner's own refusal (the licence code). The same owner reached as an impersonated caller or as a run is
// answered like any stranger: the licence code would tell that caller the install exists.
for(const [who,extra] of [['an impersonated owner',{impersonation:{orgId:'impersonated-org'}}],['a run principal acting for the owner',{clientId:'run:retained8318'}]] as const) it(`startChat answers ${who} of a retained install with the concealed refusal`,async()=>{
 await seedChatConversation();
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 const before=await db.node.count();
 // The App is named by the credential (`appId`), not by `appRef`: an impersonated caller's own personal App is not among the
 // Apps `participantAppWhere` lists, so `appRef` would end at that earlier fence and the marker would never be tested.
 await expect(mutation.startChat({},{agentRef:agentId,scope:'private' as const},{...context(),...extra,appId} as Context)).rejects.toMatchObject({code:'AGENT_NOT_FOUND'});
 expect(await db.node.count()).toBe(before);
 // Control: the same credential without either marker gets the licence code, so the answers above are the markers' and not the fixture's.
 await expect(mutation.startChat({},{agentRef:agentId,scope:'private' as const},{...context(),appId})).rejects.toMatchObject({extensions:{code:'BOOT_PROMPT_INSTALL_LICENSE_INACTIVE'}});
});

// Item 3. :219/:287 conceal the name on chat and bind; :259 pins only the CODE of a cast or preview refusal.
for(const door of ['cast','preview'] as const) it(`a ${door} refusal of a retained install names no Agent`,async()=>{
 await db.agent.update({where:{id:agentId},data:{personaRole:'researcher',name:'UNREADABLE CAST NAME',visibility:'PERSONAL'}});
 const args={appRef:appId,agentRef:agentId,name:'RefusedCast'};
 const error=await (door==='cast'?mutation.castWorker({},args,context()):(resolvers.Query as any).castWorkerPreview({},args,context())).then(()=>null,(e:any)=>e);
 expect(error).toMatchObject({extensions:{code:'BOOT_PROMPT_INSTALL_LICENSE_INACTIVE',surface:'bind',agentName:''}});
 expect(JSON.stringify(error)).not.toContain('UNREADABLE CAST NAME');
 expect(await db.worker.count({where:{appId}})).toBe(0);
});
// An Agent the boot prompt includes from is refused as the compile refuses it (BOOT_PROMPT_GRANT_REQUIRED), never with the
// install code and never naming either Agent.
async function includeFromLibrary(name:string){
 const memory=await db.memory.create({data:{class:'system',organizationId:orgId,name:`${name} system`,urn:`publisher1148.test:${name.toLowerCase()}-system`}});
 const library=await db.agent.create({data:{id:generateId(),organizationId:orgId,name,urn:`publisher1148.test:${name.toLowerCase()}`,visibility:'ORGANIZATION',systemMemoryId:memory.id}});
 const main=await db.agent.findUniqueOrThrow({where:{id:agentId}});
 const mainMemory=present(main.systemMemoryId,'the Agent system memory');
 const text=await db.node.create({data:{id:generateId(),memoryId:memory.id,loc:`policies:p:${generateId()}`,name:'p',content:'library text'}});
 const source=await db.node.create({data:{id:generateId(),memoryId:mainMemory,loc:`boot:source:${generateId()}`,name:'src',content:'src',role:'boot-prompt'}});
 const compiled=await db.node.create({data:{id:generateId(),memoryId:mainMemory,loc:`boot:compiled:${generateId()}`,name:'c',content:'compiled',role:'prompt.boot.compiled',nodeType:'system'}});
 const occ=(order:number,nodeId:string,kind:string,parent:number|null,depth:number)=>({order,depth,parent,kind,nodeId,revNo:1,hash:sha256Hex(nodeId),selection:{rev:null,approved:false,signed:false}});
 const occurrences=[occ(0,source.id,'source',null,0),occ(1,text.id,'include',0,1)];
 await db.compiledPromptRevision.create({data:{compiledNodeId:compiled.id,compiledRevNo:1,contentHash:sha256Hex('compiled'),targetKind:'AGENT',targetAgentId:agentId,provenance:{version:1,occurrences},occurrenceCount:occurrences.length}});
 await db.agent.update({where:{id:agentId},data:{personaRole:'researcher',bootPromptNodeId:compiled.id,bootPromptUrn:`${main.urn}:boot:compiled`}});
 return library;
}
it('a cast refuses an included Agent the owner holds no licence for with the grant code, naming neither Agent',async()=>{
 const library=await includeFromLibrary('IncludedLibrary8318');
 await db.agent.update({where:{id:library.id},data:{name:'UNREADABLE INCLUDED NAME'}});
 const args={appRef:appId,agentRef:agentId,name:'IncludeCast'};
 const error=await mutation.castWorker({},args,context()).then(()=>null,(e:any)=>e);
 expect(error).toMatchObject({extensions:{code:'BOOT_PROMPT_GRANT_REQUIRED'}});
 expect(JSON.stringify(error)).not.toContain('UNREADABLE INCLUDED NAME');
 expect(JSON.stringify(error)).not.toContain('INSTALL_LICENSE');
 expect(await db.worker.count({where:{appId}})).toBe(0);
 // Control: once the owner holds the included Agent's licence the same cast goes through, so the refusal was the licence's.
 await db.agentSubscription.create({data:{userId:ownerId,agentId:library.id,activatedAt:new Date('2020-01-01')}});
 expect(await mutation.castWorker({},args,context())).toMatchObject({name:'IncludeCast'});
 expect(await db.worker.count({where:{appId}})).toBe(1);
});

// Item 4. The credentials below are the ones the middleware builds from a real key, not a hand-made context (:301-307).
async function through(raw:string):Promise<Context>{
 const {auth}=await resolveCredentialContextWithStatus({headers:{authorization:`Bearer ${raw}`}} as Request,db);
 return {...auth,db} as Context;
}
async function personalAppKey():Promise<string>{
 const raw=`${APP_KEY_PREFIX}${generateId()}${generateId()}`;
 await db.appKey.create({data:{id:generateId(),appId,keyHash:hashAppKey(raw),keyPreview:raw.slice(-4)}});
 return raw;
}
const NO_ANONYMOUS_CHAT='A user-owned App has no anonymous chats';
it('a personal App key is refused as an unknown Agent once the owner licence ends, and only then',async()=>{
 await seedChatConversation();
 const key=await through(await personalAppKey());
 expect(key.appId).toBe(appId);
 expect(key.userId).toBeUndefined();
 expect(key.appKeyId).toBeDefined();
 const args={agentRef:agentId,scope:'private' as const};
 // Licence holds: the key is admitted past the Agent gate and stops at the personal App's own rule, a different answer from the refusal.
 await expect(mutation.startChat({},args,key)).rejects.toThrow(NO_ANONYMOUS_CHAT);
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 const before=await db.node.count();
 await expect(mutation.startChat({},args,key)).rejects.toMatchObject({code:'AGENT_NOT_FOUND'});
 expect(await db.node.count()).toBe(before);
});
it('a personal App key still reaches a PUBLIC Agent after the owner leaves the organisation',async()=>{
 await seedChatConversation();
 await db.agent.update({where:{id:agentId},data:{visibility:'PUBLIC'}});
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 const key=await through(await personalAppKey());
 await expect(mutation.startChat({},{agentRef:agentId,scope:'private'},key)).rejects.toThrow(NO_ANONYMOUS_CHAT);
});
it('the owner, signed in with a user key, completes a chat on the retained install while the licence holds',async()=>{
 await seedChatConversation();
 const raw=(await mintUserApiKey(db,{userId:ownerId,label:null,createdBy:ownerId,issuedVia:'test'})).rawKey;
 const owner=await through(raw);
 expect(owner).toMatchObject({userId:ownerId});
 const started=await mutation.startChat({},{agentRef:agentId,scope:'private',appRef:appId},owner);
 expect(started.systemMessage).toContain('PRIVATE ORG CHAT SENTINEL');
 expect((await mutation.sendChatMessage({},{chatId:started.chatId,userMessage:'Completed turn'},owner)).systemMessage).toContain('PRIVATE ORG CHAT SENTINEL');
 const chat=await chatNodeByLocOrThrow(db,started.chatId);
 expect(await db.memory.count({where:{id:chat.memoryId,appId}})).toBe(1);
 // The same door after the licence ends is the refusal of :132, on the same credential, so the two answers differ by the licence alone.
 await db.orgMember.update({where:{organizationId_userId:{organizationId:orgId,userId:ownerId}},data:{deletedAt:new Date()}});
 await expect(mutation.startChat({},{agentRef:agentId,scope:'private',appRef:appId},owner)).rejects.toMatchObject({extensions:{code:'BOOT_PROMPT_INSTALL_LICENSE_INACTIVE'}});
});

// #8319 (N2, from #3631/#3626): a later turn of a SHARED chat of an ORGANIZATION App, after the participant loses App membership
// (the Agent's organisation membership stays). Today's outcome is the typed FORBIDDEN from the chat's host write check
// (`requireChatHostWrite`), before anything is written: no user message, no node, and no organization text in the error.
// Pin only; whether this should be the concealed AGENT_NOT_FOUND is the refusal policy of #8321, not decided here.
it('a later shared chat turn after App membership loss is refused FORBIDDEN, persists nothing and returns no org text (#8319)',async()=>{
 await seedChatConversation();
 const orgApp=await db.app.create({data:{id:generateId(),organizationId:orgId,name:'Org App',urn:'publisher1148.test:orgapp'}});
 await db.appAgent.create({data:{appId:orgApp.id,agentId}});
 await db.orgMember.create({data:{organizationId:orgId,userId:outsiderId,role:'READER'}});
 await db.appMember.create({data:{appId:orgApp.id,userId:outsiderId,role:'member'}});
 const caller={...context(outsiderId),appId:orgApp.id};
 const started=await mutation.startChat({}, {agentRef: agentId,scope:'shared'},caller);
 expect(started.systemMessage).toContain('PRIVATE ORG CHAT SENTINEL');
 // A chat message is a node of the chat's memory at `<chatId>:messages:<n>` (sendChatMessage's msgLoc), so the message count is the
 // real store; the control turn must grow it, or a refused turn that persisted nothing would prove nothing.
 const chatMemoryId=(await chatNodeByLocOrThrow(db,started.chatId)).memoryId;
 const messages=()=>db.node.count({where:{memoryId:chatMemoryId,loc:{startsWith:`${started.chatId}:messages:`}}});
 const beforeControl=await messages();
 expect((await mutation.sendChatMessage({}, {chatId:started.chatId,userMessage:'Member control'},caller)).systemMessage).toContain('PRIVATE ORG CHAT SENTINEL');
 expect(await messages()).toBeGreaterThan(beforeControl);
 await db.appMember.deleteMany({where:{appId:orgApp.id,userId:outsiderId}});
 expect(await db.orgMember.findFirst({where:{organizationId:orgId,userId:outsiderId,deletedAt:null}})).not.toBeNull();
 const nodes=await db.node.count();
 const kept=await messages();
 const refused=await mutation.sendChatMessage({}, {chatId:started.chatId,userMessage:'Continue'},caller).then(()=>null,(error:unknown)=>error);
 expect(refused).toMatchObject({extensions:{code:'FORBIDDEN'}});
 // Three views of the error: its enumerable tree (extensions included), its own (non-enumerable) fields, and its message. A replacer
 // array alone would filter every nested key, extensions' content among them, so it is never the only check.
 for(const seen of [JSON.stringify(refused),JSON.stringify(refused,Object.getOwnPropertyNames(refused)),String((refused as Error).message)]) expect(seen).not.toContain('PRIVATE ORG CHAT SENTINEL');
 expect(await messages()).toBe(kept);
 expect(await db.node.count()).toBe(nodes);
 expect(await db.node.count({where:{content:'Continue'}})).toBe(0);
});
