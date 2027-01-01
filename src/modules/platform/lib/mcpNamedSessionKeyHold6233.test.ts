/**
 * #6233 — the guard on holding a memory key under a named session.
 *
 * The request layer validates the named session before the tool runs, and every session-end path evicts the session's
 * holdings AFTER its end commits. An end that commits between that validation and the key being set has already run
 * its eviction, so a key set afterwards would stay resident under an ended session until the cache's idle TTL. The
 * hold therefore sets the key first and then re-reads the session: an end that committed before the re-read is seen
 * and the hold is undone; one that commits after it evicts what was set. Pinned directly, because no request can be
 * timed into that window.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { generateDataKey } from '../../../shared/lib/crypto.js';
import { sessionKeyCache } from '../../core/lib/sessionKeyCache.js';
import { holdKeyOnNamedSession } from './mcpNamedSession.js';

let user: { id: string };
const memoryId = generateId();

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  user = await db.user.create({ data: { id: generateId(), githubId: 62339, githubUsername: `hold-${generateId().slice(-8)}`, roles: ['READER'] } });
});
afterEach(() => sessionKeyCache.clear());

const mkSession = (over: Record<string, unknown> = {}) =>
  db.session.create({ data: { id: generateId(), userId: user.id, type: 'DEVELOPER', ...over } as never });

describe('#6233 holdKeyOnNamedSession', () => {
  it('an open session holds the key under its own record id', async () => {
    const s = await mkSession();
    expect(await holdKeyOnNamedSession(db, s.id, memoryId, generateDataKey(), { memoryClass: 'private' })).toBe(true);
    expect(sessionKeyCache.hasForSession(memoryId, s.id)).toBe(true);
  });

  it('a session that ended after the gate admitted it holds nothing', async () => {
    const s = await mkSession({ endedAt: new Date(), endReason: 'ended' });
    expect(await holdKeyOnNamedSession(db, s.id, memoryId, generateDataKey(), { memoryClass: 'private' })).toBe(false);
    expect(sessionKeyCache.refCount(memoryId)).toBe(0);
  });

  it('a session deleted after the gate admitted it holds nothing', async () => {
    const s = await mkSession({ deletedAt: new Date() });
    expect(await holdKeyOnNamedSession(db, s.id, memoryId, generateDataKey(), { memoryClass: 'private' })).toBe(false);
    expect(sessionKeyCache.refCount(memoryId)).toBe(0);
  });

  it('a database fault on the re-read holds nothing and is thrown, never answered as held', async () => {
    const s = await mkSession();
    const failing = vi.spyOn(db.session, 'findFirst').mockRejectedValue(new Error('simulated database failure'));
    try {
      await expect(holdKeyOnNamedSession(db, s.id, memoryId, generateDataKey(), { memoryClass: 'private' })).rejects.toThrow('simulated database failure');
    } finally { failing.mockRestore(); }
    expect(sessionKeyCache.refCount(memoryId)).toBe(0);
  });
});
