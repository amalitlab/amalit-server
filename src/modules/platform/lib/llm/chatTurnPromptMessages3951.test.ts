/**
 * hadron-server#3951 (hrn:node:hadronmemory.com:specs:cor:cht:020:01, "How results reach the model"): the provider
 * message assembly of the server-owned turn, over a MOCKED AI SDK (blind P2 1 on #7373). The retrieval block is a text
 * part of its own on the current user message, apart from the system prompt, never a second user turn in a row.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('ai', () => ({
  generateText: vi.fn(),
  generateObject: vi.fn(),
  jsonSchema: (s: unknown) => s,
  tool: (t: unknown) => t,
  stepCountIs: (n: number) => ({ kind: 'stepCountIs', n }),
}));
vi.mock('@ai-sdk/anthropic', () => ({ createAnthropic: () => () => ({ modelId: 'mock' }) }));
vi.mock('@ai-sdk/openai', () => ({ createOpenAI: () => () => ({ modelId: 'mock' }) }));
vi.mock('@ai-sdk/amazon-bedrock', () => ({ createAmazonBedrock: () => () => ({ modelId: 'mock' }) }));

import { generateText as aiGenerateText } from 'ai';
import { chatTurnPromptMessages, generateChatTurn, type ChatTurnRequest } from './index.js';

const mockedGenerate = aiGenerateText as unknown as ReturnType<typeof vi.fn>;
const resolved = { ownerType: 'HADRON_SERVER', config: { provider: 'anthropic', model: 'test' } } as never;
const BLOCK = 'Retrieved from memory for this message (1 result, best first).';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('#3951 chatTurnPromptMessages', () => {
  it('no block: the history is passed through as plain string messages', () => {
    const messages = [{ role: 'user' as const, content: 'hi' }, { role: 'assistant' as const, content: 'hello' }, { role: 'user' as const, content: 'q' }];
    expect(chatTurnPromptMessages({ messages, retrievedContext: null })).toEqual(messages);
    expect(chatTurnPromptMessages({ messages, retrievedContext: '' })).toEqual(messages);
  });

  it('history ending on a user message: the block is the first text part of that message, no extra turn', () => {
    const out = chatTurnPromptMessages({
      messages: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'reply' }, { role: 'user', content: 'current' }],
      retrievedContext: BLOCK,
    });
    expect(out).toEqual([
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: [{ type: 'text', text: BLOCK }, { type: 'text', text: 'current' }] },
    ]);
  });

  it('history ending on an assistant message (a welcome): the block is a user message of its own, appended', () => {
    const out = chatTurnPromptMessages({ messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }], retrievedContext: BLOCK });
    expect(out).toEqual([
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: [{ type: 'text', text: BLOCK }] },
    ]);
  });

  it('empty history: the block alone is the one user message', () => {
    expect(chatTurnPromptMessages({ messages: [], retrievedContext: BLOCK })).toEqual([{ role: 'user', content: [{ type: 'text', text: BLOCK }] }]);
  });
});

describe('#3951 generateChatTurn sends the block in the prompt, never in the system text', () => {
  it('the SDK call carries the assembled messages and the system prompt unchanged', async () => {
    mockedGenerate.mockResolvedValueOnce({ text: 'ok', toolCalls: [], usage: { inputTokens: 5, outputTokens: 1 }, finishReason: 'stop' });
    const req: ChatTurnRequest = {
      system: 'You are the stage prompt.',
      messages: [{ role: 'user', content: 'what is the okapi fact?' }],
      maxTokens: 64,
      timeoutMs: 5_000,
      tools: null,
      toolChoice: null,
      retrievedContext: BLOCK,
    };
    await generateChatTurn(resolved, req);
    expect(mockedGenerate).toHaveBeenCalledTimes(1);
    const opts = mockedGenerate.mock.calls[0]![0] as { system?: string; messages: unknown };
    expect(opts.system).toBe('You are the stage prompt.');
    expect(opts.system).not.toContain(BLOCK);
    expect(opts.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: BLOCK }, { type: 'text', text: 'what is the okapi fact?' }] },
    ]);
  });
});
