/**
 * #6373: the scope doors agree. Each pin is red on the `main` it was written against (the reason is in the test name).
 *  1. QGL B: `scope(ref)` reads an uninstalled App's scope for its participants, read-only; a deleted App's stays hidden.
 *  2. A platform administrator's list omits the scopes of a soft-deleted App and of a soft-deleted Agent.
 *  3. A database fault in the App-ref resolution of `resolveNamedScopeForQuery` propagates; a name failure is no context.
 *  4. QGM B: `createScope` answers `APP_NOT_FOUND` / `ORGANIZATION_NOT_FOUND` to a caller who cannot read the owner (the
 *     same as for a missing one) and `FORBIDDEN` to one who reads it but may not manage it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { formatGraphQLError } from '../../modules/core/api/graphql/formatError.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { resolveNamedScopeForQuery } from '../../modules/core/lib/scopes.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
const s = generateId().toLowerCase().slice(-8);
const w = {} as Record<string, any>;

const user = (userId: string, roles: Context['roles'] = ['READER']): Context => ({ db, userId, roles }) as Context;
async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    const err = e instanceof GraphQLError ? e : new GraphQLError((e as Error).message, { originalError: e as Error });
    const f = formatGraphQLError(err.toJSON() as never, err) as { extensions?: { code?: string } };
    return f.extensions?.code ?? 'NO_CODE';
  }
}

beforeAll(async () => {
  const mkUser = async (n: string, roles: Context['roles'] = ['READER']) =>
    (await db.user.create({ data: { id: generateId(), handle: `sd-${n}-${s}`, roles: roles as never } })).id;
  w.org = await db.organization.create({ data: { id: generateId(), name: `sd-org`, urn: `sdorg-${s}.example` } });
  w.org2 = await db.organization.create({ data: { id: generateId(), name: `sd-org2`, urn: `sdorgtwo-${s}.example` } });
  w.admin = await mkUser('admin');
  w.reader = await mkUser('reader');
  w.part = await mkUser('part');
  w.outsider = await mkUser('outsider');
  w.padmin = await mkUser('padmin', ['ADMIN']);
  const member = (orgId: string, userId: string, role: 'ADMIN' | 'READER') =>
    db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId, role } });
  await member(w.org.id, w.admin, 'ADMIN');
  await member(w.org.id, w.reader, 'READER');
  const app = (n: string) => db.app.create({ data: { id: generateId(), organizationId: w.org.id, name: `sd app ${n}`, urn: `${w.org.urn}:sdapp-${n}` } });
  w.appLive = await app('live');
  w.appGone = await app('gone');
  w.appDel = await app('del');
  w.agentDel = await db.agent.create({ data: { id: generateId(), organizationId: w.org.id, name: 'sd agent', urn: `${w.org.urn}:sdagent`, visibility: 'ORGANIZATION' } });
  for (const a of [w.appLive, w.appGone, w.appDel]) await db.appMember.create({ data: { appId: a.id, userId: w.part, role: 'member' } });
  w.mem = await db.memory.create({ data: { id: generateId(), organizationId: w.org.id, urn: `${w.org.urn}:sdmem`, name: 'sdmem', class: 'knowledge', visibility: 'ORGANIZATION' } });
  const scope = async (owner: { appId?: string; agentId?: string }) => {
    const row = await db.scope.create({ data: { name: `sd${generateId().toLowerCase().slice(-6)}`, ...owner, createdBy: w.admin } });
    await db.scopeMemory.create({ data: { scopeId: row.id, memoryId: w.mem.id, position: 0 } });
    return row;
  };
  w.sLive = await scope({ appId: w.appLive.id });
  w.sGone = await scope({ appId: w.appGone.id });
  w.sDel = await scope({ appId: w.appDel.id });
  w.sAgentDel = await scope({ agentId: w.agentDel.id });
  await db.app.update({ where: { id: w.appGone.id }, data: { uninstalledAt: new Date() } });
  await db.app.update({ where: { id: w.appDel.id }, data: { deletedAt: new Date() } });
  await db.agent.update({ where: { id: w.agentDel.id }, data: { deletedAt: new Date() } });
});

describe('item 1: an uninstalled App\'s scope is read by its participant, read-only', () => {
  it('scope(ref) answers it (red: null on main); the list shows it; a deleted App\'s is null and unlisted', async () => {
    const ctx = () => user(w.part);
    expect((await Q.scope({}, { ref: w.sGone.id }, ctx()))?.id).toBe(w.sGone.id);
    expect((await Q.scope({}, { ref: w.sLive.id }, ctx()))?.id).toBe(w.sLive.id);
    expect(await Q.scope({}, { ref: w.sDel.id }, ctx())).toBeNull();
    const listed = (await Q.scopes({}, { limit: 100 }, ctx())).items.map((r: any) => r.id);
    expect(listed).toContain(w.sGone.id);
    expect(listed).not.toContain(w.sDel.id);
  });
  it('a non-participant still reads nothing of it; a write to it is refused', async () => {
    expect(await Q.scope({}, { ref: w.sGone.id }, user(w.outsider))).toBeNull();
    expect(await code(M.deleteScope({}, { ref: w.sGone.id }, user(w.part)))).toBe('FORBIDDEN');
    expect(await code(M.deleteScope({}, { ref: w.sGone.id }, user(w.admin)))).not.toBe('ok');
  });
});

describe('item 2: the platform administrator\'s list omits a removed owner\'s scopes', () => {
  it('a soft-deleted App\'s and Agent\'s scope are not listed (red: both listed on main)', async () => {
    const listed = (await Q.scopes({}, { limit: 100 }, user(w.padmin, ['ADMIN']))).items.map((r: any) => r.id);
    expect(listed).toContain(w.sLive.id);
    expect(listed).not.toContain(w.sDel.id);
    expect(listed).not.toContain(w.sAgentDel.id);
  });
});

describe('item 3: resolveNamedScopeForQuery catches only a name-resolution failure', () => {
  const pass = (t: any, k: PropertyKey) => { const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; };
  it('a database fault propagates (red: no App context on main)', async () => {
    const appModel = new Proxy((db as any).app, { get: (t, k) => (k === 'findFirst' ? () => Promise.reject(new Error('fault 6373')) : pass(t, k)) });
    const faulty = new Proxy(db, { get: (t, k) => (k === 'app' ? appModel : pass(t, k)) }) as any;
    await expect(resolveNamedScopeForQuery({ ...user(w.part), db: faulty }, 'app', w.appLive.urn, null)).rejects.toThrow('fault 6373');
  });
  it('an unknown or malformed ref is still no App context', async () => {
    for (const ref of [`${w.org.urn}:nope`, 'not a ref']) {
      await expect(resolveNamedScopeForQuery(user(w.part), 'app', ref, null)).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT', missing: 'appContext' } });
    }
  });
});

describe('item 4: createScope answers by reach, then by management', () => {
  const create = (who: Context, owner: Record<string, string>) =>
    M.createScope({}, { input: { name: `c${generateId().toLowerCase().slice(-10)}`, ...owner, memoryRefs: [w.mem.urn] } }, who);
  it('appRef: unknown, unreadable-existing, deleted and the unreadable by id all answer APP_NOT_FOUND (red: FORBIDDEN on main)', async () => {
    const outsider = user(w.outsider);
    expect(await code(create(outsider, { appRef: `${w.org.urn}:nope` }))).toBe('APP_NOT_FOUND');
    expect(await code(create(outsider, { appRef: w.appLive.urn }))).toBe('APP_NOT_FOUND');
    expect(await code(create(outsider, { appRef: w.appLive.id }))).toBe('APP_NOT_FOUND');
    expect(await code(create(user(w.admin), { appRef: w.appDel.id }))).toBe('APP_NOT_FOUND');
  });
  it('appRef: a participant of the App who does not manage it, or of on an uninstalled App, gets FORBIDDEN', async () => {
    expect(await code(create(user(w.part), { appRef: w.appLive.urn }))).toBe('FORBIDDEN');
    expect(await code(create(user(w.part), { appRef: w.appGone.id }))).toBe('FORBIDDEN');
    // an organization READER who is not an AppMember is no participant: the App is not theirs to read
    expect(await code(create(user(w.reader), { appRef: w.appLive.urn }))).toBe('APP_NOT_FOUND');
  });
  it('appRef: its manager still creates', async () => {
    expect(await code(create(user(w.admin), { appRef: w.appLive.urn }))).toBe('ok');
  });
  it('organizationRef: unknown and unreadable answer ORGANIZATION_NOT_FOUND (red on main); a member who may not contribute gets FORBIDDEN', async () => {
    expect(await code(create(user(w.outsider), { organizationRef: `nosuch-${s}.example` }))).toBe('ORGANIZATION_NOT_FOUND');
    expect(await code(create(user(w.outsider), { organizationRef: w.org.urn }))).toBe('ORGANIZATION_NOT_FOUND');
    expect(await code(create(user(w.reader), { organizationRef: w.org.urn }))).toBe('FORBIDDEN');
    expect(await code(create(user(w.admin), { organizationRef: w.org.urn }))).toBe('ok');
  });
});
