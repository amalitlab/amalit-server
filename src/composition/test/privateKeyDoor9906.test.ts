/**
 * amalit-server#9906, slice C (cor:dmo:060:20; Xabat's ruling 1 and conditions 12 to 14): the door that makes the App key that reads
 * its owner's private memory, and the key list that shows which keys are of that kind.
 *
 * The owner, signed in as themselves with a fresh sign-in, for an App they own and that is a person's own, and nobody else: a user API key, a
 * worker session, a run, an App key, an impersonation, a stale sign-in, an organization's App and a member who is not the owner are each refused
 * and leave no key and no audit row. The raw key is returned once; what is stored is its hash and a preview. The key is of the read-only flavour
 * (`hdr_appr_`, row flag, the owner as its maker), it authenticates as read-only, and it reads the owner's private memory.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbAppMember } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { portalPersonCtx } from '../../modules/auth/test/portalPerson.js';
import { APP_PRIVATE_READ_KEY_PREFIX, hashAppKey, resolveCredentialContextWithStatus } from '../../modules/auth/middleware/auth.js';
import { buildPrivateWorld, type PrivateWorld } from './privateKeyProbe9906.js';

const M = resolvers.Mutation as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const Q = resolvers.Query as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const codeOf = async (p: Promise<unknown>): Promise<string> => p.then(() => 'NO_ERROR', (e) => (e as { extensions?: { code?: string } }).extensions?.code ?? String(e));
let w: PrivateWorld;

const make = async (ctx: unknown, appRef = w.appId, label = 'cli') => M.createAppKeyReadingPrivateMemory({}, { appRef, label }, ctx);
const keyRows = () => db.appKey.count({ where: { appId: w.appId } });
const audits = () => db.appKeyPrivateReadAudit.findMany({ where: { appId: w.appId } });

beforeEach(async () => { await cleanDb(db); w = await buildPrivateWorld(); }, 120000);

describe('#9906 C: the owner makes the key', () => {
  it('returns the raw key once, of the read-only flavour, made by the owner, with one audit row', async () => {
    const out = await make(await portalPersonCtx(db, w.ownerId));
    expect(out.rawKey.startsWith(APP_PRIVATE_READ_KEY_PREFIX)).toBe(true);
    expect(out.key.readsPrivateMemory).toBe(true);
    expect(out.readsNow).toBe(true);
    const row = await db.appKey.findUniqueOrThrow({ where: { id: out.key.id } });
    expect(row).toMatchObject({ appId: w.appId, createdBy: w.ownerId, readsPrivateMemory: true, revokedAt: null, label: 'cli' });
    expect(row.keyHash).toBe(hashAppKey(out.rawKey));
    expect(JSON.stringify(row)).not.toContain(out.rawKey);
    const [audit, ...rest] = await audits();
    expect(rest).toEqual([]);
    expect(audit).toMatchObject({ appId: w.appId, appKeyId: row.id, actorUserId: w.ownerId });
    expect(JSON.stringify(audit)).not.toContain(out.rawKey);
  });

  it('the key it returns authenticates as read-only and reads the private memory', async () => {
    const out = await make(await portalPersonCtx(db, w.ownerId));
    const { auth } = await resolveCredentialContextWithStatus({ headers: { authorization: `Bearer ${out.rawKey}` } } as never, db);
    expect(auth.readOnlyKey).toBe(true);
    expect((await Q.memory(null, { ref: w.privateId }, { db, ...auth }))?.id).toBe(w.privateId);
  });

  it('says whether it reads now: with a second member it is made, and reads nothing until the owner is alone', async () => {
    const other = await db.user.create({ data: { handle: `o${generateId().slice(-6)}` } });
    await createDbAppMember(db, w.appId, other.id, 'member');
    const out = await make(await portalPersonCtx(db, w.ownerId));
    expect(out.readsNow).toBe(false);
    expect(out.key.readsPrivateMemory).toBe(true);
  });

  it('is shown in the key list, which tells it from the ordinary key', async () => {
    const ctx = await portalPersonCtx(db, w.ownerId);
    const reading = await make(ctx);
    const ordinary = await M.createAppKey({}, { appRef: w.appId, label: 'plain' }, ctx);
    expect(ordinary.key.readsPrivateMemory).toBe(false);
    expect(ordinary.rawKey.startsWith('hdr_app_')).toBe(true);
    const listed = (await Q.app(null, { ref: w.appId }, ctx)) as { id: string };
    const keys = await (resolvers as any).App.keys(listed, {}, ctx); // eslint-disable-line @typescript-eslint/no-explicit-any
    const by = Object.fromEntries(keys.map((k: { id: string; readsPrivateMemory: boolean }) => [k.id, k.readsPrivateMemory]));
    expect(by[reading.key.id]).toBe(true);
    expect(by[ordinary.key.id]).toBe(false);
  });
});

describe('#9906 C: who is refused (each pinned; no key and no audit row remain)', () => {
  const refusals: Array<[string, () => Promise<unknown>]> = [
    ['a stale sign-in', async () => portalPersonCtx(db, w.ownerId, { ageMs: 11 * 60_000 })],
    ['a sign-in with no login evidence', async () => portalPersonCtx(db, w.ownerId, { login: false })],
    ['a user API key', async () => ({ ...(await portalPersonCtx(db, w.ownerId)), apiKeyId: generateId() })],
    ['a worker session', async () => ({ ...(await portalPersonCtx(db, w.ownerId)), sessionId: 's', workerCredential: { id: 'c', sessionId: 's', workerId: 'w' } })],
    ['a run', async () => ({ ...(await portalPersonCtx(db, w.ownerId)), clientId: 'run:9906' })],
    ['an App key', async () => ({ ...(await portalPersonCtx(db, w.ownerId)), appId: w.appId, appKeyId: generateId() })],
    ['an impersonation', async () => ({ ...(await portalPersonCtx(db, w.ownerId)), impersonation: { actorUserId: w.ownerId } })],
  ];
  for (const [name, ctx] of refusals) {
    it(name, async () => {
      expect(await codeOf(make(await ctx()))).toMatch(/FRESH_SIGN_IN_REQUIRED|FORBIDDEN|UNAUTHORIZED/);
      expect(await keyRows()).toBe(0);
      expect(await audits()).toEqual([]);
    });
  }

  it('a member who is not the owner, even an admin member of the App', async () => {
    const other = await db.user.create({ data: { handle: `m${generateId().slice(-6)}` } });
    await createDbAppMember(db, w.appId, other.id, 'admin');
    expect(await codeOf(make(await portalPersonCtx(db, other.id)))).toMatch(/FORBIDDEN|UNAUTHORIZED/);
    expect(await keyRows()).toBe(0);
    expect(await audits()).toEqual([]);
  });

  it('an organization\'s App: it is not a person\'s own', async () => {
    const org = await db.organization.create({ data: { id: generateId(), name: 'org9906c', urn: 'org9906c' } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: w.ownerId, role: 'ADMIN' } });
    const orgApp = await db.app.create({ data: { id: generateId(), name: 'orgapp', urn: 'org9906c:app', organizationId: org.id } });
    expect(await codeOf(make(await portalPersonCtx(db, w.ownerId), orgApp.id))).toMatch(/FORBIDDEN|UNAUTHORIZED|NOT_A_PERSONS_APP/);
    expect(await db.appKey.count({ where: { appId: orgApp.id } })).toBe(0);
  });

  it('an App that does not exist, and one that is another person\'s, get the same answer', async () => {
    const ctx = await portalPersonCtx(db, w.ownerId);
    const foreign = await db.user.create({ data: { handle: `f${generateId().slice(-6)}` } });
    const theirs = await db.app.create({ data: { id: generateId(), name: 'theirs', urn: `f${foreign.id.slice(-6)}:app`, ownerUserId: foreign.id } });
    const ghost = await codeOf(make(ctx, generateId()));
    expect(ghost).not.toBe('NO_ERROR');
    expect(await codeOf(make(ctx, theirs.id))).toBe(ghost);
    expect(await db.appKey.count({ where: { appId: theirs.id } })).toBe(0);
  });

  it('a key of this flavour cannot make another (the door is a mutation, and the key writes nothing)', async () => {
    const out = await make(await portalPersonCtx(db, w.ownerId));
    const { auth } = await resolveCredentialContextWithStatus({ headers: { authorization: `Bearer ${out.rawKey}` } } as never, db);
    expect(auth.readOnlyKey).toBe(true);
    expect(await codeOf(make({ db, ...auth }))).not.toBe('NO_ERROR');
    expect(await keyRows()).toBe(1);
  });
});
