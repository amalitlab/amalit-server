/**
 * #6153 (the register of owner kinds): pins of today's answers at every site where `core`'s scope and memory config
 * template doors resolve, gate or list an owner of a kind above `core` (an App, an Agent). Written on the unchanged code
 * BEFORE `core` asks a register for those kinds, so the move is held to these answers: every answer, refusal code,
 * message and extension, and the order of the checks.
 *
 * One world, read by every caller that matters: an organization's admin, a contributor, a reader who is also a member of
 * the organization's App, a member of the App who is outside the organization, a stranger of another organization, the
 * person who owns an App and an Agent, a platform administrator, impersonations, and App keys (of a live App, of a
 * person's App, of an uninstalled App). Owners: an organization, a live App with two installed Agents (one PUBLIC), an
 * uninstalled App, a soft-deleted App, a foreign App, a person's App, an Agent of each of those shapes.
 *
 * The ODDITIES the design of #6153 kept were fixed by #6373 (QGL B, QGM B; each pin below says so): `scope(ref)` reads an
 * uninstalled App's scope for its participants; a platform administrator's list omits a soft-deleted App's and Agent's
 * scopes; `resolveNamedScopeForQuery` lets a database fault propagate; `createScope` answers APP_NOT_FOUND to a caller who
 * cannot read the App. Still kept (pinned, not fixed; ODDITY in the test name):
 *  - createMemoryConfigTemplate(APP) tells an unknown App (APP_NOT_FOUND) from one the caller may not manage (FORBIDDEN);
 *  - a platform administrator may create a scope on a person's Agent (the `requireAgentAccess` bypass) and then cannot
 *    read or change it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import type { Prisma } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { formatGraphQLError } from '../../modules/core/api/graphql/formatError.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import {
  resolveNamedScopeForQuery,
  resolveRunScope,
  resolveScopeForTrigger,
  resolveSearchScope,
  snapshotScopeForTrigger,
} from '../../modules/core/lib/scopes.js';
import { reassertManageOwner } from '../../modules/core/api/graphql/schema/resolvers.memoryConfigTemplate.js';
import { forbiddenError } from '../../shared/lib/refusals.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
const S = (resolvers as any).Scope;
const T = (resolvers as any).MemoryConfigTemplate;

type Answer = { ok: true; value: unknown } | { ok: false; message: string; extensions: Record<string, unknown> };
/** The answer as the wire carries it: a value, or the formatted error's message and extensions (no stack trace). */
async function answer(p: Promise<unknown>): Promise<Answer> {
  try {
    return { ok: true, value: await p };
  } catch (e) {
    const err = e instanceof GraphQLError ? e : new GraphQLError((e as Error).message, { originalError: e as Error });
    const f = formatGraphQLError(err.toJSON() as never, err) as { message: string; extensions?: Record<string, unknown> };
    const { stacktrace: _s, ...extensions } = f.extensions ?? {};
    return { ok: false, message: f.message, extensions };
  }
}
const refusal = async (p: Promise<unknown>) => {
  const a = await answer(p);
  if (a.ok) throw new Error(`expected a refusal, got ${JSON.stringify(a.value)}`);
  return { message: a.message, extensions: a.extensions };
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A rollback sentinel: thrown at the end of a transaction whose writes must not stay. */
class Rollback extends Error {}
async function inRolledBackTx(body: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
  await db.$transaction(async (tx) => { await body(tx); throw new Rollback('rollback'); }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
}

const s = generateId().toLowerCase().slice(-8);
const w = {} as Record<string, any>;
const label = new Map<string, string>();

const user = (userId: string, roles: Context['roles'] = ['READER']): Context => ({ db, userId, roles }) as Context;
const imp = (target: string, orgId: string): Context =>
  ({ db, userId: target, roles: [], impersonation: { orgId, sessionId: 'imp-6153', actorUserId: w.platformAdmin, expiresAt: new Date(Date.now() + 600_000) } }) as unknown as Context;
const key = (appId: string): Context => ({ db, appId, appKeyId: `key-${appId}`, roles: [] }) as unknown as Context;

/** Every caller the tables read with. */
const CALLERS: Record<string, () => Context> = {
  adminA: () => user(w.adminA),
  contribA: () => user(w.contribA),
  readerA: () => user(w.readerA),
  memberOnly: () => user(w.memberOnly),
  stranger: () => user(w.stranger),
  personP: () => user(w.personP),
  platformAdmin: () => user(w.platformAdmin, ['ADMIN']),
  impReaderA: () => imp(w.readerA, w.orgA.id),
  impStrangerB: () => imp(w.stranger, w.orgB.id),
  impPersonPinA: () => imp(w.personP, w.orgA.id),
  keyA: () => key(w.appA.id),
  keyP: () => key(w.appP.id),
  keyGone: () => key(w.appGone.id),
  anonymous: () => ({ db, roles: [] }) as unknown as Context,
};
const SCOPES = ['sOrgA', 'sOrgB', 'sAppA', 'sAppGone', 'sAppDel', 'sAppB', 'sAppP', 'sAgentA', 'sAgentPub', 'sAgentOut', 'sAgentB', 'sAgentP', 'sAgentDel'];
const names = (ids: string[]) => ids.map((id) => label.get(id) ?? id).sort();
/**
 * A value with this world's ids and URNs written as their labels (`<appA.id>`, `<appA.urn>`) and the run's suffix as
 * `<s>`, so a pin reads the same on every run.
 */
function norm(value: unknown): unknown {
  let text = JSON.stringify(value);
  const pairs: [string, string][] = [];
  for (const [k, v] of Object.entries(w)) {
    if (v && typeof v === 'object') {
      if (typeof v.id === 'string') pairs.push([v.id, `<${k}.id>`]);
      if (typeof v.urn === 'string') pairs.push([v.urn, `<${k}.urn>`]);
    } else if (typeof v === 'string' && v.length > 8) pairs.push([v, `<${k}>`]);
  }
  for (const [id, l] of label) pairs.push([id, `<${l}>`]);
  pairs.sort((a, b) => b[0].length - a[0].length);
  for (const [from, to] of pairs) text = text.split(from).join(to);
  return JSON.parse(text.split(s).join('<s>'));
}

beforeAll(async () => {
  const org = (n: string) => db.organization.create({ data: { id: generateId(), name: `ok-${n}`, urn: `ok${n}-${s}.example` } });
  w.orgA = await org('a');
  w.orgB = await org('b');
  const mk = async (n: string, roles: Context['roles'] = ['READER']) =>
    (await db.user.create({ data: { id: generateId(), handle: `ok-${n}-${s}`, roles: roles as never } })).id;
  w.adminA = await mk('admin');
  w.contribA = await mk('contrib');
  w.readerA = await mk('reader');
  w.memberOnly = await mk('memberonly');
  w.stranger = await mk('stranger');
  w.personP = await mk('person');
  w.platformAdmin = await mk('padmin', ['ADMIN']);
  const member = (orgId: string, userId: string, role: 'ADMIN' | 'CONTRIBUTOR' | 'READER') =>
    db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId, role } });
  await member(w.orgA.id, w.adminA, 'ADMIN');
  await member(w.orgA.id, w.contribA, 'CONTRIBUTOR');
  await member(w.orgA.id, w.readerA, 'READER');
  await member(w.orgB.id, w.stranger, 'CONTRIBUTOR');
  const app = (n: string, owner: { organizationId?: string; ownerUserId?: string }, urnRoot: string) =>
    db.app.create({ data: { id: generateId(), ...owner, name: `ok app ${n}`, urn: `${urnRoot}:okapp-${n}` } });
  w.appA = await app('a', { organizationId: w.orgA.id }, w.orgA.urn);
  w.appGone = await app('gone', { organizationId: w.orgA.id }, w.orgA.urn);
  w.appDel = await app('del', { organizationId: w.orgA.id }, w.orgA.urn);
  w.appB = await app('b', { organizationId: w.orgB.id }, w.orgB.urn);
  w.appP = await app('p', { ownerUserId: w.personP }, `@ok-person-${s}`);
  await db.appMember.create({ data: { appId: w.appA.id, userId: w.readerA, role: 'member' } });
  await db.appMember.create({ data: { appId: w.appA.id, userId: w.memberOnly, role: 'member' } });
  await db.appMember.create({ data: { appId: w.appGone.id, userId: w.memberOnly, role: 'member' } });
  const agent = (n: string, owner: { organizationId?: string; ownerUserId?: string }, urnRoot: string, visibility: 'PUBLIC' | 'ORGANIZATION' | 'PERSONAL') =>
    db.agent.create({ data: { id: generateId(), ...owner, name: `ok agent ${n}`, urn: `${urnRoot}:okagent-${n}`, visibility } });
  w.agentA = await agent('a', { organizationId: w.orgA.id }, w.orgA.urn, 'ORGANIZATION');
  w.agentPub = await agent('pub', { organizationId: w.orgA.id }, w.orgA.urn, 'PUBLIC');
  w.agentOut = await agent('out', { organizationId: w.orgA.id }, w.orgA.urn, 'ORGANIZATION');
  w.agentB = await agent('b', { organizationId: w.orgB.id }, w.orgB.urn, 'ORGANIZATION');
  w.agentP = await agent('p', { ownerUserId: w.personP }, `@ok-person-${s}`, 'PERSONAL');
  w.agentDel = await agent('del', { organizationId: w.orgA.id }, w.orgA.urn, 'ORGANIZATION');
  for (const a of [w.agentA, w.agentPub]) await db.appAgent.create({ data: { appId: w.appA.id, agentId: a.id } });
  await db.appAgent.create({ data: { appId: w.appGone.id, agentId: w.agentA.id } });
  // An App with both of appA's Agents installed and no scope of its own: a name both Agents own is ambiguous there.
  w.appAmb = await app('amb', { organizationId: w.orgA.id }, w.orgA.urn);
  for (const a of [w.agentA, w.agentPub]) await db.appAgent.create({ data: { appId: w.appAmb.id, agentId: a.id } });
  w.memA = await db.memory.create({ data: { id: generateId(), organizationId: w.orgA.id, urn: `${w.orgA.urn}:okmem`, name: 'okmem', class: 'knowledge', visibility: 'ORGANIZATION' } });
  w.task = await db.node.create({ data: { id: generateId(), memoryId: w.memA.id, loc: 'tasks:author', name: 'Author', isRunnable: true } });
  w.taskUrn = `hrn:node:${w.memA.urn}:tasks:author`;
  const scope = async (lbl: string, owner: { organizationId?: string; appId?: string; agentId?: string }) => {
    const row = await db.scope.create({ data: { name: 'shared', ...owner, createdBy: w.adminA } });
    await db.scopeMemory.create({ data: { scopeId: row.id, memoryId: w.memA.id, position: 0 } });
    label.set(row.id, lbl);
    w[lbl] = row;
  };
  await scope('sOrgA', { organizationId: w.orgA.id });
  await scope('sOrgB', { organizationId: w.orgB.id });
  await scope('sAppA', { appId: w.appA.id });
  await scope('sAppGone', { appId: w.appGone.id });
  await scope('sAppDel', { appId: w.appDel.id });
  await scope('sAppB', { appId: w.appB.id });
  await scope('sAppP', { appId: w.appP.id });
  await scope('sAgentA', { agentId: w.agentA.id });
  await scope('sAgentPub', { agentId: w.agentPub.id });
  await scope('sAgentOut', { agentId: w.agentOut.id });
  await scope('sAgentB', { agentId: w.agentB.id });
  await scope('sAgentP', { agentId: w.agentP.id });
  await scope('sAgentDel', { agentId: w.agentDel.id });
  await db.app.update({ where: { id: w.appGone.id }, data: { uninstalledAt: new Date() } });
  await db.app.update({ where: { id: w.appDel.id }, data: { deletedAt: new Date() } });
  await db.agent.update({ where: { id: w.agentDel.id }, data: { deletedAt: new Date() } });
  // Templates, one per App shape (written directly: the create door is pinned below).
  const tpl = async (lbl: string, appId: string) => {
    const t = await db.memoryConfigTemplate.create({ data: { id: generateId(), name: `tpl-${lbl.toLowerCase()}`, appId, createdBy: w.adminA, updatedBy: w.adminA } });
    label.set(t.id, lbl);
    w[lbl] = t;
  };
  await tpl('tAppA', w.appA.id);
  await tpl('tAppB', w.appB.id);
  await tpl('tAppP', w.appP.id);
  await tpl('tAppGone', w.appGone.id);
  await tpl('tAppDel', w.appDel.id);
});

afterAll(async () => {
  // The world is uniquely named; nothing else reads it. Leave cleanup to the per-run database.
});

describe('A3: scope(ref) per caller, every owner shape', () => {
  it('who reads which scope today', async () => {
    const table: Record<string, string[]> = {};
    for (const [who, c] of Object.entries(CALLERS)) {
      const seen: string[] = [];
      for (const lbl of SCOPES) if ((await Q.scope({}, { ref: w[lbl].id }, c())) !== null) seen.push(lbl);
      table[who] = seen.sort();
    }
    expect(norm(table)).toMatchInlineSnapshot(`
      {
        "adminA": [
          "sAgentA",
          "sAgentOut",
          "sAgentPub",
          "sAppA",
          "sAppGone",
          "sOrgA",
        ],
        "anonymous": [
          "sAgentPub",
        ],
        "contribA": [
          "sAgentA",
          "sAgentOut",
          "sAgentPub",
          "sAppA",
          "sAppGone",
          "sOrgA",
        ],
        "impPersonPinA": [
          "sAgentPub",
        ],
        "impReaderA": [
          "sAgentA",
          "sAgentOut",
          "sAgentPub",
          "sAppA",
          "sOrgA",
        ],
        "impStrangerB": [
          "sAgentB",
          "sAppB",
          "sOrgB",
        ],
        "keyA": [
          "sAgentA",
          "sAgentPub",
          "sAppA",
          "sOrgA",
        ],
        "keyGone": [
          "sAppGone",
        ],
        "keyP": [
          "sAppP",
        ],
        "memberOnly": [
          "sAgentPub",
          "sAppA",
          "sAppGone",
        ],
        "personP": [
          "sAgentP",
          "sAgentPub",
          "sAppP",
        ],
        "platformAdmin": [
          "sAgentA",
          "sAgentB",
          "sAgentOut",
          "sAgentPub",
          "sAppA",
          "sAppB",
          "sAppGone",
          "sOrgA",
          "sOrgB",
        ],
        "readerA": [
          "sAgentA",
          "sAgentOut",
          "sAgentPub",
          "sAppA",
          "sOrgA",
        ],
        "stranger": [
          "sAgentB",
          "sAgentPub",
          "sAppB",
          "sOrgB",
        ],
      }
    `);
  });
});

describe('A6, B1: the scope list per caller', () => {
  it('who lists which scope today (the default page; ids of this world only)', async () => {
    const mine = new Set(SCOPES.map((l) => w[l].id));
    const table: Record<string, string[]> = {};
    for (const [who, c] of Object.entries(CALLERS)) {
      const page = await Q.scopes({}, { filter: { name: 'shared' }, limit: 200 }, c());
      table[who] = names(page.items.map((x: { id: string }) => x.id).filter((id: string) => mine.has(id)));
    }
    expect(norm(table)).toMatchInlineSnapshot(`
      {
        "adminA": [
          "sAgentA",
          "sAgentOut",
          "sAgentPub",
          "sAppA",
          "sAppGone",
          "sOrgA",
        ],
        "anonymous": [],
        "contribA": [
          "sAgentA",
          "sAgentOut",
          "sAgentPub",
          "sAppA",
          "sAppGone",
          "sOrgA",
        ],
        "impPersonPinA": [],
        "impReaderA": [
          "sAgentA",
          "sAgentOut",
          "sAgentPub",
          "sAppA",
          "sOrgA",
        ],
        "impStrangerB": [
          "sAgentB",
          "sAppB",
          "sOrgB",
        ],
        "keyA": [
          "sAgentA",
          "sAgentPub",
          "sAppA",
          "sOrgA",
        ],
        "keyGone": [
          "sAppGone",
        ],
        "keyP": [
          "sAppP",
        ],
        "memberOnly": [
          "sAgentPub",
          "sAppA",
          "sAppGone",
        ],
        "personP": [
          "sAgentP",
          "sAgentPub",
          "sAppP",
        ],
        "platformAdmin": [
          "sAgentA",
          "sAgentB",
          "sAgentOut",
          "sAgentPub",
          "sAppA",
          "sAppB",
          "sAppGone",
          "sOrgA",
          "sOrgB",
        ],
        "readerA": [
          "sAgentA",
          "sAgentOut",
          "sAgentPub",
          "sAppA",
          "sOrgA",
        ],
        "stranger": [
          "sAgentB",
          "sAgentPub",
          "sAppB",
          "sOrgB",
        ],
      }
    `);
  });

  // #6373 (QGL B): was an ODDITY (listed, but scope(ref) answered null). The point read is widened, read-only.
  it('an uninstalled App\'s scope is listed to its participants AND read by scope(ref)', async () => {
    for (const who of ['contribA', 'memberOnly'] as const) {
      const page = await Q.scopes({}, { filter: { name: 'shared' }, limit: 200 }, CALLERS[who]!());
      expect(page.items.map((x: { id: string }) => x.id), who).toContain(w.sAppGone.id);
      expect((await Q.scope({}, { ref: w.sAppGone.id }, CALLERS[who]!()))?.id, who).toBe(w.sAppGone.id);
    }
  });

  // #6373 item 2: was an ODDITY (the list showed a soft-deleted App's scope). Both removed owners are now omitted.
  it('a platform administrator lists neither a soft-deleted App\'s or Agent\'s scope nor a foreign person\'s App or Agent scope', async () => {
    const ids = (await Q.scopes({}, { filter: { name: 'shared' }, limit: 200 }, CALLERS.platformAdmin!())).items.map((x: { id: string }) => x.id);
    expect(ids).not.toContain(w.sAppDel.id);
    expect(ids).not.toContain(w.sAgentDel.id);
    expect(ids).not.toContain(w.sAppP.id);
    expect(ids).not.toContain(w.sAgentP.id);
    expect(await Q.scope({}, { ref: w.sAppDel.id }, CALLERS.platformAdmin!())).toBeNull();
  });

  it('the organization view (orgRef) for its members, a platform administrator and an App key', async () => {
    const mine = new Set(SCOPES.map((l) => w[l].id));
    const out: Record<string, unknown> = {};
    for (const who of ['adminA', 'readerA', 'platformAdmin', 'stranger', 'keyA', 'impReaderA'] as const) {
      const page = await Q.scopes({}, { orgRef: w.orgA.id, filter: { name: 'shared' }, limit: 200 }, CALLERS[who]!());
      out[who] = { total: page.total, items: names(page.items.map((x: { id: string }) => x.id).filter((id: string) => mine.has(id))) };
    }
    expect(norm(out)).toMatchInlineSnapshot(`
      {
        "adminA": {
          "items": [
            "sAgentA",
            "sAgentOut",
            "sAgentPub",
            "sAppA",
            "sAppGone",
            "sOrgA",
          ],
          "total": 6,
        },
        "impReaderA": {
          "items": [
            "sAgentA",
            "sAgentOut",
            "sAgentPub",
            "sAppA",
            "sOrgA",
          ],
          "total": 5,
        },
        "keyA": {
          "items": [
            "sAgentA",
            "sAgentPub",
            "sAppA",
            "sOrgA",
          ],
          "total": 4,
        },
        "platformAdmin": {
          "items": [],
          "total": 0,
        },
        "readerA": {
          "items": [
            "sAgentA",
            "sAgentOut",
            "sAgentPub",
            "sAppA",
            "sOrgA",
          ],
          "total": 5,
        },
        "stranger": {
          "items": [],
          "total": 0,
        },
      }
    `);
  });
});

describe('B2, B3: the list filters', () => {
  it('ownerType and ownerRef: each kind, an unknown ref, an ambiguous pair, and the order of the checks', async () => {
    const f = async (who: string, filter: Record<string, unknown>) => {
      const a = await answer(Q.scopes({}, { filter: { name: 'shared', ...filter }, limit: 200 }, CALLERS[who]!()));
      return a.ok ? names((a.value as { items: { id: string }[] }).items.map((x) => x.id)) : a;
    };
    expect(norm({
      appA: await f('adminA', { ownerType: 'APP', ownerRef: w.appA.urn }),
      appAById: await f('adminA', { ownerType: 'APP', ownerRef: w.appA.id }),
      appGoneById: await f('contribA', { ownerType: 'APP', ownerRef: w.appGone.id }),
      appB: await f('adminA', { ownerType: 'APP', ownerRef: w.appB.urn }),
      appUnknown: await f('adminA', { ownerType: 'APP', ownerRef: `${w.orgA.urn}:nope` }),
      appMalformed: await f('adminA', { ownerType: 'APP', ownerRef: 'not a ref' }),
      agentPubStranger: await f('stranger', { ownerType: 'AGENT', ownerRef: w.agentPub.urn }),
      agentA: await f('adminA', { ownerType: 'AGENT', ownerRef: w.agentA.urn }),
      agentUnknown: await f('adminA', { ownerType: 'AGENT', ownerRef: `${w.orgA.urn}:nope` }),
      orgA: await f('adminA', { ownerType: 'ORGANIZATION', ownerRef: w.orgA.urn }),
      typeAlone: await f('adminA', { ownerType: 'APP' }),
      refAlone: await f('adminA', { ownerRef: w.appA.urn }),
    })).toMatchInlineSnapshot(`
      {
        "agentA": [
          "sAgentA",
        ],
        "agentPubStranger": [
          "sAgentPub",
        ],
        "agentUnknown": [],
        "appA": [
          "sAppA",
        ],
        "appAById": [
          "sAppA",
        ],
        "appB": [],
        "appGoneById": [
          "sAppGone",
        ],
        "appMalformed": [],
        "appUnknown": [],
        "orgA": [
          "sOrgA",
        ],
        "refAlone": {
          "extensions": {
            "code": "BAD_USER_INPUT",
          },
          "message": "filter.ownerType and filter.ownerRef go together.",
          "ok": false,
        },
        "typeAlone": {
          "extensions": {
            "code": "BAD_USER_INPUT",
          },
          "message": "filter.ownerType and filter.ownerRef go together.",
          "ok": false,
        },
      }
    `);
  });

  it('appRef (the context): its own, its installed Agents\' and its organization\'s scopes, to a caller who reads it', async () => {
    const f = async (who: string, ref: string) => {
      const a = await answer(Q.scopes({}, { filter: { name: 'shared', appRef: ref }, limit: 200 }, CALLERS[who]!()));
      return a.ok ? names((a.value as { items: { id: string }[] }).items.map((x) => x.id)) : a;
    };
    expect(norm({
      readerA: await f('readerA', w.appA.urn),
      memberOnly: await f('memberOnly', w.appA.urn),
      stranger: await f('stranger', w.appA.urn),
      platformAdmin: await f('platformAdmin', w.appA.urn),
      keyA: await f('keyA', w.appA.urn),
      keyAForeign: await f('keyA', w.appB.urn),
      gone: await f('memberOnly', w.appGone.id),
      deleted: await f('adminA', w.appDel.id),
      personP: await f('personP', w.appP.id),
      unknown: await f('readerA', `${w.orgA.urn}:nope`),
    })).toMatchInlineSnapshot(`
      {
        "deleted": [],
        "gone": [],
        "keyA": [
          "sAgentA",
          "sAgentPub",
          "sAppA",
          "sOrgA",
        ],
        "keyAForeign": [],
        "memberOnly": [
          "sAgentPub",
          "sAppA",
        ],
        "personP": [
          "sAppP",
        ],
        "platformAdmin": [
          "sAgentA",
          "sAgentPub",
          "sAppA",
          "sOrgA",
        ],
        "readerA": [
          "sAgentA",
          "sAgentPub",
          "sAppA",
          "sOrgA",
        ],
        "stranger": [],
        "unknown": [],
      }
    `);
  });
});

describe('A7, B4: a name resolved in a context', () => {
  it('scopeExplain(name, appRef) per caller; the ambiguity of two installed Agents', async () => {
    const f = async (who: string, name: string, ref?: string) => {
      const a = await answer(Q.scopeExplain({}, { name, ...(ref ? { appRef: ref } : {}) }, CALLERS[who]!()));
      if (!a.ok) return { ...a, message: a.message.replace(/: .*$/, ': <ids>'), extensions: { ...a.extensions, candidates: names((a.extensions.candidates as string[]) ?? []) } };
      const v = a.value as { scope: { id: string }; resolvedVia: string; shadowed: { id: string }[] } | null;
      return v && { scope: label.get(v.scope.id), via: v.resolvedVia, shadowed: v.shadowed.map((x) => label.get(x.id)) };
    };
    expect(norm({
      readerA: await f('readerA', 'shared', w.appA.urn),
      stranger: await f('stranger', 'shared', w.appA.urn),
      keyA: await f('keyA', 'shared'),
      keyGone: await f('keyGone', 'shared'),
      memberOnlyGone: await f('memberOnly', 'shared', w.appGone.id),
      nothing: await f('readerA', 'nope', w.appA.urn),
      ambiguous: await f('adminA', 'shared', w.appAmb.urn),
      ambiguousStranger: await f('stranger', 'shared', w.appAmb.urn),
    })).toMatchInlineSnapshot(`
      {
        "ambiguous": {
          "extensions": {
            "candidates": [
              "sAgentA",
              "sAgentPub",
            ],
            "code": "SCOPE_NAME_AMBIGUOUS",
          },
          "message": "That scope name is owned by 2 Agents installed in this App; address one by id: <ids>",
          "ok": false,
        },
        "ambiguousStranger": null,
        "keyA": {
          "scope": "sAppA",
          "shadowed": [
            "sAgentA",
            "sAgentPub",
            "sOrgA",
          ],
          "via": "APP",
        },
        "keyGone": null,
        "memberOnlyGone": null,
        "nothing": null,
        "readerA": {
          "scope": "sAppA",
          "shadowed": [
            "sAgentA",
            "sAgentPub",
            "sOrgA",
          ],
          "via": "APP",
        },
        "stranger": null,
      }
    `);
  });

  it('a search names a scope in an App context: the Agents\' ambiguity text, the not-found text', async () => {
    const r = async (who: string, scopeArg: string, appId: string) => {
      const a = await answer(resolveSearchScope(CALLERS[who]!(), { scopeArg, appId, ambient: false }));
      if (a.ok) { const v = a.value as { kind: string; label: string; ownerUrn: string | null }; return { kind: v.kind, label: v.label, ownerUrn: v.ownerUrn }; }
      return { ...a, message: a.message.replace(/: [^:]*$/, ': <ids>') };
    };
    expect(norm({
      ambiguous: await r('adminA', 'shared', w.appAmb.id),
      appWins: await r('readerA', 'shared', w.appA.id),
      notReadable: await r('stranger', 'shared', w.appA.id),
      missing: await r('adminA', 'nope', w.appA.id),
    })).toMatchInlineSnapshot(`
      {
        "ambiguous": {
          "extensions": {
            "candidates": [
              "<sAgentA.id>",
              "<sAgentPub.id>",
            ],
            "code": "SCOPE_NAME_AMBIGUOUS",
          },
          "message": "That scope name is owned by 2 Agents installed in this App; pass the scope id to choose one: <ids>",
          "ok": false,
        },
        "appWins": {
          "kind": "scope",
          "label": "shared",
          "ownerUrn": "<appA.urn>",
        },
        "missing": {
          "extensions": {
            "code": "NOT_FOUND",
          },
          "message": "No readable scope matches.",
          "ok": false,
        },
        "notReadable": {
          "extensions": {
            "code": "NOT_FOUND",
          },
          "message": "No readable scope matches.",
          "ok": false,
        },
      }
    `);
  });
});

describe('A1: createScope with an App or an Agent owner', () => {
  const create = (who: string, owner: Record<string, string>, name = `c${generateId().toLowerCase().slice(-10)}`, memoryRefs = [w.memA.urn]) =>
    M.createScope({}, { input: { name, ...owner, memoryRefs } }, CALLERS[who]!());
  const outcome = async (p: Promise<unknown>) => {
    const a = await answer(p);
    return a.ok ? 'created' : { message: a.message, extensions: a.extensions };
  };

  it('appRef: who may, and the exact refusal of each other case', async () => {
    expect(norm({
      adminA: await outcome(create('adminA', { appRef: w.appA.urn })),
      platformAdminOrgApp: await outcome(create('platformAdmin', { appRef: w.appA.urn })),
      personPOwnApp: await outcome(create('personP', { appRef: w.appP.id })),
      platformAdminPersonApp: await outcome(create('platformAdmin', { appRef: w.appP.id })),
      contribA: await outcome(create('contribA', { appRef: w.appA.urn })),
      readerAMember: await outcome(create('readerA', { appRef: w.appA.urn })),
      stranger: await outcome(create('stranger', { appRef: w.appA.urn })),
      uninstalledById: await outcome(create('adminA', { appRef: w.appGone.id })),
      uninstalledByUrn: await outcome(create('adminA', { appRef: w.appGone.urn })),
      deletedById: await outcome(create('adminA', { appRef: w.appDel.id })),
    })).toMatchInlineSnapshot(`
      {
        "adminA": "created",
        "contribA": {
          "extensions": {
            "code": "FORBIDDEN",
          },
          "message": "Forbidden",
        },
        "deletedById": {
          "extensions": {
            "code": "APP_NOT_FOUND",
          },
          "message": "APP_NOT_FOUND: nothing found for the given ref.",
        },
        "personPOwnApp": {
          "extensions": {
            "code": "BAD_USER_INPUT",
          },
          "message": "No match for memoryRef.",
        },
        "platformAdminOrgApp": "created",
        "platformAdminPersonApp": {
          "extensions": {
            "code": "APP_NOT_FOUND",
          },
          "message": "APP_NOT_FOUND: nothing found for the given ref.",
        },
        "readerAMember": {
          "extensions": {
            "code": "FORBIDDEN",
          },
          "message": "Forbidden",
        },
        "stranger": {
          "extensions": {
            "code": "APP_NOT_FOUND",
          },
          "message": "APP_NOT_FOUND: nothing found for the given ref.",
        },
        "uninstalledById": {
          "extensions": {
            "code": "FORBIDDEN",
          },
          "message": "Forbidden",
        },
        "uninstalledByUrn": {
          "extensions": {
            "code": "APP_NOT_FOUND",
          },
          "message": "APP_NOT_FOUND: nothing found for the given ref.",
        },
      }
    `);
  });

  // #6373 item 4 (QGM B): was an ODDITY (an existing App the caller may not read answered FORBIDDEN, an unknown one APP_NOT_FOUND).
  it('appRef: an unknown App and one the caller may not read answer alike (APP_NOT_FOUND); one the caller reads but may not manage is FORBIDDEN; a malformed ref is the parser\'s', async () => {
    expect(norm(await refusal(create('stranger', { appRef: `${w.orgA.urn}:nope` })))).toMatchInlineSnapshot(`
      {
        "extensions": {
          "code": "APP_NOT_FOUND",
        },
        "message": "APP_NOT_FOUND: nothing found for the given ref.",
      }
    `);
    expect(await refusal(create('stranger', { appRef: w.appA.urn }))).toEqual(await refusal(create('stranger', { appRef: `${w.orgA.urn}:nope` })));
    expect(await refusal(create('readerA', { appRef: w.appA.urn }))).toEqual({ message: 'Forbidden', extensions: { code: 'FORBIDDEN' } });
    expect(norm(await refusal(create('stranger', { appRef: 'not a ref' })))).toMatchInlineSnapshot(`
      {
        "extensions": {
          "code": "URN_NOT_QUALIFIED",
          "expectedType": "app",
        },
        "message": "The ref is not a fully qualified app URN. Expected a app URN with at least 2 hierarchy segments (org:app-slug, e.g., "hrn:app:acme.com:dev-app"). The v1 double-colon form is still accepted on input.",
      }
    `);
  });

  it('agentRef: who may, and the exact refusal of each other case', async () => {
    expect(norm({
      adminA: await outcome(create('adminA', { agentRef: w.agentA.urn })),
      personPOwnAgent: await outcome(create('personP', { agentRef: w.agentP.id })),
      contribA: await outcome(create('contribA', { agentRef: w.agentA.urn })),
      strangerPublic: await outcome(create('stranger', { agentRef: w.agentPub.urn })),
      strangerUnreadable: await outcome(create('stranger', { agentRef: w.agentA.urn })),
      adminAPersonAgent: await outcome(create('adminA', { agentRef: w.agentP.id })),
      deleted: await outcome(create('adminA', { agentRef: w.agentDel.urn })),
      unknown: await outcome(create('adminA', { agentRef: `${w.orgA.urn}:nope` })),
    })).toMatchInlineSnapshot(`
      {
        "adminA": "created",
        "adminAPersonAgent": {
          "extensions": {
            "code": "AGENT_NOT_FOUND",
          },
          "message": "AGENT_NOT_FOUND: nothing found for the given ref.",
        },
        "contribA": {
          "extensions": {
            "code": "FORBIDDEN",
          },
          "message": "Forbidden",
        },
        "deleted": {
          "extensions": {
            "code": "AGENT_NOT_FOUND",
          },
          "message": "AGENT_NOT_FOUND: nothing found for the given ref.",
        },
        "personPOwnAgent": {
          "extensions": {
            "code": "BAD_USER_INPUT",
          },
          "message": "No match for memoryRef.",
        },
        "strangerPublic": {
          "extensions": {
            "code": "FORBIDDEN",
          },
          "message": "Forbidden",
        },
        "strangerUnreadable": {
          "extensions": {
            "code": "AGENT_NOT_FOUND",
          },
          "message": "AGENT_NOT_FOUND: nothing found for the given ref.",
        },
        "unknown": {
          "extensions": {
            "code": "AGENT_NOT_FOUND",
          },
          "message": "AGENT_NOT_FOUND: nothing found for the given ref.",
        },
      }
    `);
  });

  it('ODDITY: a platform administrator creates a scope on a person\'s Agent (the management bypass), and then cannot read, change or delete it', async () => {
    const created = await create('platformAdmin', { agentRef: w.agentP.id });
    expect(created.agentId).toBe(w.agentP.id);
    expect(await Q.scope({}, { ref: created.id }, CALLERS.platformAdmin!())).toBeNull();
    expect(await refusal(M.updateScope({}, { ref: created.id, input: { description: 'x' } }, CALLERS.platformAdmin!()))).toEqual({ message: 'No match for scopeRef.', extensions: { code: 'NOT_FOUND' } });
    expect(await refusal(M.deleteScope({}, { ref: created.id }, CALLERS.platformAdmin!()))).toEqual({ message: 'No match for scopeRef.', extensions: { code: 'NOT_FOUND' } });
  });

  it('the order of the checks: the writer, then the name, then one owner, then the owner, then the memories', async () => {
    const unknownApp = `${w.orgA.urn}:nope`;
    expect(norm({
      impersonated: await refusal(M.createScope({}, { input: { name: 'bad name', appRef: unknownApp, memoryRefs: [] } }, CALLERS.impReaderA!())),
      noUser: await refusal(M.createScope({}, { input: { name: 'bad name', appRef: unknownApp, memoryRefs: [] } }, CALLERS.keyA!())),
      nameFirst: await refusal(create('adminA', { appRef: unknownApp }, 'Bad Name')),
      oneOwner: await refusal(create('adminA', { appRef: unknownApp, agentRef: w.agentA.urn })),
      ownerBeforeMemories: await refusal(create('stranger', { appRef: w.appA.urn }, undefined, [`${w.orgA.urn}:nope`])),
      agentOwnerBeforeMemories: await refusal(create('contribA', { agentRef: w.agentA.urn }, undefined, [])),
      memoriesAfterOwner: await refusal(create('adminA', { appRef: w.appA.urn }, undefined, [])),
    })).toMatchInlineSnapshot(`
      {
        "agentOwnerBeforeMemories": {
          "extensions": {
            "code": "FORBIDDEN",
          },
          "message": "Forbidden",
        },
        "impersonated": {
          "extensions": {
            "code": "FORBIDDEN",
          },
          "message": "Forbidden",
        },
        "memoriesAfterOwner": {
          "extensions": {
            "code": "BAD_USER_INPUT",
          },
          "message": "A scope needs at least one memory.",
        },
        "nameFirst": {
          "extensions": {
            "code": "BAD_USER_INPUT",
          },
          "message": "Scope name must be 1–64 characters of lower-case a-z, 0-9, "_" or "-", starting with a letter or digit.",
        },
        "noUser": {
          "extensions": {
            "code": "UNAUTHENTICATED",
          },
          "message": "Unauthenticated",
        },
        "oneOwner": {
          "extensions": {
            "code": "BAD_USER_INPUT",
          },
          "message": "A scope has exactly one owner: pass exactly one of organizationRef, agentRef, appRef.",
        },
        "ownerBeforeMemories": {
          "extensions": {
            "code": "APP_NOT_FOUND",
          },
          "message": "APP_NOT_FOUND: nothing found for the given ref.",
        },
      }
    `);
  });
});

describe('A2: updateScope and deleteScope of an App\'s or an Agent\'s scope', () => {
  const mkScope = async (owner: { appId?: string; agentId?: string }) => {
    const row = await db.scope.create({ data: { name: `u${generateId().toLowerCase().slice(-10)}`, ...owner, createdBy: w.adminA } });
    await db.scopeMemory.create({ data: { scopeId: row.id, memoryId: w.memA.id, position: 0 } });
    return row;
  };
  const tryUpdate = async (who: string, id: string) => {
    const a = await answer(M.updateScope({}, { ref: id, input: { description: `by ${who}` } }, CALLERS[who]!()));
    return a.ok ? 'updated' : { message: a.message, extensions: a.extensions };
  };
  const tryDelete = async (who: string, id: string) => {
    const a = await answer(M.deleteScope({}, { ref: id }, CALLERS[who]!()));
    return a.ok ? 'deleted' : { message: a.message, extensions: a.extensions };
  };

  it('per caller, on an App scope and an Agent scope', async () => {
    const app = await mkScope({ appId: w.appA.id });
    const agent = await mkScope({ agentId: w.agentA.id });
    const pub = await mkScope({ agentId: w.agentPub.id });
    const person = await mkScope({ appId: w.appP.id });
    const personAgent = await mkScope({ agentId: w.agentP.id });
    const out: Record<string, unknown> = {};
    for (const who of ['contribA', 'readerA', 'memberOnly', 'stranger', 'platformAdmin', 'personP', 'adminA']) {
      out[who] = {
        app: await tryUpdate(who, app.id),
        agent: await tryUpdate(who, agent.id),
        publicAgent: await tryUpdate(who, pub.id),
        personApp: await tryUpdate(who, person.id),
        personAgent: await tryUpdate(who, personAgent.id),
      };
    }
    expect(norm(out)).toMatchInlineSnapshot(`
      {
        "adminA": {
          "agent": "updated",
          "app": "updated",
          "personAgent": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "personApp": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "publicAgent": "updated",
        },
        "contribA": {
          "agent": {
            "extensions": {
              "code": "FORBIDDEN",
            },
            "message": "Forbidden",
          },
          "app": {
            "extensions": {
              "code": "FORBIDDEN",
            },
            "message": "Forbidden",
          },
          "personAgent": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "personApp": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "publicAgent": {
            "extensions": {
              "code": "FORBIDDEN",
            },
            "message": "Forbidden",
          },
        },
        "memberOnly": {
          "agent": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "app": {
            "extensions": {
              "code": "FORBIDDEN",
            },
            "message": "Forbidden",
          },
          "personAgent": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "personApp": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "publicAgent": {
            "extensions": {
              "code": "FORBIDDEN",
            },
            "message": "Forbidden",
          },
        },
        "personP": {
          "agent": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "app": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "personAgent": "updated",
          "personApp": "updated",
          "publicAgent": {
            "extensions": {
              "code": "FORBIDDEN",
            },
            "message": "Forbidden",
          },
        },
        "platformAdmin": {
          "agent": "updated",
          "app": "updated",
          "personAgent": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "personApp": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "publicAgent": "updated",
        },
        "readerA": {
          "agent": {
            "extensions": {
              "code": "FORBIDDEN",
            },
            "message": "Forbidden",
          },
          "app": {
            "extensions": {
              "code": "FORBIDDEN",
            },
            "message": "Forbidden",
          },
          "personAgent": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "personApp": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "publicAgent": {
            "extensions": {
              "code": "FORBIDDEN",
            },
            "message": "Forbidden",
          },
        },
        "stranger": {
          "agent": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "app": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "personAgent": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "personApp": {
            "extensions": {
              "code": "NOT_FOUND",
            },
            "message": "No match for scopeRef.",
          },
          "publicAgent": {
            "extensions": {
              "code": "FORBIDDEN",
            },
            "message": "Forbidden",
          },
        },
      }
    `);
  });

  it('a soft-deleted or uninstalled App, and a soft-deleted Agent: the scope is not found for its former admin', async () => {
    const extraApp = await db.app.create({ data: { id: generateId(), organizationId: w.orgA.id, name: 'ok extra', urn: `${w.orgA.urn}:okextra-${generateId().toLowerCase().slice(-6)}` } });
    const extraAgent = await db.agent.create({ data: { id: generateId(), organizationId: w.orgA.id, name: 'ok extra agent', urn: `${w.orgA.urn}:okextraag-${generateId().toLowerCase().slice(-6)}`, visibility: 'ORGANIZATION' } });
    const a = await mkScope({ appId: extraApp.id });
    const b = await mkScope({ agentId: extraAgent.id });
    expect(await tryUpdate('adminA', a.id)).toBe('updated');
    await db.app.update({ where: { id: extraApp.id }, data: { uninstalledAt: new Date() } });
    // #6373 (QGL B): an uninstalled App's scope is still READ by its admin (a participant), so the write is refused, not hidden.
    expect(await tryUpdate('adminA', a.id)).toEqual({ message: 'Forbidden', extensions: { code: 'FORBIDDEN' } });
    await db.app.update({ where: { id: extraApp.id }, data: { uninstalledAt: null, deletedAt: new Date() } });
    expect(await tryDelete('adminA', a.id)).toEqual({ message: 'No match for scopeRef.', extensions: { code: 'NOT_FOUND' } });
    expect(await tryDelete('adminA', b.id)).toBe('deleted');
    const c = await mkScope({ agentId: extraAgent.id });
    await db.agent.update({ where: { id: extraAgent.id }, data: { deletedAt: new Date() } });
    expect(await tryDelete('adminA', c.id)).toEqual({ message: 'No match for scopeRef.', extensions: { code: 'NOT_FOUND' } });
  });
});

describe('A9, A10, A13, A14, B5: the owner\'s word, id and URN', () => {
  it('Scope.ownerType, ownerId and ownerUrn for each owner shape (a removed owner keeps its URN here)', async () => {
    const out: Record<string, unknown> = {};
    for (const lbl of ['sOrgA', 'sAppA', 'sAppDel', 'sAppGone', 'sAppP', 'sAgentA', 'sAgentDel', 'sAgentP']) {
      const row = w[lbl];
      out[lbl] = [S.ownerType(row), S.ownerId(row) === (row.organizationId ?? row.appId ?? row.agentId), await S.ownerUrn(row, {}, CALLERS.adminA!())];
    }
    expect(out).toEqual({
      sOrgA: ['ORGANIZATION', true, w.orgA.urn],
      sAppA: ['APP', true, w.appA.urn],
      sAppDel: ['APP', true, w.appDel.urn],
      sAppGone: ['APP', true, w.appGone.urn],
      sAppP: ['APP', true, w.appP.urn],
      sAgentA: ['AGENT', true, w.agentA.urn],
      sAgentDel: ['AGENT', true, w.agentDel.urn],
      sAgentP: ['AGENT', true, w.agentP.urn],
    });
  });

  it('a named scope\'s envelope carries its owner\'s URN; the `app` view of a removed App is labelled by its id', async () => {
    const view = async (c: Context, scopeArg: string, appId?: string) => {
      const r = (await resolveSearchScope(c, { scopeArg, appId: appId ?? null, ambient: false }))!;
      return { kind: r.kind, label: r.label, ownerUrn: r.ownerUrn, memoryIds: r.memoryIds };
    };
    expect(await view(CALLERS.adminA!(), w.sAppA.id)).toEqual({ kind: 'scope', label: 'shared', ownerUrn: w.appA.urn, memoryIds: [w.memA.id] });
    expect(await view(CALLERS.adminA!(), w.sAgentA.id)).toEqual({ kind: 'scope', label: 'shared', ownerUrn: w.agentA.urn, memoryIds: [w.memA.id] });
    expect(await view(CALLERS.adminA!(), 'app', w.appDel.id)).toEqual({ kind: 'app', label: w.appDel.id, ownerUrn: null, memoryIds: [] });
    expect(await view(CALLERS.adminA!(), 'app', w.appGone.id)).toEqual({ kind: 'app', label: w.appGone.urn, ownerUrn: w.appGone.urn, memoryIds: [] });
    expect(await view(CALLERS.adminA!(), 'app', w.appA.id)).toMatchObject({ kind: 'app', label: w.appA.urn, ownerUrn: w.appA.urn });
  });

  it('a run\'s snapshot names its owner by word; a snapshot without a word reads as an App\'s', async () => {
    const urnOf = async (ownerType: string | undefined, ownerId: string) =>
      (await resolveRunScope(CALLERS.adminA!(), { appId: w.appA.id, scopeSnapshot: { scopeId: 'x', name: 'n', ...(ownerType ? { ownerType } : {}), ownerId, memoryIds: [] } })).ownerUrn;
    expect(await urnOf('APP', w.appA.id)).toBe(w.appA.urn);
    expect(await urnOf('APP', w.appDel.id)).toBe(w.appDel.urn);
    expect(await urnOf('AGENT', w.agentA.id)).toBe(w.agentA.urn);
    expect(await urnOf('AGENT', w.agentDel.id)).toBe(w.agentDel.urn);
    expect(await urnOf('ORGANIZATION', w.orgA.id)).toBe(w.orgA.urn);
    expect(await urnOf(undefined, w.appA.id)).toBe(w.appA.urn);
    expect(await urnOf('APP', generateId())).toBeNull();
    expect(await snapshotScopeForTrigger(db, w.sAgentA.id)).toEqual({ scopeId: w.sAgentA.id, name: 'shared', ownerType: 'AGENT', ownerId: w.agentA.id, memoryIds: [w.memA.id] });
    expect(await snapshotScopeForTrigger(db, w.sAppA.id)).toMatchObject({ ownerType: 'APP', ownerId: w.appA.id });
  });
});

describe('A11: resolveNamedScopeForQuery', () => {
  const run = async (c: Context, scopeArg: string, appRef: string | null) => {
    const a = await answer(resolveNamedScopeForQuery(c, scopeArg, appRef, null));
    if (!a.ok) return a;
    const r = a.value as { kind: string; label: string; memoryIds: string[] | null };
    return { kind: r.kind, label: r.label };
  };
  it('a readable App is the context; a foreign, unknown, uninstalled or malformed App is no context', async () => {
    expect(norm({
      readable: await run(CALLERS.readerA!(), 'app', w.appA.urn),
      foreign: await run(CALLERS.readerA!(), 'app', w.appB.urn),
      unknown: await run(CALLERS.readerA!(), 'app', `${w.orgA.urn}:nope`),
      malformed: await run(CALLERS.readerA!(), 'app', 'not a ref'),
      uninstalled: await run(CALLERS.memberOnly!(), 'app', w.appGone.id),
      keyOwnApp: await run(CALLERS.keyA!(), 'app', null),
      keyGlobal: await run(CALLERS.keyA!(), 'global', null),
      personKeyGlobal: await run(CALLERS.keyP!(), 'global', null),
      missingKeyGlobal: await run(key(generateId()), 'global', null),
      deletedKeyGlobal: await run(key(w.appDel.id), 'global', null),
    })).toMatchInlineSnapshot(`
      {
        "deletedKeyGlobal": {
          "kind": "global",
          "label": "<orgA.urn>",
        },
        "foreign": {
          "extensions": {
            "code": "BAD_USER_INPUT",
            "missing": "appContext",
          },
          "message": "scope "app" needs an App context.",
          "ok": false,
        },
        "keyGlobal": {
          "kind": "global",
          "label": "<orgA.urn>",
        },
        "keyOwnApp": {
          "kind": "app",
          "label": "<appA.urn>",
        },
        "malformed": {
          "extensions": {
            "code": "BAD_USER_INPUT",
            "missing": "appContext",
          },
          "message": "scope "app" needs an App context.",
          "ok": false,
        },
        "missingKeyGlobal": {
          "kind": "user-owned",
          "label": "user-owned memories",
        },
        "personKeyGlobal": {
          "kind": "user-owned",
          "label": "user-owned memories",
        },
        "readable": {
          "kind": "app",
          "label": "<appA.urn>",
        },
        "uninstalled": {
          "extensions": {
            "code": "BAD_USER_INPUT",
            "missing": "appContext",
          },
          "message": "scope "app" needs an App context.",
          "ok": false,
        },
        "unknown": {
          "extensions": {
            "code": "BAD_USER_INPUT",
            "missing": "appContext",
          },
          "message": "scope "app" needs an App context.",
          "ok": false,
        },
      }
    `);
  });

  // #6373 item 3: was an ODDITY (a database fault read as "no App context"). A fault now propagates.
  it('a database fault while resolving the App ref propagates', async () => {
    const pass = (t: any, k: PropertyKey) => { const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; };
    const appModel = new Proxy((db as any).app, { get: (t, k) => (k === 'findFirst' ? () => Promise.reject(new Error('fault 6153')) : pass(t, k)) });
    const faulty = new Proxy(db, { get: (t, k) => (k === 'app' ? appModel : pass(t, k)) }) as any;
    expect(await run({ ...CALLERS.readerA!(), db: faulty }, 'app', w.appA.urn)).toMatchObject({ ok: false, message: 'Internal server error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } });
  });
});

describe('A12: resolveScopeForTrigger', () => {
  it('a scope owned in the context is accepted; anything else is the one refusal', async () => {
    const r = async (lbl: string, appId = w.appA.id, who = 'adminA') => {
      const a = await answer(resolveScopeForTrigger(CALLERS[who]!(), appId, w[lbl]?.id ?? lbl));
      return a.ok ? label.get(a.value as string) : a;
    };
    expect(norm({
      own: await r('sAppA'),
      brought: await r('sAgentA'),
      broughtPublic: await r('sAgentPub'),
      org: await r('sOrgA'),
      notInstalledAgent: await r('sAgentOut'),
      foreignApp: await r('sAppB'),
      byName: await r('shared'),
      keyOwn: await r('sAppA', w.appA.id, 'keyA'),
      gone: await r('sAppGone', w.appGone.id, 'memberOnly'),
      stranger: await r('sAgentPub', w.appA.id, 'stranger'),
    })).toMatchInlineSnapshot(`
      {
        "brought": "sAgentA",
        "broughtPublic": "sAgentPub",
        "byName": "sAppA",
        "foreignApp": {
          "extensions": {
            "code": "BAD_USER_INPUT",
          },
          "message": "No readable scope matches in this App's context.",
          "ok": false,
        },
        "gone": {
          "extensions": {
            "code": "BAD_USER_INPUT",
          },
          "message": "No readable scope matches in this App's context.",
          "ok": false,
        },
        "keyOwn": "sAppA",
        "notInstalledAgent": {
          "extensions": {
            "code": "BAD_USER_INPUT",
          },
          "message": "No readable scope matches in this App's context.",
          "ok": false,
        },
        "org": "sOrgA",
        "own": "sAppA",
        "stranger": {
          "extensions": {
            "code": "BAD_USER_INPUT",
          },
          "message": "No readable scope matches in this App's context.",
          "ok": false,
        },
      }
    `);
  });

  it('reads the context with the transaction\'s client: an uninstall inside the same transaction refuses', async () => {
    const app = await db.app.create({ data: { id: generateId(), organizationId: w.orgA.id, name: 'ok trig', urn: `${w.orgA.urn}:oktrig-${generateId().toLowerCase().slice(-6)}` } });
    const sc = await db.scope.create({ data: { name: 'trig', appId: app.id, createdBy: w.adminA } });
    await inRolledBackTx(async (tx) => {
      const txCtx = { ...CALLERS.adminA!(), db: tx } as Context;
      expect(await resolveScopeForTrigger(txCtx, app.id, sc.id)).toBe(sc.id);
      await tx.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
      expect(await refusal(resolveScopeForTrigger(txCtx, app.id, sc.id))).toEqual({
        message: "No readable scope matches in this App's context.", extensions: { code: 'BAD_USER_INPUT' },
      });
    });
    expect(await resolveScopeForTrigger(CALLERS.adminA!(), app.id, sc.id)).toBe(sc.id);
  });

  it('an Agent uninstalled inside the same transaction is no longer brought in', async () => {
    const app = await db.app.create({ data: { id: generateId(), organizationId: w.orgA.id, name: 'ok trig2', urn: `${w.orgA.urn}:oktrig2-${generateId().toLowerCase().slice(-6)}` } });
    await db.appAgent.create({ data: { appId: app.id, agentId: w.agentOut.id } });
    await inRolledBackTx(async (tx) => {
      const txCtx = { ...CALLERS.adminA!(), db: tx } as Context;
      expect(await resolveScopeForTrigger(txCtx, app.id, w.sAgentOut.id)).toBe(w.sAgentOut.id);
      await tx.appAgent.deleteMany({ where: { appId: app.id } });
      expect((await answer(resolveScopeForTrigger(txCtx, app.id, w.sAgentOut.id))).ok).toBe(false);
    });
  });
});

describe('C1-C6: a template owned by an App', () => {
  const create = (who: string, ownerType: string, ownerRef: string | null, input: Record<string, unknown> = {}) =>
    M.createMemoryConfigTemplate({}, { ownerType, ownerRef, input: { name: `t${generateId().toLowerCase().slice(-10)}`, ...input } }, CALLERS[who]!());
  const outcome = async (p: Promise<unknown>) => {
    const a = await answer(p);
    return a.ok ? 'created' : { message: a.message, extensions: a.extensions };
  };

  it('create: who may, and the exact refusal of each other case (the order: writer, ref present, resolve, live, manage)', async () => {
    expect(norm({
      adminA: await outcome(create('adminA', 'APP', w.appA.id)),
      adminAByUrn: await outcome(create('adminA', 'APP', w.appA.urn)),
      platformAdminOrgApp: await outcome(create('platformAdmin', 'APP', w.appA.id)),
      personPOwnApp: await outcome(create('personP', 'APP', w.appP.id)),
      platformAdminPersonApp: await outcome(create('platformAdmin', 'APP', w.appP.id)),
      contribA: await outcome(create('contribA', 'APP', w.appA.id)),
      readerAMember: await outcome(create('readerA', 'APP', w.appA.id)),
      stranger: await outcome(create('stranger', 'APP', w.appA.id)),
      uninstalled: await outcome(create('adminA', 'APP', w.appGone.id)),
      deleted: await outcome(create('adminA', 'APP', w.appDel.id)),
      noRef: await outcome(create('adminA', 'APP', null)),
      noRefStranger: await outcome(create('stranger', 'APP', '  ')),
      impersonated: await outcome(create('impReaderA', 'APP', w.appA.id)),
      keyNoUser: await outcome(create('keyA', 'APP', w.appA.id)),
      unknownType: await outcome(create('adminA', 'NOPE', w.appA.id)),
    })).toMatchInlineSnapshot(`
      {
        "adminA": "created",
        "adminAByUrn": "created",
        "contribA": {
          "extensions": {
            "code": "FORBIDDEN",
          },
          "message": "Forbidden",
        },
        "deleted": {
          "extensions": {
            "code": "APP_NOT_FOUND",
          },
          "message": "APP_NOT_FOUND: nothing found for the given ref.",
        },
        "impersonated": {
          "extensions": {
            "code": "FORBIDDEN",
          },
          "message": "Forbidden",
        },
        "keyNoUser": {
          "extensions": {
            "code": "UNAUTHENTICATED",
          },
          "message": "Unauthenticated",
        },
        "noRef": {
          "extensions": {
            "code": "BAD_USER_INPUT",
            "field": "ownerRef",
          },
          "message": "An App-owned template needs ownerRef.",
        },
        "noRefStranger": {
          "extensions": {
            "code": "BAD_USER_INPUT",
            "field": "ownerRef",
          },
          "message": "An App-owned template needs ownerRef.",
        },
        "personPOwnApp": "created",
        "platformAdminOrgApp": "created",
        "platformAdminPersonApp": {
          "extensions": {
            "code": "FORBIDDEN",
          },
          "message": "Forbidden",
        },
        "readerAMember": {
          "extensions": {
            "code": "FORBIDDEN",
          },
          "message": "Forbidden",
        },
        "stranger": {
          "extensions": {
            "code": "FORBIDDEN",
          },
          "message": "Forbidden",
        },
        "uninstalled": {
          "extensions": {
            "code": "FORBIDDEN",
          },
          "message": "Forbidden",
        },
        "unknownType": {
          "extensions": {
            "code": "BAD_USER_INPUT",
            "field": "ownerType",
          },
          "message": "Unknown ownerType "NOPE".",
        },
      }
    `);
  });

  it('ODDITY: create tells an unknown App (APP_NOT_FOUND) from one the caller may not manage (FORBIDDEN)', async () => {
    expect(norm(await refusal(create('stranger', 'APP', `${w.orgA.urn}:nope`)))).toMatchInlineSnapshot(`
      {
        "extensions": {
          "code": "APP_NOT_FOUND",
        },
        "message": "APP_NOT_FOUND: nothing found for the given ref.",
      }
    `);
    expect(await refusal(create('stranger', 'APP', w.appA.id))).toEqual({ message: 'Forbidden', extensions: { code: 'FORBIDDEN' } });
  });

  it('an App whose organization is soft-deleted manages nothing: create refuses, reads conceal', async () => {
    const org = await db.organization.create({ data: { id: generateId(), name: 'ok gone org', urn: `okgone-${generateId().toLowerCase().slice(-8)}.example` } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: w.adminA, role: 'ADMIN' } });
    const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'ok gone org app', urn: `${org.urn}:a` } });
    const t = await create('adminA', 'APP', app.id);
    await db.organization.update({ where: { id: org.id }, data: { deletedAt: new Date() } });
    expect(await outcome(create('adminA', 'APP', app.id))).toEqual({ message: 'Forbidden', extensions: { code: 'FORBIDDEN' } });
    expect(await Q.memoryConfigTemplate({}, { ref: t.template.id }, CALLERS.adminA!())).toBeNull();
    expect(await Q.memoryConfigTemplate({}, { ref: t.template.id }, CALLERS.platformAdmin!())).toBeNull();
  });

  it('read, update, delete of each App template per caller (a template one may not manage is the missing one)', async () => {
    const out: Record<string, unknown> = {};
    for (const who of ['adminA', 'contribA', 'readerA', 'stranger', 'personP', 'platformAdmin', 'impReaderA']) {
      const row: Record<string, unknown> = {};
      for (const lbl of ['tAppA', 'tAppB', 'tAppP', 'tAppGone', 'tAppDel']) {
        row[lbl] = (await Q.memoryConfigTemplate({}, { ref: w[lbl].id }, CALLERS[who]!())) !== null;
      }
      out[who] = row;
    }
    expect(norm(out)).toMatchInlineSnapshot(`
      {
        "adminA": {
          "tAppA": true,
          "tAppB": false,
          "tAppDel": false,
          "tAppGone": false,
          "tAppP": false,
        },
        "contribA": {
          "tAppA": false,
          "tAppB": false,
          "tAppDel": false,
          "tAppGone": false,
          "tAppP": false,
        },
        "impReaderA": {
          "tAppA": false,
          "tAppB": false,
          "tAppDel": false,
          "tAppGone": false,
          "tAppP": false,
        },
        "personP": {
          "tAppA": false,
          "tAppB": false,
          "tAppDel": false,
          "tAppGone": false,
          "tAppP": true,
        },
        "platformAdmin": {
          "tAppA": true,
          "tAppB": true,
          "tAppDel": false,
          "tAppGone": false,
          "tAppP": false,
        },
        "readerA": {
          "tAppA": false,
          "tAppB": false,
          "tAppDel": false,
          "tAppGone": false,
          "tAppP": false,
        },
        "stranger": {
          "tAppA": false,
          "tAppB": false,
          "tAppDel": false,
          "tAppGone": false,
          "tAppP": false,
        },
      }
    `);
    expect(norm(await refusal(M.updateMemoryConfigTemplate({}, { ref: w.tAppB.id, input: { required: true } }, CALLERS.adminA!())))).toMatchInlineSnapshot(`
      {
        "extensions": {
          "code": "MEMORY_CONFIG_TEMPLATE_NOT_FOUND",
        },
        "message": "MEMORY_CONFIG_TEMPLATE_NOT_FOUND: nothing found for the given ref.",
      }
    `);
    expect(norm(await refusal(M.deleteMemoryConfigTemplate({}, { ref: w.tAppP.id }, CALLERS.platformAdmin!())))).toMatchInlineSnapshot(`
      {
        "extensions": {
          "code": "MEMORY_CONFIG_TEMPLATE_NOT_FOUND",
        },
        "message": "MEMORY_CONFIG_TEMPLATE_NOT_FOUND: nothing found for the given ref.",
      }
    `);
  });

  it('the list per caller (templates of this world only), and the APP filter', async () => {
    const mine = new Set(['tAppA', 'tAppB', 'tAppP', 'tAppGone', 'tAppDel'].map((l) => w[l].id));
    const list = async (who: string, filter?: Record<string, unknown>) => {
      const a = await answer(Q.memoryConfigTemplates({}, { filter, limit: 200 }, CALLERS[who]!()));
      return a.ok ? names((a.value as { items: { id: string }[] }).items.map((x) => x.id).filter((id) => mine.has(id))) : a;
    };
    const out: Record<string, unknown> = {};
    for (const who of ['adminA', 'contribA', 'readerA', 'stranger', 'personP', 'platformAdmin', 'impReaderA', 'impPersonPinA', 'keyA']) out[who] = await list(who);
    out.filterAppNoRef = await list('platformAdmin', { ownerType: 'APP' });
    out.filterAppA = await list('platformAdmin', { ownerType: 'APP', ownerRef: w.appA.urn });
    out.filterAppUnknown = await list('platformAdmin', { ownerType: 'APP', ownerRef: `${w.orgA.urn}:nope` });
    out.filterAppMalformed = await list('platformAdmin', { ownerType: 'APP', ownerRef: 'not a ref' });
    out.filterUnknownType = await list('platformAdmin', { ownerType: 'NOPE' });
    expect(norm(out)).toMatchInlineSnapshot(`
      {
        "adminA": [
          "tAppA",
        ],
        "contribA": [],
        "filterAppA": [
          "tAppA",
        ],
        "filterAppMalformed": [],
        "filterAppNoRef": [
          "tAppA",
          "tAppB",
        ],
        "filterAppUnknown": [],
        "filterUnknownType": {
          "extensions": {
            "code": "BAD_USER_INPUT",
            "field": "ownerType",
          },
          "message": "Unknown ownerType "NOPE".",
          "ok": false,
        },
        "impPersonPinA": [],
        "impReaderA": [],
        "keyA": [],
        "personP": [
          "tAppP",
        ],
        "platformAdmin": [
          "tAppA",
          "tAppB",
        ],
        "readerA": [],
        "stranger": [],
      }
    `);
  });

  it('ownerType and ownerId of an App template', () => {
    expect([T.ownerType(w.tAppA), T.ownerId(w.tAppA)]).toEqual(['APP', w.appA.id]);
  });

  it('the in-transaction recheck reads with the transaction\'s client: a demotion inside the same transaction refuses', async () => {
    const owner = { hadronServerId: null, organizationId: null, ownerUserId: null, appId: w.appA.id };
    await inRolledBackTx(async (tx) => {
      await reassertManageOwner(CALLERS.adminA!(), tx, owner, () => forbiddenError());
      await tx.orgMember.updateMany({ where: { organizationId: w.orgA.id, userId: w.adminA }, data: { role: 'CONTRIBUTOR' } });
      await expect(reassertManageOwner(CALLERS.adminA!(), tx, owner, () => new Error('refused 6153'))).rejects.toThrow('refused 6153');
    });
    await inRolledBackTx(async (tx) => {
      await tx.app.update({ where: { id: w.appA.id }, data: { uninstalledAt: new Date() } });
      await expect(reassertManageOwner(CALLERS.adminA!(), tx, owner, () => new Error('refused 6153'))).rejects.toThrow('refused 6153');
    });
    await reassertManageOwner(CALLERS.adminA!(), db as never, owner, () => forbiddenError());
  });

  it('an App uninstalled while a create waits on its share lock refuses the create', async () => {
    const app = await db.app.create({ data: { id: generateId(), organizationId: w.orgA.id, name: 'ok lock', urn: `${w.orgA.urn}:oklock-${generateId().toLowerCase().slice(-6)}` } });
    let creating: Promise<unknown> | undefined;
    await db.$transaction(async (tx) => {
      await tx.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
      creating = answer(create('adminA', 'APP', app.id));
      await pause(500);
    });
    expect(await creating).toEqual({ ok: false, message: 'Forbidden', extensions: { code: 'FORBIDDEN' } });
    expect(await db.memoryConfigTemplate.count({ where: { appId: app.id } })).toBe(0);
  }, 15_000);

  it('the App row is share-locked before the rule references: a create waits on the App, not on a referenced task', async () => {
    const app = await db.app.create({ data: { id: generateId(), organizationId: w.orgA.id, name: 'ok order', urn: `${w.orgA.urn}:okorder-${generateId().toLowerCase().slice(-6)}` } });
    let appHolder = 0;
    let nodeHolder = 0;
    let releaseApp!: () => void;
    let releaseNode!: () => void;
    const appHeld = new Promise<void>((r) => { releaseApp = r; });
    const nodeHeld = new Promise<void>((r) => { releaseNode = r; });
    const pid = async (tx: Prisma.TransactionClient) => Number((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid);
    const holdingApp = db.$transaction(async (tx) => {
      appHolder = await pid(tx);
      await tx.$queryRaw`SELECT 1 FROM "apps" WHERE "id" = ${app.id} FOR UPDATE`;
      await appHeld;
    }, { timeout: 20_000 });
    const holdingNode = db.$transaction(async (tx) => {
      nodeHolder = await pid(tx);
      await tx.$queryRaw`SELECT 1 FROM "nodes" WHERE "id" = ${w.task.id} FOR UPDATE`;
      await nodeHeld;
    }, { timeout: 20_000 });
    await pause(300);
    const creating = answer(create('adminA', 'APP', app.id, { rules: [{ role: 'spec', authorTaskRef: w.taskUrn }] }));
    let blockers: number[][] = [];
    for (let i = 0; i < 40 && blockers.length === 0; i++) {
      await pause(100);
      const rows = await db.$queryRaw<{ b: number[] }[]>`
        SELECT pg_blocking_pids(pid) AS b FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid NOT IN (${appHolder}, ${nodeHolder})`;
      blockers = rows.map((r) => r.b.map(Number));
    }
    releaseApp();
    releaseNode();
    await Promise.all([holdingApp, holdingNode]);
    expect(blockers).toEqual([[appHolder]]);
    expect(await creating).toMatchObject({ ok: true });
  }, 30_000);

  it('the App row stays share-locked for the rest of the create: an uninstall waits on the create, not just on the check', async () => {
    // #6153 (a mutant survivor): the share lock is taken on the create's own transaction, so it is HELD until the create
    // commits. A lock taken on another connection is released at once, and an uninstall would get through while the
    // create still waits on a referenced task.
    const app = await db.app.create({ data: { id: generateId(), organizationId: w.orgA.id, name: 'ok held', urn: `${w.orgA.urn}:okheld-${generateId().toLowerCase().slice(-6)}` } });
    let nodeHolder = 0;
    let releaseNode!: () => void;
    const nodeHeld = new Promise<void>((r) => { releaseNode = r; });
    const holdingNode = db.$transaction(async (tx) => {
      nodeHolder = Number((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid);
      await tx.$queryRaw`SELECT 1 FROM "nodes" WHERE "id" = ${w.task.id} FOR UPDATE`;
      await nodeHeld;
    }, { timeout: 20_000 });
    await pause(300);
    const creating = answer(create('adminA', 'APP', app.id, { rules: [{ role: 'spec', authorTaskRef: w.taskUrn }] }));
    // Wait until the create waits on the task node (so it is past the App's lock).
    let waiting = false;
    for (let i = 0; i < 40 && !waiting; i++) {
      await pause(100);
      const rows = await db.$queryRaw<{ b: number[] }[]>`
        SELECT pg_blocking_pids(pid) AS b FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> ${nodeHolder}`;
      waiting = rows.some((r) => r.b.map(Number).includes(nodeHolder));
    }
    expect(waiting).toBe(true);
    const uninstall = await answer(db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '300ms'`;
      await tx.$executeRaw`UPDATE "apps" SET "uninstalled_at" = now() WHERE "id" = ${app.id}`;
    }));
    releaseNode();
    await holdingNode;
    expect(uninstall.ok).toBe(false);
    expect(await creating).toMatchObject({ ok: true });
    expect(await db.app.count({ where: { id: app.id, uninstalledAt: null } })).toBe(1);
  }, 30_000);
});
