import { describe, expect, it } from 'vitest';
import { parseSplitCommand } from './split-app-member-holdings.js';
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
