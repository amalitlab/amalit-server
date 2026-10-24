import { createHash } from 'node:crypto';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { copyObject, deleteObject, getObjectStoreBucket, getObjectStoreClient, headObject } from '../integrations/r2/client.js';

export interface SplitObjectDigest {sha256:string;size:number}
/** Explicit internal capability; tests may supply a private synthetic store. */
export interface SplitObjectStore {
  digest(key:string):Promise<SplitObjectDigest|null>;
  copy(source:string,destination:string):Promise<void>;
  remove(key:string):Promise<void>;
}
export const splitObjectStore:SplitObjectStore={
  async digest(key){
    if(!(await headObject(key)).exists)return null;
    const out=await getObjectStoreClient().send(new GetObjectCommand({Bucket:getObjectStoreBucket(),Key:key}),{abortSignal:AbortSignal.timeout(20_000)});
    if(!out.Body)return null;
    const reader=out.Body.transformToWebStream().getReader();
    const hash=createHash('sha256');let size=0;
    try{for(;;){const next=await reader.read();if(next.done)break;size+=next.value.byteLength;hash.update(next.value);}}
    finally{reader.releaseLock();}
    return {sha256:hash.digest('hex'),size};
  },
  copy:copyObject,
  remove:deleteObject,
};
const same=(a:SplitObjectDigest|null,b:SplitObjectDigest)=>a?.size===b.size && a.sha256===b.sha256;
/** Owned deterministic keys only; never overwrite a conflicting existing object. */
export async function stageSplitObject(store:SplitObjectStore,source:string,stage:string,final:string,expected:SplitObjectDigest){
  if(!same(await store.digest(source),expected))throw new Error('SPLIT_SOURCE_OBJECT_DRIFT');
  for(const [from,to] of [[source,stage],[stage,final]]){
    const existing=await store.digest(to);
    if(existing && !same(existing,expected))throw new Error('SPLIT_OBJECT_COLLISION');
    if(!existing)await store.copy(from,to);
    if(!same(await store.digest(to),expected))throw new Error('SPLIT_OBJECT_VERIFY_FAILED');
  }
  if(!same(await store.digest(source),expected))throw new Error('SPLIT_SOURCE_OBJECT_DRIFT');
  // Failure or interruption may leave only proof-owned, private orphan objects.
  // Retry re-hashes them. Never delete the source or a potentially committed copy.
  await store.remove(stage);
}
