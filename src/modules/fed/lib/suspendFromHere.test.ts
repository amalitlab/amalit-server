/**
 * amalit-server#8935 (S10) — suspending and lifting an identity from this server, against the registry's fake with this server (`eu`)
 * permitted and a second permitted server `b`. The local flag follows the feed (one writer, S9's `applyChanges`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RegistryClient } from '@amalit/registry-client';
import { db } from '../../../shared/integrations/db/client.js';
import { redirectLogOutput } from '../../../shared/lib/log/index.js';
import { provisionEmailUser } from '../../auth/auth/userProvision.js';
import { assertMayStartSignIn } from '../../auth/lib/registry/signInGate.js';
import { pullFeed } from './pullFeed.js';
import { suspendIdentityFromHere, unsuspendIdentityFromHere } from './suspendFromHere.js';
import { joinFake, leaveFake, startPushApp, type JoinedFake } from '../test/registryFixture.js';

let ctx: JoinedFake;
let b: RegistryClient;
let lines: string[];
// The fields every log line carries from the logger itself; the rest of a line is the event's own (#10055).
const LOGGER_KEYS = ['level', 'release', 'service', 'time'];
let restoreLog: () => void;

async function setUp(canSuspend: boolean) {
  ctx = await joinFake(undefined, { canSuspend });
  b = (await ctx.fake.addServer({ id: 'b', canSuspend: true })).client;
  const admin = await db.user.create({ data: { email: 'admin@example.test', handle: 'adm', roles: ['ADMIN'] } });
  const person = await provisionEmailUser(db, 'person@example.test');
  const identityId = (await db.user.findUniqueOrThrow({ where: { id: person.id } })).identityId!;
  return { admin: admin.id, person: person.id, identityId };
}
const flag = async (id: string) => (await db.user.findUniqueOrThrow({ where: { id } })).registrySuspendedAt;
const actions = () => db.registryAdminAction.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const outcomes = async () => (await actions()).map((a) => (a.detail as { outcome: string }).outcome);

let who: Awaited<ReturnType<typeof setUp>>;
beforeEach(async () => {
  lines = [];
  who = await setUp(true);
  restoreLog = redirectLogOutput((l) => lines.push(l), 'debug');
});
afterEach(() => { restoreLog(); leaveFake(); });

describe('suspendIdentityFromHere', () => {
  it('suspends: the registry shows the identity suspended, the flag is set, an action row names the actor, and the change is pushed to the other server', async () => {
    expect(await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).toEqual({ state: 'SUSPENDED' });
    expect((await b.suspended('')).ids).toContain(who.identityId);
    expect(await flag(who.person)).not.toBeNull();
    expect(await actions()).toMatchObject([{ actorUserId: who.admin, action: 'suspend', targetUserId: who.person, detail: { outcome: 'applied' } }]);
    expect(ctx.fake.pendingPush('b')).toHaveLength(1);
  });

  it('lifts: the registry shows it active, the flag is cleared, a second action row is written', async () => {
    await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    expect(await unsuspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).toEqual({ state: 'ACTIVE' });
    expect((await b.suspended('')).ids).not.toContain(who.identityId);
    expect(await flag(who.person)).toBeNull();
    expect((await actions()).map((a) => a.action)).toEqual(['suspend', 'unsuspend']);
  });

  it("lifting while another server's suspension stands keeps the flag, and the answer says suspended", async () => {
    await b.suspend(who.identityId);
    await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    expect(await unsuspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).toEqual({ state: 'SUSPENDED' });
    expect(await flag(who.person)).not.toBeNull();
  });

  it('suspending twice is fine and writes two action rows', async () => {
    await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    expect((await actions()).map((a) => a.action)).toEqual(['suspend', 'suspend']);
    expect(await flag(who.person)).not.toBeNull();
  });

  it('a server without can_suspend gets REGISTRY_NOT_PERMITTED, and nothing changes locally', async () => {
    leaveFake();
    const w = await setUp(false);
    await expect(suspendIdentityFromHere(db, { actorUserId: w.admin, targetUserId: w.person })).rejects.toMatchObject({ extensions: { code: 'REGISTRY_NOT_PERMITTED' } });
    expect(await flag(w.person)).toBeNull();
    expect(await outcomes()).toEqual(['failed']);
  });

  it('a user with no identity id cannot be suspended this way; neither can a deleted user or the admin themselves', async () => {
    const bare = await db.user.create({ data: { email: 'bare@example.test', handle: 'bare' } });
    await expect(suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: bare.id })).rejects.toMatchObject({ extensions: { code: 'NO_IDENTITY' } });
    await db.user.update({ where: { id: who.person }, data: { deletedAt: new Date() } });
    await expect(suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    await expect(suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: 'no-such-user' })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    await expect(suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.admin })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(await actions()).toEqual([]);
    expect(ctx.fake.calls().filter((c) => c.path.includes('suspend'))).toEqual([]);
  });

  it('a user deleted here since can still be lifted (the identity stays suspended at the registry until this server lifts it); unsuspending yourself is allowed', async () => {
    await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    await db.user.update({ where: { id: who.person }, data: { deletedAt: new Date() } });
    expect(await unsuspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).toEqual({ state: 'ACTIVE' });
    const self = await provisionEmailUser(db, 'self@example.test');
    await expect(unsuspendIdentityFromHere(db, { actorUserId: self.id, targetUserId: self.id })).resolves.toMatchObject({ state: expect.any(String) });
    expect((await actions()).filter((a) => a.actorUserId === self.id)).toHaveLength(1);
  });

  it('a lift the registry refuses with NOT_PERMITTED is REGISTRY_NOT_PERMITTED, and the attempt is recorded as failed', async () => {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).endsWith('/v1/identities/unsuspend')) {
        return new Response(JSON.stringify({ error: { code: 'NOT_PERMITTED' } }), { status: 403, headers: { 'content-type': 'application/json' } });
      }
      return inner(input, init);
    }) as typeof fetch;
    try {
      await expect(unsuspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).rejects.toMatchObject({ extensions: { code: 'REGISTRY_NOT_PERMITTED' } });
    } finally { globalThis.fetch = inner; }
    expect(await outcomes()).toEqual(['failed']);
  });

  it('IDENTITY_UNKNOWN on a lift is an internal error with a log line and no id', async () => {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).endsWith('/v1/identities/unsuspend')) {
        return new Response(JSON.stringify({ error: { code: 'IDENTITY_UNKNOWN' } }), { status: 404, headers: { 'content-type': 'application/json' } });
      }
      return inner(input, init);
    }) as typeof fetch;
    try {
      await expect(unsuspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).rejects.toThrow('does not know the identity');
    } finally { globalThis.fetch = inner; }
    expect(lines.join('\n')).toContain('fed.suspend.identity_unknown');
    expect(lines.join('\n')).not.toContain(who.identityId);
    expect(await flag(who.person)).toBeNull();
  });

  it('the registry down: REGISTRY_UNAVAILABLE, no flag, the attempt recorded as unknown (the registry may have applied it)', async () => {
    ctx.fake.setDown(true);
    await expect(suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).rejects.toMatchObject({ extensions: { code: 'REGISTRY_UNAVAILABLE' } });
    expect(await flag(who.person)).toBeNull();
    expect(await outcomes()).toEqual(['unknown']);
  });

  it("the registry's hourly limit answers REGISTRY_RATE_LIMITED (not REGISTRY_UNAVAILABLE), the attempt recorded as failed", async () => {
    // The fake does not enforce the suspend limit: its own refusal body is served for this one route.
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).match(/\/v1\/identities\/(un)?suspend$/)) {
        return new Response(JSON.stringify({ error: { code: 'RATE_LIMITED' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '3600' } });
      }
      return inner(input, init);
    }) as typeof fetch;
    try {
      await expect(suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).rejects.toMatchObject({ extensions: { code: 'REGISTRY_RATE_LIMITED' } });
      await expect(unsuspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).rejects.toMatchObject({ extensions: { code: 'REGISTRY_RATE_LIMITED' } });
    } finally { globalThis.fetch = inner; }
    expect(await outcomes()).toEqual(['failed', 'failed']);
    expect(await flag(who.person)).toBeNull();
  });

  it('on a server set to block, the suspended user cannot start a new sign-in', async () => {
    await assertMayStartSignIn(db, who.person);
    await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    await expect(assertMayStartSignIn(db, who.person)).rejects.toMatchObject({ extensions: { code: 'ACCOUNT_SUSPENDED' } });
  });

  it('holds no identity id in the action table, a log line, or any URL (the id is in a POST body only)', async () => {
    await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    await unsuspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    expect(JSON.stringify(await actions())).not.toContain(who.identityId);
    expect(lines.join('\n')).not.toContain(who.identityId);
    for (const url of ctx.requests) expect(url).not.toContain(who.identityId);
  });
});

describe('the flag follows the feed (one writer)', () => {
  it('a failed pull leaves the flag to the push, and a push applied before the pull is not undone by it', async () => {
    ctx.fake.failNext('/v1/identities/changes', 'network');
    await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    expect(await flag(who.person)).toBeNull();
    const app = await startPushApp();
    try {
      expect((await app.post({ changes: ctx.fake.pendingPush('eu') })).status).toBe(204);
    } finally { await app.close(); }
    expect(await flag(who.person)).not.toBeNull();
    await pullFeed(db);
    expect(await flag(who.person)).not.toBeNull();
  });

  it("another server's suspension that lands right after an unsuspend is never wiped by it", async () => {
    await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    await unsuspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    expect(await flag(who.person)).toBeNull();
    await b.suspend(who.identityId);
    await pullFeed(db);
    expect(await flag(who.person)).not.toBeNull();
    await pullFeed(db);
    expect(await flag(who.person)).not.toBeNull();
  });

  it('this code never writes the flag itself: with the feed silenced, the flag stays as it was', async () => {
    ctx.fake.failNext('/v1/identities/changes', 'internal');
    await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    expect(await flag(who.person)).toBeNull();
  });

  it('an unsuspend answered active never clears the flag itself: with the feed silenced, the flag stays set (the wipe of the gate condition)', async () => {
    await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    expect(await flag(who.person)).not.toBeNull();
    ctx.fake.failNext('/v1/identities/changes', 'internal');
    expect(await unsuspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).toEqual({ state: 'ACTIVE' });
    expect(await flag(who.person)).not.toBeNull();
    await pullFeed(db);
    expect(await flag(who.person)).toBeNull();
  });
});

describe('#10020 (8), #10055 an outcome that cannot be recorded', () => {
  // This test swaps `globalThis.fetch` and deletes EVERY action row while the registry call is in flight: it is fine only while the file runs serially
  // (no other test of the file may be in the middle of a call or reading action rows), as it does today.
  // The ids of the action rows the swap deleted: the line must name none of them (#10089).
  let deletedRowIds: string[] = [];
  const lose = async (path: string, run: () => Promise<unknown>) => {
    const inner = globalThis.fetch;
    deletedRowIds = [];
    // The action row disappears while the registry call is in flight, so recording its outcome finds no row.
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).endsWith(path)) {
        deletedRowIds = (await db.registryAdminAction.findMany({ select: { id: true } })).map((r) => r.id);
        await db.registryAdminAction.deleteMany();
      }
      return inner(input, init);
    }) as typeof fetch;
    try { return await run(); } finally { globalThis.fetch = inner; }
  };

  it.each([
    ['suspend', 'SUSPENDED', '/v1/identities/suspend', 'applied'],
    ['unsuspend', 'ACTIVE', '/v1/identities/unsuspend', 'applied'],
  ] as const)('%s: logs fed.suspend.outcome_not_recorded as one warn line with exactly these keys, naming no id, and the mutation still answers', async (action, state, path, outcome) => {
    if (action === 'unsuspend') await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    const act = action === 'suspend' ? suspendIdentityFromHere : unsuspendIdentityFromHere;
    lines.length = 0;
    expect(await lose(path, () => act(db, { actorUserId: who.admin, targetUserId: who.person }))).toEqual({ state });
    const found = lines.filter((l) => l.includes('fed.suspend.outcome_not_recorded'));
    expect(found).toHaveLength(1);
    const parsed = JSON.parse(found[0]!) as Record<string, unknown>;
    // A field written under a logger's own key is written twice (the logger's, then the call's) and `JSON.parse` keeps the last, so the
    // parsed keys cannot show it: count each logger key in the raw line (#10089, the mutant `service: row.id`).
    for (const key of LOGGER_KEYS) expect(found[0]!.split(`"${key}":`).length - 1, `"${key}" occurs once`).toBe(1);
    expect(parsed).toMatchObject({ service: 'amalit-server' });
    // The exact key set of the event's own fields: a field added to the line (an actor, a target, an action row id) fails this, not only the ids checked below.
    expect(Object.keys(parsed).filter((k) => !LOGGER_KEYS.includes(k)).sort()).toEqual(['action', 'event', 'outcome']);
    expect(parsed).toMatchObject({ event: 'fed.suspend.outcome_not_recorded', action, outcome, level: 'warn' });
    expect(deletedRowIds.length).toBeGreaterThan(0); // the action's own row, and for an unsuspend the suspend's before it
    for (const id of [who.identityId, who.person, who.admin, ...deletedRowIds]) expect(found[0]).not.toContain(id);
  });
});
