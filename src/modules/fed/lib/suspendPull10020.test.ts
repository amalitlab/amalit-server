/**
 * amalit-server#10020 item (3) (BLIND F12 on #9895): the pull `suspendIdentityFromHere` runs after the registry accepted the change is
 * bounded, and what keeps it in order against a push that arrives while it runs.
 *
 * Serialization, as built: the pull is NOT serialized against a push (the push route takes no lock, and this pull takes none around its
 * requests). What holds the order is `applyChanges`: each change is applied in its own transaction under a lock on the state row, and a
 * change at or below the cursor writes nothing. So a push that applied a newer change while the pull was in flight is not undone by the
 * older change the pull then applies.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { redirectLogOutput } from '../../../shared/lib/log/index.js';
import { provisionEmailUser } from '../../auth/auth/userProvision.js';
import { suspendIdentityFromHere, unsuspendIdentityFromHere } from './suspendFromHere.js';
import { joinFake, leaveFake, startPushApp, type JoinedFake } from '../test/registryFixture.js';

let lines: string[] = [];
let restoreLog: (() => void) | null = null;
afterEach(() => { restoreLog?.(); restoreLog = null; leaveFake(); });

/** Joins the fake with `feed` rewriting the pull's answer; an admin and a person who holds an identity. */
async function setUp(feed?: (real: Response, url: URL) => Promise<Response>) {
  const ctx: JoinedFake = await joinFake(feed, { canSuspend: true });
  const b = (await ctx.fake.addServer({ id: 'b', canSuspend: true })).client;
  const admin = (await db.user.create({ data: { email: 'admin10020@example.test', handle: 'adm10020', roles: ['ADMIN'] } })).id;
  const person = (await provisionEmailUser(db, 'person10020@example.test')).id;
  const identityId = (await db.user.findUniqueOrThrow({ where: { id: person } })).identityId!;
  lines = [];
  restoreLog = redirectLogOutput((l) => lines.push(l), 'debug');
  return { ctx, b, admin, person, identityId };
}
const flag = async (id: string) => (await db.user.findUniqueOrThrow({ where: { id } })).registrySuspendedAt;

describe('#10020 (3) the pull after a suspend is bounded', () => {
  it('a pull that hangs does not hold the mutation open: it answers within the bound, logs pull_failed, and the flag is left to the push', async () => {
    let hang = false;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const w = await setUp(async (real) => { if (hang) await held; return real; });
    hang = true;
    try {
      const started = Date.now();
      expect(await suspendIdentityFromHere(db, { actorUserId: w.admin, targetUserId: w.person }, { pullWithinMs: 300 })).toEqual({ state: 'SUSPENDED' });
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(lines.join('\n')).toContain('fed.suspend.pull_failed');
      expect(await flag(w.person)).toBeNull();
      // The hung answer arrives late: the pull that gave up does not apply it.
      hang = false;
      release();
      await new Promise((r) => setTimeout(r, 300));
      expect(await flag(w.person)).toBeNull();
      // The registry has the change; the push still sets the flag.
      expect((await w.b.suspended('')).ids).toContain(w.identityId);
      const app = await startPushApp();
      try {
        expect((await app.post({ changes: w.ctx.fake.pendingPush('eu') })).status).toBe(204);
      } finally { await app.close(); }
      expect(await flag(w.person)).not.toBeNull();
    } finally { hang = false; release(); }
  });

  it('a pull that answers in time still sets the flag before the mutation answers (the bound changes nothing then)', async () => {
    const w = await setUp();
    expect(await suspendIdentityFromHere(db, { actorUserId: w.admin, targetUserId: w.person })).toEqual({ state: 'SUSPENDED' });
    expect(await flag(w.person)).not.toBeNull();
    expect(lines.join('\n')).not.toContain('fed.suspend.pull_failed');
  });
});

describe('#10020 (3) the pull is not serialized against a push; applyChanges keeps the order', () => {
  it("a push that applies another server's newer suspension while the lift's pull is in flight is not undone by the lift the pull then applies", async () => {
    let interleave: null | (() => Promise<void>) = null;
    const w = await setUp(async (real) => {
      // The pull's answer (this server's lift) is already fetched; before the pull applies it, `b` suspends and the push applies both.
      const step = interleave;
      interleave = null;
      if (step) await step();
      return real;
    });
    await suspendIdentityFromHere(db, { actorUserId: w.admin, targetUserId: w.person });
    expect(await flag(w.person)).not.toBeNull();
    const app = await startPushApp();
    try {
      interleave = async () => {
        await w.b.suspend(w.identityId);
        expect((await app.post({ changes: w.ctx.fake.pendingPush('eu') })).status).toBe(204);
      };
      expect(await unsuspendIdentityFromHere(db, { actorUserId: w.admin, targetUserId: w.person })).toEqual({ state: 'ACTIVE' });
    } finally { await app.close(); }
    expect(interleave).toBeNull();
    // b's suspension stands at the registry, and here: the older lift the pull carried wrote nothing.
    expect((await w.b.suspended('')).ids).toContain(w.identityId);
    expect(await flag(w.person)).not.toBeNull();
  });
});
