import { describe, expect, it } from 'vitest';
import { buildMemberSplitManifest, splitProofHash, splitRowSetHash } from './appMemberSplitManifest.js';

const source = () => ({
  memory: { id: 'source', userId: 'owner', createdBy: 'creator', appId: 'untrusted-current', class: 'personal', isEncrypted: false },
  nodes: [
    { id: 'agent', loc: 'custom:agent', nodeType: 'record', data: { scope: 'private' }, revisionContentHash: 'a', updatedAt: '1' },
    { id: 'message', loc: 'custom:agent:message', nodeType: 'info', data: null, revisionContentHash: 'b', updatedAt: '1' },
    { id: 'channel', loc: 'outside:channel', nodeType: 'chat', data: null, revisionContentHash: 'c', updatedAt: '1' },
    { id: 'ordinary', loc: 'notes', nodeType: 'info', data: null, revisionContentHash: 'd', updatedAt: '1' },
  ], edges: [] as Array<{id:string;sourceId:string;targetId:string}>, revisions: [{id:'rev',nodeId:'message'}],
  assets: [{id:'asset',referenceNodeIds:['message']}],
});
const proof = () => ({ creatingApp: {appId:'A',evidenceRef:'human-approved-origin'}, chats:[
  {rootNodeId:'agent',appId:'B',evidenceRef:'session-record'},
  {rootNodeId:'channel',appId:'A',evidenceRef:'channel-disposition'},
] });

describe('option A exact member split manifest', () => {
  it('recognizes both chat root kinds at arbitrary locs and maps every artifact', () => {
    const m=buildMemberSplitManifest([source()],[{sourceMemoryId:'source',provenance:proof()}]);
    expect(m.blockers).toEqual([]);
    expect(m.nodes).toEqual(expect.arrayContaining([
      {sourceMemoryId:'source',nodeId:'agent',appId:'B',destLoc:'custom:agent'},
      {sourceMemoryId:'source',nodeId:'message',appId:'B',destLoc:'custom:agent:message'},
      {sourceMemoryId:'source',nodeId:'channel',appId:'A',destLoc:'outside:channel'},
      {sourceMemoryId:'source',nodeId:'ordinary',appId:'A',destLoc:'notes'},
    ]));
    expect(m.revisions).toContainEqual({sourceMemoryId:'source',revisionId:'rev',nodeId:'message',appId:'B',captureMemoryId:'source'});
    expect(m.assets).toContainEqual({sourceMemoryId:'source',assetId:'asset',appId:'B'});
  });
  it('pins complete metadata and evidence, independent of input order', () => {
    const i=source(),p=proof();const a=buildMemberSplitManifest([i],[{sourceMemoryId:'source',provenance:p}]);
    expect(buildMemberSplitManifest([{...i,nodes:[...i.nodes].reverse()}],[{sourceMemoryId:'source',provenance:p}]).proofHash).toBe(a.proofHash);
    i.nodes[0].updatedAt='changed';
    expect(buildMemberSplitManifest([i],[{sourceMemoryId:'source',provenance:p}]).proofHash).not.toBe(a.proofHash);
    p.chats[0].evidenceRef='different';
    expect(buildMemberSplitManifest([source()],[{sourceMemoryId:'source',provenance:p}]).proofHash).not.toBe(a.proofHash);
  });
  it('blocks missing/duplicate provenance, nested chat disagreement and mixed owners', () => {
    expect(buildMemberSplitManifest([source()],[]).blockers.length).toBeGreaterThan(0);
    const i=source();i.nodes.push({...i.nodes[0],id:'nested',loc:'custom:agent:nested'});
    const p=proof();p.chats.push({rootNodeId:'nested',appId:'A',evidenceRef:'conflict'});
    expect(buildMemberSplitManifest([i],[{sourceMemoryId:'source',provenance:p}]).blockers.map(b=>b.code)).toContain('NESTED_CHAT_APP_CONFLICT');
    expect(buildMemberSplitManifest([source(),{...source(),memory:{...source().memory,id:'other',userId:'other-owner'}}],[{sourceMemoryId:'source',provenance:proof()}]).blockers.map(b=>b.code)).toContain('SINGLE_OWNER_GROUP_REQUIRED');
  });
  it('reports R203 cross-App link removal and independent shared-file copies', () => {
    const i=source();i.edges.push({id:'edge',sourceId:'agent',targetId:'ordinary'});i.assets[0].referenceNodeIds.push('ordinary');
    const manifest=buildMemberSplitManifest([i],[{sourceMemoryId:'source',provenance:proof()}]);
    expect(manifest.removedEdges).toEqual([{edgeId:'edge',sourceNodeId:'agent',targetNodeId:'ordinary',sourceAppId:'B',targetAppId:'A'}]);
    expect(manifest.blockers).toEqual([]);
    expect(manifest.assetCopies.map(c=>c.appId).sort()).toEqual(['A','B']);
  });
});

it('pins array order within JSON values while tolerating database row-set order',()=>{
 expect(splitProofHash({data:{values:['one','two']}})).not.toBe(splitProofHash({data:{values:['two','one']}}));
 const rows=[{id:'a',data:{values:['one','two']}},{id:'b',data:null}];
 expect(splitRowSetHash({nodes:rows})).toBe(splitRowSetHash({nodes:[...rows].reverse()}));
 expect(splitRowSetHash({nodes:rows})).not.toBe(splitRowSetHash({nodes:[{...rows[0],data:{values:['two','one']}},rows[1]]}));
});
