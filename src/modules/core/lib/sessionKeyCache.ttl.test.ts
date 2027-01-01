/**
 * #1114 — the key cache's OWN eviction policy.
 *
 * Before this, a memory's data key was released when the last session holding
 * it ENDED, and for an abandoned session that meant when the reaper's
 * inactivity rule ended it. So the eviction policy for process-held key
 * material was a side effect of a durable record's lifecycle. Removing that
 * rule would have made these keys immortal — which is why the finding stands
 * on its own: the dependence was a defect while it worked, and was invisible
 * precisely because something else happened to end sessions.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  SessionKeyCache,
  DEFAULT_SESSION_KEY_TTL_MS,
  startSessionKeySweepLoop,
  sessionKeyCache as globalCache,
} from './sessionKeyCache.js';
import type { EncryptionKey } from '../../../shared/lib/crypto.js';

const key = (byte: number): EncryptionKey =>
  ({ raw: Buffer.alloc(32, byte) }) as unknown as EncryptionKey;

const HOUR = 60 * 60 * 1000;
const T0 = new Date('2026-09-01T00:00:00.000Z');
let cache: SessionKeyCache;

/**
 * ONE clock for the whole cache, not just for `sweepExpired`.
 *
 * The first draft of this suite passed a fake instant to `sweepExpired` while
 * `set` and `getByMemoryId` stamped the REAL `Date.now()` — so "advancing
 * time" moved the sweep and nothing else, and two tests failed for a reason
 * that had nothing to do with the cache. A ruler that measures only half the
 * subject reports on neither.
 */
const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  cache = new SessionKeyCache();
});
afterEach(() => {
  vi.useRealTimers();
  delete process.env.SESSION_KEY_CACHE_TTL_MS;
  delete process.env.SESSION_IDLE_WINDOW_MS;
  for (const t of ['DEVELOPER', 'CHATBOT', 'AUTOMATION', 'EDGE']) {
    delete process.env[`SESSION_IDLE_WINDOW_${t}_MS`];
  }
});

describe('sessionKeyCache TTL (#1114)', () => {
  it('evicts a key untouched for longer than the TTL', () => {
    cache.set('s1', 'mem1', key(1), { memoryClass: 'private' });
    expect(cache.getByMemoryId('mem1')).not.toBeNull();

    advance(DEFAULT_SESSION_KEY_TTL_MS + 1000);
    expect(cache.sweepExpired()).toBe(1);
    expect(cache.getByMemoryId('mem1')).toBeNull();
    expect(cache.refCount('mem1')).toBe(0);
  });

  it('does NOT evict a key that is still inside the window', () => {
    cache.set('s1', 'mem1', key(1), { memoryClass: 'private' });
    advance(HOUR);
    expect(cache.sweepExpired()).toBe(0);
    expect(cache.getByMemoryId('mem1')).not.toBeNull();
  });

  it('a READ refreshes the clock, so an actively-used key never expires under its own session', () => {
    // The failure this prevents is worse than a leak: evicting a key mid-work
    // breaks decryption for a session that is demonstrably being driven.
    cache.set('s1', 'mem1', key(1), { memoryClass: 'private' });

    // Just inside the window, then used — the use must reset the timer.
    advance(DEFAULT_SESSION_KEY_TTL_MS - 1000);
    expect(cache.sweepExpired()).toBe(0);
    expect(cache.getByMemoryId('mem1')).not.toBeNull(); // touches it

    // Past where the ORIGINAL stamp would have expired; the touch moved it.
    advance(2000);
    expect(cache.sweepExpired()).toBe(0);
    expect(cache.getByMemoryId('mem1')).not.toBeNull();

    // ...but it is not immortal: stop using it and it goes.
    advance(DEFAULT_SESSION_KEY_TTL_MS + 1000);
    expect(cache.sweepExpired()).toBe(1);
  });

  it('expiry does not depend on any session having ended — the whole point', () => {
    // No end, no reap, no lifecycle event of any kind: the cache expires it on
    // its own clock, which is what makes it independent of #1114's removal.
    cache.set('live-session', 'mem1', key(1), { memoryClass: 'private' });
    advance(DEFAULT_SESSION_KEY_TTL_MS + 1);
    expect(cache.sweepExpired()).toBe(1);
    expect(cache.hasMemory('mem1')).toBe(false);
  });

  it('releases the session references too, not just the key', () => {
    // A stale sessionToMemories entry would leak unboundedly even after the
    // key itself was dropped — the same shape of leak, one map over.
    cache.set('s1', 'mem1', key(1), { memoryClass: 'private' });
    advance(DEFAULT_SESSION_KEY_TTL_MS + 1);
    cache.sweepExpired();
    // evict() on the swept session must be a clean no-op, which it can only be
    // if the reverse index was cleaned.
    cache.evict('s1');
    expect(cache.refCount('mem1')).toBe(0);
  });

  it('evicts one memory without touching another that is still in use', () => {
    cache.set('s1', 'stale', key(1), { memoryClass: 'private' });
    advance(DEFAULT_SESSION_KEY_TTL_MS - 1000);
    cache.set('s2', 'fresh', key(2), { memoryClass: 'private' });
    // Now past `stale`'s window but well inside `fresh`'s.
    advance(2000);
    expect(cache.sweepExpired()).toBe(1);
    expect(cache.hasMemory('stale')).toBe(false);
    expect(cache.hasMemory('fresh')).toBe(true);
  });

  it('honours a configured TTL', () => {
    process.env.SESSION_KEY_CACHE_TTL_MS = String(HOUR);
    cache.set('s1', 'mem1', key(1), { memoryClass: 'private' });
    advance(30 * 60_000);
    expect(cache.sweepExpired()).toBe(0);
    advance(HOUR);
    expect(cache.sweepExpired()).toBe(1);
  });

  it('a shared memory survives until the whole ENTRY goes idle, not per session', () => {
    // Two sessions on one memory (phone + laptop). The key is one entry with a
    // refcount, so the clock belongs to the entry.
    cache.set('s1', 'mem1', key(1), { memoryClass: 'private' });
    cache.set('s2', 'mem1', key(1), { memoryClass: 'private' });
    expect(cache.refCount('mem1')).toBe(2);
    advance(DEFAULT_SESSION_KEY_TTL_MS + 1);
    expect(cache.sweepExpired()).toBe(1);
    expect(cache.refCount('mem1')).toBe(0);
  });
});

describe('the sweep has its OWN loop (#1120 review)', () => {
  it('evicts on its own timer, with no reaper involved', async () => {
    // The first draft swept inside the session reaper's tick. That loop is
    // gated on DISABLE_SESSION_REAPER, so a deployment with the reaper off got
    // no key eviction at all — SESSION_KEY_CACHE_TTL_MS silently inert and
    // keys immortal, which is the exact defect #1114 set out to remove
    // surviving in the one configuration nobody would check.
    //
    // An eviction policy for key material must not be reachable through
    // another subsystem's off switch. This test drives the loop directly, so
    // it fails if the sweep is ever folded back into someone else's tick.
    globalCache.clear();
    globalCache.set('s1', 'mem1', key(9), { memoryClass: 'private' });
    expect(globalCache.hasMemory('mem1')).toBe(true);

    const loop = startSessionKeySweepLoop(10);
    try {
      advance(DEFAULT_SESSION_KEY_TTL_MS + 1000);
      await vi.advanceTimersByTimeAsync(30);
      expect(globalCache.hasMemory('mem1')).toBe(false);
    } finally {
      loop.stop();
      globalCache.clear();
    }
  });
});

/** `source` without its comments. A `//` that follows a `:` is left alone, so a URL in a string is not cut. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(?<!:)\/\/[^\n]*/g, '');
}

/** The index of the `}` that closes the `{` at `open` (or the end of the text when it never closes). */
function closingBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}' && (depth -= 1) === 0) return i;
  }
  return text.length - 1;
}

/** Names that may be followed by `(...) {` without being a method shorthand: the control-flow statements. */
const NOT_METHODS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'function', 'return', 'await']);

/**
 * `text` with every method shorthand blanked, `{ async go() { ... } }` and `{ go() { ... } }`, which have neither a `function`
 * nor an `=>` token for `withoutNestedFunctions` to find (#7996). A method is a name, a parenthesised parameter list and a
 * block; a control-flow statement has the same shape, so those names are skipped.
 */
function withoutMethodShorthands(text: string): string {
  let out = text;
  const head = /(?<![.\w$])(?:(?:async|get|set)\s+)?\*?\s*([A-Za-z_$][\w$]*)\s*\(/g;
  for (let from = 0; ; ) {
    head.lastIndex = from;
    const found = head.exec(out);
    if (!found) return out;
    from = found.index + found[0].length;
    if (NOT_METHODS.has(found[1]!)) continue;
    let depth = 1;
    let i = from;
    for (; i < out.length && depth > 0; i += 1) {
      if (out[i] === '(') depth += 1;
      else if (out[i] === ')') depth -= 1;
    }
    const open = /^\s*\{/.exec(out.slice(i));
    if (!open) continue;
    const brace = i + open[0].length - 1;
    out = `${out.slice(0, found.index)} ${out.slice(closingBrace(out, brace) + 1)}`;
    from = found.index + 1;
  }
}

/**
 * `body` with every nested function blanked: a `function` expression and an arrow, with a block or an expression body. An
 * `await` inside one belongs to that function, not to the loop, so it must not count as the loop's own (#7718 F1).
 */
function withoutNestedFunctions(body: string): string {
  let out = withoutMethodShorthands(body);
  const fn = /\bfunction\b[^{]*|=>\s*/g;
  for (;;) {
    fn.lastIndex = 0;
    const found = fn.exec(out);
    if (!found) return out;
    const at = found.index + found[0].length;
    let end: number;
    if (out[at] === '{') end = closingBrace(out, at) + 1;
    else {
      // An expression body runs to the `;` or the unmatched `)` that ends it.
      let depth = 0;
      end = out.length;
      for (let i = at; i < out.length; i += 1) {
        if (out[i] === '(') depth += 1;
        else if (out[i] === ')' && (depth -= 1) < 0) { end = i; break; }
        else if (out[i] === ';' && depth === 0) { end = i; break; }
      }
    }
    out = `${out.slice(0, found.index)} ${out.slice(end)}`;
  }
}

/**
 * #7558 / #7618 / #7718: true when `server.ts` starts each of core's jobs with an awaited `job.start()` inside the loop over
 * `moduleManifests.core.jobs`: the jobs after that loop start only once the embedding-obligation check has finished.
 * The loop is found by its header, not by the first mention of the jobs (#7618 F4), and the `await` must be on the
 * `job.start()` call itself, not on some other start near it (F1). Comments are dropped first, and an `await` inside a nested
 * function does not count (#7718 F1: a detached `void (async () => { await job.start(); })()` does not hold up the next jobs).
 * The body is read loosely: a reformat that keeps the await passes, a loop that is gone or has lost its await does not.
 */
function loopAwaitsEachStart(source: string): boolean {
  const server = withoutComments(source);
  const header = /for\s*\(\s*const\s+job\s+of\s+moduleManifests\.core\.jobs\s*\)\s*/.exec(server);
  if (!header) return false;
  const rest = server.slice(header.index + header[0].length);
  const body = rest.startsWith('{') ? rest.slice(0, closingBrace(rest, 0) + 1) : rest.slice(0, Math.max(rest.indexOf(';') + 1, 0));
  return /\bdisabledReason\(\)[\s\S]*?\bawait\s+job\.start\(\)/.test(withoutNestedFunctions(body));
}

describe('the sweep is actually WIRED, and not behind the reaper switch', () => {
  /**
   * A source-level assertion, and the reason it is worth one: the defect Codex
   * found on #1120 was not in the sweep — it was in WHERE the sweep was
   * started. Every behavioural test above passes with the loop never started
   * at all, because they drive it directly. So the only thing that can catch a
   * regression here is a check on the wiring itself.
   *
   * Two properties, and the second is the one that was wrong:
   *   1. the loop is started in the server bootstrap at all;
   *   2. it is NOT inside the `DISABLE_SESSION_REAPER` branch — an eviction
   *      policy for key material must not be reachable through another
   *      subsystem's off switch.
   */
  // #6896: the sweep is one of `core`'s jobs (`jobs/coreJobs.ts`), which the server starts in one loop. Both
  // properties are checked where the wiring now is.
  it('server bootstrap starts it: a core job that calls the loop, and the server starts core\'s jobs', async () => {
    const { readFileSync } = await import('node:fs');
    const { coreJobs } = await import('../jobs/coreJobs.js');
    const job = coreJobs.find((j) => j.name === 'sessionKeySweep');
    expect(job).toBeDefined();
    const jobs = readFileSync(new URL('../jobs/coreJobs.ts', import.meta.url), 'utf8');
    const entry = jobs.slice(jobs.indexOf("name: 'sessionKeySweep'"), jobs.indexOf("name: 'embeddingWorker'"));
    expect(entry).toContain('startSessionKeySweepLoop()');
    const server = readFileSync(new URL('../../../composition/server.ts', import.meta.url), 'utf8');
    // The loop over core's jobs, read loosely: a reformat must not break it, a loop that is gone must. It pins the
    // `await` too (#7558): the embedding worker's start is awaited, and the jobs after this loop start only once the
    // embedding-obligation check has finished; a bare `job.start()` would let them start before it.
    expect(server).toContain('moduleManifests.core.jobs');
    expect(loopAwaitsEachStart(server)).toBe(true);
  });

  // #7618, #7718: the `await` pin read against small synthetic sources, so a reformat of `server.ts` cannot turn a case red.
  // Refused: a loop that drops its await (even with an awaited start of something else after it), and a loop whose only
  // `await job.start()` is in a comment or inside a detached function. Accepted: the real bootstrap, an earlier mention of
  // the jobs with the loop's await kept, and a reformatted loop that keeps its await.
  describe('the await pin on the loop over core\'s jobs (#7618, #7718)', () => {
    const real = async () => (await import('node:fs')).readFileSync(new URL('../../../composition/server.ts', import.meta.url), 'utf8');
    const HEADER = 'for (const job of moduleManifests.core.jobs)';
    /** A stand-in for `server.ts`: the loop over core's jobs with the given body, then a start of something else. */
    const loopWith = (body: string, before = '') => `${before}${HEADER} {\n  ${body}\n}\nawait somethingElse.start();\n`;
    const AWAITED = 'if (job.disabledReason() === null) await job.start();';
    const BARE = 'if (job.disabledReason() === null) job.start();';

    it('the real bootstrap passes', async () => {
      expect(loopAwaitsEachStart(await real())).toBe(true);
    });

    it('the real bootstrap with core\'s loop dropping its await is refused (the header keeps the edit off another module\'s loop, #6899)', async () => {
      const source = await real();
      const from = `${HEADER} {\n    ${AWAITED}`;
      expect(source.split(from).length - 1, `the fixture must apply exactly once: ${from}`).toBe(1);
      expect(loopAwaitsEachStart(source.replace(from, `${HEADER} {\n    ${BARE}`))).toBe(false);
    });

    it('a loop that awaits each start passes', () => {
      expect(loopAwaitsEachStart(loopWith(AWAITED))).toBe(true);
    });

    it('a loop that drops its await is refused, even with an awaited start of something else after it', () => {
      expect(loopAwaitsEachStart(loopWith(BARE))).toBe(false);
    });

    it('an earlier mention of the jobs does not move the window off the loop', () => {
      const before = `// moduleManifests.core.jobs are started below.\n${'// filler\n'.repeat(40)}`;
      expect(loopAwaitsEachStart(loopWith(AWAITED, before))).toBe(true);
      expect(loopAwaitsEachStart(loopWith(BARE, before))).toBe(false);
    });

    it('a reformatted loop that still awaits the start passes', () => {
      expect(loopAwaitsEachStart(loopWith('if (job.disabledReason() === null) {\n    await job.start();\n  }'))).toBe(true);
    });

    it('an await that is only in a comment is refused (#7718 F1)', () => {
      expect(loopAwaitsEachStart(loopWith(`${BARE} // await job.start();`))).toBe(false);
      expect(loopAwaitsEachStart(loopWith(`${BARE}\n  /* if (job.disabledReason() === null) await job.start(); */`))).toBe(false);
    });

    it('an await inside a detached function is refused (#7718 F1)', () => {
      expect(loopAwaitsEachStart(loopWith('if (job.disabledReason() === null) void (async () => { await job.start(); })();'))).toBe(false);
      expect(loopAwaitsEachStart(loopWith('if (job.disabledReason() === null) void (async () => await job.start())();'))).toBe(false);
      expect(loopAwaitsEachStart(loopWith('if (job.disabledReason() === null) void (async function () { await job.start(); })();'))).toBe(false);
    });

    it('an await inside a method shorthand is refused (#7996)', () => {
      const method = (m: string) => `if (job.disabledReason() === null) { const o = { ${m} }; void o.go(); }`;
      expect(loopAwaitsEachStart(loopWith(method('async go() { await job.start(); }')))).toBe(false);
      expect(loopAwaitsEachStart(loopWith(method('async *go() { await job.start(); }')))).toBe(false);
      expect(loopAwaitsEachStart(loopWith(method('go(a = f(1)) { return async () => { await job.start(); }; }')))).toBe(false);
    });

    it('a control-flow block and the awaited start next to a method are still read as the loop\'s own', () => {
      expect(loopAwaitsEachStart(loopWith('if (job.disabledReason() === null) {\n    await job.start();\n  }'))).toBe(true);
      expect(loopAwaitsEachStart(loopWith('if (job.disabledReason() === null) { const o = { go() { return 1; } }; void o.go(); await job.start(); }'))).toBe(true);
      expect(loopAwaitsEachStart(loopWith('try { if (job.disabledReason() === null) await job.start(); } catch (e) { throw e; }'))).toBe(true);
    });
  });

  it('is not behind the reaper switch: outside tests it runs with DISABLE_SESSION_REAPER=true', async () => {
    const { vi } = await import('vitest');
    const { coreJobs } = await import('../jobs/coreJobs.js');
    const job = coreJobs.find((j) => j.name === 'sessionKeySweep')!;
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DISABLE_SESSION_REAPER', 'true');
    try {
      expect(job.disabledReason()).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('an expired key is not resurrected by reading it (#1120 review)', () => {
  it('a read past the TTL returns null and drops the entry, rather than touching it', async () => {
    // The hole: touching before checking meant a caller polling SLOWER than the
    // TTL but FASTER than the sweep kept key material resident indefinitely,
    // while every single idle gap exceeded the promise. The sweep is a
    // background convenience; a TTL has to hold at the point of USE.
    const c = new SessionKeyCache();
    c.set('s1', 'mem1', key(3), { memoryClass: 'private' });

    advance(DEFAULT_SESSION_KEY_TTL_MS + 1000);
    expect(c.getByMemoryId('mem1')).toBeNull();
    expect(c.hasMemory('mem1')).toBe(false);
    // Dropped, not merely hidden: a later sweep has nothing left to find.
    expect(c.sweepExpired()).toBe(0);
    expect(c.refCount('mem1')).toBe(0);
  });

  it('polling slower than the TTL cannot keep a key alive forever', async () => {
    // The scenario stated directly, because it is the one that motivated the
    // finding and it is invisible in a single-read test.
    process.env.SESSION_KEY_CACHE_TTL_MS = String(60_000); // 1 min, well under any sweep
    const c = new SessionKeyCache();
    c.set('s1', 'mem1', key(4), { memoryClass: 'private' });

    for (let i = 0; i < 3; i++) {
      advance(90_000); // every gap exceeds the TTL
      expect(c.getByMemoryId('mem1'), `read ${i}`).toBeNull();
    }
  });

  it('CONTROL: polling FASTER than the TTL does keep it alive', async () => {
    // Without this, "expire on read" could have been implemented as "always
    // expire", and the suite above would not notice.
    process.env.SESSION_KEY_CACHE_TTL_MS = String(60_000);
    const c = new SessionKeyCache();
    c.set('s1', 'mem1', key(5), { memoryClass: 'private' });
    for (let i = 0; i < 5; i++) {
      advance(30_000);
      expect(c.getByMemoryId('mem1'), `read ${i}`).not.toBeNull();
    }
  });
});

describe('the TTL default inherits the deployment\'s idle tuning (#1120 review)', () => {
  it('a deployment that lengthened its idle window keeps its key retention', async () => {
    // The regression this pins: a fixed 24h default silently SHORTENED
    // retention for a fleet on a 48h window — which is the configuration we
    // believe production runs — and silently LENGTHENED it for anyone on a
    // short window, holding key material well past what they had chosen.
    process.env.SESSION_IDLE_WINDOW_DEVELOPER_MS = String(48 * HOUR);
    const c = new SessionKeyCache();
    c.set('s1', 'mem1', key(7), { memoryClass: 'private' });

    // NOTE: probe with sweepExpired/refCount, never getByMemoryId — a read
    // REFRESHES the clock by design, so reading between advances measures the
    // gap since the probe rather than since the last real use. That is the
    // same broken ruler this suite already fixed once.
    advance(30 * HOUR); // past the old fixed 24h default
    expect(c.sweepExpired()).toBe(0);
    expect(c.refCount('mem1')).toBe(1);

    advance(20 * HOUR); // now past 48h since last use
    expect(c.sweepExpired()).toBe(1);
    expect(c.refCount('mem1')).toBe(0);
  });

  it('an explicit SESSION_KEY_CACHE_TTL_MS still wins over the inherited value', async () => {
    process.env.SESSION_IDLE_WINDOW_MS = String(48 * HOUR);
    process.env.SESSION_KEY_CACHE_TTL_MS = String(HOUR);
    const c = new SessionKeyCache();
    c.set('s1', 'mem1', key(8), { memoryClass: 'private' });
    advance(2 * HOUR);
    expect(c.getByMemoryId('mem1')).toBeNull();
  });

  it('with nothing configured it is unchanged at 24h', async () => {
    const c = new SessionKeyCache();
    c.set('s1', 'mem1', key(9), { memoryClass: 'private' });
    advance(23 * HOUR);
    expect(c.sweepExpired()).toBe(0);
    advance(2 * HOUR);
    expect(c.sweepExpired()).toBe(1);
  });
});

describe('the sweep cadence follows the TTL (#1120 review)', () => {
  it('a short TTL is swept promptly, not on a fixed 15-minute tick', async () => {
    // "Cannot be used" and "is not in process memory" are different promises,
    // and for key material it is the second one the contract advertises. A
    // fixed tick left an expired key resident for up to 15 minutes past its
    // retention window whenever the TTL was configured shorter than that.
    process.env.SESSION_KEY_CACHE_TTL_MS = String(60_000); // 1 minute
    globalCache.clear();
    globalCache.set('s1', 'mem1', key(11), { memoryClass: 'private' });

    const loop = startSessionKeySweepLoop();
    try {
      // Past the TTL, and well inside the OLD fixed 15-minute cadence.
      advance(90_000);
      await vi.advanceTimersByTimeAsync(90_000);
      // Gone from the map itself, not merely refused on read.
      expect(globalCache.refCount('mem1')).toBe(0);
    } finally {
      loop.stop();
      globalCache.clear();
    }
  });

  it('stop() is honoured even between scheduled ticks', async () => {
    // Self-rescheduling timers are easy to leak: a cancelled interval stays
    // cancelled, a chain of setTimeouts has to be told.
    globalCache.clear();
    globalCache.set('s1', 'mem1', key(12), { memoryClass: 'private' });
    const loop = startSessionKeySweepLoop();
    loop.stop();
    advance(DEFAULT_SESSION_KEY_TTL_MS + 60_000);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    // Stopped means stopped: nothing swept it.
    expect(globalCache.refCount('mem1')).toBe(1);
    globalCache.clear();
  });
});
