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
const actions = () => db.registryAdminAction.findMany({ orderBy: { createdAt: 'asc' } });

let who: Awaited<ReturnType<typeof setUp>>;
beforeEach(async () => {
  lines = [];
  who = await setUp(true);
  restoreLog = redirectLogOutput((l) => lines.push(l), 'debug');
});
afterEach(() => { restoreLog(); leaveFake(); });

describe('suspendIdentityFromHere', () => {
  it('suspends: the registry shows the identity suspended, the flag is set, an action row names the actor, and the change is pushed to the other server', async () => {
    expect(await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).toEqual({ state: 'suspended' });
    expect((await b.suspended('')).ids).toContain(who.identityId);
    expect(await flag(who.person)).not.toBeNull();
    expect(await actions()).toMatchObject([{ actorUserId: who.admin, action: 'suspend', targetUserId: who.person }]);
    expect(ctx.fake.pendingPush('b')).toHaveLength(1);
  });

  it('lifts: the registry shows it active, the flag is cleared, a second action row is written', async () => {
    await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    expect(await unsuspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).toEqual({ state: 'active' });
    expect((await b.suspended('')).ids).not.toContain(who.identityId);
    expect(await flag(who.person)).toBeNull();
    expect((await actions()).map((a) => a.action)).toEqual(['suspend', 'unsuspend']);
  });

  it("lifting while another server's suspension stands keeps the flag, and the answer says suspended", async () => {
    await b.suspend(who.identityId);
    await suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person });
    expect(await unsuspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).toEqual({ state: 'suspended' });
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
    expect(await actions()).toEqual([]);
  });

  it('a user with no identity id cannot be suspended this way; neither can a deleted user or the admin themselves', async () => {
    const bare = await db.user.create({ data: { email: 'bare@example.test', handle: 'bare' } });
    await expect(suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: bare.id })).rejects.toMatchObject({ extensions: { code: 'NO_IDENTITY' } });
    await db.user.update({ where: { id: who.person }, data: { deletedAt: new Date() } });
    await expect(suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    await expect(suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.admin })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(await actions()).toEqual([]);
    expect(ctx.fake.calls().filter((c) => c.path.includes('suspend'))).toEqual([]);
  });

  it('the registry down: REGISTRY_UNAVAILABLE, no flag, no action row', async () => {
    ctx.fake.setDown(true);
    await expect(suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).rejects.toMatchObject({ extensions: { code: 'REGISTRY_UNAVAILABLE' } });
    expect(await flag(who.person)).toBeNull();
    expect(await actions()).toEqual([]);
  });

  it("the registry's hourly limit answers REGISTRY_RATE_LIMITED (not REGISTRY_UNAVAILABLE), with no row", async () => {
    // The fake does not enforce the suspend limit: its own refusal body is served for this one route.
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).endsWith('/v1/identities/suspend')) {
        return new Response(JSON.stringify({ error: { code: 'RATE_LIMITED' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '3600' } });
      }
      return inner(input, init);
    }) as typeof fetch;
    await expect(suspendIdentityFromHere(db, { actorUserId: who.admin, targetUserId: who.person })).rejects.toMatchObject({ extensions: { code: 'REGISTRY_RATE_LIMITED' } });
    expect(await actions()).toEqual([]);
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
});
