import { describe, expect, it } from 'vitest';
import { pickEntryConversation, pickFallbackConversation, topLevelConversations } from './chatConversationOrder.js';

const n = (name: string, seq: number | null = null, data: Record<string, unknown> = {}) => ({ loc: `conversations:${name}`, seq, data });
const fail = { entryCondition: { never: true } };

describe('#6196 QDX/QEL conversation ordering', () => {
  it('scans all kinds by code-unit URN rather than seq or setup tier', async () => {
    expect((await pickEntryConversation([n('b', 1), n('a', 9, { isSetup: true })], async () => true))?.loc).toBe('conversations:a');
    expect((await pickEntryConversation([n('b', 1, { isSetup: true }), n('a', 9)], async () => true))?.loc).toBe('conversations:a');
    expect((await pickEntryConversation([n('chat-2', 1), n('chat-10', 2)], async () => true))?.loc).toBe('conversations:chat-10');
  });
  it('evaluates setup and fallback conditions and only falls back when none holds', async () => {
    const calls: string[] = [];
    const holds = async (x: { loc: string }) => { calls.push(x.loc); return false; };
    expect((await pickEntryConversation([n('a', 0, { ...fail, isSetup: true }), n('b')], holds))?.loc).toBe('conversations:b');
    expect(calls).toEqual(['conversations:a']);
    expect((await pickEntryConversation([n('a', 0, { ...fail, isFallback: true }), n('b', 1, { ...fail, isSetup: true })], holds))?.loc).toBe('conversations:b');
    expect((await pickEntryConversation([n('a', 0, { ...fail, isFallback: true })], holds))?.loc).toBe('conversations:a');
    expect(await pickEntryConversation([n('a', 0, fail)], holds)).toBeNull();
    expect((await pickEntryConversation([n('z', 1, { ...fail, isSetup: true, isFallback: true }), n('a', 0, { ...fail, isFallback: true })], holds))?.loc).toBe('conversations:z');
  });
  it('uses the same URN order for fallback selection and reroute inputs', () => {
    expect(topLevelConversations([n('z', 1), n('a', 2)]).map(x => x.loc)).toEqual(['conversations:a', 'conversations:z']);
    expect(pickFallbackConversation([n('z', 1, { isFallback: true }), n('a', 2, { isFallback: true })])?.loc).toBe('conversations:a');
  });
  it('does not use a setup-and-fallback conversation as a completion fallback', () => {
    expect(pickFallbackConversation([n('a-both', 0, { isSetup: true, isFallback: true }), n('z-fallback', 1, { isFallback: true })])?.loc).toBe('conversations:z-fallback');
    expect(pickFallbackConversation([n('a-both', 0, { isSetup: true, isFallback: true })])).toBeNull();
  });
});
