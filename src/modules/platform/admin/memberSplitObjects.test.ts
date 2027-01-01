import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { stageSplitObject, type SplitObjectStore } from './memberSplitObjects.js';
function fixture(){
 const objects=new Map<string,Buffer>([['source',Buffer.from('private bytes')]]);
 const digest=(body:Buffer)=>({sha256:createHash('sha256').update(body).digest('hex'),size:body.length});
 const store:SplitObjectStore={digest:async key=>objects.has(key)?digest(objects.get(key)!):null,copy:async(from,to)=>{objects.set(to,Buffer.from(objects.get(from)!));},remove:async key=>{objects.delete(key);}};
 return {objects,store,expected:digest(objects.get('source')!)};
}
describe('private proof-owned shared-file staging',()=>{
 it('verifies both copies and resumes after interrupted staging without source mutation',async()=>{
  const f=fixture();let interrupted=true;const copy=f.store.copy;
  f.store.copy=async(from,to)=>{await copy(from,to);if(interrupted){interrupted=false;throw new Error('interrupted');}};
  await expect(stageSplitObject(f.store,'source','stage','final',f.expected)).rejects.toThrow('interrupted');
  await stageSplitObject(f.store,'source','stage','final',f.expected);
  expect(f.objects.get('final')).toEqual(f.objects.get('source'));
  expect(f.objects.get('final')).not.toBe(f.objects.get('source'));
  expect(f.objects.has('stage')).toBe(false);
 });
 it.each(['stage','final'])('refuses conflicting %s bytes rather than overwriting',async key=>{
  const f=fixture();f.objects.set(key,Buffer.from('foreign collision'));
  await expect(stageSplitObject(f.store,'source','stage','final',f.expected)).rejects.toThrow('SPLIT_OBJECT_COLLISION');
  expect(f.objects.get(key)).toEqual(Buffer.from('foreign collision'));
  expect(f.objects.get('source')).toEqual(Buffer.from('private bytes'));
 });
 it('refuses source drift and a corrupt copy without publishing a database reference',async()=>{
  const f=fixture();f.objects.set('source',Buffer.from('changed'));
  await expect(stageSplitObject(f.store,'source','stage','final',f.expected)).rejects.toThrow('SPLIT_SOURCE_OBJECT_DRIFT');
  const g=fixture();g.store.copy=async(_from,to)=>{g.objects.set(to,Buffer.from('corrupt'));};
  await expect(stageSplitObject(g.store,'source','stage','final',g.expected)).rejects.toThrow('SPLIT_OBJECT_VERIFY_FAILED');
  expect(g.objects.has('final')).toBe(false);
 });
 it('rechecks the source after the last copy: a source changed by the copy is drift, and the staging is not completed',async()=>{
  // The first source check precedes the copy and is pinned above; this one is the check after both copies (amalit-server#8859 P3).
  const f=fixture();const copy=f.store.copy;const removed:string[]=[];const remove=f.store.remove;
  f.store.remove=async key=>{removed.push(key);await remove(key);};
  f.store.copy=async(from,to)=>{await copy(from,to);if(to==='final')f.objects.set('source',Buffer.from('changed after the copy'));};
  await expect(stageSplitObject(f.store,'source','stage','final',f.expected)).rejects.toThrow('SPLIT_SOURCE_OBJECT_DRIFT');
  // Not completed: the stage copy is not cleaned up, and the source is never deleted or restored by the staging.
  expect(removed).toEqual([]);
  expect(f.objects.has('stage')).toBe(true);
  expect(f.objects.get('source')).toEqual(Buffer.from('changed after the copy'));
 });
});
