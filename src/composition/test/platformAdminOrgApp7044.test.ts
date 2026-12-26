/**
 * #7044 (QLY = A; hrn:node:hadronmemory.com:specs:cor:acl:010:01, hrn:node:hadronmemory.com:specs:cor:dmo:050:12): the
 * platform role alone is no way into an ORGANIZATION's App. Acme owns the App. Pat holds the platform role and is in
 * neither Acme nor the App; Raj is an ADMIN of Acme; Ana is nobody special. The person's-App half is
 * `platformAdminUserOwned1734.test.ts`. Every door runs for a platform ADMIN and for a platform OWNER.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { randomBytes } from 'node:crypto';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../modules/auth/middleware/auth.js';
import { appsManagedOnlyByPlatformRole, managesApp, managesAppBatch } from '../../modules/platform/lib/auth/appManagement.js';
import { runAuthContext } from '../../modules/auth/lib/auth/runPrincipal.js';
import { requireAppLifecycleAccess } from '../../modules/platform/api/graphql/schema/appManageAccess.js';
import { resolveWorkerBindCandidatesByName } from '../../modules/platform/api/graphql/schema/resolvers.worker.js';
import { mayHoldWorkerOfApp, mayTakeWorkerOfApp } from '../../modules/platform/lib/workerSessionCredential.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { serveEveryAgent } from '../../modules/platform/test/servedBootPrompt.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const App = (resolvers as any).App;

type Row = { id: string };

async function refusal(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (e) {
    if (e instanceof GraphQLError && e.extensions?.code) return String(e.extensions.code);
    if (e instanceof TypeError || e instanceof ReferenceError || !(e instanceof Error) || e.name.startsWith('Prisma')) throw e;
    return e.constructor.name;
  }
  throw new Error('expected a refusal, but the call passed');
}

describe.each(['ADMIN', 'OWNER'])('a platform %s on an organization\'s App', (platformRole) => {
  let pat: Row, raj: Row, ana: Row, acme: Row & { urn: string }, app: Row, agentId: string, kit: Row;

  const actingAs = (u: Row, roles: string[] = ['READER'], over: Partial<Context> = {}): Context => ({ db, userId: u.id, roles, ...over }) as Context;
  const asPat = (over: Partial<Context> = {}) => actingAs(pat, [platformRole], over);
  const inAcme = (role: string) => db.orgMember.create({ data: { organizationId: acme.id, userId: pat.id, role: role as never } });
  const inApp = (role: string) => db.appMember.create({ data: { appId: app.id, userId: pat.id, role } });
  const patsRow = () => db.appMember.findFirst({ where: { appId: app.id, userId: pat.id } });
  const keys = () => db.appKey.findMany({ where: { appId: app.id }, orderBy: { id: 'asc' } });
  const hosts = () => db.agentTeamHost.count({ where: { appId: app.id } });
  const appKey = async (): Promise<Row> => {
    const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
    return db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4) }, select: { id: true } });
  };
  const ensure = (who: Row, role: string, c: Context) => M.ensureAppMember({}, { appRef: app.id, userRef: who.id, role }, c);
  const join = (c: Context) => M.joinApp({}, { appRef: app.id }, c);
  const selfJoin = async (c: Context) => App.selfJoin(await db.app.findUniqueOrThrow({ where: { id: app.id } }), {}, c);
  const open = () => db.agent.update({ where: { id: agentId }, data: { installationPolicy: { memberRoles: ['owner', 'member'], maxMembers: 'unlimited', selfJoinRole: 'member' } } });
  const takeWorkerName = (c: Context) => M.startSession({}, { input: { id: generateId(), workerRef: kit.id, appRef: app.id } }, c);
  const holder = async () => (await db.worker.findUniqueOrThrow({ where: { id: kit.id } })).heldByUserId;
  /** A client that runs `first` just before the next transaction opens: what committed between the check and the locks. */
  const racedBy = (first: () => Promise<unknown>) => {
    const original = db.$transaction.bind(db);
    return new Proxy(db, {
      get: (target, prop) => prop !== '$transaction' ? Reflect.get(target, prop, target) : async (...args: Parameters<typeof original>) => {
        await first();
        return Reflect.apply(original, db, args);
      },
    });
  };

  beforeEach(async () => {
    await cleanDb(db);
    const n = Math.floor(Math.random() * 1_000_000);
    const user = (k: number, name: string, roles: string[]) =>
      db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `${name}-${n}`, handle: `${name}7044`, roles: roles as never }, select: { id: true } });
    pat = await user(71, 'pat', [platformRole]);
    raj = await user(72, 'raj', ['READER']);
    ana = await user(73, 'ana', ['READER']);
    acme = await db.organization.create({ data: { name: 'Acme', urn: `acme-${n}.example` }, select: { id: true, urn: true } });
    await db.orgMember.create({ data: { organizationId: acme.id, userId: raj.id, role: 'ADMIN' } });
    agentId = (await M.createAgent({}, { orgRef: acme.id, name: 'Team Agent', visibility: 'PUBLIC' }, actingAs(raj))).id;
    await db.agent.update({ where: { id: agentId }, data: { installationPolicy: { memberRoles: ['owner', 'member'], maxMembers: 'unlimited' } } });
    app = await db.app.create({ data: { organizationId: acme.id, name: 'Eng', urn: `${acme.urn}:eng` }, select: { id: true } });
    await db.appAgent.create({ data: { appId: app.id, agentId } });
    kit = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Kit', slug: 'kit' } as never, select: { id: true } });
    await serveEveryAgent(db);
  });

  describe('members', () => {
    it('adds and removes someone else as before, and not themselves, at any role', async () => {
      for (const role of ['member', 'owner']) expect(await refusal(ensure(pat, role, asPat()))).toBe('FORBIDDEN');
      expect(await patsRow()).toBeNull();
      await ensure(ana, 'member', asPat());
      expect(await db.appMember.count({ where: { appId: app.id, userId: ana.id } })).toBe(1);
      await M.removeAppMember({}, { appRef: app.id, userRef: ana.id }, asPat());
      expect(await db.appMember.count({ where: { appId: app.id, userId: ana.id } })).toBe(0);
    });

    it('a member whom Raj added can\'t change their own role through the platform role, and can leave', async () => {
      await inAcme('READER');
      await ensure(pat, 'member', actingAs(raj));
      expect(await refusal(ensure(pat, 'owner', asPat()))).toBe('FORBIDDEN');
      expect(await patsRow()).toMatchObject({ role: 'member' });
      await M.leaveApp({}, { appRef: app.id }, asPat());
      expect(await patsRow()).toBeNull();
    });

    it('whoever manages the App in their own right adds themselves: Raj, and a platform admin who is an ADMIN or OWNER of Acme', async () => {
      await ensure(raj, 'owner', actingAs(raj));
      expect(await db.appMember.findFirst({ where: { appId: app.id, userId: raj.id } })).toMatchObject({ role: 'owner' });
      for (const role of ['ADMIN', 'OWNER']) {
        await inAcme(role);
        await ensure(pat, 'owner', asPat());
        expect(await patsRow()).toMatchObject({ role: 'owner' });
        await ensure(pat, 'member', asPat());
        await db.appMember.deleteMany({ where: { userId: pat.id } });
        await db.orgMember.deleteMany({ where: { userId: pat.id } });
      }
    });

    it('one who stops being an ADMIN of Acme before the locks is judged on what is left', async () => {
      await inAcme('ADMIN');
      const client = racedBy(() => db.orgMember.updateMany({ where: { userId: pat.id }, data: { deletedAt: new Date() } }));
      expect(await refusal(ensure(pat, 'member', asPat({ db: client })))).toBe('FORBIDDEN');
      expect(await patsRow()).toBeNull();
    });
  });

  describe('joining', () => {
    beforeEach(async () => { await open(); });

    it('is refused on an App open to everyone, and selfJoin says CLOSED', async () => {
      expect(await selfJoin(asPat())).toEqual({ state: 'CLOSED', role: null });
      expect(await refusal(join(asPat()))).toBe('SelfJoinNotAllowedError');
      expect(await patsRow()).toBeNull();
      await join(actingAs(ana)); // open to a person without the platform role
      expect(await db.appMember.count({ where: { appId: app.id, userId: ana.id } })).toBe(1);
    });

    it('is refused to one who belongs to Acme without managing the App', async () => {
      await inAcme('CONTRIBUTOR');
      expect(await selfJoin(asPat())).toEqual({ state: 'CLOSED', role: null });
      expect(await refusal(join(asPat()))).toBe('SelfJoinNotAllowedError');
      expect(await patsRow()).toBeNull();
    });

    it('works for one who is an ADMIN of Acme, and a member re-joins as before', async () => {
      await inAcme('ADMIN');
      expect(await selfJoin(asPat())).toEqual({ state: 'OPEN', role: 'member' });
      expect((await join(asPat())).appMember).toMatchObject({ role: 'member' });
      await db.orgMember.deleteMany({ where: { userId: pat.id } });
      expect(await selfJoin(asPat())).toEqual({ state: 'MEMBER', role: null });
      expect((await join(asPat())).appMember).toMatchObject({ role: 'member' });
    });

    it('is judged on the standing under the locks: an Acme ADMIN removed, and a platform role given, meanwhile', async () => {
      await inAcme('ADMIN');
      const removed = racedBy(() => db.orgMember.updateMany({ where: { userId: pat.id }, data: { deletedAt: new Date() } }));
      expect(await refusal(join(asPat({ db: removed })))).toBe('SelfJoinNotAllowedError');
      expect(await refusal(join(actingAs(pat, ['READER'])))).toBe('SelfJoinNotAllowedError'); // a token older than the role
      expect(await patsRow()).toBeNull();
    });
  });

  describe('keys and hosts', () => {
    const issues: Array<[string, (c: Context) => Promise<unknown>]> = [
      ['createAppKey', (c) => M.createAppKey({}, { appRef: app.id, label: 'k' }, c)],
      ['regenerateAppKey', (c) => M.regenerateAppKey({}, { appRef: app.id }, c)],
      ['joinAgentTeamHost', (c) => M.joinAgentTeamHost({}, { input: { appRef: app.id, hostId: 'pats' } }, c)],
      ['joinAgentTeamHost with replace', (c) => M.joinAgentTeamHost({}, { input: { appRef: app.id, hostId: 'pats', replace: true } }, c)],
    ];

    it.each(issues)('%s is refused with nothing written, as an outsider and as an ordinary member', async (_, issue) => {
      await appKey();
      const had = await keys();
      expect(await refusal(issue(asPat()))).toBe('FORBIDDEN');
      await inApp('member');
      expect(await refusal(issue(asPat()))).toBe('FORBIDDEN');
      expect(await keys()).toEqual(had); // the old key stays live
      expect(await hosts()).toBe(0);
    });

    it.each(issues)('%s works for Raj, an Acme ADMIN or OWNER and an owner-role member who hold the platform role', async (_, issue) => {
      const clear = () => db.$transaction([db.agentTeamHost.deleteMany({ where: { appId: app.id } }), db.appKey.deleteMany({ where: { appId: app.id } })]);
      const passes = async (c: Context) => { await issue(c); expect((await keys()).filter((k) => !k.revokedAt)).toHaveLength(1); await clear(); };
      await passes(actingAs(raj));
      for (const role of ['ADMIN', 'OWNER']) {
        await inAcme(role);
        await passes(asPat());
        await db.orgMember.deleteMany({ where: { userId: pat.id } });
      }
      await inAcme('CONTRIBUTOR'); // hadron-internal#125: an owner of an org App is a live member of it
      await inApp('owner');
      await passes(asPat());
    });

    it.each(issues)('%s is judged again under the locks', async (_, issue) => {
      await inAcme('ADMIN');
      const client = racedBy(() => db.orgMember.updateMany({ where: { userId: pat.id }, data: { deletedAt: new Date() } }));
      expect(await refusal(issue(asPat({ db: client })))).toBe('FORBIDDEN');
      expect(await keys()).toEqual([]);
      expect(await hosts()).toBe(0);
    });

    it('lists and revokes keys and removes a host as before', async () => {
      const key = await appKey();
      expect((await Q.appKeys({}, { appRef: app.id }, asPat())).map((k: Row) => k.id)).toEqual([key.id]);
      await M.revokeAppKey({}, { id: key.id }, asPat());
      expect((await keys()).every((k) => k.revokedAt !== null)).toBe(true);
      await M.joinAgentTeamHost({}, { input: { appRef: app.id, hostId: 'acmes' } }, actingAs(raj));
      expect(await M.removeAgentTeamHost({}, { input: { appRef: app.id, hostId: 'acmes' } }, asPat())).toBe(true);
      expect(await db.agentTeamHost.count({ where: { appId: app.id, removedAt: null } })).toBe(0);
    });
  });

  describe('a worker\'s name', () => {
    it('is not theirs to take, named by id or by its name', async () => {
      expect(await refusal(takeWorkerName(asPat()))).toBe('FORBIDDEN');
      expect(await refusal(M.startSession({}, { input: { id: generateId(), workerRef: 'Kit', appRef: app.id } }, asPat()))).toBe('FORBIDDEN');
      expect(await refusal(M.startSession({}, { input: { id: generateId(), workerRef: kit.id } }, asPat()))).toBe('FORBIDDEN');
      expect(await holder()).toBeNull();
      expect(await db.session.count({ where: { workerId: kit.id } })).toBe(0);
    });

    it('is theirs to take as an ordinary member of the App, or a CONTRIBUTOR of Acme; not as a READER', async () => {
      await inApp('member');
      await takeWorkerName(asPat());
      expect(await holder()).toBe(pat.id);
      const free = async () => {
        await db.session.deleteMany({ where: { workerId: kit.id } });
        await db.worker.update({ where: { id: kit.id }, data: { heldByUserId: null, heldAt: null } });
        await db.appMember.deleteMany({ where: { userId: pat.id } });
        await db.orgMember.deleteMany({ where: { userId: pat.id } });
      };
      await free();
      await inAcme('CONTRIBUTOR');
      await takeWorkerName(asPat());
      expect(await holder()).toBe(pat.id);
      await free();
      await inAcme('READER');
      expect(await refusal(takeWorkerName(asPat()))).toBe('FORBIDDEN');
      expect(await holder()).toBeNull();
    });

    it('a name they can\'t take is no candidate for a bind by bare name, so it never makes their own ambiguous', async () => {
      const mine = await db.app.create({ data: { ownerUserId: pat.id, name: 'Mine', urn: 'pat7044:mine' }, select: { id: true } });
      const own = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: mine.id, agentId, name: 'Kit', slug: 'kit' } as never, select: { id: true } });
      const bare = () => M.startSession({}, { input: { id: generateId(), workerRef: 'Kit' } }, asPat());
      expect(await bare()).toMatchObject({ workerId: own.id });
    });

    it('one they already hold stays theirs, and its credential stays good', async () => {
      await db.worker.update({ where: { id: kit.id }, data: { heldByUserId: pat.id, heldAt: new Date() } });
      expect(await takeWorkerName(asPat())).toMatchObject({ workerId: kit.id, userId: pat.id });
      expect(await holder()).toBe(pat.id);
      expect(await mayHoldWorkerOfApp(asPat(), await db.app.findUniqueOrThrow({ where: { id: app.id } }))).toBe(true);
    });
  });

  describe('createApp, which makes its creator an owner-role member', () => {
    const create = async (c: Context) => {
      const made = await M.createApp({}, { orgRef: acme.id, agentRef: agentId, name: 'Made', urn: `${acme.urn}:made` }, c);
      return db.appMember.findMany({ where: { appId: made.id }, select: { userId: true, role: true } });
    };
    it('gives none to one who creates it through the platform role, outside Acme or a READER of it', async () => {
      await inAcme('READER');
      expect(await create(asPat())).toEqual([]);
    });
    it('gives one to Raj', async () => { expect(await create(actingAs(raj))).toEqual([{ userId: raj.id, role: 'owner' }]); });
    it('gives one to a platform admin who is an ADMIN of Acme', async () => {
      await inAcme('ADMIN');
      expect(await create(asPat())).toEqual([{ userId: pat.id, role: 'owner' }]);
    });
  });

  // #7242 (the deferred P3s of #7084's review). No behaviour changes: these pin what the code already answers.
  describe('#7242: reads, batches and doors that the first pins left open', () => {
    /** A client that records each `orgMember.findMany`, the read `App.selfJoin` pays to learn who manages an App. */
    const countingOrgReads = (reads: string[]) => new Proxy(db, {
      get: (target, prop) => {
        const value = Reflect.get(target, prop, target);
        if (prop !== 'orgMember') return value;
        return new Proxy(value as object, { get: (t, p) => { if (p === 'findMany') reads.push('orgMember.findMany'); return Reflect.get(t, p, t); } });
      },
    });

    it('App.selfJoin reads who manages the App only for an App that has not answered already: a member and an uninstalled App do not pay it', async () => {
      await open();
      const reads: string[] = [];
      await inApp('member');
      expect(await selfJoin(asPat({ db: countingOrgReads(reads) as never }))).toEqual({ state: 'MEMBER', role: null });
      expect(reads).toEqual([]);
      await db.appMember.deleteMany({ where: { userId: pat.id } });
      await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
      expect(await selfJoin(asPat({ db: countingOrgReads(reads) as never }))).toEqual({ state: 'CLOSED', role: null });
      expect(reads).toEqual([]);
      await db.app.update({ where: { id: app.id }, data: { uninstalledAt: null } });
      expect(await selfJoin(asPat({ db: countingOrgReads(reads) as never }))).toEqual({ state: 'CLOSED', role: null }); // the platform role alone: the read is made
      expect(reads).toEqual(['orgMember.findMany']);
    });

    it('App.selfJoin of more Apps than one chunk (APP_CHUNK = 500) answers each as it would alone', async () => {
      await open();
      const total = 503;
      const ids = Array.from({ length: total }, () => generateId());
      await db.app.createMany({ data: ids.map((id, i) => ({ id, organizationId: acme.id, name: `Bulk ${i}`, urn: `${acme.urn}:bulk${i}` })) });
      await db.appAgent.createMany({ data: ids.map((id) => ({ appId: id, agentId })) });
      await db.appMember.create({ data: { appId: ids[total - 1]!, userId: pat.id, role: 'member' } }); // in the second chunk
      await db.app.update({ where: { id: ids[1]! }, data: { uninstalledAt: new Date() } });
      const c = asPat(); // one context, so one batch
      const answers = await Promise.all(ids.map((id) => App.selfJoin({ id }, {}, c)));
      expect(answers.slice(0, 1)).toEqual([{ state: 'CLOSED', role: null }]);
      expect(answers[total - 1]).toEqual({ state: 'MEMBER', role: null });
      expect(answers.filter((a: { state: string }) => a.state === 'CLOSED')).toHaveLength(total - 1);
    });

    it('an App key and a run get nothing through the platform role: no App is theirs by it, and nothing manages for them', async () => {
      const row = await db.app.findUniqueOrThrow({ where: { id: app.id } });
      const keyRow = await appKey();
      // A real App key principal (no user, the key id, the App) and a hostile one that also claims the platform role; a real run.
      const principals = {
        'an App key': { appId: app.id, appKeyId: keyRow.id, roles: [] },
        'an App key that claims the platform role': { appId: app.id, appKeyId: keyRow.id, roles: [platformRole] },
        'a run': runAuthContext({ id: generateId(), appId: app.id, userId: pat.id, organizationId: acme.id }),
      };
      for (const [who, principal] of Object.entries(principals)) {
        const caller = { ...principal, db } as never;
        expect([who, [...(await appsManagedOnlyByPlatformRole(caller, [row]))]]).toEqual([who, []]);
        for (const act of ['manage', 'app-lifecycle', 'hold-worker', undefined]) expect([who, act, await managesApp(caller, row, act as never)]).toEqual([who, act, false]);
        // A principal that is not a person carries no platform role in practice (an App key's and a run's roles are empty), so the
        // door is asked of the two real ones; the hostile key above is for the predicates, which decide on the user as well.
        if (!who.includes('claims')) expect([who, await refusal(requireAppLifecycleAccess(caller, row))]).toEqual([who, 'FORBIDDEN']);
      }
    });

    it('a platform role alone is admitted to app-lifecycle and refused hold-worker on an organization\'s App', async () => {
      const row = await db.app.findUniqueOrThrow({ where: { id: app.id } });
      await requireAppLifecycleAccess(asPat(), row);
      expect(await mayTakeWorkerOfApp(asPat(), row)).toBe(false);
      expect(await refusal(takeWorkerName(asPat()))).toBe('FORBIDDEN');
    });

    it('startSession keeps its refusals and their messages: not a participant of an organization\'s App, and a member of a person\'s App who does not manage it', async () => {
      const message = async (call: Promise<unknown>) => {
        try { await call; } catch (e) { if (e instanceof GraphQLError) return [e.extensions?.code, e.message]; throw e; }
        throw new Error('expected a refusal, but the call passed');
      };
      expect(await message(takeWorkerName(asPat()))).toEqual(['FORBIDDEN', 'You are not a member of this worker\'s App, so you cannot take one of its names.']);
      const mine = await db.app.create({ data: { ownerUserId: ana.id, name: 'Anas', urn: `ana7242:${generateId().toLowerCase()}` }, select: { id: true } });
      await db.appAgent.create({ data: { appId: mine.id, agentId } });
      const zed = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: mine.id, agentId, name: 'Zed', slug: 'zed' } as never, select: { id: true } });
      const takeZed = (c: Context) => M.startSession({}, { input: { id: generateId(), workerRef: zed.id, appRef: mine.id } }, c);
      expect(await message(takeZed(asPat()))).toEqual(['APP_NOT_FOUND', 'App not found.']); // a person's App hides from a non-participant first
      await db.appMember.create({ data: { appId: mine.id, userId: pat.id, role: 'member' } });
      expect(await message(takeZed(asPat()))).toEqual(['FORBIDDEN', 'Only the owner of this App, or whoever manages it, can take one of its worker names.']);
      expect((await db.worker.findUniqueOrThrow({ where: { id: zed.id } })).heldByUserId).toBeNull();
      await takeZed(actingAs(ana, ['READER'])); // its owner takes it
      expect((await db.worker.findUniqueOrThrow({ where: { id: zed.id } })).heldByUserId).toBe(ana.id);
    });

    it('a bind by bare name lists the organization\'s App for a CONTRIBUTOR of it who holds the platform role, and not for a READER or for the role alone', async () => {
      const names = async () => (await resolveWorkerBindCandidatesByName(asPat(), 'Kit')).map((c) => c.app.id);
      expect(await names()).toEqual([]);
      await inAcme('READER');
      expect(await names()).toEqual([]);
      await db.orgMember.deleteMany({ where: { userId: pat.id } });
      await inAcme('CONTRIBUTOR');
      expect(await names()).toEqual([app.id]);
    });

    it('a name already held by the platform-role holder is still listed, as before', async () => {
      await db.worker.update({ where: { id: kit.id }, data: { heldByUserId: pat.id, heldAt: new Date() } });
      expect((await resolveWorkerBindCandidatesByName(asPat(), 'Kit')).map((c) => c.app.id)).toEqual([app.id]);
    });

    it('the table says what self-admission means: managed in one\'s own right, so the role alone is never an owner row', async () => {
      const row = await db.app.findUniqueOrThrow({ where: { id: app.id } });
      expect([...(await appsManagedOnlyByPlatformRole(asPat(), [row]))]).toEqual([app.id]);
      await inAcme('ADMIN');
      expect([...(await appsManagedOnlyByPlatformRole(asPat(), [row]))]).toEqual([]);
    });
  });

  it('the table of acts: the platform role gives every act but the two that let its holder in', async () => {
    const row = await db.app.findUniqueOrThrow({ where: { id: app.id } });
    const asks = async (c: Context, act?: string) => {
      const one = await managesApp(c, row, act as never);
      expect((await managesAppBatch(c, [row], act as never)).get(app.id)).toBe(one);
      return one;
    };
    for (const act of ['key-issue', 'self-admission']) {
      expect([act, await asks(asPat(), act)]).toEqual([act, false]);
      expect([act, await asks(actingAs(raj), act)]).toEqual([act, true]);
    }
    for (const act of ['manage', 'host-remove', 'host-command', 'reporting-line', 'grant-give', 'content', 'secret', undefined]) {
      expect([act, await asks(asPat(), act)]).toEqual([act, true]);
    }
  });
});
