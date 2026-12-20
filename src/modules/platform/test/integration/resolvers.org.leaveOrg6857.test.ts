/**
 * #6857 (cor:dmo:040:03, "Who may leave", QAW A; question QPE A): any member may end their own membership, except the last
 * owner. The new arm admits a PERSON ACTING AS THEMSELVES with a live membership, and no one else: a worker session, an
 * impersonation, an App run and a principal with no user are judged as before (ADMIN). A non-member and an ex-member get
 * the same FORBIDDEN as before, so they learn nothing about the organization. In this folder because the departure ends
 * grants, which are `platform`'s.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { waitForLockWaitersOfType } from '../../../../shared/test/lockWait.js';
import { dropTestActions, insertGrantUnguarded, raw, seedWorld, DB_NOW, type World } from '../../lib/grants/grantFixtures3668.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;

let w: World;
let owner: { id: string };
let member: { id: string; handle: string; email: string };
let other: { id: string };
let outsider: { id: string };

const ctx = (userId: string, over: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...over }) as Context;
const leave = (c: Context, userRef: string = c.userId!) => M.removeOrgMember({}, { orgRef: w.orgId, userRef }, c);
const rowOf = (userId: string) => db.orgMember.findUnique({ where: { organizationId_userId: { organizationId: w.orgId, userId } } });
const isLive = async (userId: string) => (await rowOf(userId))?.deletedAt === null;
const addMember = (userId: string, role: 'OWNER' | 'ADMIN' | 'CONTRIBUTOR' | 'READER') =>
  db.orgMember.create({ data: { organizationId: w.orgId, userId, role } });

/** The refusal as the wire reads it: compared whole, so two refusals that differ in any part differ here. */
async function refusal(call: Promise<unknown>): Promise<{ message: string; code: unknown }> {
  const error = await call.then(() => null, (e: Error & { extensions?: { code?: unknown } }) => e);
  expect(error, 'expected a refusal').not.toBeNull();
  return { message: error!.message, code: error!.extensions?.code };
}
/** Today's answer to a non-admin: a plain member trying to remove someone else. */
const nonAdminRefusal = () => refusal(leave(ctx(other.id), owner.id));

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  const tag = generateId().slice(-8);
  const mk = (n: string) => db.user.create({ data: { handle: `${n}-${tag}`, email: `${n}-${tag}@x.test` } });
  [owner, other, outsider] = await Promise.all([mk('own'), mk('oth'), mk('out')]);
  member = (await mk('mem')) as never;
  await addMember(owner.id, 'OWNER');
  await addMember(member.id, 'CONTRIBUTOR');
  await addMember(other.id, 'CONTRIBUTOR');
});
afterAll(async () => { await cleanDb(db); await dropTestActions(); });

describe('a member leaves on their own', () => {
  it.each(['CONTRIBUTOR', 'READER'] as const)('a %s leaves: a soft delete stamped by themselves', async (role) => {
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: w.orgId, userId: member.id } }, data: { role } });
    expect(await leave(ctx(member.id))).toBe(true);
    const row = await rowOf(member.id);
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.deletedBy).toBe(member.id);
    expect(await isLive(other.id)).toBe(true);
  });

  it.each(['handle', 'email', 'urn'] as const)('naming themselves by %s', async (form) => {
    const ref = { handle: member.handle, email: member.email, urn: `hrn:user:${member.handle}` }[form];
    expect(await leave(ctx(member.id), ref)).toBe(true);
    expect(await isLive(member.id)).toBe(false);
  });

  it('their grants in the organization\'s Apps end as `left`', async () => {
    const grant = await insertGrantUnguarded(w, { user_id: member.id, app_id: w.appId, activated_at: raw(`${DB_NOW} - interval '1 hour'`) } as never);
    await leave(ctx(member.id));
    const [row] = await db.$queryRaw<Array<{ cause: string | null }>>`SELECT to_jsonb(g)->>'holder_departure_reason' AS cause FROM grants g WHERE id = ${grant}`;
    expect(row?.cause).toBe('ORG_LEFT');
  });

  it('a second leave writes nothing and answers as to any non-member', async () => {
    await leave(ctx(member.id));
    const first = await rowOf(member.id);
    expect(await refusal(leave(ctx(member.id)))).toEqual(await nonAdminRefusal());
    expect(await rowOf(member.id)).toEqual(first);
  });

  it('one of two owners leaves', async () => {
    await addMember(outsider.id, 'OWNER');
    expect(await leave(ctx(outsider.id))).toBe(true);
    expect(await isLive(outsider.id)).toBe(false);
  });

  it('the last owner is refused with CONFLICT', async () => {
    expect(await refusal(leave(ctx(owner.id)))).toEqual({ message: 'Cannot remove the last owner of an organization', code: 'CONFLICT' });
    expect(await isLive(owner.id)).toBe(true);
  });

  it('two owners leaving at the same time never leave the organization without one', async () => {
    await addMember(outsider.id, 'OWNER');
    let release!: () => void;
    let held!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const locked = new Promise<void>((r) => { held = r; });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${w.orgId} FOR UPDATE`;
      held();
      await gate;
    }, { timeout: 20_000 });
    await locked;
    const settled: Array<Promise<PromiseSettledResult<unknown>[]>> = [];
    try {
      settled.push(Promise.allSettled([leave(ctx(owner.id))]));
      await waitForLockWaitersOfType(db, 'transactionid', 1);
      settled.push(Promise.allSettled([leave(ctx(outsider.id))]));
      await waitForLockWaitersOfType(db, 'advisory', 1);
    } finally {
      release();
      await holder;
    }
    const outcomes = (await Promise.all(settled)).flat();
    expect(outcomes.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(String((outcomes.find((o) => o.status === 'rejected') as PromiseRejectedResult).reason)).toMatch(/last owner/);
    expect(await db.orgMember.count({ where: { organizationId: w.orgId, role: 'OWNER', deletedAt: null } })).toBe(1);
  });
});

describe('who does not count as "on their own"', () => {
  it('a plain member still cannot remove someone else, or name a user who does not exist', async () => {
    const expected = { message: (await nonAdminRefusal()).message, code: 'FORBIDDEN' };
    expect(await refusal(leave(ctx(member.id), other.id))).toEqual(expected);
    expect(await refusal(leave(ctx(member.id), 'nobody@x.test'))).toEqual(expected);
    expect(await refusal(leave(ctx(member.id), 'no-such-handle'))).toEqual(expected);
    expect(await isLive(other.id)).toBe(true);
  });

  it('a non-member naming themselves gets FORBIDDEN, not "not a member"', async () => {
    expect(await refusal(leave(ctx(outsider.id)))).toEqual(await nonAdminRefusal());
    expect(await rowOf(outsider.id)).toBeNull();
  });

  it('an ex-member naming themselves gets FORBIDDEN, not the idempotent true', async () => {
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: w.orgId, userId: member.id } }, data: { deletedAt: new Date(0) } });
    expect(await refusal(leave(ctx(member.id)))).toEqual(await nonAdminRefusal());
    expect((await rowOf(member.id))?.deletedAt).toEqual(new Date(0));
  });

  it('an impersonated session cannot make its target leave', async () => {
    const imp = await db.impersonationSession.create({
      data: { adminUserId: owner.id, targetUserId: member.id, organizationId: w.orgId, reason: 'support', expiresAt: new Date(Date.now() + 60_000) },
    });
    const impersonated = ctx(member.id, { impersonation: { sessionId: imp.id, actorUserId: owner.id, orgId: w.orgId, expiresAt: imp.expiresAt } } as never);
    expect(await refusal(leave(impersonated))).toEqual(await nonAdminRefusal());
    expect(await isLive(member.id)).toBe(true);
  });

  it('a bound worker session cannot make its holder leave', async () => {
    expect(await refusal(leave(ctx(member.id, { sessionId: w.sessionId })))).toEqual(await nonAdminRefusal());
    expect(await isLive(member.id)).toBe(true);
  });

  it('a refused session binding cannot', async () => {
    expect(await refusal(leave(ctx(member.id, { sessionBindingRefused: true } as never)))).toEqual(await nonAdminRefusal());
    expect(await isLive(member.id)).toBe(true);
  });

  it('an App run cannot make its on-behalf-of user leave', async () => {
    expect(await refusal(leave(ctx(member.id, { clientId: 'run:abc', appId: w.appId, roles: [] })))).toEqual(await nonAdminRefusal());
    expect(await isLive(member.id)).toBe(true);
  });

  it('an App key cannot: it has no person', async () => {
    const key = { db, appId: w.appId, appKeyId: generateId(), roles: [] } as unknown as Context;
    expect((await refusal(leave(key, member.id))).code).toBe('FORBIDDEN');
    expect(await isLive(member.id)).toBe(true);
  });
});
