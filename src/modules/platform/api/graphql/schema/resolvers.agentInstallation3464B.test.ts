/**
 * #3464 slice B (Q1, Holger's ruling A): `App.agentInstallation(agentRef:)` says whether an Agent is usable in this App and,
 * when it is not, why. The lists (`Agent.apps`, `apps(filter.agentRef)`) keep naming installs that are not usable.
 *
 * The rules pinned: every refusal is one null; the reason is the one definition of usable (precedence in the order of the enum);
 * the fine reason goes to the people who can act on it; the licence reads are one batch per request.
 * Fine reasons (OWNER_NOT_ELIGIBLE, LICENSE_*) go only to an org ADMIN (platform ADMIN/OWNER included) or, for a user-owned
 * App, its owner or a current owner-role member; every other caller in the install-list audience gets LICENSE_UNAVAILABLE
 * (APP_UNINSTALLED is an App fact and stays). An impersonated session, a worker-bound session and an App key get the coarse one.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { lifecycleReason } from '../../../lib/appAgent.js';
import { coarsen } from '../../../lib/agentInstallationStatus.js';
import { isLifecycleActive } from '@hadron-memory/access-control';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const App = resolvers.App as any;
const Agent = resolvers.Agent as any;
const ctxOf = (userId: string | null, roles: string[] = ['READER'], extra: object = {}): Context =>
  ({ db, userId, roles, ...extra }) as Context;
const ask = (ctx: Context, appId: string, agentRef: string) => App.agentInstallation({ id: appId }, { agentRef }, ctx);
const status = (reason: string | null) => ({ usable: reason === null, reason });

type Row = { id: string; organizationId: string | null; ownerUserId: string | null };
let agent: Row;
let other: Row;
let home: { id: string; urn: string };
let lapsed: { id: string };
let platformAdmin: string;
let lapsedAdmin: string;
let lapsedReader: string;
let homeMember: string;
let outsider: string;
const appIds: Record<string, string> = {};
const tag = () => generateId().slice(-8);

beforeEach(async () => {
  await cleanDb(db);
  for (const key of Object.keys(appIds)) delete appIds[key]; // a module global: one test's copies are not the next one's
  const t = tag();
  const mkOrg = (name: string, data: object = {}) =>
    db.organization.create({ data: { id: generateId(), name, urn: `${name}-${t}`, ...data } });
  home = await mkOrg('home');
  lapsed = await mkOrg('lapsed');
  const licensed = await mkOrg('licensed');
  const nogrant = await mkOrg('nogrant');
  const importerOnly = await mkOrg('importer-only');
  const gone = await mkOrg('gone', { deletedAt: new Date() });
  const mkUser = (name: string, roles: ('READER' | 'ADMIN')[] = ['READER']) =>
    db.user.create({ data: { id: generateId(), githubUsername: `${name}-${t}`, roles } }).then((u) => u.id);
  platformAdmin = await mkUser('padmin', ['ADMIN']);
  lapsedAdmin = await mkUser('ladmin');
  lapsedReader = await mkUser('lreader');
  homeMember = await mkUser('hmember');
  outsider = await mkUser('outsider');
  const member = (organizationId: string, userId: string, role: 'ADMIN' | 'READER') =>
    db.orgMember.create({ data: { id: generateId(), organizationId, userId, role } });
  await member(lapsed.id, lapsedAdmin, 'ADMIN');
  await member(lapsed.id, lapsedReader, 'READER');
  await member(home.id, homeMember, 'READER');
  const mkAgent = (name: string) => db.agent.create({
    data: { id: generateId(), organizationId: home.id, urn: `${home.urn}:${name}`, name, visibility: 'PUBLIC' },
  });
  agent = await mkAgent('counted');
  other = await mkAgent('importer');
  const mkApp = async (key: string, orgId: string, agentId: string, data: object = {}) => {
    const app = await db.app.create({ data: { id: generateId(), name: key, urn: `${key}-${t}:app`, organizationId: orgId, ...data } });
    await db.appAgent.create({ data: { appId: app.id, agentId } });
    appIds[key] = app.id;
  };
  await db.agentOrgGrant.create({ data: { orgId: home.id, agentId: agent.id, activatedAt: new Date(), revokedAt: new Date() } });
  await mkApp('usableRow', home.id, agent.id);
  await db.agentOrgGrant.create({ data: { orgId: licensed.id, agentId: agent.id, activatedAt: new Date() } });
  await db.agentOrgGrant.create({ data: { orgId: licensed.id, agentId: other.id, activatedAt: new Date() } });
  await mkApp('usableDerived', licensed.id, other.id);
  await db.agentOrgGrant.create({ data: { orgId: lapsed.id, agentId: agent.id, activatedAt: new Date(), revokedAt: new Date() } });
  await mkApp('revokedRow', lapsed.id, agent.id);
  await mkApp('unlicensedRow', nogrant.id, agent.id);
  await db.agentOrgGrant.create({ data: { orgId: importerOnly.id, agentId: other.id, activatedAt: new Date() } }); // the importer's, not the Agent's
  await mkApp('unlicensedDerived', importerOnly.id, other.id);
  await mkApp('uninstalled', home.id, agent.id, { uninstalledAt: new Date() });
  // A derived install in the Agent's OWN organization (the App holds the importer `other`, also home's) under that organization's
  // own REVOKED grant: main does not count it (loadAppInstallationPage admits a derived install only under an active grant, or none
  // at all in the Agent's own organization), and neither does the reason (the reason follows the count: a derived install counted nowhere is not usable here either).
  await mkApp('sameOrgDerived', home.id, other.id);
  await mkApp('deletedOrg', gone.id, agent.id);
  await db.agentImport.create({
    data: { parentAgentId: other.id, importedAgentId: agent.id, position: 1, agentOrgGrantOrgId: licensed.id, agentOrgGrantAgentId: agent.id },
  });
});
afterAll(() => db.$disconnect());

describe('the reason, one definition of usable (R3)', () => {
  it.each([
    ['usableRow', null],
    ['usableDerived', null],
    ['sameOrgDerived', 'LICENSE_REVOKED'], // as on main: a derived install is judged by the grant that exists, even in the Agent's own organization
    ['revokedRow', 'LICENSE_REVOKED'],
    ['unlicensedRow', 'LICENSE_MISSING'],
    ['unlicensedDerived', 'LICENSE_MISSING'], // the importer's active grant licenses nothing for this App
    ['uninstalled', 'APP_UNINSTALLED'],
  ])('%s reads %s for a platform admin', async (key, reason) => {
    expect(await ask(ctxOf(platformAdmin, ['ADMIN']), appIds[key]!, agent.id)).toEqual(status(reason));
  });

  it('a deleted organization\'s App has no entry at all, through the platform-admin and member arms alike (R4)', async () => {
    expect(await ask(ctxOf(platformAdmin, ['ADMIN']), appIds.deletedOrg!, agent.id)).toBeNull();
    expect(await ask(ctxOf(lapsedAdmin), appIds.deletedOrg!, agent.id)).toBeNull();
  });

  it('a DERIVED install reads the App holder\'s own grant, never the importer\'s (pin 3)', async () => {
    await db.agentOrgGrant.update({
      where: { orgId_agentId: { orgId: (await db.app.findUniqueOrThrow({ where: { id: appIds.usableDerived! } })).organizationId!, agentId: other.id } },
      data: { revokedAt: new Date() },
    }); // the importer's grant is now revoked; the holder's own grant for the imported Agent is still active
    expect(await ask(ctxOf(platformAdmin, ['ADMIN']), appIds.usableDerived!, agent.id)).toEqual(status(null));
  });

  it.each([
    ['revoked', { activatedAt: new Date(), revokedAt: new Date() }, 'LICENSE_REVOKED'],
    ['expired', { activatedAt: new Date(), expiresAt: new Date('2000-01-01T00:00:00Z') }, 'LICENSE_EXPIRED'],
    ['not yet activated', { activatedAt: null }, 'LICENSE_NOT_YET_ACTIVE'],
    ['active', { activatedAt: new Date() }, null],
  ])('a foreign org grant that is %s', async (_name, grant, reason) => {
    await db.agentOrgGrant.update({ where: { orgId_agentId: { orgId: lapsed.id, agentId: agent.id } }, data: { revokedAt: null, ...grant } });
    expect(await ask(ctxOf(platformAdmin, ['ADMIN']), appIds.revokedRow!, agent.id)).toEqual(status(reason));
  });

  it('precedence: a revoked and expired grant reads revoked; an uninstalled App reads uninstalled before any licence reason', async () => {
    await db.agentOrgGrant.update({
      where: { orgId_agentId: { orgId: lapsed.id, agentId: agent.id } },
      data: { revokedAt: new Date(), expiresAt: new Date('2000-01-01T00:00:00Z') },
    });
    expect(await ask(ctxOf(platformAdmin, ['ADMIN']), appIds.revokedRow!, agent.id)).toEqual(status('LICENSE_REVOKED'));
    await db.app.update({ where: { id: appIds.revokedRow! }, data: { uninstalledAt: new Date() } });
    expect(await ask(ctxOf(platformAdmin, ['ADMIN']), appIds.revokedRow!, agent.id)).toEqual(status('APP_UNINSTALLED'));
  });
});

describe('who learns which reason (pin 2, R1)', () => {
  it('an org ADMIN reads the fine reason; a plain member reads the coarse one; an uninstalled App stays an App fact', async () => {
    expect(await ask(ctxOf(lapsedAdmin), appIds.revokedRow!, agent.id)).toEqual(status('LICENSE_REVOKED'));
    expect(await ask(ctxOf(lapsedReader), appIds.revokedRow!, agent.id)).toEqual(status('LICENSE_UNAVAILABLE'));
    expect(await ask(ctxOf(homeMember), appIds.uninstalled!, agent.id)).toEqual(status('APP_UNINSTALLED'));
  });

  it('an impersonated admin gets the coarse reason (the impersonation arm)', async () => {
    const impersonated = ctxOf(lapsedAdmin, [], { impersonation: { orgId: lapsed.id } });
    expect(await ask(impersonated, appIds.revokedRow!, agent.id)).toEqual(status('LICENSE_UNAVAILABLE'));
  });

  it('a worker-bound session of an admin gets the coarse reason (the worker arm)', async () => {
    const read = () => ask(ctxOf(lapsedAdmin), appIds.revokedRow!, agent.id);
    expect(await runAsActor({ workerId: generateId(), agentId: agent.id }, read)).toEqual(status('LICENSE_UNAVAILABLE'));
  });

  it('a role change between two requests is judged on the next request (R5)', async () => {
    expect(await ask(ctxOf(lapsedAdmin), appIds.revokedRow!, agent.id)).toEqual(status('LICENSE_REVOKED'));
    await db.orgMember.updateMany({ where: { organizationId: lapsed.id, userId: lapsedAdmin }, data: { role: 'READER' } });
    expect(await ask(ctxOf(lapsedAdmin), appIds.revokedRow!, agent.id)).toEqual(status('LICENSE_UNAVAILABLE'));
  });

  it('the four null cases are the same null: an unknown ref, an unreadable Agent, an Agent not installed here, and an outsider (R1, pin 1, pin 4)', async () => {
    const t = tag();
    const foreign = await db.organization.create({ data: { id: generateId(), name: 'fx', urn: `fx-${t}` } });
    const hidden = await db.agent.create({
      data: { id: generateId(), organizationId: foreign.id, urn: `fx-${t}:hidden`, name: 'hidden', visibility: 'PERSONAL' },
    });
    const asLapsedAdmin = ctxOf(lapsedAdmin);
    const cases = await Promise.all([
      ask(asLapsedAdmin, appIds.revokedRow!, generateId()), // no such Agent
      ask(asLapsedAdmin, appIds.revokedRow!, hidden.id), // an Agent the caller cannot read
      ask(asLapsedAdmin, appIds.revokedRow!, other.id), // a real Agent, installed in other Apps but not in this one
      ask(ctxOf(outsider), appIds.revokedRow!, agent.id), // a caller outside the App's organization
    ]);
    expect(cases).toEqual([null, null, null, null]);
  });

  it('a plain member of a user-owned App reads null; its owner reads the fine reason', async () => {
    const mine = await db.app.create({ data: { id: generateId(), name: 'p', urn: `p-${tag()}:app`, ownerUserId: outsider } });
    await db.appAgent.create({ data: { appId: mine.id, agentId: agent.id } });
    await db.agentSubscription.create({ data: { userId: outsider, agentId: agent.id, activatedAt: new Date(), revokedAt: new Date() } });
    await db.appMember.create({ data: { appId: mine.id, userId: homeMember, role: 'member' } });
    expect(await ask(ctxOf(homeMember), mine.id, agent.id)).toBeNull();
    expect(await ask(ctxOf(outsider), mine.id, agent.id)).toEqual(status('LICENSE_REVOKED'));
  });
});

describe('the personal App whose owner is no longer eligible (amendment 1 and 2)', () => {
  it('the owner leaves the organization while the subscription is active: OWNER_NOT_ELIGIBLE, appCount drops, the list keeps the App', async () => {
    const orgAgent = await db.agent.create({
      data: { id: generateId(), organizationId: home.id, urn: `${home.urn}:orgonly`, name: 'orgonly', visibility: 'ORGANIZATION' },
    });
    const owner = homeMember;
    const mine = await db.app.create({ data: { id: generateId(), name: 'owned', urn: `owned-${tag()}:app`, ownerUserId: owner } });
    await db.appAgent.create({ data: { appId: mine.id, agentId: orgAgent.id } });
    await db.agentSubscription.create({ data: { userId: owner, agentId: orgAgent.id, activatedAt: new Date() } });
    // A user-owned App's fine audience is its owner or a current owner-role member: the platform role is not a claim on it.
    const keeper = await db.user.create({ data: { id: generateId(), githubUsername: `keeper-${tag()}`, roles: ['READER'] } }).then((u) => u.id);
    await db.orgMember.create({ data: { id: generateId(), organizationId: home.id, userId: keeper, role: 'READER' } });
    await db.appMember.create({ data: { appId: mine.id, userId: keeper, role: 'owner' } });
    const viewer = ctxOf(keeper);
    expect(await ask(ctxOf(platformAdmin, ['ADMIN']), mine.id, orgAgent.id)).toBeNull();
    expect(await ask(viewer, mine.id, orgAgent.id)).toEqual(status(null));
    const before = await Agent.appCount(orgAgent, {}, viewer);
    await db.orgMember.updateMany({ where: { organizationId: home.id, userId: owner }, data: { deletedAt: new Date() } });
    expect(await ask(viewer, mine.id, orgAgent.id)).toEqual(status('OWNER_NOT_ELIGIBLE'));
    // The owner, no longer a member, no longer reads the Agent: null, the Agent read gate is not loosened to serve a reason (R2).
    expect(await ask(ctxOf(owner), mine.id, orgAgent.id)).toBeNull();
    expect(await Agent.appCount(orgAgent, {}, viewer)).toBe(before - 1);
    const listed = await Agent.apps(orgAgent, {}, viewer);
    expect(listed.map((a: { id: string }) => a.id)).toContain(mine.id);
  });
});

describe('parity with the lists (R2) and cost (R5)', () => {
  it('non-null only where the list shows the install; the usable ones equal appCount while the list is longer', async () => {
    const viewer = ctxOf(platformAdmin, ['ADMIN']);
    const listed: Array<{ id: string }> = await Agent.apps(agent, {}, viewer);
    const answers = await Promise.all(listed.map((a) => ask(viewer, a.id, agent.id)));
    const unanswered = listed.filter((_, i) => answers[i] === null).map((a) => Object.keys(appIds).find((k) => appIds[k] === a.id));
    // Listed but null: a deleted organization's App stays in a platform admin's list (the list's row arm has no organization
    // liveness) and the field answers nothing for it (R4). It is the one such row; the SDL says so.
    expect(unanswered).toEqual(['deletedOrg']);
    const usable = answers.filter((s) => s !== null && s.usable).length;
    expect(usable).toBe(await Agent.appCount(agent, {}, viewer));
    // Independent of the field: the fixture's usable installs are `usableRow` and `usableDerived`; the same-organization derived
    // install under a revoked grant is not counted there either (usableAppCount3464 pins that on main).
    expect(listed.filter((a) => [appIds.usableRow, appIds.usableDerived].includes(a.id)).map((a) => a.id).sort()).toEqual(
      [appIds.usableRow, appIds.usableDerived].sort(),
    );
    expect(usable).toBe(2);
    expect(listed.length).toBeGreaterThan(usable);
    expect(answers.filter((s) => s !== null && !s.usable).every((s) => s.reason !== null)).toBe(true);
  });

  const measured = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
  let statements: string[] = [];
  measured.$on('query', (e) => statements.push(e.query));
  afterAll(() => measured.$disconnect());

  it('a list of Apps reads the licences in one batch: the licence statements do not grow with the Apps', async () => {
    const viewer = { ...ctxOf(platformAdmin, ['ADMIN']), db: measured } as Context;
    // The reads depend on the KINDS of install asked (a derived install reads the import chain's grants), not on how many Apps ask.
    // So the six are replicas of the two: the same two kinds, more Apps. A read per App would triple the statements.
    const keys = ['usableRow', 'usableDerived'];
    for (const [i, kind] of (['usableRow', 'usableDerived', 'usableRow', 'usableDerived'] as const).entries()) {
      const src = await db.app.findUniqueOrThrow({ where: { id: appIds[kind]! }, include: { appAgents: true } });
      const copy = await db.app.create({ data: { id: generateId(), name: `${kind}-${i}`, urn: `${kind}-copy${i}-${tag()}:app`, organizationId: src.organizationId } });
      await db.appAgent.create({ data: { appId: copy.id, agentId: src.appAgents[0]!.agentId } });
      appIds[`${kind}Copy${i}`] = copy.id;
      keys.push(`${kind}Copy${i}`);
    }
    let counted: string[] = [];
    const run = async (n: number) => {
      statements = [];
      await Promise.all(keys.slice(0, n).map((k) => App.agentInstallation({ id: appIds[k]! }, { agentRef: agent.id }, viewer)));
      // The licence reads only: the grants and subscriptions the one batch reads. An organization read (the fine-reason admin check,
      // once per organization per request, R5) grows with the number of distinct organizations by design and is not counted.
      counted = statements.filter((q) => /agent_org_grants|agent_subscriptions/.test(q));
      return counted.length;
    };
    const two = await run(2);
    const twoStatements = counted;
    const six = await run(6);
    expect(two).toBeGreaterThan(0);
    expect(six, `two Apps read:\n${twoStatements.join('\n')}\n\nsix Apps read:\n${counted.join('\n')}`).toBe(two); // the licence reads are one batch, however many Apps ask
  });
});

/**
 * #7728 (F2, F3, F8): how the fine-reason read answers when the organization role check does not answer a plain yes or no.
 * `requireOrgRole` reads the caller's membership with `orgMember.findFirst`; a context whose db answers that read with a
 * chosen outcome stands for a denial of another message, or for a read that failed.
 */
describe('the fine-reason read and what the role check throws (#7728 F2, F3, F8)', () => {
  /**
   * Stands in for the fine-reason read's role check. It is told apart by ORDER, not by the call stack: `agentInstallationOf` asks
   * the audience gates first (two `orgMember.findFirst` reads for a member of the App's organization) and the fine reason last, so
   * the third read of one ask is the fine one. `stood.fired` says how many times the stand-in answered, so a test fails, instead of
   * passing on the real reads, when the order changes and it never fires (#8239 F3).
   */
  const FINE_REASON_READ = 3;
  const roleCheckAnswers = (outcome: () => never | void) => {
    const stood = { reads: 0, fired: 0 };
    const orgMember = new Proxy(db.orgMember, {
      get: (target, prop, receiver) => (prop === 'findFirst'
        ? (args: object) => {
            if (++stood.reads === FINE_REASON_READ) { stood.fired++; outcome(); }
            return target.findFirst(args as never);
          }
        : Reflect.get(target, prop, receiver)),
    });
    return { stood, db: new Proxy(db, { get: (target, prop, receiver) => (prop === 'orgMember' ? orgMember : Reflect.get(target, prop, receiver)) }) };
  };

  it('a denial typed FORBIDDEN reads the coarse reason whatever its message (F2)', async () => {
    const role = roleCheckAnswers(() => { throw authorizationDenied('Not a member here'); });
    const viewer = { ...ctxOf(lapsedReader), db: role.db } as Context;
    expect(await ask(viewer, appIds.revokedRow!, agent.id)).toEqual(status('LICENSE_UNAVAILABLE'));
    expect(role.stood.fired).toBe(1);
  });

  it('a read that failed is not kept for the request: the next ask on the same context asks again (F2)', async () => {
    let failing = true;
    const role = roleCheckAnswers(() => { if (failing) throw new Error('connection reset'); });
    const viewer = { ...ctxOf(lapsedAdmin), db: role.db } as Context;
    await expect(ask(viewer, appIds.revokedRow!, agent.id)).rejects.toThrow('connection reset');
    expect(role.stood.fired).toBe(1);
    failing = false;
    expect(await ask(viewer, appIds.revokedRow!, agent.id)).toEqual(status('LICENSE_REVOKED'));
  });

  it('an uninstalled App is an App fact: answering it asks no role question (F8)', async () => {
    const role = roleCheckAnswers(() => { throw new Error('the role check must not run'); });
    const viewer = { ...ctxOf(homeMember), db: role.db } as Context;
    expect(await ask(viewer, appIds.uninstalled!, agent.id)).toEqual(status('APP_UNINSTALLED'));
    expect(role.stood.fired).toBe(0);
  });

  it('two contexts never share a role verdict: an admin and a reader of one organization read their own (F3)', async () => {
    const [admin, reader] = [ctxOf(lapsedAdmin), ctxOf(lapsedReader)];
    expect(await ask(admin, appIds.revokedRow!, agent.id)).toEqual(status('LICENSE_REVOKED'));
    expect(await ask(reader, appIds.revokedRow!, agent.id)).toEqual(status('LICENSE_UNAVAILABLE'));
    expect(await ask(admin, appIds.revokedRow!, agent.id)).toEqual(status('LICENSE_REVOKED'));
  });
});

describe('one Agent read per request, however many Apps ask (#7728 F5)', () => {
  it('Apps of one list asking after the same Agent resolve and read it once', async () => {
    const measured = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
    const statements: string[] = [];
    measured.$on('query', (e) => statements.push(e.query));
    try {
      const viewer = { ...ctxOf(platformAdmin, ['ADMIN']), db: measured } as Context;
      await Promise.all(['usableRow', 'usableDerived', 'revokedRow'].map((k) => ask(viewer, appIds[k]!, agent.id)));
      const resolved = statements.filter((q) => /^SELECT "public"\."agents"\."id" FROM "public"\."agents" WHERE/.test(q));
      const gateRead = statements.filter((q) => /"agents"\."visibility"::text, "public"\."agents"\."organization_id"/.test(q));
      expect([resolved.length, gateRead.length]).toEqual([1, 1]);
    } finally {
      await measured.$disconnect();
    }
  });
});

describe('a failed Agent read is asked again (#7728 F5, #8239 F2)', () => {
  it('a failed Agent read is asked again: the next ask on the same context reads the Agent again and answers', async () => {
    let failing = true;
    let agentReads = 0;
    const agentModel = new Proxy(db.agent, {
      get: (target, prop, receiver) => {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function' || !['findFirst', 'findUnique', 'findMany'].includes(String(prop))) return value;
        return (args: object) => {
          agentReads++;
          if (failing) return Promise.reject(new Error('connection reset'));
          return value.call(target, args);
        };
      },
    });
    const viewer = { ...ctxOf(platformAdmin, ['ADMIN']), db: new Proxy(db, { get: (target, prop, receiver) => (prop === 'agent' ? agentModel : Reflect.get(target, prop, receiver)) }) } as Context;
    await expect(ask(viewer, appIds.revokedRow!, agent.id)).rejects.toThrow('connection reset');
    const failedReads = agentReads;
    expect(failedReads).toBeGreaterThan(0);
    failing = false;
    // Were the failed read kept for the request (`found.catch` in `readableAgentIdOf` gone), this ask would be given the same rejection.
    expect(await ask(viewer, appIds.revokedRow!, agent.id)).toEqual(status('LICENSE_REVOKED'));
    expect(agentReads).toBeGreaterThan(failedReads);
  });
});

describe('lifecycleReason is null exactly when isLifecycleActive is true (#7728 F7)', () => {
  const now = new Date('2026-06-01T00:00:00Z');
  const before = new Date('2026-05-01T00:00:00Z');
  const after = new Date('2026-07-01T00:00:00Z');
  const activated = [null, before];
  const revoked = [null, before];
  const expires = [null, before, now, after];
  const rows = activated.flatMap((activatedAt) => revoked.flatMap((revokedAt) => expires.map((expiresAt) => ({ activatedAt, revokedAt, expiresAt }))));
  it.each(rows.map((row, i) => [i, row] as const))('row %i: %j', (_i, row) => {
    expect(lifecycleReason(row, now) === null).toBe(isLifecycleActive(row, now));
  });
  it('a missing row is LICENSE_MISSING, and the order revoked, expired, not yet active holds', () => {
    expect(lifecycleReason(null, now)).toBe('LICENSE_MISSING');
    expect(lifecycleReason({ activatedAt: null, revokedAt: before, expiresAt: before }, now)).toBe('LICENSE_REVOKED');
    expect(lifecycleReason({ activatedAt: null, revokedAt: null, expiresAt: now }, now)).toBe('LICENSE_EXPIRED');
    expect(lifecycleReason({ activatedAt: null, revokedAt: null, expiresAt: null }, now)).toBe('LICENSE_NOT_YET_ACTIVE');
  });
});

describe('the callers and the refs the field answers for (#7728 F9)', () => {
  const asked = (ctx: Context, agentRef: string) => ask(ctx, appIds.revokedRow!, agentRef);

  it('a headless run reads the coarse reason; an App key reads null: the App read gate (loadReadableNestedApp, before the audience filter) refuses a caller with no user', async () => {
    const keyCtx = { db, roles: [], appId: appIds.revokedRow, organizationId: lapsed.id, appKeyId: generateId() } as unknown as Context;
    expect(await asked(keyCtx, agent.id)).toBeNull(); // the SDL names no value for a key
    const run = ctxOf(lapsedAdmin, [], { clientId: 'run:7728', appId: appIds.revokedRow, organizationId: lapsed.id });
    expect(await asked(run, agent.id)).toEqual(status('LICENSE_UNAVAILABLE'));
  });

  it('a platform admin scoped to another organization still reads the fine reason; an organization ADMIN scoped there does not', async () => {
    expect(await asked(ctxOf(platformAdmin, ['ADMIN'], { organizationId: home.id }), agent.id)).toEqual(status('LICENSE_REVOKED'));
    expect(await asked(ctxOf(lapsedAdmin, ['READER'], { organizationId: home.id }), agent.id)).toEqual(status('LICENSE_UNAVAILABLE'));
  });

  it('an agentRef that is the Agent\'s URN reads as its id does', async () => {
    const viewer = ctxOf(lapsedAdmin);
    expect(await asked(viewer, `hrn:agent:${(await db.agent.findUniqueOrThrow({ where: { id: agent.id } })).urn}`)).toEqual(status('LICENSE_REVOKED'));
  });

  it('an unqualified ref and an ambiguous legacy URN answer the same null as an unknown Agent', async () => {
    const t = tag();
    const dup = `dup-${t}:old`;
    for (const name of ['one', 'two']) {
      await db.agent.create({ data: { id: generateId(), organizationId: home.id, urn: `${home.urn}:${name}-${t}`, name, visibility: 'PUBLIC', legacyUrn: dup } });
    }
    const viewer = ctxOf(lapsedAdmin);
    expect(await Promise.all([asked(viewer, 'counted'), asked(viewer, `hrn:agent:${dup}`), asked(viewer, generateId())])).toEqual([null, null, null]);
  });

  it('the enum the SDL declares is the set of reasons the code can answer, and nothing else', async () => {
    const { typeDefs } = await import('../../../../../composition/api/graphql/schema/typeDefs.js');
    const sdl = typeof typeDefs === 'string' ? typeDefs : (typeDefs as unknown as { loc?: { source: { body: string } } }).loc?.source.body ?? '';
    const declared = [...(/enum AgentInstallationUnusableReason \{([^}]*)\}/.exec(sdl)?.[1] ?? '').matchAll(/[A-Z_]+/g)].map((m) => m[0]).sort();
    // The reasons the code answers are `AppInstallUnusableReason` (the fine ones) and what `coarsen` turns them into. Typing the
    // keys as that union makes a reason added to the TypeScript union alone a compile error here, not a quietly stale list (#8239 F4).
    const answered: Record<ReturnType<typeof coarsen>, true> = {
      APP_UNINSTALLED: true, OWNER_NOT_ELIGIBLE: true, LICENSE_MISSING: true, LICENSE_REVOKED: true, LICENSE_EXPIRED: true,
      LICENSE_NOT_YET_ACTIVE: true, LICENSE_UNAVAILABLE: true,
    };
    expect(declared).toEqual(Object.keys(answered).sort());
  });
});

describe('who reads the fine reason of a user-owned App, one case per rule (#7728 P3)', () => {
  let mine: { id: string };
  beforeEach(async () => {
    mine = await db.app.create({ data: { id: generateId(), name: 'p2', urn: `p2-${tag()}:app`, ownerUserId: outsider } });
    await db.appAgent.create({ data: { appId: mine.id, agentId: agent.id } });
    await db.agentSubscription.create({ data: { userId: outsider, agentId: agent.id, activatedAt: new Date(), revokedAt: new Date() } });
  });

  it('a current owner-role member reads the fine reason; a plain member reads nothing; a removed owner-role member reads nothing', async () => {
    const keeper = homeMember;
    await db.appMember.create({ data: { appId: mine.id, userId: keeper, role: 'owner' } });
    expect(await ask(ctxOf(keeper), mine.id, agent.id)).toEqual(status('LICENSE_REVOKED'));
    await db.appMember.update({ where: { appId_userId: { appId: mine.id, userId: keeper } }, data: { role: 'member' } });
    expect(await ask(ctxOf(keeper), mine.id, agent.id)).toBeNull();
  });

  it('an owner-role member of a DELETED user-owned App reads nothing', async () => {
    await db.appMember.create({ data: { appId: mine.id, userId: homeMember, role: 'owner' } });
    await db.app.update({ where: { id: mine.id }, data: { deletedAt: new Date() } });
    expect(await ask(ctxOf(homeMember), mine.id, agent.id)).toBeNull();
  });
});

/**
 * #7728 (Riana's three pins): the audience is enforced by two gates (the roster gate, which reads `appMember.findFirst`, and the
 * install-list gate, which reads `appMember.findMany`) and the fine reason by a third read (`findFirst` again, filtered on the owner
 * role). Each case lets the other reads answer yes, so only the gate under test can refuse.
 */
describe('each gate of the audience, and the owner-role filter of the fine read, refuses on its own (#7728)', () => {
  let mine: { id: string };
  /**
   * `roster` answers the roster gate's `findFirst`; `many` answers the install-list gate's `findMany`. The roster gate is the FIRST
   * `appMember.findFirst` of an ask (`agentInstallationOf` asks it before anything else), so it is told apart by order, not by the
   * call stack; `stood.roster` says it answered, so a test fails when the order changes and the stand-in never fires (#8239 F3).
   */
  const stubbed = (answers: { roster?: 'yes' | 'no'; many?: 'yes' | 'no' }) => {
    const stood = { findFirst: 0, roster: 0 };
    const appMember = new Proxy(db.appMember, {
      get: (target, prop, receiver) => {
        if (prop === 'findFirst') {
          return (args: object) => {
            if (answers.roster && ++stood.findFirst === 1) {
              stood.roster++;
              return Promise.resolve(answers.roster === 'yes' ? { appId: mine.id } : null);
            }
            return target.findFirst(args as never);
          };
        }
        if (prop === 'findMany') {
          return (args: object) => (answers.many === 'yes' ? Promise.resolve([{ appId: mine.id }]) : answers.many === 'no' ? Promise.resolve([]) : target.findMany(args as never));
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    return { stood, db: new Proxy(db, { get: (target, prop, receiver) => (prop === 'appMember' ? appMember : Reflect.get(target, prop, receiver)) }) };
  };
  beforeEach(async () => {
    mine = await db.app.create({ data: { id: generateId(), name: 'p3', urn: `p3-${tag()}:app`, ownerUserId: outsider } });
    await db.appAgent.create({ data: { appId: mine.id, agentId: agent.id } });
    await db.agentSubscription.create({ data: { userId: outsider, agentId: agent.id, activatedAt: new Date(), revokedAt: new Date() } });
    await db.appMember.create({ data: { appId: mine.id, userId: homeMember, role: 'owner' } });
  });

  it('with the real reads an owner-role member reads the fine reason (the control)', async () => {
    expect(await ask(ctxOf(homeMember), mine.id, agent.id)).toEqual(status('LICENSE_REVOKED'));
  });

  it('the install-list gate alone refuses when the roster gate admits', async () => {
    const viewer = { ...ctxOf(homeMember), db: stubbed({ many: 'no' }).db } as Context;
    expect(await ask(viewer, mine.id, agent.id)).toBeNull();
  });

  it('the roster gate alone refuses when the install-list gate admits', async () => {
    const stand = stubbed({ roster: 'no' });
    const viewer = { ...ctxOf(homeMember), db: stand.db } as Context;
    expect(await ask(viewer, mine.id, agent.id)).toBeNull();
    expect(stand.stood.roster).toBe(1);
  });

  it('the owner-role filter of the fine read alone keeps a plain member on the coarse reason', async () => {
    await db.appMember.update({ where: { appId_userId: { appId: mine.id, userId: homeMember } }, data: { role: 'member' } });
    const stand = stubbed({ roster: 'yes', many: 'yes' });
    const viewer = { ...ctxOf(homeMember), db: stand.db } as Context;
    expect(await ask(viewer, mine.id, agent.id)).toEqual(status('LICENSE_UNAVAILABLE'));
    expect(stand.stood.roster).toBe(1);
  });
});
