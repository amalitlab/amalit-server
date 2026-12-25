/**
 * #7902 (#8073 BLIND Esther, issuecomment-7970921833): `amalit_unlock_memory` and `amalit_lock_memory` driven through the
 * `CoreMcpHost` members they were given in #7499 PR 4 (`keyHolderOf`, `holdKeyOnNamedSession`, `namedSessionRefusal`),
 * with a host stub in place of the composed server. Until now only the composed server reached them.
 *
 * Pinned: the holder the host names is the one the key is held for (a transport holder in `core`'s cache, a named one
 * through `holdKeyOnNamedSession`); a host refusal is the tool's answer and no key is touched; a named session that ended
 * meanwhile answers the host's `namedSessionRefusal` for that tool; lock releases the holder the host names.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import type { Context } from '../api/graphql/schema/resolvers.helpers.js';
import { memoryMutations } from '../api/graphql/schema/resolvers.mutation.memory.js';
import { requestFirstEncryptionStorage } from '../lib/requestKeys.js';
import { sessionKeyCache } from '../lib/sessionKeyCache.js';
import { type CoreMcpHost, type MemoryKeyHolder } from './coreTools.js';
import { registerMemoryKeyTools } from './memoryKeyTools.js';

type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
const PASS = 'correct horse battery staple 7902';

let userId: string;
let memory: { id: string; urn: string };
const held: Array<[string, string]> = [];

function tools(host: Partial<Pick<CoreMcpHost, 'keyHolderOf' | 'holdKeyOnNamedSession' | 'namedSessionRefusal'>>) {
  const handlers = new Map<string, Handler>();
  // The handler is the LAST argument of `tool()`, whatever sits between (description, shape, annotations).
  const fake = { tool: (name: string, ...rest: unknown[]) => handlers.set(name, rest[rest.length - 1] as Handler) };
  registerMemoryKeyTools(fake as never, {
    auth: { userId, roles: ['READER'], clientId: `user:${userId}` } as AuthContext,
    keyHolderOf: host.keyHolderOf ?? (() => { throw new Error('keyHolderOf not stubbed'); }),
    holdKeyOnNamedSession: host.holdKeyOnNamedSession ?? (async () => { throw new Error('holdKeyOnNamedSession not stubbed'); }),
    namedSessionRefusal: host.namedSessionRefusal ?? (() => { throw new Error('namedSessionRefusal not stubbed'); }),
  });
  const unlock = handlers.get('amalit_unlock_memory');
  const lock = handlers.get('amalit_lock_memory');
  expect(typeof unlock, 'amalit_unlock_memory registered a handler').toBe('function');
  expect(typeof lock, 'amalit_lock_memory registered a handler').toBe('function');
  return { unlock: unlock!, lock: lock! };
}

beforeEach(async () => {
  await cleanDb(db);
  const user = await db.user.create({ data: { handle: `key7902-${generateId().slice(-6).toLowerCase()}`, roles: ['READER'] } });
  userId = user.id;
  memory = await db.memory.create({ data: { class: 'private', userId, ownerUserId: userId, name: 'vault', urn: `${user.handle}:vault` }, select: { id: true, urn: true } });
  const ctx = { db, userId, roles: ['READER'] } as unknown as Context;
  await requestFirstEncryptionStorage.run(new Map([[memory.id, { passphrase: PASS }]]), () =>
    (memoryMutations as unknown as { encryptMemory: (r: unknown, a: { memoryRef: string }, c: Context) => Promise<unknown> })
      .encryptMemory(null, { memoryRef: memory.id }, ctx));
});
afterEach(() => { for (const [holder, id] of held.splice(0)) sessionKeyCache.release(holder, id); });

describe('#7902: the memory key tools through the CoreMcpHost members', () => {
  it('a transport holder: unlock holds the key for the holder the host names, lock releases it', async () => {
    const holder = `transport-${generateId()}`;
    held.push([holder, memory.id]);
    const asked: string[] = [];
    const t = tools({ keyHolderOf: (name) => { asked.push(name); return { kind: 'transport', holder } satisfies MemoryKeyHolder; } });
    const unlocked = await t.unlock({ memoryUrn: memory.id, passphrase: PASS });
    expect(unlocked.isError).toBeFalsy();
    expect(unlocked.content[0]!.text).toContain('unlocked for this session');
    expect(sessionKeyCache.hasForSession(memory.id, holder)).toBe(true);
    expect(sessionKeyCache.hasForSession(memory.id, `transport-${generateId()}`)).toBe(false);
    const locked = await t.lock({ memoryUrn: memory.id });
    expect(locked.content[0]!.text).toContain('locked for this session');
    expect(sessionKeyCache.hasForSession(memory.id, holder)).toBe(false);
    expect(asked).toEqual(['amalit_unlock_memory', 'amalit_lock_memory']);
  });

  it('a named holder: the key goes through holdKeyOnNamedSession, never the transport cache directly', async () => {
    const holds: Array<[string, string]> = [];
    const t = tools({
      keyHolderOf: () => ({ kind: 'named', holder: 'named-session-7902' }),
      holdKeyOnNamedSession: async (_db, sessionId, memoryId) => { holds.push([sessionId, memoryId]); return true; },
    });
    const unlocked = await t.unlock({ memoryUrn: memory.id, passphrase: PASS });
    expect(unlocked.content[0]!.text).toContain('unlocked for your named session');
    expect(holds).toEqual([['named-session-7902', memory.id]]);
    expect(sessionKeyCache.hasMemory(memory.id)).toBe(false);
  });

  it('a named holder: lock releases the key of the named session by its URN, and no other holder\'s', async () => {
    const named = `named-lock-${generateId()}`;
    const other = `transport-${generateId()}`;
    held.push([named, memory.id], [other, memory.id]);
    // Hold the key for the named session and for another holder, through the unlock tool of each.
    await tools({ keyHolderOf: () => ({ kind: 'transport', holder: named }) }).unlock({ memoryUrn: memory.id, passphrase: PASS });
    await tools({ keyHolderOf: () => ({ kind: 'transport', holder: other }) }).unlock({ memoryUrn: memory.id, passphrase: PASS });
    expect(sessionKeyCache.hasForSession(memory.id, named)).toBe(true);
    const asked: string[] = [];
    const t = tools({ keyHolderOf: (name) => { asked.push(name); return { kind: 'named', holder: named } satisfies MemoryKeyHolder; } });
    const locked = await t.lock({ memoryUrn: `hrn:mem:${memory.urn}` });
    expect(locked.isError).toBeFalsy();
    expect(locked.content[0]!.text).toContain('locked for your named session');
    expect(sessionKeyCache.hasForSession(memory.id, named)).toBe(false);
    expect(sessionKeyCache.hasForSession(memory.id, other)).toBe(true);
    expect(asked).toEqual(['amalit_lock_memory']);
  });

  it('a named session that ended meanwhile answers the host\'s namedSessionRefusal for that tool', async () => {
    const refusal = { isError: true as const, content: [{ type: 'text' as const, text: 'host refusal 7902' }] };
    const named: string[] = [];
    const t = tools({
      keyHolderOf: () => ({ kind: 'named', holder: 'ended-7902' }),
      holdKeyOnNamedSession: async () => false,
      namedSessionRefusal: (name) => { named.push(name); return refusal; },
    });
    expect(await t.unlock({ memoryUrn: memory.id, passphrase: PASS })).toBe(refusal);
    expect(named).toEqual(['amalit_unlock_memory']);
  });

  it('a host refusal is the answer of both tools, and no key is held or released', async () => {
    const holder = `transport-${generateId()}`;
    held.push([holder, memory.id]);
    await tools({ keyHolderOf: () => ({ kind: 'transport', holder }) }).unlock({ memoryUrn: memory.id, passphrase: PASS });
    expect(sessionKeyCache.hasForSession(memory.id, holder)).toBe(true);
    const refusal = { isError: true as const, content: [{ type: 'text' as const, text: 'no holder 7902' }] };
    const t = tools({ keyHolderOf: () => ({ refusal }) });
    expect(await t.unlock({ memoryUrn: memory.id, passphrase: PASS })).toBe(refusal);
    expect(await t.lock({ memoryUrn: memory.id })).toBe(refusal);
    // The refused lock released nothing: the key the earlier holder took is still held.
    expect(sessionKeyCache.hasForSession(memory.id, holder)).toBe(true);
  });
});
