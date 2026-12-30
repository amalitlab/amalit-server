/**
 * amalit-server#8929 (S9, items 3 and 5) — `POST /fed/push`: how a server takes the registry's push of change tokens. The route is
 * mounted on a bare app with the JSON parser the server's frame gives it; the registry is the shared fake. A token's signature is
 * the only authentication, so every test that expects a refusal also expects that nothing was applied and no cursor moved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { refreshDirectory, resetUnknownKidThrottleForTests } from './directoryCopy.js';
import {
  ageDirectory, ageWord, cursorOf, identityOf, joinFake, leaveFake, pendingLinkFor, setCursor, startPushApp, userWithIdentity, type JoinedFake,
} from '../test/registryFixture.js';

let ctx: JoinedFake;
let app: Awaited<ReturnType<typeof startPushApp>>;
const post = (body: unknown) => app.post(body);

const suspendedAt = async (id: string) => (await db.user.findFirstOrThrow({ where: { identityId: id } })).registrySuspendedAt;

beforeEach(async () => {
  ctx = await joinFake();
  resetUnknownKidThrottleForTests();
  app = await startPushApp();
  await refreshDirectory(db);
});
afterEach(async () => {
  await app.close();
  vi.restoreAllMocks();
  leaveFake();
});

/** Changes the fake has made: blocks each id in turn, so change n is the n-th block. */
function block(...ids: string[]): void {
  for (const id of ids) ctx.fake.blockIdentity(id, 'suspended');
}

describe('what a push does to an id this server holds', () => {
  it('`suspended` for an id held sets the flag, and `lifted` clears it', async () => {
    const id = identityOf(1);
    await userWithIdentity(id, 'held1');
    await setCursor(0);
    block(id);
    expect((await db.registryState.findUniqueOrThrow({ where: { id: 1 } })).lastRegistryWordAt).toBeNull();
    expect((await post({ changes: ctx.fake.pendingPush('eu') })).status).toBe(204);
    expect(await suspendedAt(id)).not.toBeNull();
    expect(await cursorOf()).toBe(1);
    // a push the registry made is word from it: the silence clock restarts
    expect((await db.registryState.findUniqueOrThrow({ where: { id: 1 } })).lastRegistryWordAt).not.toBeNull();

    ctx.fake.unblockIdentity(id);
    const [lifted] = ctx.fake.pendingPush('eu').slice(-1);
    expect((await post({ changes: [lifted] })).status).toBe(204);
    expect(await suspendedAt(id)).toBeNull();
    expect(await cursorOf()).toBe(2);
  });

  it('a push for an id not held stores only the cursor, and gets the same 204 (byte for byte)', async () => {
    const held = identityOf(1);
    const stranger = identityOf(2);
    await userWithIdentity(held, 'held2');
    await setCursor(0);
    block(held, stranger);
    const [forHeld, forStranger] = ctx.fake.pendingPush('eu');
    const a = await post({ changes: [forHeld] });
    const b = await post({ changes: [forStranger] });
    const shape = async (r: Response) => ({
      status: r.status, body: await r.text(),
      headers: [...r.headers].filter(([k]) => !['date', 'etag', 'ratelimit', 'ratelimit-policy', 'ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset'].includes(k)),
    });
    expect(await shape(b)).toEqual(await shape(a));
    expect(a.status).toBe(204);
    expect(await db.user.count({ where: { identityId: stranger } })).toBe(0);
    expect(await cursorOf()).toBe(2);
  });

  it("a change for a pending link's id flags the pending row", async () => {
    const id = identityOf(3);
    await pendingLinkFor(id, 'jti-3');
    await setCursor(0);
    block(id);
    expect((await post({ changes: ctx.fake.pendingPush('eu') })).status).toBe(204);
    expect((await db.registryPendingLink.findUniqueOrThrow({ where: { jti: 'jti-3' } })).flaggedAt).not.toBeNull();
  });

  it('a `seq` at or below the cursor is skipped, with 204', async () => {
    const id = identityOf(4);
    await userWithIdentity(id, 'held4');
    block(id);
    const tokens = ctx.fake.pendingPush('eu');
    await setCursor(1);
    expect((await post({ changes: tokens })).status).toBe(204);
    expect(await suspendedAt(id)).toBeNull();
    expect(await cursorOf()).toBe(1);
  });
});

describe('what counts as word from the registry', () => {
  const wordAt = async () => (await db.registryState.findUniqueOrThrow({ where: { id: 1 } })).lastRegistryWordAt;

  it('a push of tokens the server already has (a replay) does not renew the registry word; a push that applies does', async () => {
    const id = identityOf(4);
    await userWithIdentity(id, 'wordhold');
    block(id);
    const tokens = ctx.fake.pendingPush('eu');
    await setCursor(1);
    await ageWord(null);
    expect((await post({ changes: tokens })).status).toBe(204);
    expect(await wordAt()).toBeNull();
    await setCursor(0);
    expect((await post({ changes: tokens })).status).toBe(204);
    expect(await wordAt()).not.toBeNull();
  });
});

describe('what a push may not do', () => {
  const held = async () => {
    const id = identityOf(5);
    await userWithIdentity(id, 'held5');
    await setCursor(0);
    return id;
  };
  const heldAndGood = async () => {
    const id = await held();
    block(id);
    return { id, good: ctx.fake.pendingPush('eu')[0]! };
  };

  it('a bad signature, another `typ` and a `revoked` key each get 401 and move no cursor, also when the bad token is the last of several good ones', async () => {
    const id = await held();
    const [h, p, s] = (await ctx.fake.forgeChange({ seq: 1, id, change: 'suspended' })).split('.');
    const badSignature = `${h}.${p}.${s!.slice(0, -4)}AAAA`;
    const otherTyp = await ctx.fake.forgeChange({ seq: 1, id, change: 'suspended', typ: 'amalit-receipt+jwt' });
    const oldKey = ctx.fake.registryKeys()[0]!.kid;
    const revoked = await ctx.fake.forgeChange({ seq: 1, id, change: 'suspended', kid: oldKey });
    ctx.fake.rotateRegistryKey();
    ctx.fake.setRegistryKeyState(oldKey, 'revoked');
    await refreshDirectory(db); // the copy now shows the old key as revoked and holds the new current one
    const good = await ctx.fake.forgeChange({ seq: 1, id, change: 'suspended' }); // signed by the new current key: it verifies
    expect((await post({ changes: [good] })).status).toBe(204); // the control: the same token alone is applied
    await db.user.update({ where: { identityId: id }, data: { registrySuspendedAt: null } });
    await setCursor(0);
    for (const bad of [badSignature, otherTyp, revoked]) {
      const res = await post({ changes: [good, bad] });
      expect(res.status).toBe(401);
      expect(await suspendedAt(id)).toBeNull();
      expect(await cursorOf()).toBe(0);
    }
  });

  it('a token that is not a JWT at all is 401 (not a 503 the registry would retry)', async () => {
    expect((await post({ changes: ['not-a-token', 'x.y'] })).status).toBe(401);
    expect(await cursorOf()).toBeNull();
  });

  it("a fault of this server's own (a damaged stored directory) is 503, not the 401 that tells the registry its token is bad", async () => {
    const token = (() => { block(identityOf(5)); return ctx.fake.pendingPush('eu'); })();
    await db.$executeRaw`UPDATE registry_state SET directory = '{"registryKeys": null}'::jsonb, directory_fetched_at = clock_timestamp() AT TIME ZONE 'UTC'`;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect((await post({ changes: token })).status).toBe(503);
    expect(await cursorOf()).toBeNull();
  });

  it('more than 100 tokens, or none, is 400', async () => {
    const { good } = await heldAndGood();
    expect((await post({ changes: [] })).status).toBe(400);
    expect((await post({ changes: Array.from({ length: 101 }, () => good) })).status).toBe(400);
    expect((await post({})).status).toBe(400);
    expect((await post({ changes: [42] })).status).toBe(400);
    expect(await cursorOf()).toBe(0);
  });

  it('the 121st call in a minute from one address is 429', async () => {
    for (let i = 0; i < 120; i += 1) expect((await post({ changes: [] })).status).toBe(400);
    expect((await post({ changes: [] })).status).toBe(429);
  });

  it('on an island the route answers 404', async () => {
    vi.stubEnv('REGISTRY_URL', '');
    vi.stubEnv('REGISTRY_SERVER_ID', '');
    vi.stubEnv('REGISTRY_SERVER_KEYRING', '');
    expect((await post({ changes: ['x'] })).status).toBe(404);
  });
});

describe('the directory copy a push is judged on', () => {
  const setup = async () => {
    const id = identityOf(7);
    await userWithIdentity(id, 'held7');
    await setCursor(0);
    block(id);
    return { id, tokens: ctx.fake.pendingPush('eu') };
  };
  const directoryFetches = () => ctx.requests.filter((r) => r === 'GET /v1/directory').length;

  it('a copy older than 5 minutes: the server fetches the directory first, then applies', async () => {
    const { id, tokens } = await setup();
    await ageDirectory(6 * 60);
    const before = directoryFetches();
    expect((await post({ changes: tokens })).status).toBe(204);
    expect(directoryFetches()).toBe(before + 1);
    expect(await suspendedAt(id)).not.toBeNull();
  });

  it('a failed fetch gives 503 and applies nothing', async () => {
    const { id, tokens } = await setup();
    await ageDirectory(6 * 60);
    ctx.fake.failNext('/v1/directory', 'network');
    expect((await post({ changes: tokens })).status).toBe(503);
    expect(await suspendedAt(id)).toBeNull();
    expect(await cursorOf()).toBe(0);
  });

  it('a copy at 4 minutes applies without a fetch', async () => {
    const { id, tokens } = await setup();
    await ageDirectory(4 * 60);
    const before = directoryFetches();
    expect((await post({ changes: tokens })).status).toBe(204);
    expect(directoryFetches()).toBe(before);
    expect(await suspendedAt(id)).not.toBeNull();
  });

  it('an unknown `kid` makes the server fetch the directory once, then the push is applied', async () => {
    const { id } = await setup();
    ctx.fake.rotateRegistryKey();
    block(identityOf(8), identityOf(9)); // two more changes, signed by the new key; the copy knows only the old one
    const tokens = ctx.fake.pendingPush('eu');
    const before = directoryFetches();
    expect((await post({ changes: tokens })).status).toBe(204);
    expect(directoryFetches()).toBe(before + 1);
    expect(await suspendedAt(id)).not.toBeNull();
    expect(await cursorOf()).toBe(3);
  });

  it('garbage under an unknown `kid` makes at most one fetch in the throttle window, and gets 401', async () => {
    await setup();
    const forged = await ctx.fake.forgeChange({ seq: 1, id: identityOf(7), change: 'suspended', kid: 'no-such-key' });
    const before = directoryFetches();
    expect((await post({ changes: [forged] })).status).toBe(401);
    expect((await post({ changes: [forged] })).status).toBe(401);
    expect(directoryFetches()).toBe(before + 1);
  });
});
