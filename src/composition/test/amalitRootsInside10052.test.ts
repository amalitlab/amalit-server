/**
 * amalit-server#10052 (Holger's "`*.amalit.*` is reserved"; cor:urn:010:01), on top of #9896: every root with a LABEL equal to `amalit` inside it,
 * that has another label after it, is refused to every claim, on every server, with and without a registry: `eu.amalit.ai`, `foo.amalit.com`,
 * `a.b.amalit.eu`, in any letter case. #9896's ONE shared check (`isAmalitRoot`) is what changed, never a route.
 *
 * What this pins (the gate's catches a to e):
 *   (a) the match is on labels, never a substring: `myamalit.com`, `x.amalitlab.com`, `amalit`, `amalitlab`, `foo.amalit` stay free;
 *   (b) the mint's own normal form: `EU.AMALIT.AI` and `eu.amalit.ai.` (one trailing dot) are read as `eu.amalit.ai`; a lookalike label is outside the
 *       root-name grammar and refused as invalid before the pattern is asked; a punycode label is another ASCII label, never the word;
 *   (c) #9896's conditions carry over: the probe and the claim agree, with and without a registry, with the same 'taken' answer as a held name; a name
 *       already held keeps working; the platform's own organization may be renamed to exactly `amalit.ai` and to no other name of the pattern;
 *   (d) the read-only holder check lists a held name of the new pattern: in `scripts/check-amalit-roots9896.test.ts` (its tsconfig);
 *   (e) a former root (`us.amalit.ai`) is also covered by the new pattern: the former-root rule refuses it first, with the same word.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { authNeeds } from '../../modules/auth/needs.js';
import {
  checkRootAvailable, ensureOrgPrincipal, isAmalitRoot, mintPrincipal, RootNameInvalidError, RootNameTakenError,
} from '../../modules/auth/lib/principal/mintPrincipal.js';
import { setRegistryClientForTests } from '../../modules/fed/lib/registryClient.js';
import { fillFedSlots } from '../../modules/fed/fill.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const PLATFORM = 'hadronmemory.com';
const AMALIT = 'amalit.ai';

/** Refused to a claim: a label `amalit` with another label after it, anywhere in the name. */
const REFUSED = ['eu.amalit.ai', 'foo.amalit.com', 'a.b.amalit.eu', 'x.amalit.ai', 'a.amalit.b.amalit.c', 'amalit.eu.amalit.ai', 'us.amalit.ai'];
/** The same names in other spellings that the mint reads as one of those: upper case, and one trailing dot. */
const SPELLINGS: Array<[string, string]> = [['EU.AMALIT.AI', 'eu.amalit.ai'], ['Foo.Amalit.COM', 'foo.amalit.com']];
/** Free: the word is not a whole label, or nothing follows it. */
const FREE = ['amalit', 'amalitlab', 'myamalit.com', 'x.amalitlab.com', 'foo.amalit', 'a.b.amalit', 'amalit-ai', 'eu.amalit-ai.com', 'eu.amalitai.com', 'eu.xamalit.ai', 'eu.amalit2.ai', 'eu.amalit_.ai', 'eu.amalit-x.ai'];

const ctxFor = (userId: string, roles: string[] = ['READER']): Context => ({ db, userId, roles }) as Context;
const failureOf = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { return e as Error & { extensions?: Record<string, unknown> }; } return null; };
const principalCount = (name: string) => db.principal.count({ where: { name: name.toLowerCase() } });

async function person(handle: string) {
  const user = await db.user.create({ data: { id: generateId(), handle, roles: ['READER'] as never } });
  const principal = await db.principal.create({ data: { name: handle, kind: 'user', status: 'active' } });
  return db.user.update({ where: { id: user.id }, data: { principalId: principal.id } });
}

async function orgHolding(urn: string, admin: { id: string }) {
  const principal = await db.principal.create({ data: { name: urn, kind: 'org', status: 'active' } });
  const org = await db.organization.create({ data: { id: generateId(), name: urn, urn, principalId: principal.id } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  return org;
}

/** A server that has joined a (fake) registry, for the body of `fn`. */
async function withRegistry<T>(fn: (fake: FakeRegistry) => Promise<T>): Promise<T> {
  const fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  try {
    vi.stubEnv('REGISTRY_URL', fake.url);
    vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
    vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
    setRegistryClientForTests(null);
    fillFedSlots();
    expect(authNeeds.use('registryMode')()).toBe('registry');
    return await fn(fake);
  } finally {
    globalThis.fetch = realFetch;
  }
}

beforeEach(async () => { await cleanDb(db); });
afterEach(() => { vi.unstubAllEnvs(); setRegistryClientForTests(null); });

describe('#10052 (a) the pattern is a label, never a substring', () => {
  it('refuses a label amalit with another label after it, anywhere, in any letter case', () => {
    for (const n of REFUSED) expect(isAmalitRoot(n), n).toBe(true);
    for (const [spelled] of SPELLINGS) expect(isAmalitRoot(spelled), spelled).toBe(true);
  });

  it('leaves free the names where the word is glued to another, or is the last label', () => {
    for (const n of FREE) expect(isAmalitRoot(n), n).toBe(false);
  });

  it('#9896\'s first-label rule is the same rule: amalit.ai is refused, amalit alone is not', () => {
    expect(isAmalitRoot('amalit.ai')).toBe(true);
    expect(isAmalitRoot('amalit')).toBe(false);
  });
});

describe('#10052 (b) the name is judged the way the mint stores it', () => {
  it('reads upper case and one trailing dot as the same name', () => {
    expect(isAmalitRoot('EU.AMALIT.AI')).toBe(true);
    expect(isAmalitRoot('eu.amalit.ai.')).toBe(true);
    expect(isAmalitRoot('EU.Amalit.AI.')).toBe(true);
    // one dot only is dropped, and the dropped dot does not make the last label one that something follows
    expect(isAmalitRoot('foo.amalit.')).toBe(false);
    expect(isAmalitRoot('foo.amalit..')).toBe(true);
  });

  it('the probe and the mint take upper case as the lower-cased name, and refuse a trailing dot as no root name at all', async () => {
    for (const [spelled, stored] of SPELLINGS) {
      expect(await checkRootAvailable(db, spelled), spelled).toBe('taken');
      await expect(mintPrincipal(db, { kind: 'org', name: spelled }), spelled).rejects.toBeInstanceOf(RootNameTakenError);
      expect(await principalCount(stored), stored).toBe(0);
    }
    expect(await checkRootAvailable(db, 'eu.amalit.ai.')).toBe('invalid'); // a root ends in a letter or a digit: the grammar answers first
    await expect(mintPrincipal(db, { kind: 'org', name: 'eu.amalit.ai.' })).rejects.toBeInstanceOf(RootNameInvalidError);
    expect(await principalCount('eu.amalit.ai.')).toBe(0);
  });

  it('a lookalike letter leaves the grammar, so it is invalid and never reaches the pattern (nor is it read as the word)', async () => {
    // Cyrillic a, Greek omicron/alpha, a dotless i, a full-width a, a zero-width joiner inside the word.
    for (const label of ['\u0430malit', 'am\u0430lit', 'amal\u0456t', 'amalıt', '\uff41malit', 'ama\u200dlit', 'amal\u0131t']) {
      const name = `eu.${label}.ai`;
      expect(isAmalitRoot(name), name).toBe(false);
      expect(await checkRootAvailable(db, name), name).toBe('invalid');
      await expect(mintPrincipal(db, { kind: 'org', name }), name).rejects.toBeInstanceOf(RootNameInvalidError);
      expect(await db.principal.count(), name).toBe(0);
    }
  });

  it('a punycode label is another ASCII label: it is not the word, so the name is free, and the word beside it still refuses', async () => {
    for (const name of ['eu.xn--amalit-.ai', 'xn--amalit.ai', 'eu.xn--mlit-5na.ai']) {
      expect(isAmalitRoot(name), name).toBe(false);
      expect(await checkRootAvailable(db, name), name).toBe('free');
    }
    expect(isAmalitRoot('xn--mlit-5na.amalit.ai')).toBe(true);
  });
});

describe('#10052 (c) the probe and the claim agree, an island and with a registry', () => {
  it('the probe answers taken and the claim is refused with the typed taken error, user or org, and writes nothing', async () => {
    for (const name of REFUSED.filter((n) => n !== 'us.amalit.ai')) {
      expect(await checkRootAvailable(db, name), name).toBe('taken');
      for (const kind of ['user', 'org'] as const) {
        const err = await failureOf(() => mintPrincipal(db, { kind, name }));
        expect(err, `${kind} ${name}`).toBeInstanceOf(RootNameTakenError);
        expect(err!.message, name).not.toMatch(/reserved/i);
      }
      expect(await principalCount(name), name).toBe(0);
    }
    for (const name of FREE.filter((n) => n !== 'amalit')) expect(await checkRootAvailable(db, name), name).toBe('free');
  });

  it('the refusal is the same answer as a held name', async () => {
    await mintPrincipal(db, { kind: 'user', name: 'held-name-x' });
    const held = await failureOf(() => mintPrincipal(db, { kind: 'org', name: 'held-name-x' }));
    const inside = await failureOf(() => mintPrincipal(db, { kind: 'org', name: 'eu.amalit.ai' }));
    expect(inside).toBeInstanceOf(RootNameTakenError);
    expect(inside!.message).toBe(held!.message.replace('held-name-x', 'eu.amalit.ai'));
    expect(await checkRootAvailable(db, 'held-name-x')).toBe(await checkRootAvailable(db, 'eu.amalit.ai'));
  });

  it('the same refusals hold when the server has joined a registry, and the registry is never asked to hold the name', async () => {
    await withRegistry(async (fake) => {
      for (const name of REFUSED.filter((n) => n !== 'us.amalit.ai')) {
        expect(await checkRootAvailable(db, name), name).toBe('taken');
        await expect(mintPrincipal(db, { kind: 'org', name }), name).rejects.toBeInstanceOf(RootNameTakenError);
        await expect(mintPrincipal(db, { kind: 'user', name }), name).rejects.toBeInstanceOf(RootNameTakenError);
        expect(fake.nameState(name), name).not.toBe('active');
      }
      for (const name of FREE.filter((n) => n !== 'amalit')) expect(await checkRootAvailable(db, name), name).toBe('free');
    });
  });
});

describe('#10052 every door that claims a root refuses it', () => {
  it('createOrganization refuses each with CONFLICT and creates nothing; a near miss is created', async () => {
    const owner = await person('owner');
    for (const urn of ['eu.amalit.ai', 'foo.amalit.com', 'a.b.amalit.eu']) {
      const err = await failureOf(() => resolvers.Mutation.createOrganization({}, { name: 'X', urn }, ctxFor(owner.id)));
      expect(err?.extensions?.code, urn).toBe('CONFLICT');
      expect(err?.message, urn).not.toMatch(/reserved/i);
    }
    for (const urn of ['EU.AMALIT.AI', 'eu.amalit.ai.']) {
      expect(await failureOf(() => resolvers.Mutation.createOrganization({}, { name: 'X', urn }, ctxFor(owner.id))), urn).not.toBeNull();
    }
    expect(await db.organization.count()).toBe(0);
    await resolvers.Mutation.createOrganization({}, { name: 'Y', urn: 'x.amalitlab.com' }, ctxFor(owner.id));
    expect(await principalCount('x.amalitlab.com')).toBe(1);
  });

  it('updateOrganization refuses a rename of an ordinary organization to each, and the registry holds none of them', async () => {
    const admin = await person('org-admin');
    const org = await orgHolding('acme.test', admin);
    for (const urn of ['eu.amalit.ai', 'foo.amalit.com', 'a.b.amalit.eu']) {
      const err = await failureOf(() => resolvers.Mutation.updateOrganization({}, { ref: org.id, urn }, ctxFor(admin.id)));
      expect(err?.extensions?.code, urn).toBe('CONFLICT');
    }
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('acme.test');
    expect(await principalCount('eu.amalit.ai')).toBe(0);
  });

  it('with a registry the same doors refuse, an organization that holds its name there included', async () => {
    await withRegistry(async (fake) => {
      const admin = await person('reg-admin');
      for (const urn of ['eu.amalit.ai', 'foo.amalit.com']) {
        const err = await failureOf(() => resolvers.Mutation.createOrganization({}, { name: 'X', urn }, ctxFor(admin.id)));
        expect(err?.extensions?.code, urn).toBe('CONFLICT');
        expect(fake.nameState(urn), urn).not.toBe('active');
      }
      const own = await resolvers.Mutation.createOrganization({}, { name: 'Own', urn: 'ownreg' }, ctxFor(admin.id)) as { id: string };
      for (const urn of ['eu.amalit.ai', 'foo.amalit.com', 'a.b.amalit.eu']) {
        const err = await failureOf(() => resolvers.Mutation.updateOrganization({}, { ref: own.id, urn }, ctxFor(admin.id)));
        expect(err?.extensions?.code, urn).toBe('CONFLICT');
        expect(fake.nameState(urn), urn).not.toBe('active');
      }
      expect((await db.organization.findUniqueOrThrow({ where: { id: own.id } })).urn).toBe('ownreg');
    });
  });
});

describe('#10052 the platform organization', () => {
  async function platformOrg() {
    const admin = await person('platform-admin');
    const org = await orgHolding(PLATFORM, admin);
    return { admin, org };
  }

  it('may still be renamed to exactly amalit.ai, and to no other name of the pattern', async () => {
    const { admin, org } = await platformOrg();
    for (const urn of ['eu.amalit.ai', 'amalit.com', 'x.amalit.ai', 'us.amalit.ai', 'amalit.ai.amalit.ai']) {
      const err = await failureOf(() => resolvers.Mutation.updateOrganization({}, { ref: org.id, urn }, ctxFor(admin.id)));
      expect(err?.extensions?.code, urn).toBe('CONFLICT');
    }
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe(PLATFORM);
    await resolvers.Mutation.updateOrganization({}, { ref: org.id, urn: AMALIT }, ctxFor(admin.id));
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe(AMALIT);
  });

  it('the pool reads the allowance as exactly amalit.ai: the platform id does not open eu.amalit.ai', async () => {
    const { org } = await platformOrg();
    for (const name of ['eu.amalit.ai', 'EU.AMALIT.AI', 'x.amalit.ai']) {
      await expect(mintPrincipal(db, { kind: 'org', name, renamingOrganizationId: org.id }), name).rejects.toBeInstanceOf(RootNameTakenError);
    }
    expect(await principalCount('eu.amalit.ai')).toBe(0);
  });
});

describe('#10052 (e) a former root is also covered by the pattern', () => {
  it('us.amalit.ai is refused by the former-root rule first, in the same word as the new pattern would use', async () => {
    expect(isAmalitRoot('us.amalit.ai')).toBe(true); // the new pattern covers it too
    // The former-root rule answers first on both paths (the probe's and the mint's), so removing the pattern would not reopen it: the word is one.
    expect(await checkRootAvailable(db, 'us.amalit.ai')).toBe('taken');
    const former = await failureOf(() => mintPrincipal(db, { kind: 'org', name: 'us.amalit.ai' }));
    const inside = await failureOf(() => mintPrincipal(db, { kind: 'org', name: 'eu.amalit.ai' }));
    expect(former).toBeInstanceOf(RootNameTakenError);
    expect(inside).toBeInstanceOf(RootNameTakenError);
    expect(former!.message.replace('us.amalit.ai', 'eu.amalit.ai')).toBe(inside!.message);
  });
});

describe('#10052 (c) a name already held keeps working', () => {
  it('records a held name of the pattern (the ensure backfill), and its holder can rename away', async () => {
    const org = await db.organization.create({ data: { id: generateId(), name: 'Old', urn: 'eu.amalit.ai' } });
    await ensureOrgPrincipal(db, { id: org.id, urn: org.urn, principalId: org.principalId });
    expect(await principalCount('eu.amalit.ai')).toBe(1);
    expect(await checkRootAvailable(db, 'eu.amalit.ai')).toBe('taken'); // taken for everyone else
    const admin = await person('held-admin');
    await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
    await resolvers.Mutation.updateOrganization({}, { ref: org.id, urn: 'acme-free.test' }, ctxFor(admin.id));
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('acme-free.test');
  });

  it('an update that leaves a held organization root of the pattern as it is is not refused', async () => {
    const admin = await person('org-admin');
    const org = await orgHolding('a.b.amalit.eu', admin);
    await resolvers.Mutation.updateOrganization({}, { ref: org.id, name: 'Renamed display name' }, ctxFor(admin.id));
    await resolvers.Mutation.updateOrganization({}, { ref: org.id, urn: 'a.b.amalit.eu' }, ctxFor(admin.id));
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('a.b.amalit.eu');
  });
});
