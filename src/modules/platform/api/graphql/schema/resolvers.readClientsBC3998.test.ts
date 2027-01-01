/** #3998 split B+C: client metadata has its own audience and uses current grant identities. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { deleteUserAccount } from '../../../../auth/controller/operations/deleteUser.js';
import { mergeUsers } from '../../../../auth/test/mergeConsent.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { judgeSecretReadClientIssuer } from '../../../lib/secrets/readClientIssuer.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { deploymentSchema } from '../../../../../composition/api/graphql/schema/deploymentSchema.js';
import { buildSchema, GraphQLError, type GraphQLObjectType } from 'graphql';
import { PrismaClient } from '../../../../../generated/prisma/index.js';
import { deadGrantState } from '../../../lib/secrets/readClientReveal.js';
import { revokeGrantRow } from '../../../test/appGrants5404.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
beforeAll(() => server.start());
afterAll(() => server.stop());
let ownerId: string; let orgId: string; let appId: string; let secretId: string;
let workerId: string; let otherWorkerId: string; let clientId: string; let grantId: string;
const ctx = (userId = ownerId, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], workerCredential: null, ...extra });
const asWorker = <T>(id: string | null, fn: () => Promise<T>) => runAsActor({ workerId: id, agentId: null }, fn);

async function issue(holderRef = workerId, issuer = ownerId) {
  return resolvers.Mutation.issueSecretReadClient({}, { input: {
    secretRef: secretId, holderKind: 'WORKER', holderRef, autoDelete: false, maxReads: 2, reason: 'test',
  } }, ctx(issuer));
}
const NOW = "(clock_timestamp() AT TIME ZONE 'UTC')";
/**
 * Puts a grant in a state no shipped path reaches from here. The triggers are off for this transaction's own session only
 * (#4567): `ALTER TABLE ... DISABLE TRIGGER` took an ACCESS EXCLUSIVE lock on `grants`.
 */
async function forceGrant(set: string, ...params: unknown[]) {
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
    await tx.$executeRawUnsafe(`UPDATE grants SET ${set} WHERE id = $1`, ...params);
  });
}
const activate = (id = grantId, issuer = ownerId) => forceGrant(`activated_at = ${NOW} - interval '1 minute',
  verification_kind = 'passkey', verified_by = $2, issuer_user_id = $2`, id, issuer);
/** `n` more clients of `secret`, copied from the seeded pair; each one a minute older than the one before. */
async function copyClients(n: number, secret = secretId) {
  const tag = generateId();
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
    await tx.$executeRawUnsafe(`INSERT INTO grants SELECT (jsonb_populate_record(g, jsonb_build_object('id', $2 || 'g' || n))).*
      FROM grants g, generate_series(1, $3::int) n WHERE g.id = $1`, grantId, tag, n);
    await tx.$executeRawUnsafe(`INSERT INTO secret_read_clients SELECT (jsonb_populate_record(c, jsonb_build_object('id', $2 || 'c' || n,
        'grant_id', $2 || 'g' || n, 'secret_id', $4::text, 'created_at', c.created_at - n * interval '1 minute'))).*
      FROM secret_read_clients c, generate_series(1, $3::int) n WHERE c.id = $1`, clientId, tag, n, secret);
  });
  return Array.from({ length: n }, (_, i) => `${tag}c${i + 1}`);
}
/** The whole refusal a caller sees, so two refusals can be compared. */
async function refusalOf(act: () => Promise<unknown>) {
  const e = await act().then(() => null, (error: unknown) => error);
  if (!(e instanceof GraphQLError)) throw new Error(`expected a GraphQL refusal, got ${String(e)}`);
  return { code: e.extensions.code, message: e.message };
}
async function exec(source: string, caller = ctx()) {
  const r = await server.executeOperation({ query: source }, { contextValue: caller });
  if (r.body.kind !== 'single') throw new Error('single result required');
  return r.body.singleResult;
}
const clients = (args = '', caller = ctx()) => exec(`{ secret(ref:"${secretId}") {
  readClients(${args || 'limit:20'}) { total hasMore items { clientId clientPrefix grantId startsAt expiresAt maxReads readCount destroyOnEnd endReason } }
} }`, caller);

beforeEach(async () => {
  process.env.SECRET_ROOT_KEY = '22'.repeat(32);
  await cleanDb(db); await upsertPlatformActions(db);
  ownerId = (await db.user.create({ data: { handle: `bc-${generateId()}` } })).id;
  orgId = (await db.organization.create({ data: { name: 'B+C', urn: `bc-${generateId()}.test` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: ownerId, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { name: 'B+C', urn: `bc-${generateId()}:app`, organizationId: orgId } })).id;
  const agent = await db.agent.create({ data: { name: 'Worker agent', urn: `bc-${generateId()}:agent`, organizationId: orgId } });
  const worker = async (slug: string) => (await db.worker.create({ data: {
    ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name: slug, slug,
  } })).id;
  workerId = await worker('one'); otherWorkerId = await worker('two');
  secretId = (await resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: appId, name: 'bc', kind: 'generic', value: 'bc-canary' }, ctx())).id;
  const created = await issue(); clientId = created.clientId; grantId = created.grantId;
});

describe('#3998 B client audience and grant-derived projections', () => {
  it('shows managers only a prefix for another issuer/holder client, and the issuer its full id', async () => {
    const manager = await db.user.create({ data: { handle: `mgr-${generateId()}` } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: manager.id, role: 'CONTRIBUTOR' } }); // hadron-internal#125: an owner of an org App is a live member of it
    await db.appMember.create({ data: { appId, userId: manager.id, role: 'owner' } });
    const theirs = await clients('', ctx(manager.id));
    expect(theirs.errors).toBeUndefined();
    const page = (theirs.data?.secret as any).readClients;
    expect(page.total).toBe(1);
    expect(page.items[0]).toMatchObject({ clientId: null, clientPrefix: clientId.slice(0, 8), maxReads: 2, readCount: 0, destroyOnEnd: false });
    const mine = await clients();
    expect(mine.errors).toBeUndefined();
    expect((mine.data?.secret as any).readClients.items[0].clientId).toBe(clientId);
    const countOnly = await clients('limit:0');
    expect(countOnly.errors).toBeUndefined();
    expect((countOnly.data?.secret as any).readClients).toMatchObject({ items: [], total: 1, hasMore: true });
  });

  it('does not give ordinary members the client list, and activeOnly follows the grant counter', async () => {
    const member = await db.user.create({ data: { handle: `member-${generateId()}` } });
    await db.appMember.create({ data: { appId, userId: member.id, role: 'member' } });
    const hidden = await clients('', ctx(member.id));
    expect(hidden.errors).toBeUndefined();
    expect((hidden.data?.secret as any).readClients).toMatchObject({ items: [], total: 0 });
    await activate();
    const live = await clients('activeOnly:true');
    expect(live.errors).toBeUndefined();
    expect((live.data?.secret as any).readClients.total).toBe(1);
    await db.$executeRaw`UPDATE grants SET use_count = use_count + 1 WHERE id = ${grantId}`;
    await db.$executeRaw`UPDATE grants SET use_count = use_count + 1 WHERE id = ${grantId}`;
    const spent = await clients('activeOnly:true');
    expect(spent.errors).toBeUndefined();
    expect((spent.data?.secret as any).readClients.total).toBe(0);
    const history = await clients();
    expect((history.data?.secret as any).readClients.items[0]).toMatchObject({ readCount: 2, endReason: 'SPENT' });
  });

  it('a bound worker discovers only its own holder clients, not its driver\'s other clients', async () => {
    await issue(otherWorkerId);
    const mine = await asWorker(workerId, () => resolvers.Query.mySecretReadClients({}, {}, ctx()));
    expect(mine.map((r: any) => r.clientId)).toEqual([clientId]);
  });

  it('App keys and impersonation see no client ids, including nested fields', async () => {
    await activate();
    for (const extra of [{ appId, appKeyId: 'test-key' }, { impersonation: { by: 'operator' } }]) {
      const caller = ctx(ownerId, extra as Partial<Context>);
      expect(await resolvers.Query.mySecretReadClients({}, {}, caller)).toEqual([]);
      const result = await clients('', caller);
      expect(result.errors).toBeUndefined();
      expect(result.data?.secret).toBeNull();
      await expect(asWorker(workerId, () => resolvers.Mutation.revealSecret({}, { clientId }, caller))).rejects.toBeDefined();
    }
    const permitted = await asWorker(workerId, () => resolvers.Mutation.revealSecret({}, { clientId }, ctx()));
    expect(permitted).toMatchObject({ value: expect.stringContaining('bc-canary') });
  });

  it('keeps secret reveal and new clients closed by design when signing is off (#6656: use carries on)', () => {
    const previous = process.env.PASSKEY_SIGNING_ENABLED;
    process.env.PASSKEY_SIGNING_ENABLED = 'false';
    try {
      const fields = buildSchema(deploymentSchema().typeDefs).getMutationType()!.getFields();
      expect(fields).not.toHaveProperty('issueSecretReadClient');
      expect(fields).not.toHaveProperty('revealSecret');
    } finally {
      if (previous === undefined) delete process.env.PASSKEY_SIGNING_ENABLED;
      else process.env.PASSKEY_SIGNING_ENABLED = previous;
    }
  });
});

describe('#3998 B+C org deletion and current identities', () => {
  it('a deleted org hides secret/client metadata and refuses a reveal without spending', async () => {
    await activate();
    await db.appMember.create({ data: { appId, userId: ownerId, role: 'owner' } });
    await db.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
    await expect(judgeSecretReadClientIssuer(ctx(), ownerId, secretId)).rejects.toBeDefined();
    expect(await resolvers.Query.secret({}, { ref: secretId }, ctx())).toBeNull();
    expect(await resolvers.Query.mySecretReadClients({}, {}, ctx())).toEqual([]);
    await expect(asWorker(workerId, () => resolvers.Mutation.revealSecret({}, { clientId }, ctx()))).rejects.toBeDefined();
    expect((await db.grant.findUniqueOrThrow({ where: { id: grantId } })).useCount).toBe(0);
    expect(await db.grantEvent.count({ where: { grantId, action: 'USE' } })).toBe(0);
  });

  it('account erasure keeps sealed attribution but removes current issuer visibility and refuses spending', async () => {
    await activate();
    const survivor = await db.user.create({ data: { handle: `remaining-${generateId()}` } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: survivor.id, role: 'ADMIN' } });
    await deleteUserAccount(db, { targetUserId: ownerId, actorUserId: ownerId });
    expect((await db.secretReadClient.findUniqueOrThrow({ where: { id: clientId } })).issuerUserId).toBe(ownerId);
    expect((await db.grant.findUniqueOrThrow({ where: { id: grantId } })).issuerUserId).toBeNull();
    expect(await resolvers.Query.mySecretReadClients({}, {}, ctx(ownerId))).toEqual([]);
    const history = await clients('', ctx(survivor.id));
    expect(history.errors).toBeUndefined();
    expect((history.data?.secret as any).readClients.items[0]).toMatchObject({ clientId: null, endReason: 'ISSUER_GONE' });
    await expect(asWorker(workerId, () => resolvers.Mutation.revealSecret({}, { clientId }, ctx(survivor.id)))).rejects.toBeDefined();
    expect((await db.grant.findUniqueOrThrow({ where: { id: grantId } })).useCount).toBe(0);
  });

  it('judges the named issuer, never the holder\'s or driver\'s manager authority', async () => {
    const outsider = await db.user.create({ data: { handle: `out-${generateId()}` } });
    await expect(judgeSecretReadClientIssuer(ctx(), outsider.id, secretId)).rejects.toBeDefined();
  });

  it('a real merge retargets the current grant issuer while sealed client attribution stays put', async () => {
    await activate();
    const target = await db.user.create({ data: { handle: `survivor-${generateId()}` } });
    await mergeUsers(db, { sourceUserId: ownerId, targetUserId: target.id });
    expect((await db.secretReadClient.findUniqueOrThrow({ where: { id: clientId } })).issuerUserId).toBe(ownerId);
    expect((await db.grant.findUniqueOrThrow({ where: { id: grantId } })).issuerUserId).toBe(target.id);
    const mine = await resolvers.Query.mySecretReadClients({}, {}, ctx(target.id));
    expect(mine.map((r: any) => r.clientId)).toContain(clientId);
    expect(await resolvers.Query.mySecretReadClients({}, {}, ctx(ownerId))).toEqual([]);
  });
});

describe('#3998 B+C blind-review pins (Eli P2 2, 3, 5)', () => {
  const endReasonOf = async (caller = ctx()) => ((await clients('', caller)).data?.secret as any).readClients.items[0].endReason;

  it('a pending client reads PENDING, not ISSUER_GONE', async () => {
    await db.appMember.create({ data: { appId, userId: ownerId, role: 'owner' } });
    expect(await endReasonOf()).toBe('PENDING');
  });

  it('a revoked grant keeps REVOKED when its issuer is later erased; ISSUER_GONE only when nothing else ended it', async () => {
    await activate();
    const survivor = await db.user.create({ data: { handle: `rv-${generateId()}` } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: survivor.id, role: 'ADMIN' } });
    await revokeGrantRow(grantId, ownerId);
    await deleteUserAccount(db, { targetUserId: ownerId, actorUserId: ownerId });
    expect(await endReasonOf(ctx(survivor.id))).toBe('REVOKED');
  });

  it.each([
    ['SPENT', 'use_count = max_uses'],
    ['EXPIRED', `starts_at = ${NOW} - interval '2 hours', expires_at = ${NOW} - interval '1 hour'`],
  ])('a client that ended %s keeps that reason when its issuer is later erased', async (reason, set) => {
    await activate();
    await forceGrant(set, grantId);
    const survivor = await db.user.create({ data: { handle: `se-${generateId()}` } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: survivor.id, role: 'ADMIN' } });
    await deleteUserAccount(db, { targetUserId: ownerId, actorUserId: ownerId });
    expect((await db.grant.findUniqueOrThrow({ where: { id: grantId } })).issuerUserId).toBeNull();
    expect(await endReasonOf(ctx(survivor.id))).toBe(reason);
  });

  // cor:sec:020:02: missing and unauthorized are indistinguishable, so each refusal is compared with the missing-target call.
  it('an App key and a deleted organization get exactly the missing-target refusal on every secret mutation', async () => {
    await db.appMember.create({ data: { appId, userId: ownerId, role: 'owner' } });
    const missing = generateId();
    const create = (ownerRef: string, caller: Context) => refusalOf(() => resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef, name: 'k2', kind: 'generic', value: 'v' }, caller));
    const update = (ref: string, caller: Context) => refusalOf(() => resolvers.Mutation.updateSecret({}, { ref, value: 'x' }, caller));
    const remove = (ref: string, caller: Context) => refusalOf(() => resolvers.Mutation.deleteSecret({}, { ref }, caller));
    const refusedLikeMissing = async (caller: Context) => {
      expect(await update(missing, caller)).toMatchObject({ code: 'NOT_FOUND' });
      expect(await update(secretId, caller)).toEqual(await update(missing, caller));
      expect(await remove(missing, caller)).toMatchObject({ code: 'NOT_FOUND' });
      expect(await remove(secretId, caller)).toEqual(await remove(missing, caller));
      expect(await create(missing, caller)).toMatchObject({ code: 'FORBIDDEN' });
      expect(await create(appId, caller)).toEqual(await create(missing, caller));
    };
    await refusedLikeMissing(ctx(ownerId, { appId, appKeyId: 'test-key' }));
    await resolvers.Mutation.updateSecret({}, { ref: secretId, value: 'live' }, ctx());
    await db.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
    await refusedLikeMissing(ctx());
    // A platform admin manages any organization's App, so for them only the App loader's own organization test refuses.
    await refusedLikeMissing(ctx(ownerId, { roles: ['ADMIN'] }));
    expect(await db.secret.count({ where: { id: secretId } })).toBe(1);
  });

  it('an anonymous caller, an App key, a run and an impersonation reach no limiter and no rows on mySecretReadClients', async () => {
    /** admitOperationRate is always passed the caller's rate identity, so a read of it shows the limiter was asked. */
    const watched = (base: Context) => {
      let asked = 0;
      Object.defineProperty(base, 'limiterIdentity', { get: () => { asked += 1; return undefined; } });
      return { caller: base, asked: () => asked };
    };
    const noDatabase = new Proxy({}, { get: (_, name) => { throw new Error(`the database was reached: ${String(name)}`); } }) as Context['db'];
    for (const [who, base] of Object.entries({
      anonymous: { workerCredential: null, db: noDatabase, roles: [] } as Context,
      appKey: ctx(ownerId, { db: noDatabase, appId, appKeyId: 'test-key' }),
      run: ctx(ownerId, { db: noDatabase, appId, clientId: 'run:test' }),
      impersonation: ctx(ownerId, { db: noDatabase, impersonation: { by: 'operator' } } as unknown as Partial<Context>),
    })) {
      const { caller, asked } = watched(base);
      expect(await resolvers.Query.mySecretReadClients({}, {}, caller), who).toEqual([]);
      expect(asked(), who).toBe(0);
    }
    const person = watched(ctx());
    expect(await resolvers.Query.mySecretReadClients({}, {}, person.caller)).toHaveLength(1);
    expect(person.asked()).toBeGreaterThan(0);
  });
});

describe('#4567 one request reads the clients of many secrets in a fixed number of statements', () => {
  const sql: string[] = [];
  const logged = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
  logged.$on('query', (e) => { sql.push(e.query); });
  afterAll(() => logged.$disconnect());
  const listing = (fields: string) => exec(`{ secrets(ownerType:"app", ownerRef:"${appId}", limit:50) { items { id ${fields} } } }`, ctx(ownerId, { db: logged as never }));
  const moreSecrets = async (n: number) => {
    for (let i = 0; i < n; i++) {
      const { id } = await resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: appId, name: `more-${generateId()}`, kind: 'generic', value: 'v' }, ctx());
      await copyClients(i % 3, id);
    }
  };
  const measure = async (fields: string) => { sql.length = 0; const r = await listing(fields); expect(r.errors).toBeUndefined(); return [...sql]; };

  it('two secrets and eight secrets cost the same, and the total is read with the rows', async () => {
    const fields = 'readClients { total hasMore items { clientId } }';
    await moreSecrets(1);
    const two = await measure(fields);
    await moreSecrets(6);
    const eight = await measure(fields);
    expect(eight.length).toBe(two.length);
    expect(eight.filter((q) => q.includes('secret_read_clients'))).toHaveLength(1);
  });

  it('each secret keeps its own rows, total and page when several windows are asked at once', async () => {
    await moreSecrets(3);
    const copies = await copyClients(3);
    const r = await exec(`{ secrets(ownerType:"app", ownerRef:"${appId}", limit:50) { items { id
      all: readClients { total hasMore items { clientId secretId } }
      second: readClients(limit:1, offset:1) { total hasMore items { clientId } }
      count: readClients(limit:0) { total hasMore items { clientId } }
      live: readClients(activeOnly:true) { total items { clientId } } } } }`);
    expect(r.errors).toBeUndefined();
    const items = (r.data?.secrets as any).items as any[];
    expect(items).toHaveLength(4);
    for (const s of items) {
      const expected = await db.secretReadClient.findMany({ where: { secretId: s.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } });
      expect(s.all.items.map((c: any) => c.clientId)).toEqual(expected.map((c) => c.id));
      expect(s.all.items.every((c: any) => c.secretId === s.id)).toBe(true);
      expect(s.all).toMatchObject({ total: expected.length, hasMore: false });
      expect(s.second).toEqual({ total: expected.length, hasMore: expected.length > 2, items: expected.slice(1, 2).map((c) => ({ clientId: c.id })) });
      expect(s.count).toEqual({ total: expected.length, hasMore: expected.length > 0, items: [] });
      expect(s.live).toEqual({ total: 0, items: [] });
    }
    expect(items.find((s) => s.id === secretId).all.items.map((c: any) => c.clientId)).toEqual([clientId, ...copies]);
  });

  it('a manager of one App is no manager of another in the same request', async () => {
    const other = await db.user.create({ data: { handle: `two-${generateId()}` } });
    const otherApp = await db.app.create({ data: { name: 'theirs', urn: `bc-${generateId()}:app`, ownerUserId: other.id } });
    await db.appMember.create({ data: { appId: otherApp.id, userId: ownerId, role: 'member' } });
    const theirs = await resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: otherApp.id, name: 'theirs', kind: 'generic', value: 'v' }, ctx(other.id));
    await resolvers.Mutation.issueSecretReadClient({}, { input: { secretRef: theirs.id, holderKind: 'USER', holderRef: other.id, autoDelete: false, maxReads: 1, reason: 'test' } }, ctx(other.id));
    // Asked together, so both Apps are judged in ONE batch; through two `secret` queries each would have a batch of its own.
    const caller = ctx();
    const rows = await Promise.all([secretId, theirs.id].map((id) => db.secret.findUniqueOrThrow({ where: { id } })));
    const read = (as: Context) => Promise.all(rows.map((row) => (resolvers as any).Secret.readClients(row, {}, as) as Promise<any>));
    expect((await read(caller)).map((page) => page.total)).toEqual([1, 0]);
    expect((await read(ctx(other.id))).map((page) => page.total)).toEqual([0, 1]);
  });

  it('two actors reading through one context in the same tick each get their own view', async () => {
    const shared = ctx();
    const secret = await db.secret.findUniqueOrThrow({ where: { id: secretId } });
    const read = () => (resolvers as any).Secret.readClients(secret, {}, shared) as Promise<any>;
    const [holder, stranger, person] = await Promise.all([asWorker(workerId, read), asWorker(otherWorkerId, read), read()]);
    expect(holder.items[0].clientId).toBe(clientId);
    expect(stranger.items[0].clientId).toBeNull();
    expect(person.items[0].clientId).toBe(clientId);
  });
});

describe('#4567 paging and audience of Secret.readClients', () => {
  const pageOf = async (args: string, caller = ctx()) => { const r = await clients(args, caller); expect(r.errors).toBeUndefined(); return (r.data?.secret as any).readClients; };

  it('an offset skips the newest rows and keeps the total', async () => {
    const copies = await copyClients(3);
    const page = await pageOf('limit:2, offset:1');
    expect(page.items.map((c: any) => c.clientId)).toEqual(copies.slice(0, 2));
    expect(page).toMatchObject({ total: 4, hasMore: true });
    expect(await pageOf('limit:2, offset:2')).toMatchObject({ total: 4, hasMore: false });
    expect(await pageOf('limit:2, offset:9')).toEqual({ total: 4, hasMore: false, items: [] });
  });

  it('a page never carries more than 200 clients', async () => {
    await copyClients(200);
    const page = await pageOf('limit:500');
    expect(page.items).toHaveLength(200);
    expect(page).toMatchObject({ total: 201, hasMore: true });
  });

  it('organization and user secrets have an empty page', async () => {
    for (const [ownerType, ownerRef] of [['org', orgId], ['user', ownerId]]) {
      const { id } = await resolvers.Mutation.createSecret({}, { ownerType, ownerRef, name: 'plain', kind: 'generic', value: 'v' }, ctx());
      const r = await exec(`{ secret(ref:"${id}") { id readClients { total hasMore items { clientId } } } }`);
      expect(r.errors).toBeUndefined();
      expect(r.data?.secret).toEqual({ id, readClients: { total: 0, hasMore: false, items: [] } });
    }
  });

  // Pins the PROPOSED viewer rule of cor:sec:060:01 (issuers and App managers; a holder uses its own list), not a ruled one.
  it('a person who only holds a client finds it in mySecretReadClients, not in Secret.readClients', async () => {
    const holder = await db.user.create({ data: { handle: `holder-${generateId()}` } });
    await db.appMember.create({ data: { appId, userId: holder.id, role: 'member' } });
    const held = await resolvers.Mutation.issueSecretReadClient({}, { input: { secretRef: secretId, holderKind: 'USER', holderRef: holder.id, autoDelete: false, maxReads: 1, reason: 'test' } }, ctx());
    expect(await pageOf('', ctx(holder.id))).toEqual({ total: 0, hasMore: false, items: [] });
    expect((await resolvers.Query.mySecretReadClients({}, {}, ctx(holder.id))).map((c: any) => c.clientId)).toEqual([held.clientId]);
  });

  it('once a client is active its issuer gets the full id, not the person who asked for it', async () => {
    const issuer = await db.user.create({ data: { handle: `issuer-${generateId()}` } });
    await db.appMember.createMany({ data: [ownerId, issuer.id].map((userId) => ({ appId, userId, role: 'owner' })) });
    await activate(grantId, issuer.id);
    expect((await pageOf('', ctx(issuer.id))).items[0].clientId).toBe(clientId);
    expect((await pageOf('')).items[0].clientId).toBeNull();
    expect((await resolvers.Query.mySecretReadClients({}, {}, ctx(issuer.id))).map((c: any) => c.clientId)).toEqual([clientId]);
    expect(await resolvers.Query.mySecretReadClients({}, {}, ctx())).toEqual([]);
  });

  it.each(['a deleted App', 'an uninstalled App', 'a deleted organization'])('an issuer who does not manage the App reads nothing under %s', async (dead) => {
    const writer = await db.user.create({ data: { handle: `writer-${generateId()}` } });
    await db.appMember.create({ data: { appId, userId: writer.id, role: 'member' } });
    const own = await resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: appId, name: 'own', kind: 'generic', value: 'v' }, ctx(writer.id));
    await resolvers.Mutation.issueSecretReadClient({}, { input: { secretRef: own.id, holderKind: 'WORKER', holderRef: workerId, autoDelete: false, maxReads: 1, reason: 'test' } }, ctx(writer.id));
    // The field itself is asked too: Query.secret already hides the secret, so only this call reaches the page's own liveness test.
    const field = () => (resolvers as any).Secret.readClients(own, {}, ctx(writer.id));
    const mine = () => resolvers.Query.mySecretReadClients({}, {}, ctx(writer.id));
    expect(await field()).toMatchObject({ total: 1 });
    expect(await mine()).toHaveLength(1);
    if (dead === 'a deleted organization') await db.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
    else await db.app.update({ where: { id: appId }, data: dead === 'a deleted App' ? { deletedAt: new Date() } : { uninstalledAt: new Date() } });
    expect(await field()).toEqual({ total: 0, hasMore: false, items: [] });
    expect(await mine()).toEqual([]);
    const listed = await exec(`{ secrets(ownerType:"app", ownerRef:"${appId}") { total items { readClients { total } } } }`, ctx(writer.id));
    expect(listed.errors).toBeUndefined();
    expect(listed.data?.secrets).toEqual({ total: 0, items: [] });
  });
});

describe('#4567 endReason is the reveal door\'s answer', () => {
  const read = async () => ((await clients()).data?.secret as any).readClients.items[0].endReason;

  it('a live client reads null', async () => {
    await activate();
    expect(await read()).toBeNull();
  });

  // The order is deadGrantState's, in code; the specs list the states but give no order.
  const spent = 'use_count = max_uses'; const expired = `starts_at = ${NOW} - interval '2 hours', expires_at = ${NOW} - interval '1 hour'`;
  it.each([
    ['NOT_STARTED', [`starts_at = ${NOW} + interval '1 hour'`]],
    ['EXPIRED', [expired]],
    ['SPENT', [expired, spent]],
    ['REVOKED', [expired, spent, `revoked_at = ${NOW}, revoked_by = verified_by`]],
  ])('%s is named over every weaker cause the grant also has, as the reveal door names it', async (reason, sets) => {
    await activate();
    for (const set of sets) await forceGrant(set, grantId);
    expect(await read()).toBe(reason);
    expect(deadGrantState(await db.grant.findUniqueOrThrow({ where: { id: grantId } }), new Date())).toBe(reason);
    await expect(refusalOf(() => asWorker(workerId, () => resolvers.Mutation.revealSecret({}, { clientId }, ctx())))).resolves.toMatchObject({ code: `SECRET_READ_CLIENT_${reason}` });
  });

  it('the SDL names the values in the order deadGrantState judges them', () => {
    const now = new Date(1000);
    const row: Parameters<typeof deadGrantState>[0] = { revokedAt: now, holderDepartedAt: null, activatedAt: null, maxUses: 1, useCount: 1, expiresAt: now, startsAt: new Date(2000) };
    const order = [deadGrantState(row, now)];
    for (const cured of [{ revokedAt: null }, { activatedAt: now }, { useCount: 0 }, { expiresAt: null }, { startsAt: null }]) order.push(deadGrantState(Object.assign(row, cured), now));
    expect(new Set(order).size).toBe(order.length);
    const field = (buildSchema(typeDefs).getType('SecretReadClient') as GraphQLObjectType).getFields().endReason;
    // A stored end comes first; ISSUER_GONE stands just before ENDED, because it names a grant nothing else has ended.
    expect(field.description!.split('. ')[0].match(/\b[A-Z]{2,}(?:_[A-Z]+)*\b/g)).toEqual(['SECRET_DELETED', 'PROTECTED', ...order.slice(0, -1), 'ISSUER_GONE', order.at(-1)]);
  });
});
