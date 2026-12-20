/**
 * #1880 (S2b): losing access to the App ends the holder's worker session credential in the transaction that takes the
 * access away (Holger, QNB B: any loss ends it for good, even if nobody used it in between and access came back).
 *
 * Every door's case has the same shape: bind, lose access through the DOOR, regain it, and only then check. With no
 * check in between, S1's own stamp (made when a check runs) cannot be what ended it. A change that leaves the holder
 * able to hold the worker (hrn:node:hadronmemory.com:specs:cor:agt:020:09) leaves the credential live.
 * The gate's list: https://github.com/amalitlab/hadron-server/issues/1880#issuecomment-7750786817
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { PrismaClient, type Prisma } from '../../../generated/prisma/index.js';
import { observeTransactionBackend, waitForAdvisoryWaiter } from '../../../shared/test/advisoryWaiter.js';
import { waitForLockWaitersBlockedBy } from '../../../shared/test/lockWait.js';
import { holdInTransaction } from '../../../shared/test/lockHold.js';
import { authorityAnchorDomain, lockAuthorityAnchors, type AuthorityAnchor } from '../../auth/lib/auth/authorityAnchors.js';
import { approvedMergeProof } from '../../auth/test/mergeConsent.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';
import { WORKER_SIGNATURE_DEFAULTS } from './workerSignature.js';
import { checkWorkerSessionCredential, issueWorkerSessionCredential } from './workerSessionCredential.js';
import { endDepartedMemberGrants } from './grants/departure.js';
import { joinApp } from '../controller/operations/joinApp.js';
import { ensureAppMember } from '../controller/operations/ensureAppMember.js';

const M = resolvers.Mutation as any;
const S = (resolvers as any).Session;
const ENDED = { live: false, reason: 'holder-may-not-hold' };

let admin: { id: string }, holder: { id: string }, owner: { id: string };
let orgId: string;

const as = (user: { id: string }, roles: string[] = ['READER']): Context => ({ db, userId: user.id, roles }) as unknown as Context;
const platformAdmin = () => as(admin, ['ADMIN']);
const check = (raw: string) => checkWorkerSessionCredential(db, raw);
const row = (sessionId: string) => db.workerSessionCredential.findFirstOrThrow({ where: { sessionId } });
const user = (roles: string[] = ['READER']) =>
  db.user.create({ data: { id: generateId(), handle: `u-${generateId()}`, roles: roles as never } });

/** An App with an installed Agent that offers owner and member, and one worker. */
async function team(own: { organizationId: string } | { ownerUserId: string }) {
  const app = await db.app.create({ data: { ...own, name: 'Team', urn: `s2b.example:team-${generateId()}` } });
  const agent = await db.agent.create({
    data: {
      ...own, name: 'Engineer', urn: `hrn:agent:test:eng-${generateId()}`,
      installationPolicy: { maxMembers: 'unlimited', memberRoles: ['owner', 'member'], selfJoinRole: 'member' },
    },
  });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Iris', slug: 'iris' } });
  return { appId: app.id, workerId: worker.id };
}
async function bind(t: { appId: string; workerId: string }, who = holder, roles: string[] = ['READER']) {
  const session = await M.startSession({}, { input: { id: generateId(), workerRef: t.workerId, appRef: t.appId, force: true } }, as(who, roles));
  return { session, raw: S.credential(session) as string };
}
/** #7044: the platform role alone takes no free name, but keeps one held already; so these tests start from a held worker. */
const hold = (t: { workerId: string }) => db.worker.update({ where: { id: t.workerId }, data: { heldByUserId: holder.id, heldAt: new Date() } });
const orgRole = (role: string, who = holder) => db.orgMember.create({ data: { organizationId: orgId, userId: who.id, role: role as never } });
const appRole = (appId: string, role: string, who = holder) => db.appMember.create({ data: { appId, userId: who.id, role } });

beforeEach(async () => {
  await cleanDb(db);
  admin = await user(['ADMIN']);
  holder = await user();
  owner = await user();
  orgId = (await db.organization.create({ data: { id: generateId(), name: 's2b', urn: `s2b-${generateId()}` } })).id;
  await orgRole('OWNER', owner);
});

const rejoinAsOwner = (appId: string) => M.ensureAppMember({}, { appRef: appId, userRef: holder.id, role: 'owner' }, as(owner));

describe('#1880 S2b: the organization doors', () => {
  it('removeOrgMember ends it when the organization role was the only standing, and a rejoin does not revive it', async () => {
    const t = await team({ organizationId: orgId });
    await orgRole('CONTRIBUTOR');
    const { session, raw } = await bind(t);
    await M.removeOrgMember({}, { orgRef: orgId, userRef: holder.id }, as(owner));
    expect(await row(session.id)).toMatchObject({ revokedReason: 'holder-may-not-hold' });
    await M.addOrgMember({}, { orgRef: orgId, userRef: holder.id, role: 'CONTRIBUTOR' }, as(owner));
    expect(await check(raw)).toEqual(ENDED);
    // A new session gets a new credential.
    const again = await bind(t);
    expect(again.raw).not.toBe(raw);
    expect(await check(again.raw)).toMatchObject({ live: true });
  });

  it('removeOrgMember leaves it live while the holder is still a member of the App', async () => {
    const t = await team({ organizationId: orgId });
    await orgRole('CONTRIBUTOR');
    await appRole(t.appId, 'member');
    const { session, raw } = await bind(t);
    await M.removeOrgMember({}, { orgRef: orgId, userRef: holder.id }, as(owner));
    expect((await row(session.id)).revokedAt).toBeNull();
    expect(await check(raw)).toMatchObject({ live: true });
  });

  it('removeOrgMember ends it when it rests on an App owner role, which that removal ends too (#6516), and only then', async () => {
    const t = await team({ organizationId: orgId });
    const kept = await team({ organizationId: orgId });
    await orgRole('READER');
    await appRole(t.appId, 'owner');
    await appRole(kept.appId, 'member');
    const [a, b] = [await bind(t), await bind(kept)];
    await M.removeOrgMember({}, { orgRef: orgId, userRef: holder.id }, as(owner));
    expect(await db.appMember.findMany({ where: { userId: holder.id }, select: { appId: true } })).toEqual([{ appId: kept.appId }]);
    expect(await row(a.session.id)).toMatchObject({ revokedReason: 'holder-may-not-hold' });
    expect(await check(b.raw)).toMatchObject({ live: true });
    await M.addOrgMember({}, { orgRef: orgId, userRef: holder.id, role: 'CONTRIBUTOR' }, as(owner));
    await rejoinAsOwner(t.appId);
    expect(await check(a.raw)).toEqual(ENDED);
  });

  it('removeOrgMember ends it in that organization\'s Apps only, and only the removed person\'s', async () => {
    const t = await team({ organizationId: orgId });
    const second = await team({ organizationId: orgId });
    const elsewhere = (await db.organization.create({ data: { id: generateId(), name: 'else', urn: `else-${generateId()}` } })).id;
    const far = await team({ organizationId: elsewhere });
    const mine = await team({ ownerUserId: holder.id });
    await orgRole('CONTRIBUTOR');
    await db.orgMember.create({ data: { organizationId: elsewhere, userId: holder.id, role: 'CONTRIBUTOR' } });
    const [a, b] = [await bind(t), await bind(far)];
    const [own, others] = [await bind(mine), await bind(second, owner)];
    await M.removeOrgMember({}, { orgRef: orgId, userRef: holder.id }, as(owner));
    expect((await row(a.session.id)).revokedAt).not.toBeNull();
    for (const kept of [b, own, others]) expect((await row(kept.session.id)).revokedAt).toBeNull();
  });

  it('updateOrgMember ends it when the role falls below CONTRIBUTOR, also after the role is given back', async () => {
    const t = await team({ organizationId: orgId });
    await orgRole('CONTRIBUTOR');
    const { session, raw } = await bind(t);
    await M.updateOrgMember({}, { orgRef: orgId, userRef: holder.id, role: 'READER' }, as(owner));
    expect(await row(session.id)).toMatchObject({ revokedReason: 'holder-may-not-hold' });
    await M.updateOrgMember({}, { orgRef: orgId, userRef: holder.id, role: 'CONTRIBUTOR' }, as(owner));
    expect(await check(raw)).toEqual(ENDED);
  });

  it('updateOrgMember leaves it live when the new role still suffices, or the App membership does', async () => {
    const t = await team({ organizationId: orgId });
    await orgRole('ADMIN');
    const { raw } = await bind(t);
    await M.updateOrgMember({}, { orgRef: orgId, userRef: holder.id, role: 'CONTRIBUTOR' }, as(owner));
    expect(await check(raw)).toMatchObject({ live: true });
    await appRole(t.appId, 'member');
    await M.updateOrgMember({}, { orgRef: orgId, userRef: holder.id, role: 'READER' }, as(owner));
    expect(await check(raw)).toMatchObject({ live: true });
  });

  for (const role of ['ADMIN', 'OWNER']) {
    it(`updateUserRoles ends it when the platform ${role} role was the only standing`, async () => {
      const t = await team({ organizationId: orgId });
      await db.user.update({ where: { id: holder.id }, data: { roles: [role] as never } });
      await hold(t);
      const { session, raw } = await bind(t, holder, [role]);
      await M.updateUserRoles({}, { userId: holder.id, roles: ['READER'] }, platformAdmin());
      expect(await row(session.id)).toMatchObject({ revokedReason: 'holder-may-not-hold' });
      await M.updateUserRoles({}, { userId: holder.id, roles: [role] }, platformAdmin());
      expect(await check(raw)).toEqual(ENDED);
    });
  }

  it('updateUserRoles leaves it live when the holder has another standing, or keeps a platform role that suffices', async () => {
    const t = await team({ organizationId: orgId });
    await db.user.update({ where: { id: holder.id }, data: { roles: ['ADMIN', 'OWNER'] } });
    await hold(t);
    const { raw } = await bind(t, holder, ['ADMIN', 'OWNER']);
    await M.updateUserRoles({}, { userId: holder.id, roles: ['ADMIN'] }, platformAdmin());
    expect(await check(raw)).toMatchObject({ live: true });
    await orgRole('CONTRIBUTOR');
    await M.updateUserRoles({}, { userId: holder.id, roles: ['READER'] }, platformAdmin());
    expect(await check(raw)).toMatchObject({ live: true });
  });
});

describe('#1880 S2b: the App doors', () => {
  const rejoin = (appId: string) => M.ensureAppMember({}, { appRef: appId, userRef: holder.id, role: 'member' }, as(owner));

  it('removeAppMember ends it when the membership was the only standing, also after the person is added again', async () => {
    const t = await team({ organizationId: orgId });
    await appRole(t.appId, 'member');
    const { session, raw } = await bind(t);
    await M.removeAppMember({}, { appRef: t.appId, userRef: holder.id }, as(owner));
    expect(await row(session.id)).toMatchObject({ revokedReason: 'holder-may-not-hold' });
    await rejoin(t.appId);
    expect(await check(raw)).toEqual(ENDED);
  });

  it('leaveApp ends it when the membership was the only standing, also after the person joins again', async () => {
    const t = await team({ organizationId: orgId });
    await appRole(t.appId, 'member');
    const { session, raw } = await bind(t);
    await M.leaveApp({}, { appRef: t.appId }, as(holder));
    expect(await row(session.id)).toMatchObject({ revokedReason: 'holder-may-not-hold' });
    await M.joinApp({}, { appRef: t.appId }, as(holder));
    expect(await check(raw)).toEqual(ENDED);
  });

  it('leaving or being removed leaves it live while an organization role suffices', async () => {
    const t = await team({ organizationId: orgId });
    await orgRole('CONTRIBUTOR');
    await appRole(t.appId, 'member');
    const { raw } = await bind(t);
    await M.leaveApp({}, { appRef: t.appId }, as(holder));
    expect(await check(raw)).toMatchObject({ live: true });
    await rejoin(t.appId);
    await M.removeAppMember({}, { appRef: t.appId, userRef: holder.id }, as(owner));
    expect(await check(raw)).toMatchObject({ live: true });
  });

  it('leaving one App leaves a credential of another App live', async () => {
    const [t, u] = [await team({ organizationId: orgId }), await team({ organizationId: orgId })];
    await appRole(t.appId, 'member');
    await appRole(u.appId, 'member');
    const kept = await bind(u);
    await M.leaveApp({}, { appRef: t.appId }, as(holder));
    expect((await row(kept.session.id)).revokedAt).toBeNull();
  });

  it('ensureAppMember ends it when an owner of a person\'s App is given a lower role, also after the role is given back', async () => {
    const t = await team({ ownerUserId: owner.id });
    await appRole(t.appId, 'owner');
    const { session, raw } = await bind(t);
    const set = (role: string) => M.ensureAppMember({}, { appRef: t.appId, userRef: holder.id, role }, as(owner));
    await set('member');
    expect(await row(session.id)).toMatchObject({ revokedReason: 'holder-may-not-hold' });
    await set('owner');
    expect(await check(raw)).toEqual(ENDED);
  });

  it('ensureAppMember leaves it live on an organization\'s App, where any member may hold a worker', async () => {
    const t = await team({ organizationId: orgId });
    await orgRole('READER');
    await appRole(t.appId, 'owner');
    const { raw } = await bind(t);
    await M.ensureAppMember({}, { appRef: t.appId, userRef: holder.id, role: 'member' }, as(owner));
    expect(await check(raw)).toMatchObject({ live: true });
  });

  it('uninstallApp ends every credential of the App, whoever holds it, and a reinstall revives none', async () => {
    const t = await team({ organizationId: orgId });
    const u = await team({ organizationId: orgId });
    await orgRole('CONTRIBUTOR');
    const secondWorker = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, appId: t.appId, agentId: (await db.worker.findUniqueOrThrow({ where: { id: t.workerId } })).agentId, name: 'Ada', slug: 'ada' },
    });
    const a = await bind(t);
    const b = await bind({ appId: t.appId, workerId: secondWorker.id }, owner);
    const kept = await bind(u);
    await M.uninstallApp({}, { ref: t.appId }, as(owner));
    for (const x of [a, b]) expect(await row(x.session.id)).toMatchObject({ revokedReason: 'holder-may-not-hold' });
    expect((await row(kept.session.id)).revokedAt).toBeNull();
    await M.reinstallApp({}, { ref: t.appId }, as(owner));
    for (const x of [a, b]) expect(await check(x.raw)).toEqual(ENDED);
  });

  it('keeps the first end: a later loss does not change why or when it ended', async () => {
    const t = await team({ organizationId: orgId });
    await appRole(t.appId, 'member');
    const { session } = await bind(t);
    await M.endSession({}, { id: session.id }, as(holder));
    const first = await row(session.id);
    await M.leaveApp({}, { appRef: t.appId }, as(holder));
    expect(await row(session.id)).toEqual(first);
  });
});

describe('#1880 S2b: an account merge', () => {
  const merge = async (source: { id: string }, target: { id: string }) =>
    M.mergeUsers({}, { input: { source: source.id, target: target.id, consentProof: await approvedMergeProof(db, source.id, target.id, admin.id) } }, platformAdmin());

  it('ends the merged-away person\'s credential: the session moves to the survivor, the credential does not', async () => {
    const t = await team({ ownerUserId: holder.id });
    const survivor = await user();
    const { session, raw } = await bind(t);
    await merge(holder, survivor);
    expect(await db.app.findUniqueOrThrow({ where: { id: t.appId } })).toMatchObject({ ownerUserId: survivor.id });
    expect(await db.session.findUniqueOrThrow({ where: { id: session.id } })).toMatchObject({ userId: survivor.id });
    expect((await row(session.id)).holderUserId).toBe(holder.id);
    expect(await check(raw)).toEqual({ live: false, reason: 'session-rebound' });
  });

  it('leaves the survivor\'s credential live, and an owner-member\'s on the App whose owner changed', async () => {
    const survivor = await user();
    const theirs = await team({ ownerUserId: survivor.id });
    const moved = await team({ ownerUserId: holder.id });
    await appRole(moved.appId, 'owner', owner);
    const a = await bind(theirs, survivor);
    const b = await bind(moved, owner);
    await merge(holder, survivor);
    expect(await check(a.raw)).toMatchObject({ live: true });
    expect(await check(b.raw)).toMatchObject({ live: true });
  });
});

describe('#1880 S2b: a door judges only the Apps it holds the anchors of', () => {
  // The standing elsewhere is taken away by a raw write, through no door, so only an unscoped door would end that one.
  it('an App door leaves another App\'s credential alone, an organization door another organization\'s', async () => {
    const here = await team({ organizationId: orgId });
    const elsewhere = (await db.organization.create({ data: { id: generateId(), name: 'else', urn: `else-${generateId()}` } })).id;
    const far = await team({ organizationId: elsewhere });
    await appRole(here.appId, 'member');
    await appRole(far.appId, 'member');
    const [a, b] = [await bind(here), await bind(far)];
    await db.appMember.deleteMany({ where: { appId: far.appId, userId: holder.id } });
    await M.leaveApp({}, { appRef: here.appId }, as(holder));
    expect((await row(a.session.id)).revokedAt).not.toBeNull();
    expect((await row(b.session.id)).revokedAt).toBeNull();
    await orgRole('CONTRIBUTOR');
    await M.removeOrgMember({}, { orgRef: orgId, userRef: holder.id }, as(owner));
    expect((await row(b.session.id)).revokedAt).toBeNull();
  });
});

describe('#6862: the departure end judges this organization only, and only after it ended an owner role', () => {
  // The fixtures below are states no correct path produces: a credential whose standing was taken away through no door. Under
  // QNB the door that took the access away should already have ended it. The tests pin what THIS door touches, not that such a
  // credential may stay live.
  async function standingGoneRaw(t: { appId: string; workerId: string }) {
    await appRole(t.appId, 'member');
    const bound = await bind(t);
    await db.appMember.deleteMany({ where: { appId: t.appId, userId: holder.id } });
    return bound;
  }

  it('this door judges only this organization\'s Apps: a credential elsewhere is left to the door that took its access away', async () => {
    const here = await team({ organizationId: orgId });
    const elsewhere = (await db.organization.create({ data: { id: generateId(), name: 'else', urn: `else-${generateId()}` } })).id;
    const far = await team({ organizationId: elsewhere });
    await orgRole('READER');
    await appRole(here.appId, 'owner');
    const a = await bind(here);
    const b = await standingGoneRaw(far);
    await M.removeOrgMember({}, { orgRef: orgId, userRef: holder.id }, as(owner));
    // The owner role ended, so the door did judge (a departure with no owner role never calls it: next test).
    expect(await db.appMember.count({ where: { appId: here.appId, userId: holder.id } })).toBe(0);
    expect((await row(a.session.id)).revokedAt).not.toBeNull();
    expect((await row(b.session.id)).revokedAt).toBeNull();
  });

  // `removeOrgMember` asks `personAccessReduced` first, with the same organization scope, so the guard is seen only where the slot is
  // called on its own, as here.
  it('a departure that ended no owner role judges no credential; one that ended an owner role judges them', async () => {
    const t = await team({ organizationId: orgId });
    await orgRole('READER');
    const { session } = await standingGoneRaw(t);
    await db.$transaction((tx) => endDepartedMemberGrants(tx, orgId, holder.id, 'removed'));
    expect((await row(session.id)).revokedAt).toBeNull();
    const other = await team({ organizationId: orgId });
    await appRole(other.appId, 'owner');
    await db.$transaction((tx) => endDepartedMemberGrants(tx, orgId, holder.id, 'removed'));
    expect((await row(session.id)).revokedAt).not.toBeNull();
  });
});

describe('#6862: a self-join never changes a role the person already holds', () => {
  const setPolicy = async (t: { appId: string; workerId: string }, maxMembers: number | 'unlimited' = 'unlimited') => {
    await db.agent.updateMany({
      where: { appAgents: { some: { appId: t.appId } } },
      data: { installationPolicy: { maxMembers, memberRoles: ['owner', 'member'], selfJoinRole: 'member' } },
    });
  };
  /** The controller's first read says "not a member"; `grant` then commits the owner role, before the write. */
  const racing = (grant: () => Promise<void>) => {
    let fired = false;
    return new Proxy(db, {
      get(target, key) {
        if (key === 'appMember') {
          return { ...target.appMember, findUnique: async (args: never) => {
            const found = await target.appMember.findUnique(args);
            if (!fired) { fired = true; await grant(); }
            return found;
          } };
        }
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as typeof db;
  };
  const grantOwner = (t: { appId: string; workerId: string }, sessionId: string) => async () => {
    await db.$transaction(async (tx) => {
      await tx.appMember.create({ data: { appId: t.appId, userId: holder.id, role: 'owner' } });
      await issue(tx, t, sessionId);
    });
  };
  async function issue(tx: Prisma.TransactionClient, t: { appId: string; workerId: string }, sessionId: string) {
    const { heldAt } = await tx.worker.findUniqueOrThrow({ where: { id: t.workerId } });
    await tx.session.create({ data: { id: sessionId, userId: holder.id, appId: t.appId } });
    await issueWorkerSessionCredential(tx, { sessionId, workerId: t.workerId, appId: t.appId, holderUserId: holder.id, holdAt: heldAt, lineage: { kind: 'token' } });
  }

  it('creates the membership with the self-join role, and answers with it', async () => {
    const t = await team({ ownerUserId: owner.id });
    expect(await joinApp(db, { appId: t.appId, userId: holder.id })).toEqual({ appId: t.appId, userId: holder.id, role: 'member' });
    expect(await db.appMember.findUniqueOrThrow({ where: { appId_userId: { appId: t.appId, userId: holder.id } } })).toMatchObject({ role: 'member', createdBy: holder.id });
  });

  it('returns an existing member as stored: a role the App no longer offers, or an App at its limit, refuses nothing', async () => {
    const t = await team({ ownerUserId: owner.id });
    await setPolicy(t, 1);
    await appRole(t.appId, 'owner');
    expect(await ensureAppMember(db, t.appId, holder.id, 'member', { actorId: holder.id, createOnly: true })).toEqual({ priorRole: 'owner', role: 'owner' });
    expect(await ensureAppMember(db, t.appId, holder.id, 'nonesuch', { actorId: holder.id, createOnly: true })).toEqual({ priorRole: 'owner', role: 'owner' });
    expect((await db.appMember.findUniqueOrThrow({ where: { appId_userId: { appId: t.appId, userId: holder.id } } })).role).toBe('owner');
  });

  it('the managers\' path still writes the role it is given, and answers with it and the prior one', async () => {
    const t = await team({ ownerUserId: owner.id });
    await appRole(t.appId, 'owner');
    expect(await ensureAppMember(db, t.appId, holder.id, 'member')).toEqual({ priorRole: 'owner', role: 'member' });
    expect((await db.appMember.findUniqueOrThrow({ where: { appId_userId: { appId: t.appId, userId: holder.id } } })).role).toBe('member');
  });

  it('keeps an owner role granted between its read and its write, answers owner, and leaves a live credential live', async () => {
    const t = await team({ ownerUserId: owner.id });
    const sessionId = generateId();
    const answer = await joinApp(racing(grantOwner(t, sessionId)), { appId: t.appId, userId: holder.id });
    expect(answer.role).toBe('owner');
    expect((await db.appMember.findUniqueOrThrow({ where: { appId_userId: { appId: t.appId, userId: holder.id } } })).role).toBe('owner');
    expect((await row(sessionId)).revokedAt).toBeNull();
  });

  it('does the same with the App at its member limit: the existing membership, not MaxMembersExceededError', async () => {
    const t = await team({ ownerUserId: owner.id });
    await setPolicy(t, 1);
    const sessionId = generateId();
    const answer = await joinApp(racing(grantOwner(t, sessionId)), { appId: t.appId, userId: holder.id });
    expect(answer.role).toBe('owner');
    expect((await row(sessionId)).revokedAt).toBeNull();
  });

  it('keeps an owner role another transaction is committing at the very insert (an App with no capacity lock)', async () => {
    const t = await team({ ownerUserId: owner.id });
    const sessionId = generateId();
    const held = await holdInTransaction(db, async (tx) => {
      await tx.appMember.create({ data: { appId: t.appId, userId: holder.id, role: 'owner' } });
      await issue(tx, t, sessionId);
    });
    const joining = joinApp(db, { appId: t.appId, userId: holder.id });
    joining.catch(() => {});
    try { await waitForLockWaitersBlockedBy(db, held.pid, 1, 5_000); } finally { held.release(); await held.done; }
    expect((await joining).role).toBe('owner');
    expect((await db.appMember.findUniqueOrThrow({ where: { appId_userId: { appId: t.appId, userId: holder.id } } })).role).toBe('owner');
    expect((await row(sessionId)).revokedAt).toBeNull();
  });

  it('joinApp reads fresh after waiting for its anchors, whatever the database defaults to', async () => {
    const t = await team({ ownerUserId: owner.id });
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set('options', '-c default_transaction_isolation=repeatable\\ read');
    const repeatable = new PrismaClient({ datasourceUrl: url.toString() });
    try {
      const [{ iso }] = await repeatable.$queryRaw<Array<{ iso: string }>>`SELECT current_setting('default_transaction_isolation') AS iso`;
      expect(iso).toBe('repeatable read'); // the client really defaults to it, so the test cannot pass for want of the setting
      const observed = observeTransactionBackend(repeatable);
      const sessionId = generateId();
      let running!: Promise<unknown>;
      await db.$transaction(async (tx) => {
        await lockAuthorityAnchors(tx, [{ kind: 'user', id: holder.id }], 'exclusive');
        running = M.joinApp({}, { appRef: t.appId }, { ...as(holder), db: observed.db } as Context);
        running.catch(() => {});
        const pid = await observed.backendFor(running);
        await waitForAdvisoryWaiter(db, { pid, key: { form: 'int-pair', first: authorityAnchorDomain('user'), second: holder.id } });
        await tx.appMember.create({ data: { appId: t.appId, userId: holder.id, role: 'owner' } });
        await issue(tx, t, sessionId);
      }, { timeout: 20_000 });
      expect(await running).toMatchObject({ appMember: { role: 'owner' } });
      expect((await row(sessionId)).revokedAt).toBeNull();
    } finally { await repeatable.$disconnect(); }
  });
});

describe('#1880 S2b: races', () => {
  /** Run `door` while another transaction holds `anchor`; `meanwhile` commits in that one once the door is seen waiting. */
  async function whileWaiting<T>(
    anchor: AuthorityAnchor, mode: 'shared' | 'exclusive',
    door: (client: typeof db) => Promise<T>, meanwhile: (tx: Prisma.TransactionClient) => Promise<void>,
    client: PrismaClient = db,
  ): Promise<T> {
    const observed = observeTransactionBackend(client);
    let running!: Promise<T>;
    await db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [anchor], mode);
      running = door(observed.db as typeof db);
      running.catch(() => {});
      const pid = await observed.backendFor(running);
      await waitForAdvisoryWaiter(db, { pid, key: { form: 'int-pair', first: authorityAnchorDomain(anchor.kind), second: anchor.id } });
      await meanwhile(tx);
    }, { timeout: 20_000 });
    return running;
  }
  const on = (client: typeof db, who: { id: string }): Context => ({ ...as(who), db: client }) as Context;
  /** What a bind does under the anchor it holds shared: a session of the holder's, and its credential. */
  async function issue(tx: Prisma.TransactionClient, t: { appId: string; workerId: string }, sessionId: string) {
    const { heldAt } = await tx.worker.findUniqueOrThrow({ where: { id: t.workerId } });
    await tx.session.create({ data: { id: sessionId, userId: holder.id, appId: t.appId } });
    await issueWorkerSessionCredential(tx, { sessionId, workerId: t.workerId, appId: t.appId, holderUserId: holder.id, holdAt: heldAt, lineage: { kind: 'token' } });
  }

  const doors: Array<[string, (client: typeof db) => Promise<unknown>]> = [
    ['removeOrgMember', (client) => M.removeOrgMember({}, { orgRef: orgId, userRef: holder.id }, on(client, owner))],
    ['updateOrgMember', (client) => M.updateOrgMember({}, { orgRef: orgId, userRef: holder.id, role: 'READER' }, on(client, owner))],
  ];
  for (const [name, door] of doors) {
    it(`${name} ends a credential issued while it waited for its lock`, async () => {
      const t = await team({ organizationId: orgId });
      await orgRole('CONTRIBUTOR');
      const sessionId = generateId();
      await whileWaiting({ kind: 'org', id: orgId }, 'shared', door, (tx) => issue(tx, t, sessionId));
      expect(await row(sessionId)).toMatchObject({ revokedReason: 'holder-may-not-hold' });
    });

    it(`${name} ends it when the App membership it still saw ended while it waited`, async () => {
      const t = await team({ organizationId: orgId });
      await orgRole('CONTRIBUTOR');
      await appRole(t.appId, 'member');
      const { session } = await bind(t);
      await whileWaiting({ kind: 'org', id: orgId }, 'exclusive', door, async (tx) => {
        await tx.appMember.deleteMany({ where: { appId: t.appId, userId: holder.id } });
      });
      expect(await row(session.id)).toMatchObject({ revokedReason: 'holder-may-not-hold' });
    });
  }

  // These doors compare no snapshot, so each must read fresh after its wait whatever isolation the deployment defaults to.
  type Team = { appId: string; workerId: string };
  const unsnapshotted: Array<[string, AuthorityAnchor['kind'], 'shared' | 'exclusive', (t: Team, client: typeof db) => Promise<unknown>]> = [
    ['updateUserRoles', 'user', 'shared', (_t, client) => M.updateUserRoles({}, { userId: holder.id, roles: ['READER'] }, { ...platformAdmin(), db: client } as Context)],
    ['removeAppMember', 'user', 'shared', (t, client) => M.removeAppMember({}, { appRef: t.appId, userRef: holder.id }, on(client, owner))],
    ['leaveApp', 'user', 'shared', (t, client) => M.leaveApp({}, { appRef: t.appId }, on(client, holder))],
    ['ensureAppMember', 'user', 'exclusive', (t, client) => M.ensureAppMember({}, { appRef: t.appId, userRef: holder.id, role: 'member' }, on(client, owner))],
    ['uninstallApp', 'app', 'shared', (t, client) => M.uninstallApp({}, { ref: t.appId }, on(client, owner))],
  ];
  for (const [name, kind, mode, door] of unsnapshotted) {
    it(`${name} ends a credential issued while it waited, also where the database defaults to REPEATABLE READ`, async () => {
      const t = await team({ ownerUserId: owner.id });
      if (name === 'updateUserRoles') await db.user.update({ where: { id: holder.id }, data: { roles: ['ADMIN'] } });
      else await appRole(t.appId, 'owner');
      // Set per session through the connection's options, so nothing outside this client changes (as #4716 does).
      const url = new URL(process.env.DATABASE_URL!);
      url.searchParams.set('options', '-c default_transaction_isolation=repeatable\\ read');
      const repeatable = new PrismaClient({ datasourceUrl: url.toString() });
      try {
        const [{ iso }] = await repeatable.$queryRaw<Array<{ iso: string }>>`SELECT current_setting('default_transaction_isolation') AS iso`;
        expect(iso).toBe('repeatable read');
        const sessionId = generateId();
        await whileWaiting({ kind, id: kind === 'app' ? t.appId : holder.id }, mode,
          (client) => door(t, client), (tx) => issue(tx, t, sessionId), repeatable);
        expect(await row(sessionId)).toMatchObject({ revokedReason: 'holder-may-not-hold' });
      } finally { await repeatable.$disconnect(); }
    });
  }

  it('ensureAppMember waits for a door that holds the person\'s anchor, then ends what was issued meanwhile', async () => {
    const t = await team({ ownerUserId: owner.id });
    await appRole(t.appId, 'owner');
    await bind(t);
    const sessionId = generateId();
    await whileWaiting({ kind: 'user', id: holder.id }, 'exclusive',
      (client) => M.ensureAppMember({}, { appRef: t.appId, userRef: holder.id, role: 'member' }, on(client, owner)),
      (tx) => issue(tx, t, sessionId));
    expect(await row(sessionId)).toMatchObject({ revokedReason: 'holder-may-not-hold' });
  });

  it('leaveApp waits for a holder of the shared anchor too, then ends what was issued meanwhile', async () => {
    // Only the exclusive mode waits here: no row of the leaver is held.
    const t = await team({ organizationId: orgId });
    await appRole(t.appId, 'member');
    await bind(t);
    const sessionId = generateId();
    await whileWaiting({ kind: 'user', id: holder.id }, 'shared',
      (client) => M.leaveApp({}, { appRef: t.appId }, on(client, holder)), (tx) => issue(tx, t, sessionId));
    expect(await row(sessionId)).toMatchObject({ revokedReason: 'holder-may-not-hold' });
  });

  it('a door locks the credentials in id order: while it waits for the lowest, it holds no other', async () => {
    const t = await team({ organizationId: orgId });
    await appRole(t.appId, 'member');
    const first = await row((await bind(t)).session.id);
    // The row written last gets the lowest id, so the order of the rows in the table is not the order of their ids.
    const lowest = '0'.repeat(32);
    const sessionId = generateId();
    await db.session.create({ data: { id: sessionId, userId: holder.id, appId: t.appId } });
    await db.workerSessionCredential.create({ data: { ...first, id: lowest, sessionId, keyHash: 'f'.repeat(64) } });
    const held = await holdInTransaction(db, (tx) => tx.$queryRaw`SELECT id FROM worker_session_credentials WHERE id = ${lowest} FOR UPDATE`);
    const leaving = M.leaveApp({}, { appRef: t.appId }, as(holder));
    leaving.catch(() => {});
    try {
      await waitForLockWaitersBlockedBy(db, held.pid, 1, 5_000);
      await expect(db.$queryRaw`SELECT id FROM worker_session_credentials WHERE id = ${first.id} FOR UPDATE NOWAIT`).resolves.toHaveLength(1);
    } finally { held.release(); await held.done; }
    await leaving;
    for (const id of [first.sessionId, sessionId]) expect((await row(id)).revokedAt).not.toBeNull();
  });

  it('keeps an end another writer commits between the read of the live credentials and their lock', async () => {
    const t = await team({ organizationId: orgId });
    await appRole(t.appId, 'member');
    const { session } = await bind(t);
    const revokedAt = new Date('2026-01-01T00:00:00Z');
    const held = await holdInTransaction(db, (tx) => tx.workerSessionCredential.updateMany({ where: { sessionId: session.id }, data: { revokedAt, revokedReason: 'session-ended' } }));
    const leaving = M.leaveApp({}, { appRef: t.appId }, as(holder));
    leaving.catch(() => {});
    try { await waitForLockWaitersBlockedBy(db, held.pid, 1, 5_000); } finally { held.release(); await held.done; }
    await leaving;
    expect(await row(session.id)).toMatchObject({ revokedAt, revokedReason: 'session-ended' });
  });

  it('leaveApp waits for a removal from the organization, then ends what that one still saw as standing', async () => {
    const t = await team({ organizationId: orgId });
    await orgRole('CONTRIBUTOR');
    await appRole(t.appId, 'member');
    const { session } = await bind(t);
    await whileWaiting({ kind: 'user', id: holder.id }, 'exclusive',
      (client) => M.leaveApp({}, { appRef: t.appId }, on(client, holder)),
      async (tx) => { await tx.orgMember.updateMany({ where: { organizationId: orgId, userId: holder.id }, data: { deletedAt: new Date() } }); });
    expect(await row(session.id)).toMatchObject({ revokedReason: 'holder-may-not-hold' });
  });

  it('a hand bind waits for a role change that holds the anchors shared, by the membership row, and issues no credential', async () => {
    // `ensureAppMember` takes the anchors shared, as the bind does, so the row is all that excludes the two.
    const t = await team({ ownerUserId: owner.id });
    await appRole(t.appId, 'owner');
    expect((await bind(t)).raw).toBeTruthy();
    const held = await holdInTransaction(db, async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'app', id: t.appId }, { kind: 'user', id: holder.id }], 'shared');
      await tx.appMember.update({ where: { appId_userId: { appId: t.appId, userId: holder.id } }, data: { role: 'member' } });
    });
    const binding = bind(t);
    binding.catch(() => {});
    try { await waitForLockWaitersBlockedBy(db, held.pid, 1, 5_000); } finally { held.release(); await held.done; }
    const { session, raw } = await binding;
    expect(raw).toBeNull();
    expect(await db.workerSessionCredential.count({ where: { sessionId: session.id } })).toBe(0);
  });

  it('a hand bind waits for a loss in flight and then issues no credential; the bind itself is not refused', async () => {
    const t = await team({ organizationId: orgId });
    await orgRole('CONTRIBUTOR');
    await bind(t);
    const id = generateId();
    const session = await whileWaiting({ kind: 'user', id: holder.id }, 'exclusive',
      (client): Promise<any> => M.startSession({}, { input: { id, workerRef: t.workerId, appRef: t.appId, force: true } }, on(client, holder)),
      async (tx) => { await tx.orgMember.updateMany({ where: { organizationId: orgId, userId: holder.id }, data: { deletedAt: new Date() } }); });
    expect(session.id).toBe(id);
    expect(S.credential(session)).toBeNull();
    expect(await db.workerSessionCredential.count({ where: { sessionId: id } })).toBe(0);
  });

  it('a hand bind that also sets reportsTo waits by the same membership row, and leaves no credential', async () => {
    // That path takes the rows in its own block (the #1726 lock protocol), so it is held apart from the bind above.
    const t = await team({ organizationId: orgId });
    const { agentId } = await db.worker.findUniqueOrThrow({ where: { id: t.workerId } });
    const lead = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: t.appId, agentId, name: 'Ada', slug: 'ada' } });
    await orgRole('ADMIN');
    expect((await bind(t)).raw).toBeTruthy();
    const id = generateId();
    const held = await holdInTransaction(db, async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'app', id: t.appId }, { kind: 'user', id: holder.id }], 'shared');
      await tx.orgMember.updateMany({ where: { organizationId: orgId, userId: holder.id }, data: { role: 'READER' } });
    });
    const running = M.startSession({}, { input: { id, workerRef: t.workerId, appRef: t.appId, force: true, reportsTo: lead.id } }, as(holder));
    running.catch(() => {});
    try { await waitForLockWaitersBlockedBy(db, held.pid, 1, 5_000); } finally { held.release(); await held.done; }
    const session = await running;
    expect(session.id).toBe(id);
    expect(S.credential(session)).toBeNull();
    expect(await db.workerSessionCredential.count({ where: { sessionId: id } })).toBe(0);
  });
});

describe('#1880 S2b: connections', () => {
  it('updateUserRoles needs no second pooled connection while its transaction holds one', async () => {
    // With one connection in the pool, a read outside the transaction can only wait for the transaction itself.
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set('connection_limit', '1');
    url.searchParams.set('pool_timeout', '2');
    const single = new PrismaClient({ datasourceUrl: url.toString() });
    try {
      const t = await team({ organizationId: orgId });
      await db.user.update({ where: { id: holder.id }, data: { roles: ['ADMIN'] } });
      await hold(t);
      const { session } = await bind(t, holder, ['ADMIN']);
      await M.updateUserRoles({}, { userId: holder.id, roles: ['READER'] }, { ...platformAdmin(), db: single } as Context);
      expect(await row(session.id)).toMatchObject({ revokedReason: 'holder-may-not-hold' });
    } finally { await single.$disconnect(); }
  });
});
