/**
 * amalit-server#10054 (follow-ups of #10025, #10020 items 2 and 3), the fed half:
 *
 * - `pullFeed`'s `throwIfAborted` at the top of its loop is kept and pinned (LOCAL F2 / SECURITY F2): after an abort during a full page's
 *   apply, no further page is asked for. The check after the answer does not cover this: it runs before the apply, and the abort lands after it.
 * - The pull after a suspend is bounded by `SUSPEND_PULL_WITHIN_MS` (5 s) when the caller gives no `pullWithinMs` (LOCAL F3): one row through the default.
 * - `within` clears its timer when `run` throws synchronously (BLIND F2): the call is inside the `try`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { redirectLogOutput } from '../../../shared/lib/log/index.js';
import { provisionEmailUser } from '../../auth/auth/userProvision.js';
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';
import { pullFeed } from './pullFeed.js';
import { SUSPEND_PULL_WITHIN_MS, suspendIdentityFromHere } from './suspendFromHere.js';
import { within } from './within.js';
import { cursorOf, identityOf, joinFake, leaveFake, scriptedFeed, setCursor, type JoinedFake } from '../test/registryFixture.js';

afterEach(() => { vi.useRealTimers(); leaveFake(); });

describe('#10054 (1) pullFeed asks for no further page after an abort', () => {
  it('aborted while a full page is being applied: the page finishes, no second page is asked for, and the pull rejects', async () => {
    const ctx: JoinedFake = await joinFake(scriptedFeed((since) => ({
      changes: since === 0 ? Array.from({ length: 1000 }, (_, i) => ({ seq: i + 1, id: identityOf(910_000 + i), change: 'suspended' as const })) : [],
      last: 1000,
    })));
    await setCursor(0);
    const controller = new AbortController();
    const aborted = new Error('aborted by the test');
    // The first apply transaction is the moment after the answer was read and checked: abort there, as a time limit would.
    const aborting = new Proxy(db, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop !== '$transaction' || typeof value !== 'function') return value;
        return (...args: unknown[]) => { controller.abort(aborted); return (value as (...a: unknown[]) => unknown).apply(target, args); };
      },
    }) as PrismaClient;
    // The abort itself (what `throwIfAborted` raises), not any error: a failed proxied transaction must not pass this row (#10083, BLIND F1 on #10065).
    await expect(pullFeed(aborting, { signal: controller.signal })).rejects.toBe(aborted);
    expect(ctx.requests.filter((r) => r.startsWith('GET /v1/identities/changes'))).toEqual(['GET /v1/identities/changes?since=0']);
    // The answer in hand was applied (the apply is not stopped); the rest is the next pull's.
    expect(await cursorOf()).toBe(1000);
  }, 60_000);
});

describe('#10054 (2) the pull after a suspend is bounded by SUSPEND_PULL_WITHIN_MS by default', () => {
  it('is five seconds', () => {
    expect(SUSPEND_PULL_WITHIN_MS).toBe(5_000);
  });

  it('with no pullWithinMs, a pull that hangs holds the mutation for the default bound, then the mutation answers and logs pull_failed', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let hang = false;
    await joinFake(async (real) => { if (hang) await held; return real; }, { canSuspend: true });
    const admin = (await db.user.create({ data: { email: 'admin10054@example.test', handle: 'adm10054', roles: ['ADMIN'] } })).id;
    const person = (await provisionEmailUser(db, 'person10054@example.test')).id;
    const lines: string[] = [];
    const restore = redirectLogOutput((l) => lines.push(l), 'debug');
    hang = true;
    try {
      const started = Date.now();
      expect(await suspendIdentityFromHere(db, { actorUserId: admin, targetUserId: person })).toEqual({ state: 'suspended' });
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(SUSPEND_PULL_WITHIN_MS - 50);
      expect(took).toBeLessThan(SUSPEND_PULL_WITHIN_MS + 3_000);
      expect(lines.join('\n')).toContain('fed.suspend.pull_failed');
    } finally { hang = false; release(); restore(); }
  }, 20_000);
});

describe('#10054 (4) within clears its timer when run throws synchronously', () => {
  it('rejects with the thrown error and leaves no timer behind (no late abort, no unhandled RegistryUnavailable)', async () => {
    vi.useFakeTimers();
    const boom = new Error('thrown before any await');
    let seen: AbortSignal | undefined;
    await expect(within(1_000, (signal) => { seen = signal; throw boom; })).rejects.toBe(boom);
    expect(vi.getTimerCount()).toBe(0);
    expect(seen?.aborted).toBe(false);
  });

  it('still answers RegistryUnavailable at the limit for a call that never ends, and aborts its signal', async () => {
    vi.useFakeTimers();
    let seen: AbortSignal | undefined;
    const answer = within(1_000, (signal) => { seen = signal; return new Promise<never>(() => {}); });
    const settled = expect(answer).rejects.toBeInstanceOf(RegistryUnavailable);
    await vi.advanceTimersByTimeAsync(1_000);
    await settled;
    expect(seen?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
