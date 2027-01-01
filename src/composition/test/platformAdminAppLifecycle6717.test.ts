/**
 * #6717 (hrn:node:hadronmemory.com:specs:cor:dmo:050:21, hrn:node:hadronmemory.com:specs:cor:dmo:050:12; Holger, QMN = A): a platform ADMIN,
 * as themselves, deletes, uninstalls and reinstalls an App a person owns. Lee owns App L with no organization; Pat is
 * a platform ADMIN and not a member. The three acts ask one named act at every gate: before the transaction, inside
 * it, in the delete preview, and on every App that claims an ambiguous old URN.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { previewAppDeleteAuthority } from '../../modules/platform/api/graphql/schema/appDeleteAccess.js';
import { upsertPlatformActions } from '../../modules/platform/lib/grants/actions.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { RUN_CLIENT_PREFIX } from '../../modules/auth/lib/auth/runPrincipal.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

type Row = { id: string };
let lee: Row, pat: Row, kim: Row, orgAdmin: Row, org: Row & { urn: string }, app: Row;

const as = (u: Row, roles: string[] = ['READER'], over: Partial<Context> = {}): Context => ({ db, userId: u.id, roles, ...over }) as Context;
const asPat = (over: Partial<Context> = {}) => as(pat, ['ADMIN'], over);
const stored = (id = app.id) => db.app.findUniqueOrThrow({ where: { id } });

/** The refusal a client would see: code (or the class of an untyped domain error) and message. A pass fails the test. */
async function refusal(call: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await call;
  } catch (e) {
    if (e instanceof TypeError || e instanceof ReferenceError || !(e instanceof Error) || e.name.startsWith('Prisma')) throw e;
    return { code: e instanceof GraphQLError && e.extensions?.code ? String(e.extensions.code) : e.constructor.name, message: e.message };
  }
  throw new Error('expected a refusal, but the call passed');
}
const FORBIDDEN = { code: 'FORBIDDEN', message: 'Forbidden' };

/** Each act with the state it needs to change something. */
const ACTS = {
  uninstallApp: { uninstalledAt: null },
  reinstallApp: { uninstalledAt: new Date('2026-01-01T00:00:00Z') },
  deleteApp: { uninstalledAt: null },
} as const;
type Act = keyof typeof ACTS;
const acts = Object.keys(ACTS) as Act[];
const ready = (act: Act) => db.app.update({ where: { id: app.id }, data: ACTS[act] });
const call = (act: Act, c: Context, ref = app.id) => M[act]({}, { ref }, c);

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const user = (k: number, name: string, roles: string[]) =>
    db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `${name}-${n}`, handle: `${name}6717`, roles: roles as never }, select: { id: true } });
  lee = await user(71, 'lee', ['READER']);
  pat = await user(72, 'pat', ['ADMIN']);
  kim = await user(73, 'kim', ['READER']);
  orgAdmin = await user(74, 'orgadmin', ['READER']);
  org = await db.organization.create({ data: { name: 'Dest', urn: `dest-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: orgAdmin.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { ownerUserId: lee.id, name: 'L', urn: 'lee6717:l' }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: lee.id, role: 'owner' } });
});

describe('a platform admin acts on the App itself', () => {
  it('1. uninstalls, reinstalls, then deletes it, and the record names them each time', async () => {
    expect(await call('uninstallApp', asPat())).toBe(true);
    expect(await stored()).toMatchObject({ uninstalledAt: expect.any(Date), updatedBy: pat.id });
    await db.app.update({ where: { id: app.id }, data: { updatedBy: null } });
    expect(await call('reinstallApp', asPat())).toBe(true);
    expect(await stored()).toMatchObject({ uninstalledAt: null, updatedBy: pat.id, deletedAt: null, deletedBy: null });
    expect(await call('deleteApp', asPat())).toBe(true);
    expect(await stored()).toMatchObject({ deletedAt: expect.any(Date), deletedBy: pat.id, ownerUserId: lee.id });
  });

  it('1b. by URN too, and with the platform OWNER role', async () => {
    for (const act of ['uninstallApp', 'reinstallApp', 'deleteApp'] as const) expect(await call(act, as(pat, ['ADMIN']), 'hrn:app:lee6717:l')).toBe(true);
    const second = await db.app.create({ data: { ownerUserId: lee.id, name: 'L2', urn: 'lee6717:l2' }, select: { id: true } });
    await db.user.update({ where: { id: pat.id }, data: { roles: ['OWNER'] } });
    expect(await call('deleteApp', as(pat, ['OWNER']), second.id)).toBe(true);
  });

  it('1c. deletedBy names whoever deleted it, the owner and an org admin too, and a repeat never re-stamps it', async () => {
    const orgApp = await db.app.create({ data: { organizationId: org.id, name: 'O', urn: `${org.urn}:o` }, select: { id: true } });
    await call('deleteApp', as(lee));
    await call('deleteApp', as(orgAdmin), orgApp.id);
    expect((await stored()).deletedBy).toBe(lee.id);
    expect((await stored(orgApp.id)).deletedBy).toBe(orgAdmin.id);
    expect((await refusal(call('deleteApp', asPat()))).code).toBe('APP_DELETED');
    expect((await stored()).deletedBy).toBe(lee.id);
  });

  it('2. effectiveAccess reports delete without read or write, the preview admits them, and App.canDelete stays null', async () => {
    expect(await Q.effectiveAccess({}, { user: pat.id, resource: 'hrn:app:lee6717:l' }, as(lee)))
      .toMatchObject({ canRead: false, canWrite: false, canManage: true, canDelete: true });
    await previewAppDeleteAuthority(asPat(), await stored());
    expect((await refusal(previewAppDeleteAuthority(as(kim), await stored()))).code).toBe('FORBIDDEN');
    const { App } = resolvers as any;
    expect(await App.canDelete(await stored(), {}, asPat())).toBeNull();
    expect(await App.canDelete(await stored(), {}, as(lee))).toBe(true);
  });

  it.each(acts)('3. %s: demoted between the first check and the transaction, they are refused and nothing changes', async (act) => {
    await ready(act);
    const before = await stored();
    const original = db.$transaction.bind(db);
    let demoted = 0;
    const racing = new Proxy(db, {
      get: (target, prop) => prop !== '$transaction' ? Reflect.get(target, prop, target) : async (...args: Parameters<typeof original>) => {
        demoted += 1;
        await db.user.update({ where: { id: pat.id }, data: { roles: ['READER'] } });
        return Reflect.apply(original, db, args);
      },
    });
    expect(await refusal(call(act, asPat({ db: racing })))).toEqual(FORBIDDEN);
    expect(demoted).toBeGreaterThan(0); // the first check passed: the refusal is the recheck's
    expect(await stored()).toEqual(before);
  });
});

describe('who is still refused', () => {
  it.each(acts)('4. %s: a person who is neither owner nor admin gets the answer of an App that does not exist', async (act) => {
    await ready(act);
    const before = await stored();
    const missing = await refusal(call(act, as(kim), generateId()));
    expect(missing).toEqual(FORBIDDEN);
    let opened = 0;
    const counting = new Proxy(db, { get: (target, prop) => { if (prop === '$transaction') opened += 1; return Reflect.get(target, prop, target); } });
    expect(await refusal(call(act, as(kim, ['READER'], { db: counting })))).toEqual(missing);
    expect(opened).toBe(0); // refused by the first check, before any lock
    await db.appMember.create({ data: { appId: app.id, userId: kim.id, role: 'owner' } }); // an owner-role member is not the owner
    expect(await refusal(call(act, as(kim)))).toEqual(missing);
    expect(await stored()).toEqual(before);
  });

  it.each(acts)('5. %s: an impersonated session, an App key and a run are refused, and nothing changes', async (act) => {
    await ready(act);
    const before = await stored();
    const callers: Context[] = [
      asPat({ impersonation: { orgId: org.id, actorUserId: kim.id, sessionId: 's' } as never }),
      { db, appId: app.id, appKeyId: generateId(), roles: ['ADMIN'] } as unknown as Context,
      asPat({ clientId: `${RUN_CLIENT_PREFIX}r` } as never),
    ];
    for (const c of callers) {
      expect(await refusal(call(act, c))).toEqual(FORBIDDEN);
      await expect(previewAppDeleteAuthority(c, await stored())).rejects.toThrow();
    }
    expect(await stored()).toEqual(before);
  });

  it('6. an organization\'s App is unchanged: its admin and a platform admin act on it, a plain member does not', async () => {
    const orgApp = await db.app.create({ data: { organizationId: org.id, name: 'O', urn: `${org.urn}:o` }, select: { id: true } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: kim.id, role: 'CONTRIBUTOR' } });
    for (const act of acts) expect(await refusal(call(act, as(kim), orgApp.id))).toEqual(FORBIDDEN);
    expect(await call('uninstallApp', as(orgAdmin), orgApp.id)).toBe(true);
    expect(await call('reinstallApp', asPat(), orgApp.id)).toBe(true);
    expect(await call('deleteApp', asPat(), orgApp.id)).toBe(true);
  });
});

describe('8. an old URN that more than one App claims', () => {
  const legacy = 'lee6717:old';
  const claim = (over: Record<string, unknown>) => db.app.create({ data: { name: 'C', legacyUrn: legacy, ...over } as never, select: { id: true } });

  it('is called ambiguous to a platform admin when people own every claimant; nothing is deleted', async () => {
    await db.app.update({ where: { id: app.id }, data: { legacyUrn: legacy } });
    const other = await claim({ ownerUserId: kim.id, urn: 'kim6717:c' });
    expect((await refusal(call('deleteApp', asPat(), legacy))).code).toBe('AmbiguousLegacyUrnError');
    for (const c of [as(lee), as(kim), asPat({ clientId: `${RUN_CLIENT_PREFIX}r` } as never)]) {
      expect(await refusal(call('deleteApp', c, legacy))).toEqual(FORBIDDEN); // each owner is admitted on one claimant only
    }
    for (const id of [app.id, other.id]) expect((await stored(id)).deletedAt).toBeNull();
  });
});

describe('what the acts leave alone', () => {
  /** A person's App has no derived installs, so its reinstall writes no request; what it must leave alone is one that waits. */
  it('9. a pending grant request stays pending through an uninstall and a reinstall, and the platform admin cannot sign it', async () => {
    await upsertPlatformActions(db);
    const agent = await M.createAgent({}, { orgRef: org.id, name: 'Kit Agent', visibility: 'PUBLIC' }, as(orgAdmin));
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Kit', slug: 'kit', heldByUserId: lee.id } as never, select: { id: true } });
    const memory = await db.memory.create({ data: { class: 'knowledge', visibility: 'ORGANIZATION', ownerUserId: lee.id, name: 'k', urn: 'lee6717:k' } });
    const entry = await db.node.create({ data: { memoryId: memory.id, loc: 'a', name: 'A', content: 'x' } });
    await M.createGrant({}, { input: { appRef: app.id, action: 'schedule.create', values: { entryNode: entry.id }, holderKind: 'WORKER', holderRef: worker.id, reason: 'r' } }, as(lee));
    const before = await db.grant.findMany({ where: { appId: app.id } });
    expect(before).toMatchObject([{ activatedAt: null, revokedAt: null }]);
    await call('uninstallApp', asPat());
    await call('reinstallApp', asPat());
    expect(await db.grant.findMany({ where: { appId: app.id } })).toEqual(before);
    const sign = (c: Context) => M.requestGrantSignature({}, { grantRef: before[0]!.id }, c);
    expect((await refusal(sign(asPat()))).code).toBe('GRANT_NOT_FOUND');
    expect(await db.grantSigningRequest.count()).toBe(0);
    expect(await sign(as(lee))).toMatchObject({ id: expect.any(String) }); // the same grant, by the App's owner
  });

  it('10. after the delete the install memory is still there, and the platform admin reads none of it', async () => {
    const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent', visibility: 'PUBLIC' }, as(orgAdmin));
    const install = await db.memory.create({ data: {
      class: 'system', name: 'install', urn: 'lee6717:install', ownerUserId: lee.id, appId: app.id, isInstallMemory: true, installOfAgentId: agent.id,
    } as never, select: { id: true } });
    await db.node.create({ data: { memoryId: install.id, loc: 'a', name: 'A', content: 'kept' } });
    await call('deleteApp', asPat());
    expect((await db.memory.findUniqueOrThrow({ where: { id: install.id } })).deletedAt).toBeNull();
    expect(await db.node.count({ where: { memoryId: install.id, deletedAt: null } })).toBe(1);
    expect(await Q.node({}, { ref: 'lee6717:install:a' }, asPat())).toBeNull();
  });
});
