import { copyObject, deleteObject, digestObject } from '../../core/integrations/objectstore/index.js';

export interface SplitObjectDigest {sha256:string;size:number}
/** Explicit internal capability; tests may supply a private synthetic store. */
export interface SplitObjectStore {
  digest(key:string):Promise<SplitObjectDigest|null>;
  copy(source:string,destination:string):Promise<void>;
  remove(key:string):Promise<void>;
}
export const splitObjectStore:SplitObjectStore={
  digest:(key)=>digestObject(key,20_000),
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
