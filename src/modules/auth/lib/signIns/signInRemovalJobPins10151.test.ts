/**
 * amalit-server#10151 (follow-up of #10088, #9907 slice B): three pins on `processDueSignInRemovals` that no test held.
 *
 * (1) A request that fails is tried once per pass and the pass goes on (mutant: drop `failed.push(claim.id)`: the same request
 *     is claimed again on every turn of the batch, the request behind it never reached).
 * (2) Only a FORBIDDEN refusal from `assertLivePlatformAdmin` means "the requester is no longer an administrator". Any other
 *     error fails the request for this pass: it stays open, with no `dropped` row (mutant: treat every error as a refusal, and a
 *     database hiccup drops a request for good, without the sign-in's owner or the administrator knowing why).
 * (3) The drop code's order: the account's states, then `REQUESTER_NOT_ADMIN`, then the notice (mutant: swap any two).
 *
 * Pins 1 and 2 need `assertLivePlatformAdmin` to fail on demand, which a real database does not do on command: it is wrapped
 * (same module, calling the real one unless a test names an administrator whose check should fail). Pin 3 runs on the real one.
 */
import { GraphQLError } from 'graphql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { processDueSignInRemovals } from './signInRemoval.js';

const hooks = vi.hoisted(() => ({ failFor: new Map<string, Error>(), calls: [] as string[] }));
vi.mock('./endAccess.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./endAccess.js')>();
  return {
    ...actual,
    assertLivePlatformAdmin: async (...args: Parameters<typeof actual.assertLivePlatformAdmin>) => {
      const actorId = args[1] as string;
      hooks.calls.push(actorId);
      const failure = hooks.failFor.get(actorId);
      if (failure) throw failure;
      return actual.assertLivePlatformAdmin(...args);
    },
  };
});

let admin: string;
let sue: string;
let errors: ReturnType<typeof vi.spyOn>;

const mkUser = async (handle: string, over: Record<string, unknown> = {}) =>
  (await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: ['READER'], googleId: `g-${handle}`, appleId: `a-${handle}`, ...over } })).id;

/** An open request past its effective time, as `requestDue` in signInRemovalJob9907.test.ts writes it. */
async function requestDue(opts: { user?: string; provider?: 'apple' | 'google'; requester?: string; hoursFromNow?: number; notice?: 'SENT' | 'FAILED' } = {}) {
  const requestId = generateId();
  const user = opts.user ?? sue;
  const provider = opts.provider ?? 'apple';
  const hours = opts.hoursFromNow ?? -1;
  const status = opts.notice ?? 'SENT';
  await db.$executeRaw`INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at, occurred_at)
    VALUES (${generateId()}, ${requestId}, 'requested', ${user}, ${provider}, ${opts.requester ?? admin}, 'administrator', 'verified by video call',
      (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(hours => ${hours}::int),
      (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(hours => ${hours}::int) - interval '7 days')`;
  await db.$executeRaw`INSERT INTO sign_in_removal_notices (request_id, provider, effective_at, status, sent_at, updated_at)
    VALUES (${requestId}, ${provider}, (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(hours => ${hours}::int),
      ${status}::"UserDeletionNoticeStatus",
      CASE WHEN ${status} = 'SENT' THEN (clock_timestamp() AT TIME ZONE 'UTC') - interval '8 days' END,
      (clock_timestamp() AT TIME ZONE 'UTC'))`;
  return requestId;
}
const terminalOf = async (requestId: string) =>
  (await db.$queryRaw<any[]>`SELECT kind, actor_kind, drop_code FROM sign_in_removal_events WHERE request_id = ${requestId} AND kind <> 'requested'`);
const userRow = () => db.user.findUniqueOrThrow({ where: { id: sue } });

beforeEach(async () => {
  vi.stubEnv('RESEND_API_KEY', 'test-key');
  vi.stubEnv('EMAIL_FROM', 'noreply@example.test');
  hooks.failFor.clear();
  hooks.calls.length = 0;
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  await cleanDb(db);
  admin = await mkUser('ada10151', { roles: ['ADMIN'] });
  sue = await mkUser('sue10151');
});
afterEach(() => { vi.unstubAllEnvs(); errors.mockRestore(); });

describe('#10151 (1) a request that fails is tried once per pass', () => {
  it('is claimed once, left open, and the request behind it still ends in the same pass', async () => {
    const failing = await mkUser('fay10151', { roles: ['ADMIN'] });
    const tom = await mkUser('tom10151');
    // The failing request is the earlier one, so it is claimed first on every turn unless the pass remembers it.
    const bad = await requestDue({ user: sue, requester: failing, hoursFromNow: -48 });
    const next = await requestDue({ user: tom, provider: 'google' });
    hooks.failFor.set(failing, new Error('connection reset'));
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    expect(hooks.calls.filter((id) => id === failing)).toHaveLength(1);
    expect(await terminalOf(bad)).toEqual([]);
    expect((await terminalOf(next)).map((e) => e.kind)).toEqual(['applied']);
    // Logged by code, once, and left for the next pass, which tries it again.
    expect(errors).toHaveBeenCalledTimes(1);
    hooks.failFor.clear();
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    expect((await terminalOf(bad)).map((e) => e.kind)).toEqual(['applied']);
  });
});

describe('#10151 (2) only FORBIDDEN means the requester is no longer an administrator', () => {
  const refusal = (code: string) => new GraphQLError('refused', { extensions: { code } });

  it('FORBIDDEN drops the request as REQUESTER_NOT_ADMIN', async () => {
    const id = await requestDue();
    hooks.failFor.set(admin, refusal('FORBIDDEN'));
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    expect(await terminalOf(id)).toEqual([{ kind: 'dropped', actor_kind: 'system', drop_code: 'REQUESTER_NOT_ADMIN' }]);
    expect((await userRow()).appleId).toBe('a-sue10151');
  });

  for (const [name, error] of [
    ['a database error', Object.assign(new Error('deadlock detected'), { code: '40P01' })],
    ['a plain error', new Error('boom')],
    ['a GraphQL error of another code', refusal('INTERNAL_SERVER_ERROR')],
    ['a GraphQL error with no code', new GraphQLError('no code')],
  ] as const) {
    it(`${name} leaves the request open: no dropped row, the sign-in kept, the next pass decides`, async () => {
      const id = await requestDue();
      hooks.failFor.set(admin, error);
      expect(await processDueSignInRemovals(db as any)).toBe(0);
      expect(await terminalOf(id)).toEqual([]);
      expect((await userRow()).appleId).toBe('a-sue10151');
      expect(errors).toHaveBeenCalledTimes(1);
      // Once the check works again the same request ends: it was never dropped.
      hooks.failFor.clear();
      expect(await processDueSignInRemovals(db as any)).toBe(1);
      expect((await terminalOf(id)).map((e) => e.kind)).toEqual(['applied']);
    });
  }
});

describe('#10151 (3) the drop code order: the account, then the requester, then the notice', () => {
  const only = async (id: string, code: string) =>
    expect(await terminalOf(id)).toEqual([{ kind: 'dropped', actor_kind: 'system', drop_code: code }]);
  const demote = () => db.user.update({ where: { id: admin }, data: { roles: ['READER'] } });

  it('a deleted account and a requester no longer an administrator: ACCOUNT_GONE', async () => {
    const id = await requestDue();
    await db.user.update({ where: { id: sue }, data: { deletedAt: new Date() } });
    await demote();
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await only(id, 'ACCOUNT_GONE');
  });

  it('a merged account and a requester no longer an administrator: ACCOUNT_MERGED', async () => {
    const id = await requestDue();
    const target = await mkUser('tgt10151');
    await db.userMerge.create({ data: { sourceUserId: sue, targetUserId: target } });
    await demote();
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await only(id, 'ACCOUNT_MERGED');
  });

  it('a suspended account and a requester no longer an administrator: ACCOUNT_SUSPENDED', async () => {
    const id = await requestDue();
    await db.user.update({ where: { id: sue }, data: { localSuspendedAt: new Date() } });
    await demote();
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await only(id, 'ACCOUNT_SUSPENDED');
  });

  it('a requester no longer an administrator and a notice that was not delivered: REQUESTER_NOT_ADMIN', async () => {
    const id = await requestDue({ notice: 'FAILED' });
    await demote();
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await only(id, 'REQUESTER_NOT_ADMIN');
  });

  it('every one of them at once: the account first', async () => {
    const id = await requestDue({ notice: 'FAILED' });
    await db.user.update({ where: { id: sue }, data: { localSuspendedAt: new Date() } });
    await demote();
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await only(id, 'ACCOUNT_SUSPENDED');
  });
});

describe('#10184 (4) the rest of the drop code order', () => {
  const only = async (id: string, code: string) =>
    expect(await terminalOf(id)).toEqual([{ kind: 'dropped', actor_kind: 'system', drop_code: code }]);
  /** Sue has no sign-in record here, so the request counts as the sign-in being there before records were kept; a test that needs a later connect writes one. */
  const connectedAfterRequest = (id: string) =>
    db.$executeRaw`INSERT INTO provider_sign_in_records (user_id, provider, added_via, added_at)
      SELECT ${sue}, 'apple', 'provider_fresh_sign_in', e.occurred_at + interval '3 days' FROM sign_in_removal_events e WHERE e.request_id = ${id}`;

  it('a deleted and merged account: ACCOUNT_GONE, before ACCOUNT_MERGED', async () => {
    const id = await requestDue();
    const target = await mkUser('tgt10184a');
    await db.userMerge.create({ data: { sourceUserId: sue, targetUserId: target } });
    await db.user.update({ where: { id: sue }, data: { deletedAt: new Date() } });
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await only(id, 'ACCOUNT_GONE');
  });

  it('a merged and suspended account: ACCOUNT_MERGED, before ACCOUNT_SUSPENDED (either suspension)', async () => {
    const local = await requestDue();
    await db.user.update({ where: { id: sue }, data: { localSuspendedAt: new Date() } });
    const tom = await mkUser('tom10184b', { registrySuspendedAt: new Date() });
    const registry = await requestDue({ user: tom });
    for (const source of [sue, tom]) {
      const target = await mkUser(`tgt10184b${source === sue ? 's' : 't'}`);
      await db.userMerge.create({ data: { sourceUserId: source, targetUserId: target } });
    }
    expect(await processDueSignInRemovals(db as any)).toBe(2);
    await only(local, 'ACCOUNT_MERGED');
    await only(registry, 'ACCOUNT_MERGED');
  });

  it('a notice not delivered and a sign-in not connected: NOTICE_NOT_DELIVERED, before SIGN_IN_GONE', async () => {
    const id = await requestDue({ notice: 'FAILED' });
    await db.user.update({ where: { id: sue }, data: { appleId: null } });
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await only(id, 'NOTICE_NOT_DELIVERED');
  });

  it('a notice not delivered and a sign-in connected after the request: NOTICE_NOT_DELIVERED, before SIGN_IN_GONE', async () => {
    const id = await requestDue({ notice: 'FAILED' });
    await connectedAfterRequest(id);
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await only(id, 'NOTICE_NOT_DELIVERED');
  });

  it('a sign-in not connected and no other way in: SIGN_IN_GONE, before NO_OTHER_WAY_IN', async () => {
    const id = await requestDue();
    await db.user.update({ where: { id: sue }, data: { appleId: null, googleId: null, email: null } });
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await only(id, 'SIGN_IN_GONE');
  });

  it('a sign-in connected after the request and no other way in: SIGN_IN_GONE, before NO_OTHER_WAY_IN', async () => {
    const id = await requestDue();
    await connectedAfterRequest(id);
    await db.user.update({ where: { id: sue }, data: { googleId: null, email: null } });
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await only(id, 'SIGN_IN_GONE');
    expect((await userRow()).appleId).toBe('a-sue10151');
  });

  it('control: no other way in and nothing earlier applies: NO_OTHER_WAY_IN', async () => {
    const id = await requestDue();
    await db.user.update({ where: { id: sue }, data: { googleId: null, email: null } });
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await only(id, 'NO_OTHER_WAY_IN');
  });
});
