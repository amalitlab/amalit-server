/**
 * amalit-server#6332 A2, BLIND F3 on #9482: a turn takes every lock of its writes first, in one sorted order, so two turns
 * saving the same names in opposite orders cannot each hold one and wait for the other. Pure: a recording client.
 */
import { describe, expect, it } from 'vitest';
import type { Prisma } from '../../../../generated/prisma/index.js';
import type { ChatbotValuePlace } from './access.js';
import { chatbotValueLockNames, lockChatbotValueNames } from './store.js';

const place = (over: Partial<ChatbotValuePlace> = {}): ChatbotValuePlace => ({
  appId: 'app', scope: 'APP', taskId: null, channelId: null, memoryId: null, userId: null, shared: null, ...over,
});
const chat = { channelId: 'ch', keptMemoryId: null };

function recorder() {
  const taken: string[] = [];
  const tx = { $executeRaw: (_s: TemplateStringsArray, name: string) => { taken.push(name); return Promise.resolve(1); } };
  return { tx: tx as unknown as Prisma.TransactionClient, taken };
}

describe('#6332 A2 the lock order of a turn', () => {
  it('takes each lock once, sorted, whatever order the model answered in', async () => {
    const b = chatbotValueLockNames({ place: place(), key: 'b', chat, store: 'single' });
    const a = chatbotValueLockNames({ place: place(), key: 'a', chat, store: 'single' });
    const one = recorder();
    await lockChatbotValueNames(one.tx, [...b, ...a, ...b]);
    const two = recorder();
    await lockChatbotValueNames(two.tx, [...a, ...b]);
    expect(one.taken).toEqual([...a, ...b].sort());
    expect(one.taken).toEqual(two.taken);
  });

  it('a list\'s write also names the lock of the note of its item being talked about, per scope and person', () => {
    const app = chatbotValueLockNames({ place: place(), key: 'items', chat, store: 'list' });
    const channel = chatbotValueLockNames({ place: place({ scope: 'CHANNEL', channelId: 'ch' }), key: 'items', chat, store: 'list' });
    expect(app).toHaveLength(2);
    expect(channel).toHaveLength(2);
    expect(app[1]).not.toEqual(channel[1]);
    expect(chatbotValueLockNames({ place: place(), key: 'items', chat, store: 'single' })).toHaveLength(1);
  });
});
