/**
 * #6153: the differential test of the sites `core` REWROTE when it began asking the register of owner kinds
 * (`core/needs.ts`, "What can own a scope or a template"), rather than swapping a callee. Each rewrite is compared with a
 * FROZEN copy of the code it replaced (copied verbatim from `core/lib/scopes.ts` and
 * `core/api/graphql/schema/resolvers.memoryConfigTemplate.ts` at 14eacd0199), for every caller of one seeded world:
 *
 *  - `readableScopesWhere` (the scope list's gate): the same scope ids for every caller;
 *  - `resolveScopeByNameInApp` (a name in a context): the same winner, shadowed list and ambiguity, for every caller,
 *    every context and every name of the world;
 *  - the template list's gate (`manageableWhere`): the same template ids for every caller;
 *  - the organization view of the scope list (`scopes(orgRef)`): the same ids for every caller and organization.
 *
 * The world has every owner shape the gates tell apart: organization, App (live, uninstalled, soft-deleted, of a
 * soft-deleted organization, a person's, a foreign one), Agent (installed, PUBLIC, not installed, foreign, a person's,
 * soft-deleted), a name owned at every tier and a name two installed Agents own. Callers: an organization's owner, admin,
 * contributor and reader, an App member outside the organization, a stranger, the person, a platform administrator
 * (also impersonating), impersonations, App keys of every App shape, a key of a missing App, and nobody.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { Prisma, Scope } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { canReadScope, readableScopesWhere, resolveScopeByNameInApp } from '../../modules/core/lib/scopes.js';
import { isPlatformAdmin, resolveOrgScope } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { isAppParticipant } from '../../modules/platform/lib/auth/appParticipantRead.js';
import { listAppInstallationsWithDerivedLicense } from '../../modules/platform/lib/appAgent.js';
import { LIVE_ORG_MEMBERSHIP } from '../../modules/auth/lib/auth/liveOrgMembership.js';

const Q = resolvers.Query as any;

// ── FROZEN at 14eacd0199: core/lib/scopes.ts ───────────────────────────────────────────────────────────────────────
async function frozenAppContextIfReadable(ctx: Context, appId: string) {
  const app = await ctx.db.app.findFirst({ where: { id: appId, deletedAt: null, uninstalledAt: null }, select: { id: true, organizationId: true, ownerUserId: true } });
  if (!app) return null;
  const admitted = ctx.userId ? await isAppParticipant(ctx, app) : ctx.appId === app.id;
  if (!admitted) return null;
  return { id: app.id, organizationId: app.organizationId, agentIds: (await listAppInstallationsWithDerivedLicense(ctx.db, app.id)).map((row) => row.agentId) };
}
async function frozenAppKeyScopeReach(ctx: Context, appId: string) {
  const app = await ctx.db.app.findFirst({ where: { id: appId, deletedAt: null, uninstalledAt: null }, select: { organizationId: true } });
  return { appId, organizationId: app?.organizationId ?? null, agentIds: app ? (await listAppInstallationsWithDerivedLicense(ctx.db, appId)).map((row) => row.agentId) : [] };
}
async function frozenReadableScopesWhere(ctx: Context, memberOrgIds: string[]): Promise<Prisma.ScopeWhereInput> {
  const live = { deletedAt: null } as const;
  if (!ctx.userId && ctx.appId) {
    const reach = await frozenAppKeyScopeReach(ctx, ctx.appId);
    return {
      ...live,
      OR: [
        { appId: reach.appId },
        ...(reach.organizationId ? [{ organizationId: reach.organizationId }] : []),
        ...(reach.agentIds.length ? [{ agentId: { in: reach.agentIds } }] : []),
      ],
    };
  }
  if (!ctx.userId) return { ...live, id: { in: [] } };
  if (isPlatformAdmin(ctx) && !ctx.impersonation) {
    return {
      ...live,
      // #6373 item 2 (the one deliberate change to this frozen copy): a soft-deleted App's or Agent's scope is not listed.
      NOT: { OR: [{ app: { ownerUserId: { not: null, notIn: [ctx.userId] } } }, { agent: { ownerUserId: { not: null, notIn: [ctx.userId] } } }, { app: { deletedAt: { not: null } } }, { agent: { deletedAt: { not: null } } }] },
    };
  }
  const identityArms = ctx.impersonation ? [] : [{ ownerUserId: ctx.userId }];
  const contributorOrgIds = (
    await ctx.db.orgMember.findMany({
      where: { userId: ctx.userId, ...LIVE_ORG_MEMBERSHIP, role: { in: ['CONTRIBUTOR', 'ADMIN', 'OWNER'] }, organizationId: { in: memberOrgIds } },
      select: { organizationId: true },
    })
  ).map((m) => m.organizationId);
  const memberAppIds = (await ctx.db.appMember.findMany({ where: { userId: ctx.userId }, select: { appId: true } })).map((m) => m.appId);
  return {
    ...live,
    OR: [
      { organizationId: { in: memberOrgIds } },
      {
        app: {
          deletedAt: null,
          ...(ctx.impersonation ? { organizationId: { in: memberOrgIds } } : {}),
          OR: [{ id: { in: memberAppIds } }, ...identityArms, ...(contributorOrgIds.length ? [{ organizationId: { in: contributorOrgIds } }] : [])],
        },
      },
      {
        agent: {
          deletedAt: null,
          OR: [...(ctx.impersonation ? [] : [{ visibility: 'PUBLIC' as const }]), ...identityArms, { organizationId: { in: memberOrgIds } }],
        },
      },
    ],
  };
}
async function frozenResolveScopeByNameInApp(ctx: Context, name: string, appId: string) {
  const app = await frozenAppContextIfReadable(ctx, appId);
  if (!app) return { winner: null, shadowed: [], ambiguousAmong: [] };
  const agentIds = app.agentIds;
  const candidates = await ctx.db.scope.findMany({
    where: { name, deletedAt: null, OR: [{ appId }, ...(agentIds.length ? [{ agentId: { in: agentIds } }] : []), ...(app.organizationId ? [{ organizationId: app.organizationId }] : [])] },
  });
  const readable: Scope[] = [];
  // The read gate is a callee swap, judged by the pins; the frozen tiering is what is compared here.
  for (const s of candidates) if (await canReadScope(ctx, s)) readable.push(s);
  const byTier = { APP: readable.filter((s) => s.appId), AGENT: readable.filter((s) => s.agentId), ORGANIZATION: readable.filter((s) => s.organizationId) };
  const ordered = [...byTier.APP, ...byTier.AGENT, ...byTier.ORGANIZATION];
  if (byTier.APP.length) return { winner: byTier.APP[0], shadowed: ordered.slice(1), ambiguousAmong: [] };
  if (byTier.AGENT.length > 1) return { winner: null, shadowed: byTier.ORGANIZATION, ambiguousAmong: byTier.AGENT };
  if (byTier.AGENT.length === 1) return { winner: byTier.AGENT[0], shadowed: byTier.ORGANIZATION, ambiguousAmong: [] };
  if (byTier.ORGANIZATION.length) return { winner: byTier.ORGANIZATION[0], shadowed: [], ambiguousAmong: [] };
  return { winner: null, shadowed: [], ambiguousAmong: [] };
}

// ── FROZEN at 14eacd0199: core/api/graphql/schema/resolvers.memoryConfigTemplate.ts `manageableWhere` ───────────────
const LIVE_ORG_OR_NONE: Prisma.AppWhereInput = { OR: [{ organizationId: null }, { organization: { deletedAt: null } }] };
async function frozenManageableWhere(ctx: Context): Promise<Prisma.MemoryConfigTemplateWhereInput> {
  const or: Prisma.MemoryConfigTemplateWhereInput[] = [];
  const platform = !ctx.impersonation && isPlatformAdmin(ctx);
  if (platform) or.push({ hadronServer: { deletedAt: null } }, { organization: { deletedAt: null } });
  let adminOrgIds: string[] = [];
  if (!platform && ctx.userId) {
    const rows = await ctx.db.orgMember.findMany({
      where: { userId: ctx.userId, ...LIVE_ORG_MEMBERSHIP, role: { in: ['ADMIN', 'OWNER'] }, ...(ctx.impersonation ? { organizationId: ctx.impersonation.orgId } : {}) },
      select: { organizationId: true },
    });
    adminOrgIds = rows.map((r) => r.organizationId);
    if (adminOrgIds.length) or.push({ organizationId: { in: adminOrgIds } });
  }
  if (ctx.userId && !ctx.impersonation) or.push({ ownerUserId: ctx.userId });
  const appOr: Prisma.AppWhereInput[] = [];
  if (ctx.userId && !ctx.impersonation) appOr.push({ ownerUserId: ctx.userId });
  if (platform) appOr.push({ organization: { deletedAt: null } });
  else if (adminOrgIds.length) appOr.push({ organizationId: { in: adminOrgIds } });
  if (appOr.length) or.push({ app: { deletedAt: null, uninstalledAt: null, AND: [LIVE_ORG_OR_NONE, { OR: appOr }] } });
  return or.length ? { OR: or } : { id: { in: [] } };
}
// ── end of the frozen code ──────────────────────────────────────────────────────────────────────────────────────

const s = generateId().toLowerCase().slice(-8);
const w = {} as Record<string, any>;
const mine = { scopes: new Set<string>(), templates: new Set<string>(), apps: [] as string[], names: ['shared', 'agentsonly', 'orgonly', 'lonely'] };
const callers: Record<string, () => Context> = {};

beforeAll(async () => {
  const org = (n: string) => db.organization.create({ data: { name: `kd-${n}`, urn: `kd${n}-${s}.example` } });
  w.orgA = await org('a');
  w.orgB = await org('b');
  w.orgGone = await org('gone');
  const user = async (n: string, roles: string[] = ['READER']) => (await db.user.create({ data: { handle: `kd-${n}-${s}`, roles: roles as never } })).id;
  for (const n of ['ownerA', 'adminA', 'contribA', 'readerA', 'memberOnly', 'stranger', 'personP', 'adminGone']) w[n] = await user(n.toLowerCase());
  w.platformAdmin = await user('padmin', ['ADMIN']);
  const member = (orgId: string, userId: string, role: 'OWNER' | 'ADMIN' | 'CONTRIBUTOR' | 'READER') => db.orgMember.create({ data: { organizationId: orgId, userId, role } });
  await member(w.orgA.id, w.ownerA, 'OWNER');
  await member(w.orgA.id, w.adminA, 'ADMIN');
  await member(w.orgA.id, w.contribA, 'CONTRIBUTOR');
  await member(w.orgA.id, w.readerA, 'READER');
  await member(w.orgB.id, w.stranger, 'ADMIN');
  await member(w.orgGone.id, w.adminGone, 'ADMIN');
  await member(w.orgA.id, w.personP, 'READER');
  const app = async (n: string, owner: Record<string, string>, root: string, extra: Record<string, unknown> = {}) => {
    const row = await db.app.create({ data: { ...owner, name: `kd app ${n}`, urn: `${root}:kdapp-${n}`, ...extra } });
    mine.apps.push(row.id);
    return row;
  };
  w.appA = await app('a', { organizationId: w.orgA.id }, w.orgA.urn);
  w.appA2 = await app('a2', { organizationId: w.orgA.id }, w.orgA.urn);
  w.appGone = await app('gone', { organizationId: w.orgA.id }, w.orgA.urn, { uninstalledAt: new Date() });
  w.appDel = await app('del', { organizationId: w.orgA.id }, w.orgA.urn, { deletedAt: new Date() });
  w.appB = await app('b', { organizationId: w.orgB.id }, w.orgB.urn);
  w.appP = await app('p', { ownerUserId: w.personP }, `@kd-personp-${s}`);
  w.appOrgGone = await app('og', { organizationId: w.orgGone.id }, w.orgGone.urn);
  await db.organization.update({ where: { id: w.orgGone.id }, data: { deletedAt: new Date() } });
  await db.appMember.create({ data: { appId: w.appA.id, userId: w.readerA, role: 'member' } });
  await db.appMember.create({ data: { appId: w.appA.id, userId: w.memberOnly, role: 'member' } });
  await db.appMember.create({ data: { appId: w.appP.id, userId: w.memberOnly, role: 'member' } });
  await db.appMember.create({ data: { appId: w.appGone.id, userId: w.memberOnly, role: 'member' } });
  const agent = (n: string, owner: Record<string, string>, root: string, visibility: 'PUBLIC' | 'ORGANIZATION' | 'PERSONAL', extra: Record<string, unknown> = {}) =>
    db.agent.create({ data: { ...owner, name: `kd agent ${n}`, urn: `${root}:kdagent-${n}`, visibility, ...extra } });
  w.agentA = await agent('a', { organizationId: w.orgA.id }, w.orgA.urn, 'ORGANIZATION');
  w.agentPub = await agent('pub', { organizationId: w.orgA.id }, w.orgA.urn, 'PUBLIC');
  w.agentOut = await agent('out', { organizationId: w.orgA.id }, w.orgA.urn, 'ORGANIZATION');
  w.agentB = await agent('b', { organizationId: w.orgB.id }, w.orgB.urn, 'PUBLIC');
  w.agentP = await agent('p', { ownerUserId: w.personP }, `@kd-personp-${s}`, 'PERSONAL');
  w.agentDel = await agent('del', { organizationId: w.orgA.id }, w.orgA.urn, 'ORGANIZATION', { deletedAt: new Date() });
  const install = (appId: string, agentId: string) => db.appAgent.create({ data: { appId, agentId } });
  for (const a of [w.agentA, w.agentPub, w.agentDel]) await install(w.appA.id, a.id);
  for (const a of [w.agentA, w.agentB]) await install(w.appA2.id, a.id);
  await install(w.appGone.id, w.agentA.id);
  await install(w.appP.id, w.agentP.id);
  await install(w.appB.id, w.agentB.id);
  const scope = async (name: string, owner: Record<string, string>) => {
    const row = await db.scope.create({ data: { name, ...owner } });
    mine.scopes.add(row.id);
  };
  const owners: Record<string, string>[] = [
    { organizationId: w.orgA.id }, { organizationId: w.orgB.id }, { organizationId: w.orgGone.id },
    ...[w.appA, w.appA2, w.appGone, w.appDel, w.appB, w.appP, w.appOrgGone].map((a) => ({ appId: a.id })),
    ...[w.agentA, w.agentPub, w.agentOut, w.agentB, w.agentP, w.agentDel].map((a) => ({ agentId: a.id })),
  ];
  for (const owner of owners) await scope('shared', owner);
  for (const a of [w.agentA, w.agentPub, w.agentB]) await scope('agentsonly', { agentId: a.id });
  await scope('orgonly', { organizationId: w.orgA.id });
  await scope('lonely', { agentId: w.agentPub.id });
  const tpl = async (n: string, owner: Record<string, string>) => {
    const t = await db.memoryConfigTemplate.create({ data: { name: `kd-${n}`, ...owner } });
    mine.templates.add(t.id);
  };
  for (const [i, a] of [w.appA, w.appA2, w.appGone, w.appDel, w.appB, w.appP, w.appOrgGone].entries()) await tpl(`app${i}`, { appId: a.id });
  await tpl('orga', { organizationId: w.orgA.id });
  await tpl('orggone', { organizationId: w.orgGone.id });
  await tpl('userp', { ownerUserId: w.personP });

  const u = (id: string, roles: string[] = ['READER']) => () => ({ db, userId: id, roles }) as unknown as Context;
  for (const n of ['ownerA', 'adminA', 'contribA', 'readerA', 'memberOnly', 'stranger', 'personP', 'adminGone']) callers[n] = u(w[n]);
  callers.platformAdmin = u(w.platformAdmin, ['ADMIN']);
  const imp = (target: string, orgId: string, roles: string[] = []) => () =>
    ({ db, userId: target, roles, impersonation: { orgId, sessionId: 'kd', actorUserId: w.platformAdmin, expiresAt: new Date(Date.now() + 600_000) } }) as unknown as Context;
  callers.impReaderA = imp(w.readerA, w.orgA.id);
  callers.impPersonPinA = imp(w.personP, w.orgA.id);
  callers.impMemberOnlyInA = imp(w.memberOnly, w.orgA.id);
  callers.impStrangerB = imp(w.stranger, w.orgB.id);
  callers.impPlatformAdminInA = imp(w.platformAdmin, w.orgA.id, ['ADMIN']);
  for (const [n, a] of Object.entries({ keyA: w.appA, keyA2: w.appA2, keyGone: w.appGone, keyDel: w.appDel, keyB: w.appB, keyP: w.appP, keyOrgGone: w.appOrgGone })) {
    callers[n] = () => ({ db, appId: a.id, appKeyId: `k-${a.id}`, roles: [] }) as unknown as Context;
  }
  callers.keyMissing = () => ({ db, appId: generateId(), appKeyId: 'k-missing', roles: [] }) as unknown as Context;
  callers.nobody = () => ({ db, roles: [] }) as unknown as Context;
}, 60_000);

const ids = (rows: { id: string }[], set: Set<string>) => rows.map((r) => r.id).filter((id) => set.has(id)).sort();

describe('the rewrites answer what the frozen code answered, for every caller of the world', () => {
  it('readableScopesWhere: the same scopes (and the world is not empty for most callers)', async () => {
    let compared = 0;
    let nonEmpty = 0;
    for (const [who, c] of Object.entries(callers)) {
      for (const memberOrgIds of [[], [w.orgA.id], [w.orgA.id, w.orgB.id], [w.orgGone.id]]) {
        const before = ids(await db.scope.findMany({ where: await frozenReadableScopesWhere(c(), memberOrgIds), select: { id: true } }), mine.scopes);
        const after = ids(await db.scope.findMany({ where: await readableScopesWhere(c(), memberOrgIds), select: { id: true } }), mine.scopes);
        expect(after, `${who} ${JSON.stringify(memberOrgIds)}`).toEqual(before);
        compared++;
        if (before.length) nonEmpty++;
      }
    }
    expect(compared).toBe(Object.keys(callers).length * 4);
    expect(nonEmpty).toBeGreaterThan(compared / 2);
  }, 60_000);

  it('resolveScopeByNameInApp: the same winner, shadowed list and ambiguity, for every context and name', async () => {
    const view = (r: { winner: Scope | null; shadowed: Scope[]; ambiguousAmong: Scope[] }) => ({
      winner: r.winner?.id ?? null, shadowed: r.shadowed.map((x) => x.id), ambiguousAmong: r.ambiguousAmong.map((x) => x.id),
    });
    const outcomes = new Set<string>();
    for (const [who, c] of Object.entries(callers)) {
      for (const appId of [...mine.apps, generateId()]) {
        for (const name of mine.names) {
          const before = view(await frozenResolveScopeByNameInApp(c(), name, appId));
          const after = view(await resolveScopeByNameInApp(c(), name, appId));
          expect(after, `${who} ${appId} ${name}`).toEqual(before);
          outcomes.add(before.ambiguousAmong.length ? 'ambiguous' : before.winner ? (before.shadowed.length ? 'winner-shadowing' : 'winner') : 'none');
        }
      }
    }
    expect([...outcomes].sort()).toEqual(['ambiguous', 'none', 'winner', 'winner-shadowing']);
  }, 120_000);

  it('the template list: the same templates', async () => {
    for (const [who, c] of Object.entries(callers)) {
      const before = ids(await db.memoryConfigTemplate.findMany({ where: { AND: [{ deletedAt: null }, await frozenManageableWhere(c())] }, select: { id: true } }), mine.templates);
      const page = await Q.memoryConfigTemplates({}, { limit: 200 }, c());
      expect(page.total, `${who}: the page holds every row`).toBeLessThanOrEqual(200);
      const after = ids(page.items, mine.templates);
      expect(after, who).toEqual(before);
    }
  }, 60_000);

  it('the organization view of the scope list: the same scopes for every caller and organization', async () => {
    for (const [who, c] of Object.entries(callers)) {
      for (const org of [w.orgA, w.orgB, w.orgGone]) {
        const orgScope = await resolveOrgScope(c(), org.id);
        const before = orgScope
          ? ids(await db.scope.findMany({ where: { AND: [await frozenReadableScopesWhere(c(), orgScope.memberOrgIds), { OR: [{ organizationId: org.id }, { app: { organizationId: org.id } }, { agent: { organizationId: org.id } }] }] }, select: { id: true } }), mine.scopes)
          : [];
        const page = await Q.scopes({}, { orgRef: org.id, limit: 200 }, c());
        expect(page.total, `${who}: the page holds every row`).toBeLessThanOrEqual(200);
        const after = ids(page.items, mine.scopes);
        expect(after, `${who} ${org.urn}`).toEqual(before);
      }
    }
  }, 60_000);
});
