/**
 * #6213: the seven catches around `resolveOrgRef` conceal (or, at the register owner, refuse) only the four
 * organization-REFERENCE failures that `isOrgRefResolutionFailure` names (#6193): an unknown, a malformed, a
 * wrong-type and an ambiguous-alias ref. Any other failure (a database or driver fault) propagates and never reads as a
 * genuine miss. Existence concealment (cor:api:100:01, cor:acl:080:02): at every concealing site those refs answer
 * byte-identically to an org the caller is not a member of (or, for `publicOrganization`, one that is not
 * discoverable). The MCP active-org selection now conceals the ambiguous alias and a parser-refused ref as
 * `org_not_found` too, where it used to surface them (gate: https://github.com/amalitlab/hadron-server/issues/6213).
 *
 * Each site is reached through its own door; the fault is injected only into the lookup of the one org the call names
 * (`organization.findFirst` by its urn), so a rejection can come from that catch and nowhere else.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { resolveOrgRef } from '../../modules/auth/lib/entityRef/orgRef.js';
import { resolveNamedScopeForQuery } from '../../modules/core/lib/scopes.js';
import { AmbiguousLegacyUrnError } from '../../shared/lib/entityRef/errors.js';
import { UrnParseError } from '../../shared/lib/urn.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
const FAULT = 'connection terminated';

let t: string;
let user: { id: string };
let memberOrg: { id: string; urn: string };
let foreignOrg: { id: string; urn: string };
let alias: string;
const ctx = (): Context => ({ db, userId: user.id, roles: ['READER'] }) as Context;
const refOf = (o: { urn: string }) => `hrn:org:${o.urn}`;

/** The four reference failures, each checked to really be that failure, and the non-member org: one row per case. */
const cases = () => [
  ['unknown', `hrn:org:orc-nobody-${t}`],
  ['malformed', 'not a ref at all'],
  ['wrong entity type', 'hrn:agent:x:y'],
  ['ambiguous alias', `hrn:org:${alias}`],
  ['foreign org', refOf(foreignOrg)],
] as const;

/** A rejection or a value, as comparable data: error class name, code and message, or the value itself. */
async function outcome(p: Promise<unknown>): Promise<unknown> {
  try {
    return { ok: await p };
  } catch (e: any) {
    return { error: e?.extensions?.code ?? e?.constructor?.name, message: e?.message, ext: e?.extensions ?? null };
  }
}

/** Fail only the reference lookup of `org` (its findFirst by urn); every other read still works. */
function faultLookupOf(org: { urn: string }) {
  const real = db.organization.findFirst.bind(db.organization);
  const state = { hits: 0 };
  vi.spyOn(db.organization, 'findFirst').mockImplementation(((args: any) => {
    if (args?.where?.urn === org.urn) {
      state.hits++;
      return Promise.reject(new Error(FAULT));
    }
    return real(args);
  }) as any);
  return state;
}

beforeEach(async () => {
  await cleanDb(db);
  t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  memberOrg = await db.organization.create({ data: { id: generateId(), name: 'orc-m', urn: `orc-m-${t}` } });
  foreignOrg = await db.organization.create({ data: { id: generateId(), name: 'orc-f', urn: `orc-f-${t}` } });
  user = await db.user.create({ data: { id: generateId(), handle: `orc-u-${t}`.slice(0, 30) } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: memberOrg.id, userId: user.id, role: 'ADMIN' } });
  // Two live orgs hold one legacy alias, so the lookup raises AmbiguousLegacyUrnError.
  alias = `orc-amb-${t}`;
  for (const o of [memberOrg, foreignOrg]) {
    await db.urnAlias.create({ data: { id: generateId(), urn: alias, entityType: 'ORGANIZATION', entityId: o.id, reason: 'RENAME' } });
  }
  await expect(resolveOrgRef(db, `hrn:org:${alias}`)).rejects.toBeInstanceOf(AmbiguousLegacyUrnError);
});
afterEach(() => vi.restoreAllMocks());

/** Every case answers the same bytes as each other, and that answer is `concealed`. */
async function expectConcealed(call: (ref: string) => Promise<unknown>, concealed: unknown) {
  const answers: Array<[string, unknown]> = [];
  for (const [name, ref] of cases()) answers.push([name, await outcome(call(ref))]);
  for (const [name, a] of answers) expect(a, name).toEqual(concealed);
  expect(new Set(answers.map(([, a]) => JSON.stringify(a))).size).toBe(1);
}

async function expectFaultPropagates(call: (ref: string) => Promise<unknown>) {
  const state = faultLookupOf(memberOrg);
  await expect(call(refOf(memberOrg))).rejects.toThrow(FAULT);
  expect(state.hits).toBe(1);
}

describe('#6213 site 1: resolveOrgScope (find-many orgRef, here registerEntries)', () => {
  const call = (ref: string) => Q.registerEntries({}, { orgRef: ref }, ctx());
  it('the four reference failures and a foreign org answer the same empty page', async () => {
    expect(await outcome(call(refOf(memberOrg)))).toEqual({ ok: { items: [], total: 0 } }); // reached, no refusal
    await expectConcealed(call, { ok: { items: [], total: 0 } });
  });
  it('an injected non-reference lookup failure propagates', () => expectFaultPropagates(call));
});

describe('#6213 site 2: findNodes(orgRef:) (cor:api:100:01)', () => {
  const EMPTY = { hits: [], passages: [], total: 0, hasMore: false, reason: null, degraded: null }; // #7093: an empty answer has no more rows
  const call = (ref: string) => Q.findNodes({}, { query: 'orcprobe', orgRef: ref }, ctx());
  it('the four reference failures and a foreign org answer the same empty envelope', async () => {
    await expectConcealed(call, { ok: EMPTY });
  });
  it('an injected non-reference lookup failure propagates', () => expectFaultPropagates(call));
});

describe('#6213 site 3: publicOrganization (cor:acl:080:02)', () => {
  const call = (ref: string) => Q.publicOrganization({}, { ref }, ctx());
  it('the four reference failures and a non-discoverable org answer null', async () => {
    // Control: a discoverable org resolves through the same door.
    await db.organization.update({ where: { id: memberOrg.id }, data: { listedOnMarketplace: true } });
    expect(((await call(refOf(memberOrg))) as { id: string }).id).toBe(memberOrg.id);
    await expectConcealed(call, { ok: null });
  });
  it('an injected non-reference lookup failure propagates', () => expectFaultPropagates(call));
});

describe('#6213 site 4: principalGrants(orgRef:) (#609)', () => {
  const call = (ref: string) => Q.principalGrants({}, { orgRef: ref }, ctx());
  it('the four reference failures and a foreign org answer the same empty page', async () => {
    expect(await outcome(call(refOf(memberOrg)))).toEqual({ ok: { items: [], total: 0 } });
    await expectConcealed(call, { ok: { items: [], total: 0 } });
  });
  it('an injected non-reference lookup failure propagates', () => expectFaultPropagates(call));
});

describe('#6213 site 5: resolveNamedScopeForQuery, an explicit org (findNodes and globalSearch scope)', () => {
  const call = (ref: string) => resolveNamedScopeForQuery(ctx(), 'global', null, ref);
  it('the four reference failures and a foreign org keep the final named_not_member refusal', async () => {
    // Control: the member org resolves to a view, no refusal.
    expect(await outcome(call(refOf(memberOrg)))).toHaveProperty('ok');
    await expectConcealed(call, {
      error: 'ORG_REQUIRED',
      message: 'The named organization is not one you are a member of.',
      ext: { code: 'ORG_REQUIRED', memberOrgIds: [memberOrg.id] }, // the caller's own list, as for a foreign org
    });
  });
  it('an injected non-reference lookup failure propagates', () => expectFaultPropagates(call));
});

describe('#6213 site 6: the register owner (resolveRegisterOwnerForWrite)', () => {
  const call = (ref: string) => M.createRegisterEntry({}, { input: { ownerRef: ref, channelRef: 'orc-nochannel' } }, ctx());
  it('the four reference failures keep "No match for ownerRef."', async () => {
    const answers = [];
    for (const [name, ref] of cases().filter(([n]) => n !== 'foreign org')) answers.push([name, await outcome(call(ref))] as const);
    for (const [name, a] of answers) expect(a, name).toMatchObject({ error: 'BAD_USER_INPUT', message: 'No match for ownerRef.' });
    expect(new Set(answers.map(([, a]) => JSON.stringify(a))).size).toBe(1);
  });
  it('an injected non-reference lookup failure propagates', () => expectFaultPropagates(call));
});

describe('#6213 site 7: MCP amalit_set_active_org', () => {
  const auth = (): AuthContext => ({ workerCredential: null, userId: user.id, roles: [], clientId: `user:${user.id}` });
  const call = (ref: string) => createTestableMcpServer(auth()).callToolText('amalit_set_active_org', { org: ref });
  it('the four reference failures and a foreign org answer the one org_not_found text', async () => {
    const answers: Array<[string, string]> = [];
    for (const [name, ref] of cases()) {
      const text = await call(ref);
      // The text quotes the submitted ref; everything else must be the same bytes.
      answers.push([name, text.split(`'${ref}'`).join("'<ref>'")]);
    }
    for (const [name, a] of answers) expect(a, name).toContain("No organization you are a member of matches '<ref>'");
    expect(new Set(answers.map(([, a]) => a)).size).toBe(1);
    expect(await call(refOf(memberOrg))).toContain('Active organization set to');
  });
  it('an injected non-reference lookup failure propagates as an internal error, not org_not_found (green on main too)', async () => {
    const state = faultLookupOf(memberOrg);
    const r = JSON.stringify(await outcome(call(refOf(memberOrg))));
    expect(state.hits).toBe(1);
    expect(r).toContain('[INTERNAL_SERVER_ERROR]');
    expect(r).not.toContain('No organization you are a member of');
  });
});

/**
 * #6595: three pins the security seat on #6565 found missing, each at site 5 and each red against its mutant.
 * - Impersonation narrowing: drop `restrictToOrgId` at either call in `resolveNamedScopeForQuery` and the refusal lists
 *   the target's other memberships.
 * - The live-org filter: `getMemberOrgIds` already drops a soft-deleted org (`LIVE_ORG_MEMBERSHIP`), so on real rows a
 *   `getMemberOrgIds` without `liveOrgIds` answers the same; the second pin feeds the refusal a dead org's membership
 *   row, as a membership read that lost its org filter would, so `liveOrgIds` is held to its own job.
 * - The `UrnParseError` arm: `resolveOrgRef` turns every parser refusal into `UrnNotQualifiedError` before it reaches a
 *   catch, so no input raises one there today; the pin raises it from the named org's lookup, where a catch must still
 *   conceal it (the function's own case is `resolvers.globalSearchOrgLookup6193.test.ts`).
 */
describe('#6595 site 5: the refusal list and the parser-refusal arm', () => {
  const call = (c: Context, ref: string) => resolveNamedScopeForQuery(c, 'global', null, ref);
  const refusal = (memberOrgIds: string[]) => ({
    error: 'ORG_REQUIRED',
    message: 'The named organization is not one you are a member of.',
    ext: { code: 'ORG_REQUIRED', memberOrgIds },
  });
  const unknownRef = () => `hrn:org:orc-nobody-${t}`;

  it('an impersonated caller naming an unknown org gets the one shared org, the same as for a foreign org', async () => {
    const shared = await db.organization.create({ data: { id: generateId(), name: 'orc-s', urn: `orc-s-${t}` } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: shared.id, userId: user.id, role: 'READER' } });
    const impersonated = (): Context =>
      ({ ...ctx(), impersonation: { sessionId: generateId(), actorUserId: generateId(), orgId: shared.id, expiresAt: new Date(Date.now() + 60_000) } }) as Context;
    // Control: without impersonation the list is both memberships.
    const plain = (await outcome(call(ctx(), unknownRef()))) as { ext: { memberOrgIds: string[] } };
    expect([...plain.ext.memberOrgIds].sort()).toEqual([memberOrg.id, shared.id].sort());
    expect(await outcome(call(impersonated(), unknownRef()))).toEqual(refusal([shared.id]));
    expect(await outcome(call(impersonated(), refOf(foreignOrg)))).toEqual(refusal([shared.id]));
  });

  it('a soft-deleted org the caller belongs to is left out by an unknown ref and a foreign org alike', async () => {
    const dead = await db.organization.create({ data: { id: generateId(), name: 'orc-d', urn: `orc-d-${t}`, deletedAt: new Date() } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: dead.id, userId: user.id, role: 'READER' } });
    // Control on real rows: green with or without liveOrgIds, since getMemberOrgIds already drops the dead org.
    expect(await outcome(call(ctx(), unknownRef()))).toEqual(refusal([memberOrg.id]));
    expect(await outcome(call(ctx(), refOf(foreignOrg)))).toEqual(refusal([memberOrg.id]));

    // The pin: the same, when the membership read hands back the dead org's row: the live-org filter is the one that drops it.
    const real = db.orgMember.findMany.bind(db.orgMember);
    let injected = 0;
    vi.spyOn(db.orgMember, 'findMany').mockImplementation((async (args: any) => {
      const rows = (await real(args)) as Array<{ organizationId: string }>;
      if (args?.where?.userId !== user.id) return rows;
      injected++;
      return [...rows, { organizationId: dead.id, role: 'READER' }];
    }) as any);
    expect(await outcome(call(ctx(), unknownRef()))).toEqual(refusal([memberOrg.id]));
    const afterUnknown = injected;
    expect(afterUnknown, 'the unknown-ref refusal read the injected membership').toBeGreaterThan(0);
    expect(await outcome(call(ctx(), refOf(foreignOrg)))).toEqual(refusal([memberOrg.id]));
    expect(injected, 'the foreign-org refusal read the injected membership').toBeGreaterThan(afterUnknown);
  });

  it('a parser refusal from the named org lookup answers the concealed refusal, not the parser error', async () => {
    const real = db.organization.findFirst.bind(db.organization);
    let hits = 0;
    vi.spyOn(db.organization, 'findFirst').mockImplementation(((args: any) => {
      if (args?.where?.urn === memberOrg.urn) {
        hits++;
        return Promise.reject(new UrnParseError(refOf(memberOrg), 'malformed-grammar'));
      }
      return real(args);
    }) as any);
    expect(await outcome(call(ctx(), refOf(memberOrg)))).toEqual(refusal([memberOrg.id]));
    expect(hits).toBe(1);
  });
});
