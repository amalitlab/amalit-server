/**
 * hadron-server#7318 — `isSessionLiveNow` gives exactly `isSessionLive`'s verdict, reading the session's last usage
 * event only when the row alone does not prove the session live.
 *
 * The probe is two operations (the planner setting and the per-session probe of `loadLastEventBySession`), run once per
 * liveness check on the worker-session path of chat read and acknowledgement. The verdict must not move: a session kept
 * live ONLY by a recent usage event (its heartbeat column stale) must still read live, and an ended or expired session
 * must still read not live whatever its last event says.
 */
import { describe, expect, it } from 'vitest';
import type { SessionType } from '../../../generated/prisma/index.js';
import { idleWindowMsFor } from '../../../shared/lib/sessionIdleWindow.js';
import { isSessionLive, isSessionLiveNow } from '../lib/sessionActivity.js';

const NOW = new Date(Date.UTC(2026, 11, 20, 4, 0, 0));
const at = (msBeforeNow: number) => new Date(NOW.getTime() - msBeforeNow);

/** A database that answers the last-event probe with `lastEventAt` and counts the operations it was asked. */
function fakeDb(lastEventAt: Date | null) {
  const calls: string[] = [];
  const db = {
    $executeRaw: async () => { calls.push('executeRaw'); return 0; },
    $queryRaw: async () => { calls.push('queryRaw'); return lastEventAt ? [{ sessionId: 's1', lastEventAt }] : []; },
  };
  return { db: db as never, calls };
}

type Row = Parameters<typeof isSessionLive>[0] & { id: string };
const row = (type: SessionType, o: Partial<Row> = {}): Row => ({
  id: 's1', type, startedAt: at(10 * 24 * 3600_000), updatedAt: null, autoExpiredAt: null, endedAt: null, expiresAt: null, ...o,
});

describe('#7318 isSessionLiveNow', () => {
  const type: SessionType = 'DEVELOPER';
  const window = idleWindowMsFor(type);

  it('a session its heartbeat proves live is live without the last-event probe', async () => {
    const { db, calls } = fakeDb(null);
    expect(await isSessionLiveNow(db, row(type, { updatedAt: at(1000) }), NOW)).toBe(true);
    expect(calls).toEqual([]);
  });

  it('a session kept live ONLY by a recent usage event is still live, through the probe', async () => {
    const { db, calls } = fakeDb(at(1000));
    const stale = row(type, { updatedAt: at(window + 60_000) });
    expect(isSessionLive(stale, null, NOW)).toBe(false);
    expect(await isSessionLiveNow(db, stale, NOW)).toBe(true);
    expect(calls).toEqual(['executeRaw', 'queryRaw']);
  });

  it('a stale session with no recent event is not live', async () => {
    const { db } = fakeDb(at(window + 60_000));
    expect(await isSessionLiveNow(db, row(type, { updatedAt: at(window + 60_000) }), NOW)).toBe(false);
  });

  it('an ended session, or one past its promised expiry, is not live whatever its heartbeat and last event say', async () => {
    for (const ended of [{ endedAt: at(500) }, { expiresAt: at(1) }, { expiresAt: NOW }]) {
      const { db } = fakeDb(at(10));
      expect(await isSessionLiveNow(db, row(type, { updatedAt: at(10), ...ended }), NOW)).toBe(false);
    }
  });

  it('gives isSessionLive\'s own verdict over a grid of heartbeats, events, ends, expiries and auto-expiry', async () => {
    const times = [null, at(1), at(window - 1), at(window), at(window + 1), at(2 * window)];
    const ends = [null, at(window + 5), at(2)];
    const expiries = [null, at(1), NOW, new Date(NOW.getTime() + 1)];
    let cases = 0;
    for (const t of ['DEVELOPER', 'CHATBOT', 'AUTOMATION', 'EDGE'] as SessionType[]) {
      for (const updatedAt of times) for (const lastEventAt of times) for (const endedAt of ends) for (const expiresAt of expiries) {
        for (const autoExpiredAt of [null, at(3)]) {
          const s = row(t, { updatedAt, endedAt, expiresAt, autoExpiredAt });
          const { db } = fakeDb(lastEventAt);
          expect(await isSessionLiveNow(db, s, NOW), JSON.stringify({ t, updatedAt, lastEventAt, endedAt, expiresAt, autoExpiredAt }))
            .toBe(isSessionLive(s, lastEventAt, NOW));
          cases++;
        }
      }
    }
    expect(cases).toBe(4 * 6 * 6 * 3 * 4 * 2);
  });
});
