import { describe, expect, it } from 'vitest';
import { parseSplitCommand, splitFailureCode } from './split-app-member-holdings.js';
describe('offline split invocation',()=>{
 it('defaults to preview; apply requires the full reviewed digest',()=>{
  expect(parseSplitCommand(['--proof-file','proof.json']).apply).toBeUndefined();
  expect(parseSplitCommand(['--proof-file','proof.json','--apply','a'.repeat(64)]).apply).toBe('a'.repeat(64));
  expect(()=>parseSplitCommand(['--proof-file','proof.json','--apply','true'])).toThrow('SPLIT_COMMAND_INVALID');
 });
 it('accepts a caller-owned secret fd but no argv key, duplicate flag or stdin',()=>{
  expect(parseSplitCommand(['--proof-file','proof.json','--key-fd','3']).keyFd).toBe(3);
  for(const args of [['--data-key','secret'],['--proof-file','p','--key-fd','0'],['--proof-file','p','--proof-file','q']])expect(()=>parseSplitCommand(args)).toThrow('SPLIT_COMMAND_INVALID');
 });
});
describe('offline split failure codes',()=>{
 it('prints one fixed code per failure and never an error text',()=>{
  expect(splitFailureCode({code:'P2028',message:'secret'})).toBe('SPLIT_TRANSACTION_TIMEOUT');
  expect(splitFailureCode({code:'P2010',meta:{code:'55P03'}})).toBe('SPLIT_LOCK_UNAVAILABLE');
  expect(splitFailureCode(new Error('STALE_SPLIT_PROOF'))).toBe('STALE_SPLIT_PROOF');
  // #9361: the executor's typed refusal of its NOWAIT table fence is printed as it is, not reduced to SPLIT_LOCK_UNAVAILABLE.
  expect(splitFailureCode(new Error('SPLIT_TABLES_BUSY'))).toBe('SPLIT_TABLES_BUSY');
  expect(splitFailureCode(new Error('password=hunter2'))).toBe('SPLIT_OPERATION_FAILED');
 });
});
