import type { Prisma } from '../../../generated/prisma/index.js';
import { decryptNodeFieldsWithKey, encryptNodeFieldsWithKey, type EncryptedNodeFields } from './nodeCrypto.js';
import type { EncryptionKey } from '../../../shared/lib/crypto.js';
import { verifyDataKey } from './memoryUnlock.js';

const issued = new WeakSet<object>();
/** Internal-only capability. Public move resolvers never mint or receive one. */
export interface MemberSplitMove {
  ownerUserId: string;
  appId: string;
  nodeIds: ReadonlySet<string>;
  sourceKey?: EncryptionKey;
  destinationKey?: EncryptionKey;
}
export function issueMemberSplitMove(input: MemberSplitMove): MemberSplitMove {
  const cap=Object.freeze({...input,nodeIds:new Set(input.nodeIds)});issued.add(cap);return cap;
}
export async function validateMemberSplitMove(tx: Prisma.TransactionClient, cap: MemberSplitMove, sourceId: string, destinationId: string, nodeIds: string[]) {
  if(!issued.has(cap) || nodeIds.some(id=>!cap.nodeIds.has(id)))throw new Error('SPLIT_MOVE_CAPABILITY_INVALID');
  const [source,destination]=await Promise.all([tx.memory.findUniqueOrThrow({where:{id:sourceId}}),tx.memory.findUniqueOrThrow({where:{id:destinationId}})]);
  if(source.userId!==cap.ownerUserId || destination.userId!==cap.ownerUserId || destination.appId!==cap.appId ||
    !['personal','private'].includes(source.class) || !['personal','private'].includes(destination.class) || source.deletedAt || destination.deletedAt ||
    source.source || destination.source)throw new Error('SPLIT_MOVE_SCOPE_INVALID');
  for(const [m,key] of [[source,cap.sourceKey],[destination,cap.destinationKey]] as const){
    if(m.isEncrypted && (!key || !m.keyVerifier || !verifyDataKey(m.keyVerifier,key)))throw new Error('SPLIT_KEY_REQUIRED');
  }
  if(source.isEncrypted && !destination.isEncrypted)throw new Error('SPLIT_ENCRYPTION_DOWNGRADE');
  return {source,destination};
}
export function splitMoveFields<T extends Partial<EncryptedNodeFields>>(fields:T,cap:MemberSplitMove,sourceEncrypted:boolean,destinationEncrypted:boolean):T {
  const plain={...fields};
  if(sourceEncrypted){if(!cap.sourceKey)throw new Error('SPLIT_KEY_REQUIRED');decryptNodeFieldsWithKey(plain,cap.sourceKey);}
  if(destinationEncrypted){if(!cap.destinationKey)throw new Error('SPLIT_KEY_REQUIRED');return encryptNodeFieldsWithKey(plain,cap.destinationKey);}
  return plain;
}
