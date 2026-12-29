/** Offline only. No production authority is implied by invoking this entry point. */
import '../../src/composition/hooks.js';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseDataKey } from '../../src/shared/lib/crypto.js';
import { previewMemberSplitGroup, applyMemberSplitGroup } from '../../src/modules/platform/admin/appMemberSplitExecutor.js';
import type { SplitProof } from '../../src/modules/platform/admin/appMemberSplitManifest.js';

export function parseSplitCommand(args:string[]) {
  const values=new Map<string,string>();
  for(let i=0;i<args.length;i+=2){
    const name=args[i],value=args[i+1];
    if(!['--proof-file','--apply','--key-fd'].includes(name) || !value || values.has(name))throw new Error('SPLIT_COMMAND_INVALID');
    values.set(name,value);
  }
  if(!values.get('--proof-file'))throw new Error('SPLIT_COMMAND_INVALID');
  const apply=values.get('--apply');
  if(apply && !/^[a-f0-9]{64}$/.test(apply))throw new Error('SPLIT_COMMAND_INVALID');
  const fd=values.get('--key-fd');
  if(fd && (!/^\d+$/.test(fd) || Number(fd)<3 || !Number.isSafeInteger(Number(fd))))throw new Error('SPLIT_COMMAND_INVALID');
  return {proofFile:values.get('--proof-file')!,apply,keyFd:fd?Number(fd):undefined};
}
/** The one fixed code a failure prints: Prisma, decryption and JSON errors can embed input, so never their text. */
export function splitFailureCode(error:unknown):string{
  const detail=error as {code?:unknown;meta?:{code?:unknown}}|null;
  if(detail?.code==='55P03' || detail?.meta?.code==='55P03')return 'SPLIT_LOCK_UNAVAILABLE';
  // Prisma's interactive-transaction timeout: the apply ran past its limit and rolled back completely.
  if(detail?.code==='P2028')return 'SPLIT_TRANSACTION_TIMEOUT';
  return error instanceof Error && (/^SPLIT_[A-Z_]+$/.test(error.message) || error.message==='STALE_SPLIT_PROOF')?error.message:'SPLIT_OPERATION_FAILED';
}
async function main(){
  const args=parseSplitCommand(process.argv.slice(2));
  const proof=JSON.parse(readFileSync(args.proofFile,'utf8')) as {ownerUserId:string;proofs:SplitProof[]};
  if(typeof proof.ownerUserId!=='string' || !proof.ownerUserId || !Array.isArray(proof.proofs))throw new Error('SPLIT_COMMAND_INVALID');
  // Secrets come only through a caller-opened fd: never argv, env, a URL or
  // the proof/receipt file. They are not placed in the session key cache.
  const keys=new Map();
  if(args.keyFd!==undefined){
    const supplied=JSON.parse(readFileSync(args.keyFd,'utf8')) as Record<string,string>;
    for(const [id,key] of Object.entries(supplied)){
      if(typeof key!=='string')throw new Error('SPLIT_KEY_REQUIRED');
      keys.set(id,parseDataKey(key));
    }
  }
  const {db}=await import('../../src/shared/integrations/db/client.js');
  try{
    const input={ownerUserId:proof.ownerUserId,proofs:proof.proofs,keys};
    const result=args.apply?await applyMemberSplitGroup(db,{...input,expectedProofHash:args.apply}):await previewMemberSplitGroup(db,input);
    const output='manifest' in result&&'sizing' in result?{manifest:{...result.manifest,ownerUserId:undefined},sizing:result.sizing}:result;
    process.stdout.write(JSON.stringify(output)+'\n');
  }finally{
    for(const key of keys.values())key.raw.fill(0);
    await db.$disconnect();
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  main().catch(error=>{process.stderr.write(splitFailureCode(error)+'\n');process.exitCode=1;});
}
