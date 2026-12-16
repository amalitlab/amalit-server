/**
 * #6784 (QAA = A): `memoryMembers(memoryRef, limit, offset)`, the members of a group memory to the audience of
 * `Memory.members`, reachable by the organization ADMIN or OWNER who is not a member (`Query.memory` answers them null).
 * The shapes a caller may take that are not a person (impersonation, a run) are pinned on the resolver itself, because
 * the HTTP layer settles some of them before it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, USER_API_KEY_PREFIX, hashAppKey, hashUserApiKey } from '../../../../auth/middleware/auth.js';
import { memoryQueries } from './resolvers.query.memory.js';
import type { Context } from './resolvers.helpers.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let server: Server;
let url: string;
const bearer: Record<string, string> = {};
const id: Record<string, string> = {};
let orgId: string;
let otherOrgId: string;
let n = 0;

async function call(caller: string, query: string, variables: Record<string, unknown>) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer[caller]}` },
    body: JSON.stringify({ query, variables }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data?: any; errors?: Array<{ message: string; extensions?: { code?: string } }> };
  return { body, data: body.data, code: body.errors ? (body.errors[0]?.extensions?.code ?? 'ERROR_WITHOUT_CODE') : null, message: body.errors?.[0]?.message ?? null };
}

const person = async (h: string, roles: Array<'ADMIN'> = []) => {
  n += 1;
  const user = await db.user.create({ data: { id: generateId(), githubId: 6_784_000 + n, githubUsername: `${h}m6784`, handle: `${h}-m6784`, roles } });
  const raw = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { id: generateId(), userId: user.id, keyHash: hashUserApiKey(raw), keyPreview: raw.slice(-4), label: 'p', oauthScopes: [] } });
  bearer[h] = raw;
  id[h] = user.id;
  return user.id;
};
const orgMember = (organizationId: string, userId: string, role: 'OWNER' | 'ADMIN' | 'CONTRIBUTOR') =>
  db.orgMember.create({ data: { organizationId, userId, role } });
const newMemory = async (members: Array<[string, 'owner' | 'writer' | 'reader']>, extra: Record<string, unknown> = {}) => {
  const memory = await db.memory.create({ data: { id: generateId(), name: `g${++n}`, urn: `m6784.test:g${n}`, createdBy: id.creator, organizationId: orgId, class: 'group', visibility: 'GROUP', ...extra } });
  for (const [h, role] of members) await db.memoryMember.create({ data: { memoryId: memory.id, userId: id[h]!, role } });
  return memory;
};

const LIST = 'query($m: ID!, $l: Int, $o: Int) { memoryMembers(memoryRef: $m, limit: $l, offset: $o) { total hasMore items { role user { id } memory { id } } } }';
const VIA_FIELD = 'query($m: ID!) { memory(ref: $m) { members { role user { id } } } }';
const rowsOf = (data: any) => data.memoryMembers.items.map((i: any) => `${i.user.id}:${i.role}`);

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;
  for (const h of ['creator', 'w1', 'w2', 'reader', 'owner', 'admin', 'contrib', 'otherowner', 'revoked']) await person(h);
  await person('platform', ['ADMIN']);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'Acme', urn: 'm6784.test' } })).id;
  otherOrgId = (await db.organization.create({ data: { id: generateId(), name: 'Other', urn: 'm6784-other.test' } })).id;
  await orgMember(orgId, id.owner!, 'OWNER');
  await orgMember(orgId, id.admin!, 'ADMIN');
  await orgMember(orgId, id.contrib!, 'CONTRIBUTOR');
  await orgMember(orgId, id.revoked!, 'OWNER');
  await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: id.revoked! } }, data: { deletedAt: new Date() } });
  await orgMember(otherOrgId, id.otherowner!, 'OWNER');
}, 60_000);
afterAll(async () => { await closeServerIfStarted(server); });

describe('#6784: an organization ADMIN or OWNER who is not a member lists the members', () => {
  it.each(['owner', 'admin'])('%s, with and without an owner member, and Query.memory stays null for them', async (who) => {
    const cases: Array<Array<[string, 'owner' | 'writer']>> = [[['w1', 'writer'], ['w2', 'writer']], [['w1', 'owner'], ['w2', 'writer']]];
    for (const members of cases) {
      const m = await newMemory(members);
      const got = await call(who, LIST, { m: m.id });
      expect(got.code).toBeNull();
      expect(rowsOf(got.data).sort()).toEqual(members.map(([h, r]) => `${id[h]}:${r}`).sort());
      expect(got.data.memoryMembers.total).toBe(2);
      expect(got.data.memoryMembers.items.every((i: any) => i.memory === null)).toBe(true);
      expect((await call(who, VIA_FIELD, { m: m.id })).data.memory).toBeNull();
    }
  }, 60_000);

  it('a URN names the memory too', async () => {
    const m = await newMemory([['w1', 'writer']]);
    expect((await call('owner', LIST, { m: m.urn })).data.memoryMembers.total).toBe(1);
  }, 60_000);
});

describe('#6784: a member and a platform admin get the rows Memory.members gives', () => {
  it.each(['reader', 'w1', 'platform'])('%s', async (who) => {
    const m = await newMemory([['w1', 'owner'], ['w2', 'writer'], ['reader', 'reader']]);
    const top = await call(who, LIST, { m: m.id });
    expect(top.code).toBeNull();
    const field = await call(who, VIA_FIELD, { m: m.id });
    expect(rowsOf(top.data).sort()).toEqual(field.data.memory.members.map((r: any) => `${r.user.id}:${r.role}`).sort());
    expect(top.data.memoryMembers.total).toBe(3);
  }, 60_000);
});

describe('#6784: everyone else gets the answer for an unknown ref', () => {
  it.each(['contrib', 'otherowner', 'revoked'])('%s', async (who) => {
    const m = await newMemory([['w1', 'writer']]);
    const unknown = await call(who, LIST, { m: generateId() });
    const got = await call(who, LIST, { m: m.id });
    expect(got.code).toBe('MEMORY_NOT_FOUND');
    expect(got.code).toBe(unknown.code);
    expect(got.data).toBeNull();
  }, 60_000);

  it('an OWNER of a deleted organization, and a deleted memory', async () => {
    const m = await newMemory([['w1', 'writer']]);
    await db.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
    try { expect((await call('owner', LIST, { m: m.id })).code).toBe('MEMORY_NOT_FOUND'); }
    finally { await db.organization.update({ where: { id: orgId }, data: { deletedAt: null } }); }
    const gone = await newMemory([['w1', 'writer']], { deletedAt: new Date() });
    expect((await call('owner', LIST, { m: gone.id })).code).toBe('MEMORY_NOT_FOUND');
  }, 60_000);

  it('an App key', async () => {
    const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'A', urn: 'm6784.test:a' } });
    const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
    await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: 'k' } });
    bearer.appkey = raw;
    const m = await newMemory([['w1', 'writer']]);
    expect((await call('appkey', LIST, { m: m.id })).code).toBe('MEMORY_NOT_FOUND');
  }, 60_000);

  it('an impersonated OWNER and a run principal who are not members', async () => {
    const m = await newMemory([['w1', 'writer']]);
    const ctxOf = (extra: Record<string, unknown>) => ({ db, userId: id.owner, roles: [], ...extra }) as unknown as Context;
    const ask = (extra: Record<string, unknown>) => (memoryQueries.memoryMembers as any)(null, { memoryRef: m.id }, ctxOf(extra));
    await expect(ask({})).resolves.toMatchObject({ total: 1 }); // control
    await expect(ask({ impersonation: { orgId: 'x', sessionId: 's', adminId: 'a' } })).rejects.toMatchObject({ name: 'MemoryNotFoundError' });
    await expect(ask({ clientId: 'run:abc' })).rejects.toMatchObject({ name: 'MemoryNotFoundError' });
  }, 60_000);
});

describe('#6784: pages and other classes', () => {
  it('21 members: the first page says hasMore, the pages together return each member once', async () => {
    const m = await newMemory([]);
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) {
      const u = await person(`bulk${i}`);
      ids.push(u);
      await db.memoryMember.create({ data: { memoryId: m.id, userId: u, role: 'writer', createdAt: new Date('2026-01-01T00:00:00Z') } }); // every createdAt ties
    }
    const first = await call('owner', LIST, { m: m.id });
    expect(first.data.memoryMembers).toMatchObject({ total: 21, hasMore: true });
    expect(first.data.memoryMembers.items).toHaveLength(20);
    const second = await call('owner', LIST, { m: m.id, o: 20 });
    expect(second.data.memoryMembers).toMatchObject({ total: 21, hasMore: false });
    const seen = [...first.data.memoryMembers.items, ...second.data.memoryMembers.items].map((i: any) => i.user.id);
    expect(new Set(seen).size).toBe(21);
    expect([...seen].sort()).toEqual([...ids].sort());
    expect((await call('owner', LIST, { m: m.id, l: 500 })).data.memoryMembers.items).toHaveLength(21);
  }, 120_000);

  it('a memory that is not a group (a knowledge memory): an empty page to a caller who can open it, else MEMORY_NOT_FOUND', async () => {
    const org = await db.memory.create({ data: { id: generateId(), name: `k${++n}`, urn: `m6784.test:k${n}`, createdBy: id.creator!, organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' } });
    expect((await call('contrib', LIST, { m: org.id })).data.memoryMembers).toEqual({ total: 0, hasMore: false, items: [] });
    expect((await call('otherowner', LIST, { m: org.id })).code).toBe('MEMORY_NOT_FOUND');
  }, 60_000);
});
