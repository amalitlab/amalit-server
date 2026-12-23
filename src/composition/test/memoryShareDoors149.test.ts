/**
 * hadron-internal#149 (cor:acl:010:01 "Stays out", cor:acl:100:03): GraphQL's single-memory doors take the share arm's
 * refusal as #6352 / #6774 gave it to GraphQL's accessible set. A context the refusal names (an impersonation, a bound
 * session, a refused binding) gets no share at:
 *
 * - the write door, `requireMemoryWriteAccess` (every node write: createNode, updateNode, …), and
 * - the record read, `canReadMemoryRecord` (`Query.memory`), and
 * - the shared-with-me list, `Query.memories(filter: { sharedWithMe: true })`: a context the refusal names lists no share,
 *   and neither does one `userPrincipalOnly` narrowed from it (cor:acl:010:01 "Stays out").
 *
 * D1 (the spec FIT): each door asks `ctx.shareArmRefused` as well, so a context `userPrincipalOnly` narrowed (the binding
 * dropped, the refusal kept) does not take the share back. D2: the refusal answers exactly as for someone with no share,
 * and the write leaves no row.
 *
 * Controls: the grantee acting as themselves, and a context the server builds for the person ({ db, userId, roles }),
 * keep the share at both doors.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { runAuthContext } from '../../modules/auth/lib/auth/runPrincipal.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import type { ContextBase } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { canReadMemoryRecord, MEMORY_RECORD_GATE_SELECT, requireMemoryWriteAccess, userPrincipalOnly } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';

const HOOK_TIMEOUT = 60_000;
const CASE_TIMEOUT = 60_000;
const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

let orgId: string, owner: string, grantee: string, stranger: string;
let shared: { id: string; urn: string };
let probeId: string;

const userKey = (userId: string, extra: Partial<AuthContext> = {}): AuthContext =>
  ({ userId, clientId: `email:${userId}@example.test`, apiKeyId: generateId(), roles: [], ...extra, workerCredential: null });
const ctxOf = (auth: AuthContext): Context => ({ db, ...auth } as unknown as Context);
/** The context the server builds for the person, { db, userId, roles }, typed so a field the request layer needs cannot go missing unseen. */
const serverBuilt = (userId: string, roles: NonNullable<AuthContext['roles']>): Context => ({ workerCredential: null, db, userId, roles });

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'org149.example' } })).id;
  [owner, grantee, stranger] = await Promise.all(['owner149', 'grantee149', 'stranger149']
    .map(async (handle) => (await db.user.create({ data: { handle } })).id));
  for (const userId of [owner, grantee, stranger]) {
    await db.orgMember.create({ data: { organizationId: orgId, userId, role: userId === owner ? 'CONTRIBUTOR' : 'READER' } });
  }
  shared = await db.memory.create({
    data: { id: generateId(), urn: 'org149.example:shared', name: 'shared', class: 'personal', userId: owner, organizationId: orgId },
    select: { id: true, urn: true },
  });
  await db.memoryShare.create({ data: { memoryId: shared.id, granteeId: grantee, grantorId: owner, role: 'writer' } });
  probeId = (await db.node.create({ data: { id: generateId(), memoryId: shared.id, loc: 'probe', name: 'probe', content: 'before' } })).id;
}, HOOK_TIMEOUT);

const holders = [['a non-admin', [] as NonNullable<AuthContext['roles']>], ['a platform admin', ['ADMIN'] as NonNullable<AuthContext['roles']>]] as const;
const refused: ReadonlyArray<readonly [string, (roles: NonNullable<AuthContext['roles']>) => AuthContext]> = [
  ['an impersonation of the grantee', (roles) => userKey(grantee, {
    // The real shape (ImpersonationContext), so a renamed field fails to compile instead of passing on truthiness.
    roles, impersonation: { sessionId: generateId(), actorUserId: stranger, orgId, expiresAt: new Date(Date.now() + 3_600_000) },
  })],
  ['a session bound at init', (roles) => userKey(grantee, { roles, sessionId: generateId() })],
  ['a session bound per request', (roles) => userKey(grantee, { roles, requestSession: { sessionId: generateId(), refused: false } } as Partial<AuthContext>)],
  ['a refused binding', (roles) => userKey(grantee, { roles, sessionBindingRefused: true })],
];

const create = (auth: AuthContext, loc: string) =>
  M.createNode({}, { input: { memoryRef: `hrn:mem:${shared.urn}`, loc, name: loc, content: 'written' } }, ctxOf(auth));
const rows = (loc: string) => db.node.count({ where: { memoryId: shared.id, loc } });
const recordRow = () => db.memory.findUniqueOrThrow({
  where: { id: shared.id },
  select: MEMORY_RECORD_GATE_SELECT,
});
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

describe('hadron-internal#149 the write door and the record read refuse the share arm where the accessible set does', { timeout: CASE_TIMEOUT }, () => {
  it.each(holders)('%s grantee acting as themselves writes and reads the shared memory (control)', async (_n, roles) => {
    const person = userKey(grantee, { roles: [...roles] });
    await create(person, 'by-grantee');
    expect(await rows('by-grantee')).toBe(1);
    expect((await Q.memory({}, { ref: shared.id }, ctxOf(person)))?.id).toBe(shared.id);
    expect(await canReadMemoryRecord(ctxOf(person), await recordRow())).toBe(true);
  });

  it.each(holders)('%s grantee in a context the server builds for the person ({ db, userId, roles }) keeps the share at both doors', async (_n, roles) => {
    const person = serverBuilt(grantee, [...roles]);
    await expect(requireMemoryWriteAccess(person, shared.id)).resolves.toBeUndefined();
    expect(await canReadMemoryRecord(person, await recordRow())).toBe(true);
  });

  for (const [holder, roles] of holders) {
    it.each(refused)(`%s (${holder}): createNode is refused as for a stranger and writes no row`, async (_n, make) => {
      const strangerFailure = await failure(() => create(userKey(stranger, { roles: [...roles] }), 'by-stranger'));
      expect(strangerFailure, 'the stranger is refused (control)').not.toBeNull();
      expect(await failure(() => create(make([...roles]), 'by-refused'))).toEqual(strangerFailure);
      expect(await rows('by-refused')).toBe(0);
    });

    it.each(refused)(`%s (${holder}): Query.memory and the record gate answer null and false`, async (_n, make) => {
      const auth = make([...roles]);
      expect(await Q.memory({}, { ref: shared.id }, ctxOf(auth))).toBeNull();
      expect(await Q.memory({}, { ref: `hrn:mem:${shared.urn}` }, ctxOf(auth))).toBeNull();
      expect(await canReadMemoryRecord(ctxOf(auth), await recordRow())).toBe(false);
    });
  }

  it('a bound session of the grantee cannot updateNode a node of the shared memory; the content is unchanged', async () => {
    const update = (auth: AuthContext) => M.updateNode({}, { input: { ref: probeId, content: 'changed' } }, ctxOf(auth));
    const strangerFailure = await failure(() => update(userKey(stranger)));
    expect(strangerFailure, 'the stranger is refused (control)').not.toBeNull();
    expect(await failure(() => update(userKey(grantee, { sessionId: generateId() })))).toEqual(strangerFailure);
    expect((await db.node.findUniqueOrThrow({ where: { id: probeId }, select: { content: true } })).content).toBe('before');
    await update(userKey(grantee));
    expect((await db.node.findUniqueOrThrow({ where: { id: probeId }, select: { content: true } })).content, 'the grantee itself (control)').toBe('changed');
  });

  // D1: userPrincipalOnly drops the binding and keeps `shareArmRefused`; a door that asked the binding alone would let the
  // narrowed context take the share back. (For the impersonation row the record read is refused earlier, on
  // ctx.impersonation, so its read half does not test D1; its write half does.)
  it.each(refused)('%s, narrowed by userPrincipalOnly, is still refused at both doors, as a stranger is', async (_n, make) => {
    const narrowed = userPrincipalOnly(ctxOf(make([])));
    expect(narrowed.shareArmRefused).toBe(true);
    const strangerFailure = await failure(() => requireMemoryWriteAccess(userPrincipalOnly(ctxOf(userKey(stranger))), shared.id));
    expect(strangerFailure, 'the narrowed stranger is refused (control)').not.toBeNull();
    expect(await failure(() => requireMemoryWriteAccess(narrowed, shared.id))).toEqual(strangerFailure);
    expect(await canReadMemoryRecord(narrowed, await recordRow())).toBe(false);
  });

  it('the grantee acting as themselves, narrowed by userPrincipalOnly, keeps the share at both doors (control)', async () => {
    const narrowed = userPrincipalOnly(ctxOf(userKey(grantee)));
    expect(narrowed.shareArmRefused).not.toBe(true);
    await expect(requireMemoryWriteAccess(narrowed, shared.id)).resolves.toBeUndefined();
    expect(await canReadMemoryRecord(narrowed, await recordRow())).toBe(true);
  });
});

// This block relies on the file-level beforeEach above, which seeds `orgId`, `owner`, `grantee`, `stranger`, the `shared`
// memory with its share for the grantee, and `probeId`; it seeds nothing of its own.
describe('hadron-internal#149 the shared-with-me list refuses the share arm where the accessible set does', { timeout: CASE_TIMEOUT }, () => {
  const listed = async (ctx: ContextBase): Promise<string[]> =>
    ((await Q.memories({}, { filter: { sharedWithMe: true } }, ctx)) as { items: Array<{ id: string }> }).items.map((m) => m.id);
  // Every shape refusedShareArm names: the four above, a run for the grantee and an App key carrying the grantee.
  const everyRefused: ReadonlyArray<readonly [string, (roles: NonNullable<AuthContext['roles']>) => AuthContext]> = [
    ...refused,
    ['a run for the grantee', (roles) => ({ ...runAuthContext({ id: generateId(), appId: generateId(), userId: grantee, organizationId: orgId }), roles })],
    ['an App key carrying the grantee', (roles) => userKey(grantee, { roles, appKeyId: generateId() })],
  ];

  it.each(holders)('%s grantee acting as themselves, or in a context the server builds for the person, lists the share (control)', async (_n, roles) => {
    expect(await listed(ctxOf(userKey(grantee, { roles: [...roles] })))).toEqual([shared.id]);
    expect(await listed(serverBuilt(grantee, [...roles]))).toEqual([shared.id]);
  });

  for (const [holder, roles] of holders) {
    it.each(everyRefused)(`%s (${holder}) lists no share`, async (_n, make) => {
      expect(await listed(ctxOf(make([...roles])))).toEqual([]);
    });
  }

  // cor:acl:010:01 "Stays out": a context `userPrincipalOnly` narrowed keeps the refusal at the list too, so narrowing a
  // refused context does not hand the share back.
  it.each(refused)('%s, narrowed by userPrincipalOnly, lists no share', async (_n, make) => {
    expect(await listed(userPrincipalOnly(ctxOf(make([]))))).toEqual([]);
  });
  it('the grantee acting as themselves, narrowed by userPrincipalOnly, lists the share (control)', async () => {
    expect(await listed(userPrincipalOnly(ctxOf(userKey(grantee))))).toEqual([shared.id]);
  });
});
