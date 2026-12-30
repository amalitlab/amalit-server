/**
 * #8991 — a platform ADMIN who is an App member keeps the user-owned team space (cor:acl:010:01: every App member at any
 * role reads and writes it; an admin role "adds nothing" and takes nothing away). The same person with READER and with
 * ADMIN must get the same read, write, list and search answers on the team space; an admin who is not a member gets none.
 * Three copies of the admin branch dropped it: MCP and GraphQL `getAccessibleMemoryIds` (via `foreignIdentityScopedMemoryFilter`)
 * and the global search that reads those lists.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { getAccessibleMemoryIds as gqlIds, canOpenMemoryRecordById } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { getAccessibleMemoryIds as mcpIds, canReadMemory, canWriteToMemory } from '../../../core/mcp/access-control.js';
import { computeEffectiveAccess } from './effectiveAccess.js';
import { memberAppSpaceWhere } from '../../../core/lib/auth/memberAppSpaceCandidates.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../workerSignature.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { upsertPlatformActions } from '../grants/actions.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../test/grantFixtures3668.js';

const Q = resolvers.Query as any;
const ctx = (userId: string, roles: string[], extra: Partial<Context> = {}): Context => ({ db, userId, roles, ...extra }) as Context;
const auth = (userId: string, roles: string[], extra: Partial<AuthContext> = {}): AuthContext => ({ userId, roles, ...extra }) as AuthContext;

let owner: { id: string }; let pat: { id: string }; let stranger: { id: string };
let app: { id: string; urn: string }; let teamSpace: { id: string }; let installMemory: { id: string };
let workerMemory: { id: string }; let sessionMemory: { id: string }; let strictMemory: { id: string };
const TOKEN = 'zebraspace8991';

async function mkUser(n: number) {
  return db.user.create({ data: { id: generateId(), githubId: 98_910 + n, githubUsername: `ats-${n}-${Date.now()}-${Math.floor(Math.random() * 1e5)}`, handle: `ats${n}${Date.now() % 100000}`, roles: ['READER'] }, select: { id: true } });
}
const searchIds = async (userId: string, roles: string[]) => {
  const r = await Q.globalSearch({}, { query: TOKEN, entityTypes: ['memory'] }, ctx(userId, roles));
  return (r.results ?? r.hits ?? []).map((h: any) => h.id ?? h.memory?.id ?? h.ref ?? h.urn);
};

beforeEach(async () => {
  await cleanDb(db);
  [owner, pat, stranger] = [await mkUser(1), await mkUser(2), await mkUser(3)];
  const a = await db.app.create({ data: { id: generateId(), ownerUserId: owner.id, name: 'mine', urn: `u${generateId().toLowerCase()}:mine` } });
  app = a;
  await db.appMember.create({ data: { appId: a.id, userId: owner.id, role: 'owner' } });
  await db.appMember.create({ data: { appId: a.id, userId: pat.id, role: 'reader' } });
  teamSpace = await db.memory.create({ data: { id: generateId(), class: 'app', appId: a.id, ownerUserId: owner.id, name: `${TOKEN} space`, urn: `${a.urn}-space` } });
  strictMemory = await db.memory.create({ data: { id: generateId(), class: 'knowledge', ownerUserId: owner.id, name: `${TOKEN} strict`, urn: `own${generateId().toLowerCase()}:strict` } });
  const agent = await db.agent.create({ data: { id: generateId(), ownerUserId: owner.id, name: 'Mine', urn: `own${generateId().toLowerCase()}:agent`, visibility: 'ORGANIZATION' } as never });
  await db.appAgent.create({ data: { appId: a.id, agentId: agent.id } });
  installMemory = await db.memory.create({ data: { id: generateId(), class: 'system', appId: a.id, ownerUserId: owner.id, installOfAgentId: agent.id, isInstallMemory: true, name: `${TOKEN} install`, urn: `${a.urn}-install` } });
  const workerAgent = await db.agent.create({ data: { id: generateId(), ownerUserId: owner.id, name: 'W', urn: `own${generateId().toLowerCase()}:w`, visibility: 'ORGANIZATION' } as never });
  workerMemory = await db.memory.create({ data: { id: generateId(), class: 'app', appId: a.id, ownerUserId: owner.id, name: `${TOKEN} worker`, urn: `${a.urn}-worker` } });
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: a.id, agentId: workerAgent.id, name: 'W', slug: 'w', memoryId: workerMemory.id } as never });
  sessionMemory = await db.memory.create({ data: { id: generateId(), class: 'app', appId: a.id, ownerUserId: owner.id, userMemoryOfAgentId: workerAgent.id, name: `${TOKEN} session`, urn: `${a.urn}-session` } });
});

describe.each(['READER', 'ADMIN'])('the member with role %s', (role) => {
  const r = [role];
  // The user row carries the role too: some gates read the stored roles, not only the request context's.
  beforeEach(async () => { await db.user.update({ where: { id: pat.id }, data: { roles: r as never } }); });
  it('GraphQL: the readable set, the record gate and the audit answer the team space and the install memory', async () => {
    const ids = await gqlIds(ctx(pat.id, r));
    expect(ids).toContain(teamSpace.id);
    expect(ids).toContain(installMemory.id);
    expect(await canOpenMemoryRecordById(ctx(pat.id, r), teamSpace.id)).toBe(true);
    const mem = await db.memory.findUniqueOrThrow({ where: { id: teamSpace.id }, include: { workerOf: { select: { id: true, appId: true, retiredAt: true, heldByUserId: true } } } });
    const eff = await computeEffectiveAccess(db, { id: pat.id, roles: r as never }, { kind: 'memory', memory: mem as never });
    expect(eff.canRead).toBe(true);
    expect(eff.canWrite).toBe(true);
  });
  it('MCP: the list, the point read and the point write', async () => {
    const ids = await mcpIds(db, auth(pat.id, r));
    expect(ids).toContain(teamSpace.id);
    expect(ids).toContain(installMemory.id);
    expect(await canReadMemory(db, auth(pat.id, r), teamSpace.id)).toBe(true);
    expect(await canWriteToMemory(db, auth(pat.id, r), teamSpace.id)).toBe(true);
  });
  it('search finds the team space', async () => {
    expect(await searchIds(pat.id, r)).toContain(teamSpace.id);
  });
  it('what stays closed to a plain member stays closed: the owner\'s other memory and the Worker\'s memory', async () => {
    for (const ids of [await gqlIds(ctx(pat.id, r)), await mcpIds(db, auth(pat.id, r))]) {
      expect(ids).not.toContain(strictMemory.id);
      expect(ids).not.toContain(workerMemory.id);
      expect(ids).not.toContain(sessionMemory.id);
    }
  });
  it('no reach under impersonation', async () => {
    const imp = { orgId: 'x', adminUserId: 'a' } as never;
    for (const ids of [await gqlIds(ctx(pat.id, r, { impersonation: imp })), await mcpIds(db, auth(pat.id, r, { impersonation: imp }))]) {
      expect(ids).not.toContain(teamSpace.id);
      expect(ids).not.toContain(installMemory.id);
    }
  });
  it('no reach once the membership is removed or the App is deleted or uninstalled', async () => {
    const neither = async () => {
      for (const ids of [await gqlIds(ctx(pat.id, r)), await mcpIds(db, auth(pat.id, r))]) {
        expect(ids).not.toContain(teamSpace.id);
        expect(ids).not.toContain(installMemory.id);
      }
    };
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    await neither();
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: null, deletedAt: new Date() } });
    await neither();
    await db.app.update({ where: { id: app.id }, data: { deletedAt: null } });
    await db.appMember.delete({ where: { appId_userId: { appId: app.id, userId: pat.id } } });
    await neither();
  });
  // #9051: a `class:'app'` row of the same App that a third person owns is no team space (cor:acl:010:01's owner match).
  it('a row of the same App that a third person owns is in neither list', async () => {
    const third = await db.memory.create({ data: { id: generateId(), class: 'app', appId: app.id, ownerUserId: stranger.id, name: `${TOKEN} third`, urn: `${app.urn}-third` } });
    for (const ids of [await gqlIds(ctx(pat.id, r)), await mcpIds(db, auth(pat.id, r))]) {
      expect(ids).toContain(teamSpace.id);
      expect(ids).not.toContain(third.id);
    }
  });
});

// #9051: the candidate arm alone, on real rows. It admits nothing by itself; these pin what it may offer the row gate.
describe('the rows the member arm offers', () => {
  const offered = async () => (await db.memory.findMany({ where: memberAppSpaceWhere({ userId: pat.id })!, select: { id: true } })).map((m) => m.id);
  it('the member is offered the team space and the install memory', async () => {
    expect(await offered()).toEqual(expect.arrayContaining([teamSpace.id, installMemory.id]));
  });
  it('nothing of a deleted App', async () => {
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    expect(await offered()).toEqual([]);
  });
  it('nothing of an organization\'s App, not even a row a person owns in it', async () => {
    const org = await db.organization.create({ data: { name: 'Org', urn: `org${generateId().toLowerCase()}.example` } });
    const orgApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'theirs', urn: `${org.urn}:theirs` } });
    await db.appMember.create({ data: { appId: orgApp.id, userId: pat.id, role: 'reader' } });
    const row = await db.memory.create({ data: { id: generateId(), class: 'app', appId: orgApp.id, ownerUserId: owner.id, name: 'odd', urn: `${orgApp.urn}-odd` } });
    expect(await offered()).not.toContain(row.id);
  });
});

describe('an admin who is not a member gets nothing of it from the role', () => {
  it('no read, write, list or search of the team space or the install memory', async () => {
    const r = ['ADMIN'];
    await db.user.update({ where: { id: stranger.id }, data: { roles: r as never } });
    for (const ids of [await gqlIds(ctx(stranger.id, r)), await mcpIds(db, auth(stranger.id, r))]) {
      expect(ids).not.toContain(teamSpace.id);
      expect(ids).not.toContain(installMemory.id);
    }
    expect(await canReadMemory(db, auth(stranger.id, r), teamSpace.id)).toBe(false);
    expect(await canWriteToMemory(db, auth(stranger.id, r), teamSpace.id)).toBe(false);
    expect(await searchIds(stranger.id, r)).not.toContain(teamSpace.id);
    // The control: the same search finds it for the member, so the empty answer above is the gate's.
    expect(await searchIds(pat.id, ['READER'])).toContain(teamSpace.id);
  });
});

// hadron-internal#287: the same member, with another App in focus, by each kind of credential.
type Kind = 'selection' | 'session' | 'app key' | 'run';
const KINDS: Array<[Kind, boolean]> = [['selection', true], ['session', true], ['app key', false], ['run', false]];
const as = (kind: Kind, appId: string): Partial<AuthContext> => ({
  selection: { appId, apiKeyId: 'k287' },
  session: { appId, apiKeyId: 'k287', sessionId: 's287' },
  'app key': { appId, appKeyId: 'ak287' },
  run: { appId, clientId: 'run:r287' },
}[kind]);

async function answers(kind: Kind, appId: string, roles: string[], memoryId: string) {
  const extra = as(kind, appId);
  return {
    gqlList: (await gqlIds(ctx(pat.id, roles, extra as Partial<Context>))).includes(memoryId),
    gqlPoint: await canOpenMemoryRecordById(ctx(pat.id, roles, extra as Partial<Context>), memoryId),
    mcpList: (await mcpIds(db, auth(pat.id, roles, extra))).includes(memoryId),
    mcpPoint: await canReadMemory(db, auth(pat.id, roles, extra), memoryId),
  };
}
const all = (value: boolean) => ({ gqlList: value, gqlPoint: value, mcpList: value, mcpPoint: value });

async function otherApp() {
  const other = await db.app.create({ data: { id: generateId(), ownerUserId: stranger.id, name: 'other', urn: `u${generateId().toLowerCase()}:other` } });
  await db.appMember.create({ data: { appId: other.id, userId: pat.id, role: 'reader' } });
  return other;
}

describe.each([['READER', ['READER']], ['ADMIN', ['ADMIN']], ['no role', []]] as Array<[string, string[]]>)('another App in focus, role %s', (_label, roles) => {
  beforeEach(async () => { await db.user.update({ where: { id: pat.id }, data: { roles: roles as never } }); });
  it.each(KINDS)('%s', async (kind, reads) => {
    const other = await otherApp();
    expect({ teamSpace: await answers(kind, other.id, roles, teamSpace.id), install: await answers(kind, other.id, roles, installMemory.id) })
      .toEqual({ teamSpace: all(reads), install: all(reads) });
    if (!reads) expect(await canWriteToMemory(db, auth(pat.id, roles, as(kind, other.id)), teamSpace.id)).toBe(false);
  });
  it.each(KINDS)('%s, the App itself in focus', async (kind) => {
    expect((await answers(kind, app.id, roles, teamSpace.id)).mcpPoint).toBe(true);
  });
});

describe('a read grant held by the App of a run (ruling 0079)', () => {
  it('a run with no person behind it still reads the memory its App\'s grant names', async () => {
    await upsertPlatformActions(db);
    const other = await otherApp();
    const run: AuthContext = { workerCredential: null, appId: other.id, roles: [], clientId: 'run:r287' } as AuthContext;
    const org = await db.organization.create({ data: { name: 'G', urn: `org${generateId().toLowerCase()}.example` } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'OWNER' } });
    const granted = await db.memory.create({ data: { id: generateId(), class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id, name: 'g', urn: `${org.urn}:g` } });
    expect(await canReadMemory(db, run, granted.id)).toBe(false);
    await insertGrantUnguarded({ appId: other.id, userId: owner.id } as World, {
      user_id: null, grantee_app_id: other.id, issuer_user_id: owner.id, action: 'memory.read', action_values: { memory: granted.id },
      activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: owner.id,
    } as never);
    expect(await canReadMemory(db, run, granted.id)).toBe(true);
    expect((await gqlIds({ db, ...run } as unknown as Context, granted.id)).includes(granted.id)).toBe(true);
  });
});

describe('an organization\'s App, another App in focus', () => {
  async function orgTeamSpace(as_: 'contributor' | 'member') {
    const org = await db.organization.create({ data: { name: 'Org', urn: `org${generateId().toLowerCase()}.example` } });
    const orgApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'theirs', urn: `${org.urn}:theirs` } });
    if (as_ === 'member') await db.appMember.create({ data: { appId: orgApp.id, userId: pat.id, role: 'reader' } });
    else await db.orgMember.create({ data: { organizationId: org.id, userId: pat.id, role: 'CONTRIBUTOR' } });
    return db.memory.create({ data: { id: generateId(), class: 'app', appId: orgApp.id, organizationId: org.id, name: 'org space', urn: `${orgApp.urn}-space` } });
  }
  describe.each(['contributor', 'member'] as const)('%s', (standing) => {
    it.each(KINDS)('%s', async (kind, reads) => {
      const space = await orgTeamSpace(standing);
      const other = await otherApp();
      expect(await answers(kind, other.id, [], space.id)).toEqual(all(reads));
    });
  });
});
