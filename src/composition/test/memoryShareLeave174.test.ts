/**
 * hadron-internal#174 (cor:acl:010:01 "Stays out", cor:acl:100:03): the grantee's own removal of a share
 * (`deleteMemoryShare` with no `granteeRef`, or one naming the caller) takes the share arm's refusal as every other
 * share door does (#149, #150). A context the refusal names (an impersonation, a session bound at init or per request,
 * a refused binding, an App key, a run, a context `userPrincipalOnly` narrowed from one) holds no share there, so it is
 * answered exactly as someone with no share is, and the share row stays.
 *
 * Pins, one per refused shape, each against the stranger's own answer (so the refusal is the same FORBIDDEN and the
 * call tells the caller nothing about whether the share exists); controls for the grantee acting as themselves and for
 * a context the server builds for the person; and the memory's owner, whose right to remove a share does not come from
 * a share, unchanged.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { runAuthContext } from '../../modules/auth/lib/auth/runPrincipal.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { userPrincipalOnly } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { bindPresentedSession } from '../../modules/platform/lib/requestSessionBinding.js';

const HOOK_TIMEOUT = 60_000;
const CASE_TIMEOUT = 60_000;
const M = resolvers.Mutation as any;

let orgId: string, appId: string, owner: string, grantee: string, stranger: string;
let shared: { id: string; urn: string };
let bare: { id: string; urn: string };

/** A person's context with no `apiKeyId`: the #1868 key re-check judges a context that carries one, and these cases are about the share arm's refusal, not that. */
const userKey = (userId: string, extra: Partial<AuthContext> = {}): AuthContext =>
  ({ userId, clientId: `email:${userId}@example.test`, roles: [], workerCredential: null, ...extra });
const ctxOf = (auth: AuthContext): Context => ({ db, ...auth } as unknown as Context);
/** The context the server builds for the person, { db, userId, roles }. */
const serverBuilt = (userId: string): Context => ({ workerCredential: null, db, userId, roles: [] });

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'org174.example' } })).id;
  appId = (await db.app.create({ data: { id: generateId(), name: 'a', urn: 'org174.example:app-a', organizationId: orgId } })).id;
  [owner, grantee, stranger] = await Promise.all(['owner174', 'grantee174', 'stranger174']
    .map(async (handle) => (await db.user.create({ data: { handle } })).id));
  for (const userId of [owner, grantee, stranger]) {
    await db.orgMember.create({ data: { organizationId: orgId, userId, role: userId === owner ? 'CONTRIBUTOR' : 'READER' } });
  }
  const memory = (name: string) => db.memory.create({
    data: { id: generateId(), urn: `org174.example:${name}`, name, class: 'personal', userId: owner, organizationId: orgId },
    select: { id: true, urn: true },
  });
  shared = await memory('shared');
  bare = await memory('bare');
  await db.memoryShare.create({ data: { memoryId: shared.id, granteeId: grantee, grantorId: owner, role: 'writer' } });
}, HOOK_TIMEOUT);

const shareRows = (memoryId = shared.id) => db.memoryShare.count({ where: { memoryId, granteeId: grantee } });
const leave = (auth: Context, memory = shared, granteeRef?: string | null) =>
  M.deleteMemoryShare({}, { memoryRef: `hrn:mem:${memory.urn}`, ...(granteeRef === undefined ? {} : { granteeRef }) }, auth);
/** The error a call ends with, as a caller sees it: its message and code. */
const failure = async (call: () => Promise<unknown>) => {
  try {
    await call();
  } catch (e) {
    const err = e as { message?: string; extensions?: { code?: string } };
    return { message: err.message, code: err.extensions?.code };
  }
  return null;
};

/** Every context the refusal names, built for a person at call time (the ids are made in `beforeEach`). */
const refused: ReadonlyArray<readonly [string, (who: string) => Context]> = [
  ['an impersonation of the person', (who) => ctxOf(userKey(who, {
    impersonation: { sessionId: generateId(), actorUserId: stranger, orgId, expiresAt: new Date(Date.now() + 3_600_000) },
  }))],
  ['a session bound at init', (who) => ctxOf(userKey(who, { sessionId: generateId() }))],
  ['a session bound per request', (who) => ctxOf(userKey(who, { requestSession: { sessionId: generateId(), refused: false } } as Partial<AuthContext>))],
  ['a refused binding', (who) => ctxOf(userKey(who, { sessionBindingRefused: true }))],
  ['an App key carrying the person', (who) => ctxOf(userKey(who, { appId, appKeyId: generateId() }))],
  ['a run for the person', (who) => ctxOf(runAuthContext({ id: generateId(), appId, userId: who, organizationId: orgId }))],
  ['a context narrowed from a refused one', (who) => ({ ...userPrincipalOnly(ctxOf(userKey(who, { sessionId: generateId() })) as never), db, roles: [] }) as unknown as Context],
];

describe('hadron-internal#174 the grantee\'s own removal of a share asks the share arm\'s refusal', { timeout: CASE_TIMEOUT }, () => {
  it('the grantee acting as themselves leaves, and cannot leave twice (control)', async () => {
    await expect(leave(ctxOf(userKey(grantee)))).resolves.toEqual({ memoryId: shared.id, granteeId: grantee });
    expect(await shareRows()).toBe(0);
    expect(await failure(() => leave(ctxOf(userKey(grantee))))).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('a context the server builds for the person leaves, by omitting the grantee and by naming themselves (control)', async () => {
    await expect(leave(serverBuilt(grantee))).resolves.toEqual({ memoryId: shared.id, granteeId: grantee });
    expect(await shareRows()).toBe(0);
    await db.memoryShare.create({ data: { memoryId: shared.id, granteeId: grantee, grantorId: owner, role: 'writer' } });
    await expect(leave(serverBuilt(grantee), shared, grantee)).resolves.toEqual({ memoryId: shared.id, granteeId: grantee });
    expect(await shareRows()).toBe(0);
  });

  it('a stranger with no share is refused FORBIDDEN, and the share stays (control)', async () => {
    expect(await failure(() => leave(ctxOf(userKey(stranger))))).toMatchObject({ code: 'FORBIDDEN' });
    expect(await shareRows()).toBe(1);
  });

  describe.each([['omitting the grantee', undefined], ['naming the caller', null]] as const)('%s', (_how, ref) => {
    // `null` stands for "name the caller": the id is only known inside the test, so it is filled in at the call.
    const call = (auth: Context, memory = shared) => leave(auth, memory, ref === null ? grantee : undefined);

    it.each(refused)('%s is answered as the stranger is, and the share stays', async (_n, make) => {
      const strangerFailure = await failure(() => call(ctxOf(userKey(stranger))));
      expect(strangerFailure, 'the stranger is refused (control)').toMatchObject({ code: 'FORBIDDEN' });
      expect(await failure(() => call(make(grantee)))).toEqual(strangerFailure);
      expect(await shareRows(), 'the share row is still there').toBe(1);
    });

    it.each(refused)('%s learns nothing about whether the share exists: the same answer on a memory with no share', async (_n, make) => {
      const onShared = await failure(() => call(make(grantee), shared));
      const onBare = await failure(() => call(make(grantee), bare));
      expect(onShared).not.toBeNull();
      expect(onShared).toEqual(onBare);
    });
  });

  it.each(refused)('the memory\'s owner in %s still removes a grantee\'s share: its right is not a share\'s', async (_n, make) => {
    await expect(leave(make(owner), shared, grantee)).resolves.toEqual({ memoryId: shared.id, granteeId: grantee });
    expect(await shareRows()).toBe(0);
  });

  it('a person\'s own call that names a session, bound by the server\'s own binding step (the X-Amalit-Session header), is refused as a stranger is', async () => {
    const session = await db.session.create({ data: { id: generateId(), userId: grantee, appId }, select: { id: true } });
    const auth = { workerCredential: null, userId: grantee, signInCredential: true, roles: [], clientId: `user:${grantee}` } as AuthContext;
    await bindPresentedSession({ headers: { 'x-amalit-session': session.id } } as never, db, auth);
    const bound = { db, ...auth } as Context;
    expect(bound.sessionId, 'the server bound the session').toBe(session.id);
    const strangerFailure = await failure(() => leave(ctxOf(userKey(stranger))));
    expect(await failure(() => leave(bound))).toEqual(strangerFailure);
    expect(await shareRows(), 'the share row is still there').toBe(1);
    // The same person with no session named leaves as they always could.
    await expect(leave(serverBuilt(grantee))).resolves.toEqual({ memoryId: shared.id, granteeId: grantee });
  });

  it('the memory\'s owner removes a grantee\'s share by naming them: unchanged', async () => {
    await expect(leave(ctxOf(userKey(owner)), shared, grantee)).resolves.toEqual({ memoryId: shared.id, granteeId: grantee });
    expect(await shareRows()).toBe(0);
  });

  it('the owner\'s removal of a share is still idempotent: a second call answers ok, not FORBIDDEN', async () => {
    await leave(ctxOf(userKey(owner)), shared, grantee);
    await expect(leave(ctxOf(userKey(owner)), shared, grantee)).resolves.toEqual({ memoryId: shared.id, granteeId: grantee });
  });
});
