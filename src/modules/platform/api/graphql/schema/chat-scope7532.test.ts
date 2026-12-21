/**
 * hadron-server#7532 (cor:cht:010:02): a chat's scope is exactly 'private' or 'shared'. `null` is no stamp, and is judged
 * like an absent one; any other value (a number, an unknown string, an object) is not a stamp either and is refused
 * on every memory class, with the same CHAT_MEMORY_OUT_OF_SCOPE and the same message as the absent case.
 */
import { describe, expect, it } from 'vitest';
import { ChatScopeError, validateChatScopeInvariants } from './chat-scope.js';

type Cls = Parameters<typeof validateChatScopeInvariants>[0]['memoryClass'];
const call = (scope: unknown, memoryClass: Cls, allowMissingScope?: boolean) =>
  validateChatScopeInvariants({ scope: scope as never, memoryClass, allowMissingScope });
const refusal = (fn: () => void): ChatScopeError => {
  try { fn(); } catch (e) { return e as ChatScopeError; }
  throw new Error('expected a ChatScopeError, got none');
};

describe('validateChatScopeInvariants: only private/shared is a stamp (#7532)', () => {
  it.each(['app', 'group', 'private', 'personal', 'knowledge'] as const)('null is refused on a %s-class home exactly like an absent stamp', (cls) => {
    const absent = refusal(() => call(undefined, cls));
    const nul = refusal(() => call(null, cls));
    expect(nul).toBeInstanceOf(ChatScopeError);
    expect(nul.code).toBe('CHAT_MEMORY_OUT_OF_SCOPE');
    expect(nul.message).toBe(absent.message);
  });

  it('null is judged by the same legacy window as an absent stamp (allowMissingScope), and no wider', () => {
    for (const cls of ['personal', 'knowledge'] as const) expect(() => call(null, cls, true)).not.toThrow();
    for (const cls of ['app', 'group', 'private', 'system'] as const) {
      expect(refusal(() => call(null, cls, true)).code).toBe('CHAT_MEMORY_OUT_OF_SCOPE');
    }
  });

  it.each([1, 0, true, 'Shared', 'public', '', {}])('the value %j is no stamp: refused on every class, even inside the legacy window', (value) => {
    const absent = refusal(() => call(undefined, 'app'));
    for (const cls of ['app', 'group', 'private', 'personal', 'knowledge'] as const) {
      for (const allow of [false, true]) {
        const e = refusal(() => call(value, cls, allow));
        expect(e.code).toBe('CHAT_MEMORY_OUT_OF_SCOPE');
        expect(e.message).toBe(refusal(() => call(undefined, cls)).message);
      }
    }
    expect(absent.code).toBe('CHAT_MEMORY_OUT_OF_SCOPE');
  });

  it('the two real stamps still match their class', () => {
    expect(() => call('private', 'personal')).not.toThrow();
    expect(() => call('shared', 'app')).not.toThrow();
    expect(() => call('shared', 'personal')).toThrow(ChatScopeError);
  });
});
