/**
 * #6193: `globalSearch(orgRef:)` conceals only the organization-reference failures the API hides, as the one
 * empty page; every other fault propagates. Existence concealment (cor:api:100:01): an unknown, a malformed and an
 * ambiguous-alias reference and an org the caller is not a member of answer byte-identically.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { isOrgRefResolutionFailure, resolveOrgRef } from '../../../../auth/lib/entityRef/orgRef.js';
import { UrnNotQualifiedError, UrnParseError } from '../../../../../shared/lib/urn.js';
import { AmbiguousLegacyUrnError, OrganizationNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';

const Q = resolvers.Query as any;
const EMPTY = { hits: [], total: 0, degraded: [] };

let member: { id: string };
let memberOrg: { id: string; urn: string };
let otherOrg: { id: string; urn: string };
let otherMember: { id: string };
const ctxOf = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
// One helper and one query ('gs-' names both orgs) for every case, so the control and the concealed answers differ only in the org reference.
const searchAs = (userId: string, orgId: string) => Q.globalSearch({}, { query: 'gs-', orgRef: orgId }, ctxOf(userId));
const search = (orgId: string) => searchAs(member.id, orgId);

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  memberOrg = await db.organization.create({ data: { id: generateId(), name: 'gs-m', urn: `gs-m-${t}` } });
  otherOrg = await db.organization.create({ data: { id: generateId(), name: 'gs-o', urn: `gs-o-${t}` } });
  member = await db.user.create({ data: { id: generateId(), githubId: 61931, githubUsername: `gs-u-${t}` } });
  otherMember = await db.user.create({ data: { id: generateId(), githubId: 61932, githubUsername: `gs-v-${t}` } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: memberOrg.id, userId: member.id, role: 'READER' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: otherOrg.id, userId: otherMember.id, role: 'READER' } });
});
afterEach(() => vi.restoreAllMocks());

describe('#6193 globalSearch organization lookup', () => {
  it('an unknown, a malformed, an ambiguous-alias and a non-member org answer the same bytes', async () => {
    const t = Date.now();
    // Two live orgs hold one legacy alias: the lookup raises AmbiguousLegacyUrnError.
    const alias = `gs-amb-${t}`;
    for (const o of [memberOrg, otherOrg]) {
      await db.urnAlias.create({ data: { id: generateId(), urn: alias, entityType: 'ORGANIZATION', entityId: o.id, reason: 'RENAME' } });
    }
    // The fixture really is ambiguous: the lookup itself says so for this exact input (not just an empty page).
    await expect(resolveOrgRef(db, `hrn:org:${alias}`)).rejects.toBeInstanceOf(AmbiguousLegacyUrnError);
    const answers = [
      await search(`hrn:org:gs-nobody-${t}`), // unknown
      await search('not a ref at all'), // malformed (not a URN)
      await search('hrn:agent:x:y'), // malformed for an org (wrong entity type)
      await search(`hrn:org:${alias}`), // ambiguous alias
      await search(otherOrg.urn.startsWith('hrn:') ? otherOrg.urn : `hrn:org:${otherOrg.urn}`), // exists, caller not a member
    ];
    // Control: the lookup is really reached and the member org is NOT concealed (the call runs the search).
    // It must carry a real hit (the member org itself, by name), so an empty page for every org would fail here.
    const otherRef = otherOrg.urn.startsWith('hrn:') ? otherOrg.urn : `hrn:org:${otherOrg.urn}`;
    // The concealed non-member answer is only meaningful if the same query and reference DO hit for a member of that org.
    const theirs = await searchAs(otherMember.id, otherRef);
    expect(theirs.hits.map((h: any) => h.id)).toContain(otherOrg.id);
    const ok = await search(`hrn:org:${memberOrg.urn}`);
    expect(ok.total).toBeGreaterThan(0);
    expect(ok.hits.map((h: any) => h.id)).toContain(memberOrg.id);
    for (const a of answers) expect(a).toEqual(EMPTY);
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
  });

  it('an injected non-reference lookup failure propagates, not an empty success', async () => {
    // Fail ONLY the reference lookup of the narrowing org (its findFirst by urn): every earlier read still works,
    // so a rejection can come from the lookup's catch and nowhere else.
    const real = db.organization.findFirst.bind(db.organization);
    let hit = 0;
    vi.spyOn(db.organization, 'findFirst').mockImplementation(((args: any) => {
      if (args?.where?.urn === memberOrg.urn) {
        hit++;
        return Promise.reject(new Error('connection terminated'));
      }
      return real(args);
    }) as any);
    await expect(search(`hrn:org:${memberOrg.urn}`)).rejects.toThrow(/connection terminated/);
    expect(hit).toBe(1);
  });

  it('the predicate is exactly the four reference classes', () => {
    expect(isOrgRefResolutionFailure(new UrnNotQualifiedError('x', undefined, 'org'))).toBe(true);
    expect(isOrgRefResolutionFailure(new UrnParseError('x', 'malformed-grammar'))).toBe(true);
    expect(isOrgRefResolutionFailure(new OrganizationNotFoundError('x'))).toBe(true);
    expect(isOrgRefResolutionFailure(new AmbiguousLegacyUrnError('x'))).toBe(true);
    expect(isOrgRefResolutionFailure(new Error('db down'))).toBe(false);
    expect(isOrgRefResolutionFailure(Object.assign(new Error('P1001'), { code: 'P1001' }))).toBe(false);
    expect(isOrgRefResolutionFailure(null)).toBe(false);
  });
});
