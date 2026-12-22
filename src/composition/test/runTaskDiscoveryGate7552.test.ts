/**
 * #7552 (follow-up of #6958 / #7533; cor:acl:010:01, cor:dmo:050:13): `hadron_run_task`'s memory discovery skips its second row
 * gate for a platform admin, on the same test (`isPlatformAdmin`) that gives `getAccessibleMemoryIds` its admin branch, because
 * that branch has already judged every candidate with the row gate. This pins what the skip must never change:
 *
 * - an admin's discovery leaves out what the row gate refuses: another person's personal memory, and the instructions of an
 *   Agent the admin does not manage (the platform role does not reach either); it keeps the admin's own memory, and the
 *   instructions of an Agent the admin does manage;
 * - a caller who is not a platform admin keeps the second gate: their own personal memory that belongs to another App than the
 *   selected one is not named by discovery.
 *
 * A memory is "named" when `hadron_run_task` given its URN as the `memory` hint goes past memory resolution; an unreadable one
 * answers `No memory matches` (or `No memories you can read` to a caller with none), as does one that does not exist (cor:api:140:03).
 * Also pinned: a `shareRoles` map handed to `filterReadableMemoryIds` that misses a live share denies that share (fails closed).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { filterReadableMemoryIds } from '../../modules/core/mcp/access-control.js';
import type { WholeLiveShares } from '../../modules/core/lib/memoryShareEnd.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
type User = { id: string; roles: string[] };
const tag = () => generateId().slice(-8).toLowerCase();

const authOf = (u: User, extra: Partial<AuthContext> = {}) => ({ userId: u.id, roles: u.roles, clientId: `email:${u.id}@example.test`, signInCredential: true, ...extra }) as AuthContext;
const ctxOf = (u: User) => ({ db, ...authOf(u) }) as unknown as Context;
const mcp = (auth: AuthContext) => createTestableMcpServer(auth, { sessionId: `s7552-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
const NOT_NAMED = ['No memory matches', 'No memories you can read'];

async function user(name: string, roles: string[] = ['READER']): Promise<User> {
  const row = await db.user.create({ data: { id: generateId(), name, handle: `${name}-${tag()}`, roles: roles as any } });
  return { id: row.id, roles };
}
const personal = (owner: User, extra: Record<string, unknown> = {}) => {
  const n = tag();
  return db.memory.create({
    data: { id: generateId(), class: 'personal', name: `p-${n}`, urn: `p7552-${n}.example:p`, userId: owner.id, ownerUserId: owner.id, ...extra },
    select: { id: true, urn: true },
  });
};
/** What `hadron_run_task` says once the memory is resolved and the task is not found: the task hint, echoed back. */
const TASK_MISS = 'no-such-task-7552';
/** Does discovery name this memory for this caller? Any answer that is neither a named refusal nor the task miss is a failure of the probe. */
async function named(auth: AuthContext, memory: { urn: string }): Promise<boolean> {
  const text = await mcp(auth).callToolText('hadron_run_task', { memory: memory.urn, task: TASK_MISS });
  if (NOT_NAMED.some((refusal) => text.includes(refusal))) return false;
  expect(text, `the answer for ${memory.urn} is neither a refusal nor a task miss`).toContain(TASK_MISS);
  return true;
}

let pat: User, ana: User, bob: User;
let othersPersonal: { id: string; urn: string }, patsPersonal: { id: string; urn: string };
let foreignInstructions: { id: string; urn: string }, managedInstructions: { id: string; urn: string };
/** An org's Agent's instructions (no owner user) and an org's knowledge memory: the SQL prefilter of the admin branch admits both. */
let orgInstructions: { id: string; urn: string }, orgKnowledge: { id: string; urn: string };
let orgId: string;

beforeAll(async () => {
  await cleanDb(db);
  pat = await user('pat', ['ADMIN']);
  ana = await user('ana');
  bob = await user('bob');
  othersPersonal = await personal(ana);
  patsPersonal = await personal(pat);
  const foreign = await M.createAgent({}, { name: `Agent ana ${tag()}` }, ctxOf(ana));
  const managed = await M.createAgent({}, { name: `Agent pat ${tag()}` }, ctxOf(pat));
  const mem = (id: string) => db.memory.findUniqueOrThrow({ where: { id }, select: { id: true, urn: true } });
  foreignInstructions = await mem(foreign.systemMemoryId);
  managedInstructions = await mem(managed.systemMemoryId);
  // The admin branch reads every live memory except other people's identity-scoped ones, so a row it must still refuse is one
  // that SQL filter keeps: an org-owned Agent's instructions, which the platform role does not reach (cor:dmo:050:13).
  const orgAdmin = await user('orgadmin');
  const org = await db.organization.create({ data: { id: generateId(), name: 'Acme', urn: `acme7552-${tag()}.example` } });
  orgId = org.id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: orgAdmin.id, role: 'ADMIN' } });
  const orgAgent = await M.createAgent({}, { orgRef: org.id, name: `Agent org ${tag()}` }, ctxOf(orgAdmin));
  orgInstructions = await mem(orgAgent.systemMemoryId);
  // What only the platform role reaches: an org's knowledge memory the caller has no membership in.
  const k = tag();
  orgKnowledge = await db.memory.create({
    data: { id: generateId(), class: 'knowledge', name: `k-${k}`, urn: `${org.urn}:k-${k}`, organizationId: org.id },
    select: { id: true, urn: true },
  });
}, 120_000);

describe('#7552 an admin\'s hadron_run_task discovery is the row gate\'s answer', () => {
  it('leaves out another person\'s personal memory and the instructions of an Agent the admin does not manage', async () => {
    const admin = authOf(pat);
    expect(await named(admin, othersPersonal), 'another person\'s personal memory').toBe(false);
    expect(await named(admin, foreignInstructions), 'an Agent\'s instructions the admin does not manage').toBe(false);
  }, 60_000);

  it('keeps the admin\'s own memory and the instructions of an Agent the admin manages', async () => {
    const admin = authOf(pat);
    expect(await named(admin, patsPersonal), 'own personal memory').toBe(true);
    expect(await named(admin, managedInstructions), 'instructions of a managed Agent').toBe(true);
  }, 60_000);

  it.each([['ADMIN'], ['OWNER']] as const)('a platform %s is refused the instructions of an org\'s Agent they do not manage, though SQL keeps the row', async (role) => {
    const caller = await user(`plat-${role.toLowerCase()}`, [role]);
    const auth = authOf(caller);
    expect(await named(auth, orgInstructions), 'an org Agent\'s instructions, not managed').toBe(false);
    expect(await named(auth, othersPersonal)).toBe(false);
    expect(await named(auth, foreignInstructions)).toBe(false);
    // The same row is named once the caller manages the Agent (an ADMIN of its organization).
    await db.orgMember.create({ data: { organizationId: orgId, userId: caller.id, role: 'ADMIN' } });
    expect(await named(auth, orgInstructions), 'an org Agent\'s instructions, managed').toBe(true);
  }, 60_000);

  it.each([['ADMIN'], ['OWNER']] as const)('the platform role reaches an org\'s knowledge memory (%s), a plain reader does not: the admin branch was taken', async (role) => {
    const caller = await user(`reach-${role.toLowerCase()}`, [role]);
    expect(await named(authOf(caller), orgKnowledge), `a platform ${role}`).toBe(true);
    expect(await named(authOf(bob), orgKnowledge), 'a plain reader').toBe(false);
  }, 60_000);
});

describe('#7552 a caller who is not a platform admin keeps the second row gate', () => {
  it('does not name their own personal memory that belongs to another App than the selected one', async () => {
    const appA = await db.app.create({ data: { name: 'A', urn: `bob7552-${tag()}:a`, ownerUserId: bob.id } });
    const appB = await db.app.create({ data: { name: 'B', urn: `bob7552-${tag()}:b`, ownerUserId: bob.id } });
    const agent = await M.createAgent({}, { name: `Agent bob ${tag()}` }, ctxOf(bob));
    const inA = await personal(bob, { appId: appA.id, userMemoryOfAgentId: agent.id });
    const free = await personal(bob);
    const auth = authOf(bob, { appId: appB.id });
    expect(await named(auth, free), 'own free-standing personal memory').toBe(true);
    expect(await named(auth, inA), 'own personal memory of another App').toBe(false);
  }, 60_000);
});

// #7726: this case hands the gate a set that is NOT the whole live set, on purpose, so the brand is asserted by hand.
const assumeWholeForTest = (roles: ReadonlyMap<string, string>) => roles as unknown as WholeLiveShares;

describe('#7552 filterReadableMemoryIds fails closed on a share set that misses a live share', () => {
  it('denies a shared memory the handed-in shareRoles does not hold, and admits it when the set holds it', async () => {
    const reader = await user('rita');
    const shared = await personal(ana);
    await db.memoryShare.create({ data: { memoryId: shared.id, granteeId: reader.id, grantorId: ana.id, role: 'reader' } });
    const auth = authOf(reader);
    expect([...await filterReadableMemoryIds(db, auth, [shared.id], { shareRoles: assumeWholeForTest(new Map()) })]).toEqual([]);
    expect([...await filterReadableMemoryIds(db, auth, [shared.id], { shareRoles: assumeWholeForTest(new Map([[shared.id, 'reader']])) })]).toEqual([shared.id]);
    expect([...await filterReadableMemoryIds(db, auth, [shared.id])]).toEqual([shared.id]);
  }, 60_000);
});
