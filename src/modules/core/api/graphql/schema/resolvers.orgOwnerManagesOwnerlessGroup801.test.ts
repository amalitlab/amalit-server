/**
 * #801 (QJP = B): when the only owner member of an organization's group memory deletes their account, the deletion goes
 * through and the organization's OWNERs manage the memory, which has no owner member, and may name a new owner.
 * hrn:node:hadronmemory.com:specs:cor:dmo:060:07, hrn:node:hadronmemory.com:specs:cor:aut:020:03.
 *
 * The arm is narrow (P1-P4 of the gate): it exists only while the memory has no owner member (counted inside the locked
 * transaction), only for a person acting as themself (no impersonation, App key or run), and not while the organization
 * is deleted. An ADMIN who is not an OWNER, a writer, and another organization's OWNER get the existing FORBIDDEN.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, USER_API_KEY_PREFIX, hashAppKey, hashUserApiKey } from '../../../../auth/middleware/auth.js';
import { isMemoryMemberManager, type Context } from './resolvers.helpers.js';
import { signJwt } from '../../../../auth/auth/jwt.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let server: Server;
let url: string;
const bearer: Record<string, string> = {};
const id: Record<string, string> = {};
let orgId: string;
let otherOrgId: string;
let groupId: string;
let n = 0;

async function call(caller: string, query: string, variables: Record<string, unknown>) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer[caller]}` },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await res.json()) as { data?: Record<string, unknown>; errors?: Array<{ message: string; extensions: { code: string } }> };
  expect(res.status).toBe(200);
  return { body, code: body.errors ? (body.errors[0]?.extensions?.code ?? 'ERROR_WITHOUT_CODE') : null };
}

const person = async (h: string, roles: Array<'ADMIN'> = []) => {
  n += 1;
  const user = await db.user.create({ data: { id: generateId(), githubId: 8_010_000 + n, githubUsername: `${h}o801`, handle: `${h}-o801`, roles } });
  const raw = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { id: generateId(), userId: user.id, keyHash: hashUserApiKey(raw), keyPreview: raw.slice(-4), label: 'p', oauthScopes: [] } });
  bearer[h] = raw;
  id[h] = user.id;
  return user.id;
};
const orgMember = (organizationId: string, userId: string, role: 'OWNER' | 'ADMIN' | 'CONTRIBUTOR') =>
  db.orgMember.create({ data: { organizationId, userId, role } });
const newGroup = async (members: Array<[string, 'owner' | 'writer']>) => {
  const memory = await db.memory.create({ data: { id: generateId(), name: `g${++n}`, urn: `o801.test:g${n}`, createdBy: id.wen, organizationId: orgId, class: 'group', visibility: 'GROUP' } });
  for (const [h, role] of members) await db.memoryMember.create({ data: { memoryId: memory.id, userId: id[h]!, role } });
  return memory.id;
};
// Sorted in JS, the comparator the expectations use, never by the database's collation.
const rows = async (memoryId: string) =>
  (await db.memoryMember.findMany({ where: { memoryId } })).map((m) => `${m.userId}:${m.role}`).sort();

const ADD = 'mutation($m: ID!, $u: ID!, $r: MemoryMemberRole!) { addMemoryMember(memoryRef: $m, userRef: $u, role: $r) { memoryMember { role } } }';
const SET = 'mutation($m: ID!, $u: ID!, $r: MemoryMemberRole!) { updateMemoryMemberRole(memoryRef: $m, userRef: $u, role: $r) { memoryMember { role } } }';
const DEL = 'mutation($m: ID!, $u: ID!) { removeMemoryMember(memoryRef: $m, userRef: $u) { __typename } }';

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;
  for (const h of ['lee', 'wen', 'w1', 'w2', 'orgowner', 'orgadmin', 'otherowner']) await person(h);
  await person('platform', ['ADMIN']);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'Acme', urn: 'o801.test' } })).id;
  otherOrgId = (await db.organization.create({ data: { id: generateId(), name: 'Other', urn: 'o801-other.test' } })).id;
  await orgMember(orgId, id.orgowner!, 'OWNER');
  await orgMember(orgId, id.orgadmin!, 'ADMIN');
  await orgMember(orgId, id.wen!, 'CONTRIBUTOR');
  await orgMember(otherOrgId, id.otherowner!, 'OWNER');
  groupId = await newGroup([['lee', 'owner'], ['w1', 'writer'], ['w2', 'writer']]);
}, 60_000);
afterAll(async () => { await closeServerIfStarted(server); });

describe('#801: the deletion goes through (control, green today)', () => {
  it('Lee, the only owner member, deletes the account: true, the memory stays, only Lee\'s row is gone', async () => {
    // hadron-internal#29: deleteUser's caller is a person on a fresh portal sign-in, so Lee signs in (a JWT with login evidence).
    bearer['lee-signin'] = await signJwt({ sub: id.lee!, roles: [], githubUsername: 'leeo801', login: { at: Date.now() - 60_000, method: 'github' } });
    const got = await call('lee-signin', 'mutation { deleteUser }', {});
    expect(got.code).toBeNull();
    expect(got.body.data?.deleteUser).toBe(true);
    expect(await db.memory.findUnique({ where: { id: groupId }, select: { deletedAt: true } })).toEqual({ deletedAt: null });
    expect(await rows(groupId)).toEqual([`${id.w1}:writer`, `${id.w2}:writer`].sort());
  }, 60_000);
});

describe('#801: an organization OWNER manages a group memory with no owner member', () => {
  it('names a new owner, changes a role and removes a writer, acting as themself', async () => {
    const m = await newGroup([['w1', 'writer'], ['w2', 'writer']]);
    const add = await call('orgowner', ADD, { m, u: id.wen!, r: 'owner' });
    expect(add.code).toBeNull();
    expect(await rows(m)).toContain(`${id.wen}:owner`);
    // Wen is an owner member now, so the OWNER's arm is closed on this same memory for all three acts (P1).
    const after = await rows(m);
    for (const [q, vars] of [
      [ADD, { m, u: id.w1!, r: 'owner' }],
      [SET, { m, u: id.w2!, r: 'reader' }],
      [DEL, { m, u: id.w2! }],
    ] as const) {
      expect((await call('orgowner', q, { ...vars })).code).toBe('FORBIDDEN');
    }
    expect(await rows(m)).toEqual(after);
    const m2 = await newGroup([['w1', 'writer'], ['w2', 'writer']]);
    expect((await call('orgowner', SET, { m: m2, u: id.w1!, r: 'reader' })).code).toBeNull();
    expect((await call('orgowner', DEL, { m: m2, u: id.w2! })).code).toBeNull();
    expect(await rows(m2)).toEqual([`${id.w1}:reader`]);
  }, 60_000);

  it('may name themself the owner (P2)', async () => {
    const m = await newGroup([['w1', 'writer']]);
    expect((await call('orgowner', ADD, { m, u: id.orgowner!, r: 'owner' })).code).toBeNull();
    expect(await rows(m)).toContain(`${id.orgowner}:owner`);
  }, 60_000);
});

describe('#801: everyone else keeps the existing FORBIDDEN and nothing is written', () => {
  it.each(['orgadmin', 'w1', 'otherowner'])('%s is refused on all three mutations', async (who) => {
    const m = await newGroup([['w1', 'writer'], ['w2', 'writer']]);
    const before = await rows(m);
    for (const [q, vars] of [
      [ADD, { m, u: id.wen!, r: 'owner' }],
      [SET, { m, u: id.w2!, r: 'reader' }],
      [DEL, { m, u: id.w2! }],
    ] as const) {
      expect((await call(who, q, { ...vars })).code).toBe('FORBIDDEN');
    }
    expect(await rows(m)).toEqual(before);
  }, 60_000);

  it('the OWNER is refused while the memory has an owner member (the narrow reading, P1)', async () => {
    const m = await newGroup([['w1', 'owner'], ['w2', 'writer']]);
    expect((await call('orgowner', SET, { m, u: id.w2!, r: 'reader' })).code).toBe('FORBIDDEN');
    expect(await rows(m)).toEqual([`${id.w1}:owner`, `${id.w2}:writer`].sort());
  }, 60_000);

  it('a platform ADMIN who is not an organization OWNER is refused (P4: not requireOrgRole short-circuit)', async () => {
    const m = await newGroup([['w1', 'writer'], ['w2', 'writer']]);
    const before = await rows(m);
    for (const [q, vars] of [
      [ADD, { m, u: id.wen!, r: 'owner' }],
      [SET, { m, u: id.w2!, r: 'reader' }],
      [DEL, { m, u: id.w2! }],
    ] as const) {
      expect((await call('platform', q, { ...vars })).code).toBe('FORBIDDEN');
    }
    expect(await rows(m)).toEqual(before);
  }, 60_000);

  it('a writer still removes themself from a memory with no owner member (self-removal is unchanged)', async () => {
    const m = await newGroup([['w1', 'writer'], ['w2', 'writer']]);
    expect((await call('w1', DEL, { m, u: id.w1! })).code).toBeNull();
    expect(await rows(m)).toEqual([`${id.w2}:writer`]);
  }, 60_000);

  it('the OWNER is refused for a memory of another organization', async () => {
    const m = await db.memory.create({ data: { id: generateId(), name: `x${++n}`, urn: `o801-other.test:x${n}`, createdBy: id.wen, organizationId: otherOrgId, class: 'group', visibility: 'GROUP' } });
    expect((await call('orgowner', ADD, { m: m.id, u: id.wen!, r: 'owner' })).code).toBe('FORBIDDEN');
    expect(await rows(m.id)).toEqual([]);
  }, 60_000);

  it('a soft-revoked OWNER membership does not authorize', async () => {
    const m = await newGroup([['w1', 'writer']]);
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: id.orgowner! } }, data: { deletedAt: new Date() } });
    try {
      expect((await call('orgowner', ADD, { m, u: id.wen!, r: 'owner' })).code).toBe('FORBIDDEN');
    } finally {
      await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: id.orgowner! } }, data: { deletedAt: null } });
    }
  }, 60_000);

  it('the arm is closed while the organization is deleted (P4)', async () => {
    const m = await newGroup([['w1', 'writer']]);
    await db.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
    try {
      expect((await call('orgowner', ADD, { m, u: id.wen!, r: 'owner' })).code).toBe('FORBIDDEN');
    } finally {
      await db.organization.update({ where: { id: orgId }, data: { deletedAt: null } });
    }
  }, 60_000);

  it('an App key does not open the arm (P3)', async () => {
    const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'A', urn: 'o801.test:a' } });
    const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
    await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: 'k' } });
    bearer.appkey = raw;
    const m = await newGroup([['w1', 'writer']]);
    expect((await call('appkey', ADD, { m, u: id.wen!, r: 'owner' })).code).toBe('UNAUTHENTICATED'); // the member mutations need a person (ctx.userId); the gate-level cases below pin the arm itself
    expect(await rows(m)).toEqual([`${id.w1}:writer`]);
  }, 60_000);
});

// The HTTP layer refuses some of these callers before the gate runs, so each guard of the arm is pinned on the gate itself.
describe('#801: the gate refuses each caller shape that is not a person acting as themself', () => {
  const ctxOf = (extra: Record<string, unknown>) => ({ db, userId: id.orgowner, roles: [], ...extra }) as unknown as Context;
  it('control: the plain OWNER is admitted', async () => {
    const m = await newGroup([['w1', 'writer']]);
    expect(await isMemoryMemberManager(ctxOf({}), m)).toBe(true);
  });
  it.each([
    ['impersonation', { impersonation: { orgId: 'x', sessionId: 's', adminId: 'a' } }],
    ['an App key', { appKeyId: 'k', appId: 'a' }],
    ['App context', { appId: 'a' }],
    ['a bound session', { sessionId: 's' }],
    ['a refused session binding', { sessionBindingRefused: true }],
    ['a run principal', { clientId: 'run:abc' }],
  ])('%s is refused', async (_n, extra) => {
    const m = await newGroup([['w1', 'writer']]);
    expect(await isMemoryMemberManager(ctxOf(extra), m)).toBe(false);
  });
  it('a deleted organization closes the arm', async () => {
    const m = await newGroup([['w1', 'writer']]);
    await db.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
    try { expect(await isMemoryMemberManager(ctxOf({}), m)).toBe(false); }
    finally { await db.organization.update({ where: { id: orgId }, data: { deletedAt: null } }); }
  });
});
