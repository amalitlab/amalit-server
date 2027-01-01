/**
 * #6153: the scope and template doors with `core`'s slot `ownerKinds` EMPTY: a memory-only server, which has no App and
 * no Agent (`core/needs.ts`, "What can own a scope or a template", "What an empty slot, and a missing kind, answer").
 *
 * The world has rows of every owner column, written straight to the tables as a full server would have written them.
 * Every other slot keeps its filler: only the owner kinds are gone. For every caller the test asks every door twice, in a
 * full server and with the slot empty, and holds:
 *  - the memory-only answer is never wider than the full server's (a subset, for every list and every point read);
 *  - a row of an unregistered column is nobody's: not read, listed, updated, deleted, used in a search, restored into a
 *    session or accepted for a trigger, for any caller, a platform administrator included;
 *  - an organization's scope answers exactly as in a full server (its rows owe nothing to a kind);
 *  - a request naming an owner of no registered kind is refused with the stated text, before any read;
 *  - a context argument answers as a context that does not exist.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { forbiddenError } from '../../shared/lib/refusals.js';
import { formatGraphQLError } from '../../modules/core/api/graphql/formatError.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { ownerKindsByWord } from '../../modules/core/lib/ownerKinds.js';
import {
  canReadScope,
  resolveNamedScopeForQuery,
  resolveRunScope,
  resolveScopeForTrigger,
  resolveSearchScope,
} from '../../modules/core/lib/scopes.js';
import { reassertManageOwner } from '../../modules/core/api/graphql/schema/resolvers.memoryConfigTemplate.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;

/** Empty `core`'s slot `ownerKinds` and keep every other core slot's fillers. Returns the restore. */
function emptyOwnerKinds(): () => void {
  const saved: Array<[string, string, unknown]> = [];
  for (const [slot, providers] of Object.entries(coreNeeds.providers()) as Array<[string, string[]]>) {
    if (slot === 'ownerKinds' || providers.length === 0) continue;
    let fns: readonly unknown[];
    try { fns = coreNeeds.each(slot as never); } catch { fns = [coreNeeds.use(slot as never)]; }
    providers.forEach((p, i) => saved.push([slot, p, fns[i]]));
  }
  const restore = coreNeeds.clearForTests();
  for (const [slot, p, fn] of saved) coreNeeds.provide(slot as never, p, fn as never);
  return restore;
}
let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });
async function memoryOnly<T>(body: () => Promise<T>): Promise<T> {
  const back = emptyOwnerKinds();
  try { return await body(); } finally { back(); }
}

type Answer = { ok: true; value: unknown } | { ok: false; message: string; extensions: Record<string, unknown> };
async function answer(p: Promise<unknown>): Promise<Answer> {
  try { return { ok: true, value: await p }; } catch (e) {
    const err = e instanceof GraphQLError ? e : new GraphQLError((e as Error).message, { originalError: e as Error });
    const f = formatGraphQLError(err.toJSON() as never, err) as { message: string; extensions?: Record<string, unknown> };
    const { stacktrace: _s, ...extensions } = f.extensions ?? {};
    return { ok: false, message: f.message, extensions };
  }
}
/** A client that refuses every read: a door handed it and answering anyway read nothing. */
const noReads = new Proxy({}, { get: (_t, k) => { throw new Error(`read ${String(k)} 6153`); } }) as never;

const s = generateId().toLowerCase().slice(-8);
const w = {} as Record<string, any>;
const callers: Record<string, () => Context> = {};
const SCOPES = ['sOrgA', 'sOrgB', 'sAppA', 'sAppGone', 'sAppP', 'sAgentA', 'sAgentPub', 'sAgentP'];
const TEMPLATES = ['tOrgA', 'tUserP', 'tAppA', 'tAppP'];
const KIND_ROWS = new Set(['sAppA', 'sAppGone', 'sAppP', 'sAgentA', 'sAgentPub', 'sAgentP', 'tAppA', 'tAppP']);
const label = new Map<string, string>();
const names = (rows: { id: string }[]) => rows.map((r) => label.get(r.id)).filter((x): x is string => !!x).sort();

beforeAll(async () => {
  w.orgA = await db.organization.create({ data: { name: 'mo-a', urn: `moa-${s}.example` } });
  w.orgB = await db.organization.create({ data: { name: 'mo-b', urn: `mob-${s}.example` } });
  const user = async (n: string, roles: string[] = ['READER']) => (await db.user.create({ data: { handle: `mo-${n}-${s}`, roles: roles as never } })).id;
  for (const n of ['adminA', 'contribA', 'readerA', 'memberOnly', 'stranger', 'personP']) w[n] = await user(n.toLowerCase());
  w.platformAdmin = await user('padmin', ['ADMIN']);
  await db.orgMember.create({ data: { organizationId: w.orgA.id, userId: w.adminA, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: w.orgA.id, userId: w.contribA, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: w.orgA.id, userId: w.readerA, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: w.orgB.id, userId: w.stranger, role: 'ADMIN' } });
  w.appA = await db.app.create({ data: { organizationId: w.orgA.id, name: 'mo app a', urn: `${w.orgA.urn}:moapp-a` } });
  w.appGone = await db.app.create({ data: { organizationId: w.orgA.id, name: 'mo app gone', urn: `${w.orgA.urn}:moapp-gone`, uninstalledAt: new Date() } });
  w.appP = await db.app.create({ data: { ownerUserId: w.personP, name: 'mo app p', urn: `@mo-personp-${s}:moapp-p` } });
  await db.appMember.create({ data: { appId: w.appA.id, userId: w.readerA, role: 'member' } });
  await db.appMember.create({ data: { appId: w.appA.id, userId: w.memberOnly, role: 'member' } });
  w.agentA = await db.agent.create({ data: { organizationId: w.orgA.id, name: 'mo agent a', urn: `${w.orgA.urn}:moagent-a`, visibility: 'ORGANIZATION' } });
  w.agentPub = await db.agent.create({ data: { organizationId: w.orgA.id, name: 'mo agent pub', urn: `${w.orgA.urn}:moagent-pub`, visibility: 'PUBLIC' } });
  w.agentP = await db.agent.create({ data: { ownerUserId: w.personP, name: 'mo agent p', urn: `@mo-personp-${s}:moagent-p`, visibility: 'PERSONAL' } });
  for (const a of [w.agentA, w.agentPub]) await db.appAgent.create({ data: { appId: w.appA.id, agentId: a.id } });
  w.memA = await db.memory.create({ data: { id: generateId(), organizationId: w.orgA.id, urn: `${w.orgA.urn}:momem`, name: 'momem', class: 'knowledge', visibility: 'ORGANIZATION' } });
  const scope = async (lbl: string, owner: Record<string, string>) => {
    const row = await db.scope.create({ data: { name: 'shared', ...owner } });
    await db.scopeMemory.create({ data: { scopeId: row.id, memoryId: w.memA.id, position: 0 } });
    label.set(row.id, lbl);
    w[lbl] = row;
  };
  await scope('sOrgA', { organizationId: w.orgA.id });
  await scope('sOrgB', { organizationId: w.orgB.id });
  await scope('sAppA', { appId: w.appA.id });
  await scope('sAppGone', { appId: w.appGone.id });
  await scope('sAppP', { appId: w.appP.id });
  await scope('sAgentA', { agentId: w.agentA.id });
  await scope('sAgentPub', { agentId: w.agentPub.id });
  await scope('sAgentP', { agentId: w.agentP.id });
  const tpl = async (lbl: string, owner: Record<string, string>) => {
    const t = await db.memoryConfigTemplate.create({ data: { name: `mo-${lbl.toLowerCase()}`, ...owner } });
    label.set(t.id, lbl);
    w[lbl] = t;
  };
  await tpl('tOrgA', { organizationId: w.orgA.id });
  await tpl('tUserP', { ownerUserId: w.personP });
  await tpl('tAppA', { appId: w.appA.id });
  await tpl('tAppP', { appId: w.appP.id });

  const u = (id: string, roles: string[] = ['READER']) => () => ({ db, userId: id, roles }) as unknown as Context;
  for (const n of ['adminA', 'contribA', 'readerA', 'memberOnly', 'stranger', 'personP']) callers[n] = u(w[n]);
  callers.platformAdmin = u(w.platformAdmin, ['ADMIN']);
  callers.impReaderA = () => ({ db, userId: w.readerA, roles: [], impersonation: { orgId: w.orgA.id, sessionId: 'mo', actorUserId: w.platformAdmin, expiresAt: new Date(Date.now() + 600_000) } }) as unknown as Context;
  callers.keyA = () => ({ db, appId: w.appA.id, appKeyId: 'k-a', roles: [] }) as unknown as Context;
  callers.keyP = () => ({ db, appId: w.appP.id, appKeyId: 'k-p', roles: [] }) as unknown as Context;
  callers.nobody = () => ({ db, roles: [] }) as unknown as Context;
}, 60_000);

/** The answers of every read door for every caller, as labels. */
async function reads() {
  const out: Record<string, Record<string, string[]>> = {};
  for (const [who, c] of Object.entries(callers)) {
    const point: string[] = [];
    for (const l of SCOPES) if (await Q.scope({}, { ref: w[l].id }, c())) point.push(l);
    const pointTpl: string[] = [];
    for (const l of TEMPLATES) if (await Q.memoryConfigTemplate({}, { ref: w[l].id }, c())) pointTpl.push(l);
    const gate: string[] = [];
    for (const l of SCOPES) if (await canReadScope(c(), w[l])) gate.push(l);
    out[who] = {
      scope: point.sort(),
      scopes: names((await Q.scopes({}, { filter: { name: 'shared' }, limit: 200 }, c())).items),
      scopesOrgA: names((await Q.scopes({}, { orgRef: w.orgA.id, filter: { name: 'shared' }, limit: 200 }, c())).items),
      canReadScope: gate.sort(),
      template: pointTpl.sort(),
      templates: names((await Q.memoryConfigTemplates({}, { limit: 200 }, c())).items),
    };
  }
  return out;
}

describe('a memory-only server (the slot ownerKinds empty)', () => {
  it('has no owner kinds, and every other core slot keeps its filler', async () => {
    const before = coreNeeds.providers();
    await memoryOnly(async () => {
      expect([...ownerKindsByWord().keys()]).toEqual([]);
      expect(coreNeeds.providers()).toEqual({ ...before, ownerKinds: [] });
    });
    expect(coreNeeds.providers()).toEqual(before);
  });

  it('reads: never wider than a full server; no row of an unregistered column; an organization\'s rows unchanged', async () => {
    const full = await reads();
    const only = await memoryOnly(reads);
    // Not vacuous: on every door some caller of a full server reads a row of a kind.
    for (const door of Object.keys(full.adminA!)) {
      expect(Object.values(full).some((d) => d[door]!.some((l) => KIND_ROWS.has(l))), `${door}: a full server reads a row of a kind`).toBe(true);
    }
    for (const [who, doors] of Object.entries(only)) {
      for (const [door, got] of Object.entries(doors)) {
        const fullGot = full[who]![door]!;
        expect(fullGot, `${who} ${door}: a subset of the full server's`).toEqual(expect.arrayContaining(got));
        expect(got.filter((l) => KIND_ROWS.has(l)), `${who} ${door}: no row of an unregistered column`).toEqual([]);
        const isKeyList = who.startsWith('key') && (door === 'scopes' || door === 'scopesOrgA' || door === 'scope' || door === 'canReadScope');
        // A credential with no user reaches its organization's scopes only through its context; with no context kind, none.
        expect(got, `${who} ${door}: the organization's and the person's rows as in a full server`).toEqual(isKeyList ? [] : fullGot.filter((l) => !KIND_ROWS.has(l)));
      }
    }
    expect(only).toMatchInlineSnapshot(`
      {
        "adminA": {
          "canReadScope": [
            "sOrgA",
          ],
          "scope": [
            "sOrgA",
          ],
          "scopes": [
            "sOrgA",
          ],
          "scopesOrgA": [
            "sOrgA",
          ],
          "template": [
            "tOrgA",
          ],
          "templates": [
            "tOrgA",
          ],
        },
        "contribA": {
          "canReadScope": [
            "sOrgA",
          ],
          "scope": [
            "sOrgA",
          ],
          "scopes": [
            "sOrgA",
          ],
          "scopesOrgA": [
            "sOrgA",
          ],
          "template": [],
          "templates": [],
        },
        "impReaderA": {
          "canReadScope": [
            "sOrgA",
          ],
          "scope": [
            "sOrgA",
          ],
          "scopes": [
            "sOrgA",
          ],
          "scopesOrgA": [
            "sOrgA",
          ],
          "template": [],
          "templates": [],
        },
        "keyA": {
          "canReadScope": [],
          "scope": [],
          "scopes": [],
          "scopesOrgA": [],
          "template": [],
          "templates": [],
        },
        "keyP": {
          "canReadScope": [],
          "scope": [],
          "scopes": [],
          "scopesOrgA": [],
          "template": [],
          "templates": [],
        },
        "memberOnly": {
          "canReadScope": [],
          "scope": [],
          "scopes": [],
          "scopesOrgA": [],
          "template": [],
          "templates": [],
        },
        "nobody": {
          "canReadScope": [],
          "scope": [],
          "scopes": [],
          "scopesOrgA": [],
          "template": [],
          "templates": [],
        },
        "personP": {
          "canReadScope": [],
          "scope": [],
          "scopes": [],
          "scopesOrgA": [],
          "template": [
            "tUserP",
          ],
          "templates": [
            "tUserP",
          ],
        },
        "platformAdmin": {
          "canReadScope": [
            "sOrgA",
            "sOrgB",
          ],
          "scope": [
            "sOrgA",
            "sOrgB",
          ],
          "scopes": [
            "sOrgA",
            "sOrgB",
          ],
          "scopesOrgA": [],
          "template": [
            "tOrgA",
          ],
          "templates": [
            "tOrgA",
          ],
        },
        "readerA": {
          "canReadScope": [
            "sOrgA",
          ],
          "scope": [
            "sOrgA",
          ],
          "scopes": [
            "sOrgA",
          ],
          "scopesOrgA": [
            "sOrgA",
          ],
          "template": [],
          "templates": [],
        },
        "stranger": {
          "canReadScope": [
            "sOrgB",
          ],
          "scope": [
            "sOrgB",
          ],
          "scopes": [
            "sOrgB",
          ],
          "scopesOrgA": [],
          "template": [],
          "templates": [],
        },
      }
    `);
  }, 60_000);

  it('a filter, a create or a template naming an owner kind is refused before any read; a context argument is a context that does not exist', async () => {
    await memoryOnly(async () => {
      const admin = { ...callers.adminA!(), db: noReads } as Context;
      expect(await answer(Q.scopes({}, { filter: { ownerType: 'APP', ownerRef: w.appA.id } }, { ...admin, db } as Context))).toEqual({ ok: false, message: 'Unknown ownerType "APP".', extensions: { code: 'BAD_USER_INPUT', field: 'ownerType' } });
      expect(await answer(Q.scopes({}, { filter: { ownerType: 'AGENT', ownerRef: w.agentA.id } }, callers.adminA!()))).toEqual({ ok: false, message: 'Unknown ownerType "AGENT".', extensions: { code: 'BAD_USER_INPUT', field: 'ownerType' } });
      expect(await answer(M.createScope({}, { input: { name: 'mo', appRef: w.appA.id, memoryRefs: [w.memA.urn] } }, admin))).toEqual({ ok: false, message: 'Unknown owner kind "appRef".', extensions: { code: 'BAD_USER_INPUT', field: 'appRef' } });
      expect(await answer(M.createScope({}, { input: { name: 'mo', agentRef: 'not even a ref', memoryRefs: [] } }, admin))).toEqual({ ok: false, message: 'Unknown owner kind "agentRef".', extensions: { code: 'BAD_USER_INPUT', field: 'agentRef' } });
      expect(await answer(M.createMemoryConfigTemplate({}, { ownerType: 'APP', ownerRef: w.appA.id, input: { name: 'mo' } }, admin))).toEqual({ ok: false, message: 'Unknown ownerType "APP".', extensions: { code: 'BAD_USER_INPUT', field: 'ownerType' } });
      expect(await answer(Q.memoryConfigTemplates({}, { filter: { ownerType: 'APP' } }, callers.platformAdmin!()))).toEqual({ ok: false, message: 'Unknown ownerType "APP".', extensions: { code: 'BAD_USER_INPUT', field: 'ownerType' } });
      for (const who of ['readerA', 'adminA', 'platformAdmin', 'keyA']) {
        expect(await Q.scopes({}, { filter: { appRef: w.appA.id } }, callers[who]!()), who).toEqual({ items: [], total: 0 });
        expect(await Q.scopeExplain({}, { name: 'shared', appRef: w.appA.urn }, callers[who]!()), who).toBeNull();
      }
      expect(await Q.scopeExplain({}, { name: 'shared' }, callers.keyA!())).toBeNull();
    });
  });

  it('a row of an unregistered column is not updated, deleted, searched, restored or accepted for a trigger; a template not managed', async () => {
    await memoryOnly(async () => {
      for (const who of ['adminA', 'personP', 'platformAdmin']) {
        for (const l of ['sAppA', 'sAppP', 'sAgentA', 'sAgentP']) {
          expect(await answer(M.updateScope({}, { ref: w[l].id, input: { description: 'x' } }, callers[who]!())), `${who} ${l}`).toEqual({ ok: false, message: 'No match for scopeRef.', extensions: { code: 'NOT_FOUND' } });
          expect(await answer(M.deleteScope({}, { ref: w[l].id }, callers[who]!())), `${who} ${l}`).toEqual({ ok: false, message: 'No match for scopeRef.', extensions: { code: 'NOT_FOUND' } });
          expect(await answer(resolveSearchScope(callers[who]!(), { scopeArg: w[l].id, ambient: false })), `${who} ${l}`).toEqual({ ok: false, message: 'No readable scope matches.', extensions: { code: 'NOT_FOUND' } });
          // The MCP session's stored scope is re-read through the same gate; an App or Agent scope never comes back.
          expect(await resolveSearchScope(callers[who]!(), { storedScopeId: w[l].id, ambient: true, activeOrg: null }), `${who} ${l}`).toMatchObject({ kind: 'user-owned' });
        }
        for (const l of ['tAppA', 'tAppP']) {
          expect(await answer(M.updateMemoryConfigTemplate({}, { ref: w[l].id, input: { required: true } }, callers[who]!())), `${who} ${l}`).toMatchObject({ ok: false, extensions: { code: 'MEMORY_CONFIG_TEMPLATE_NOT_FOUND' } });
          expect(await answer(M.deleteMemoryConfigTemplate({}, { ref: w[l].id }, callers[who]!())), `${who} ${l}`).toMatchObject({ ok: false, extensions: { code: 'MEMORY_CONFIG_TEMPLATE_NOT_FOUND' } });
          await expect(db.$transaction((tx) => reassertManageOwner(callers[who]!(), tx, w[l], () => forbiddenError()))).rejects.toThrow('Forbidden');
        }
      }
      for (const who of ['adminA', 'readerA', 'keyA']) {
        for (const l of ['sAppA', 'sAgentA', 'sOrgA']) {
          expect(await answer(resolveScopeForTrigger(callers[who]!(), w.appA.id, w[l].id)), `${who} ${l}`).toEqual({ ok: false, message: "No readable scope matches in this App's context.", extensions: { code: 'BAD_USER_INPUT' } });
        }
      }
      expect(await answer(resolveNamedScopeForQuery(callers.readerA!(), 'app', w.appA.urn, null))).toEqual({ ok: false, message: 'scope "app" needs an App context.', extensions: { code: 'BAD_USER_INPUT', missing: 'appContext' } });
      // The `app` view of a credential's own id lists nothing and is labelled with the id; a run's snapshot of an
      // owner of an unregistered word reads no URN.
      expect(await resolveSearchScope(callers.keyA!(), { scopeArg: 'app', appId: w.appA.id, ambient: false })).toMatchObject({ kind: 'app', label: w.appA.id, ownerUrn: null, memoryIds: [] });
      const run = await resolveRunScope(callers.adminA!(), { appId: w.appA.id, scopeSnapshot: { scopeId: 'x', name: 'n', ownerType: 'APP', ownerId: w.appA.id, memoryIds: [w.memA.id] } });
      expect(run).toMatchObject({ kind: 'scope', ownerUrn: null, memoryIds: [w.memA.id] });
      expect((await resolveRunScope(callers.adminA!(), { appId: w.appA.id, scopeSnapshot: null })).memoryIds).toEqual([]);
    });
    // The same asks in a full server, so the empty answers above are the slot's and not the world's.
    expect(await resolveScopeForTrigger(callers.adminA!(), w.appA.id, w.sAgentA.id)).toBe(w.sAgentA.id);
    expect((await resolveSearchScope(callers.keyA!(), { scopeArg: 'app', appId: w.appA.id, ambient: false }))!.label).toBe(w.appA.urn);
  });
});
