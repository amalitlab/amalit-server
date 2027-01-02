/**
 * amalit-server#9896 (Holger's decision 9 on #9654; cor:urn:010:01): every root that starts with `amalit.` is refused to every claim, on every
 * server; only the platform organization's own rename to exactly `amalit.ai` may take it.
 *
 * What this pins:
 *   - the pattern: `amalit.` plus anything, in any letter case; `amalit`, `amalitlab` and `amalit-ai` are not covered (`x.amalit.ai` is, since #10052);
 *   - one shared predicate: the probe (`checkRootAvailable`, which the generated names and the availability check use) and the claim
 *     (`mintPrincipal`, which every door uses) answer 'taken' / `RootNameTakenError`, with and without a registry, and never a word that says
 *     "reserved";
 *   - every claiming door refuses: createOrganization, updateOrganization, the handle rename, a generated handle, the bootstrap service user;
 *     and a test lists the call sites of the pool's claim functions, so a new door that skips the predicate fails here;
 *   - the platform's own rename: recognized by the STORED current root alone (exactly the platform root, to exactly `amalit.ai`), never by the
 *     caller, a flag or a role; a platform admin acting for another organization, any other organization, and every other `amalit.*`
 *     name are refused; afterwards the old root is a former name, refused to everyone;
 *   - a name already held keeps working (the recording of it, the rename away from it, an update that leaves it).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { FORMER_ORG_ROOTS } from '../../shared/lib/urnScheme.js';
import { authNeeds } from '../../modules/auth/needs.js';
import {
  checkRootAvailable, ensureOrgPrincipal, ensureUserPrincipal, isAmalitRoot, mintPrincipal, RootNameTakenError,
} from '../../modules/auth/lib/principal/mintPrincipal.js';
import { generateUniqueHandle, isHandleTaken } from '../../modules/auth/lib/userHandle.js';
import { confirmClaimInTx, reportClaim, reserveRootClaim } from '../../modules/auth/lib/registry/claimedRoot.js';
import { mintServiceUser, BootstrapTokenError } from '../../modules/auth/admin/mint-bootstrap-token.js';
import { setRegistryClientForTests } from '../../modules/fed/lib/registryClient.js';
import { fillFedSlots } from '../../modules/fed/fill.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

// The platform's own root today, and the name it is renamed to. Written here as data: the server's code names neither.
const PLATFORM = 'hadronmemory.com';
const AMALIT = 'amalit.ai';

const ctxFor = (userId: string, roles: string[] = ['READER']): Context => ({ db, userId, roles }) as Context;
const failureOf = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { return e as Error & { extensions?: Record<string, unknown> }; } return null; };
const principalCount = (name: string) => db.principal.count({ where: { name: name.toLowerCase() } });

async function person(handle: string, roles: string[] = ['READER']) {
  const user = await db.user.create({ data: { id: generateId(), handle, roles: roles as never } });
  const principal = await db.principal.create({ data: { name: handle, kind: 'user', status: 'active' } });
  return db.user.update({ where: { id: user.id }, data: { principalId: principal.id } });
}

/** An organization holding `urn` with its principal, and `admin` as its administrator. */
async function orgHolding(urn: string, admin: { id: string }) {
  const principal = await db.principal.create({ data: { name: urn, kind: 'org', status: 'active' } });
  const org = await db.organization.create({ data: { id: generateId(), name: urn, urn, principalId: principal.id } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  return org;
}

const REFUSED = ['amalit.ai', 'Amalit.AI', 'AMALIT.AI', 'amalit.com', 'amalit.eu.example', 'amalit.a', 'amalit.ai.x', 'x.amalit.ai'];
const NEAR_MISSES = ['amalit', 'amalitlab', 'amalit-ai', 'amalitai.ai', 'us.amalit', 'ama.lit.ai'];

beforeEach(async () => { await cleanDb(db); });
afterEach(() => { vi.unstubAllEnvs(); setRegistryClientForTests(null); });

describe('#9896 the pattern', () => {
  it('is `amalit.` plus anything, in any letter case, and nothing else', () => {
    for (const n of REFUSED) expect(isAmalitRoot(n), n).toBe(true);
    for (const n of NEAR_MISSES) expect(isAmalitRoot(n), n).toBe(false);
  });
});

describe('#9896 the probe and the claim agree (an island)', () => {
  it('the probe answers taken for every amalit.* name and free for the near misses', async () => {
    for (const n of REFUSED) expect(await checkRootAvailable(db, n), n).toBe('taken');
    for (const n of NEAR_MISSES) expect(await checkRootAvailable(db, n), n).toBe('free');
    expect(await isHandleTaken(db, 'amalit.bot')).toBe(true);
    expect(await isHandleTaken(db, 'amalitbot')).toBe(false);
  });

  it('mintPrincipal refuses every amalit.* claim, user or org, with the typed taken error, and writes nothing', async () => {
    for (const kind of ['user', 'org'] as const) {
      for (const name of REFUSED) {
        const err = await failureOf(() => mintPrincipal(db, { kind, name }));
        expect(err, `${kind} ${name}`).toBeInstanceOf(RootNameTakenError);
        expect(err!.message, name).not.toMatch(/reserved/i);
        expect(await principalCount(name), name).toBe(0);
      }
      // The near misses are minted, one name per kind (a root is one name for either kind).
      for (const name of NEAR_MISSES.filter((n) => (kind === 'user') === (NEAR_MISSES.indexOf(n) % 2 === 0))) {
        await mintPrincipal(db, { kind, name });
        expect(await principalCount(name), name).toBe(1);
      }
    }
  });

  it('the refusal is the same answer as a held name: nothing tells a probe reserved from held', async () => {
    await mintPrincipal(db, { kind: 'user', name: 'held-name-x' });
    const held = await failureOf(() => mintPrincipal(db, { kind: 'org', name: 'held-name-x' }));
    const amalit = await failureOf(() => mintPrincipal(db, { kind: 'org', name: 'amalit.ai' }));
    expect(amalit).toBeInstanceOf(RootNameTakenError);
    expect(amalit!.message).toBe(held!.message.replace('held-name-x', 'amalit.ai'));
    expect(await checkRootAvailable(db, 'held-name-x')).toBe(await checkRootAvailable(db, 'amalit.ai'));
  });
});

describe('#9896 with a registry', () => {
  it('the same refusals hold when the server has joined one', async () => {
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
      for (const name of REFUSED) {
        expect(await checkRootAvailable(db, name), name).toBe('taken');
        await expect(mintPrincipal(db, { kind: 'org', name }), name).rejects.toBeInstanceOf(RootNameTakenError);
        await expect(mintPrincipal(db, { kind: 'user', name }), name).rejects.toBeInstanceOf(RootNameTakenError);
      }
      for (const name of NEAR_MISSES) expect(await checkRootAvailable(db, name), name).toBe('free');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('#9896 the platform\'s own rename with a registry', () => {
  it('succeeds at the registry too (the new root is reserved and confirmed there), while another organization is still refused', async () => {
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
      const admin = await person('reg-admin');
      // The platform organization as a server that joined a registry holds the root: claimed at the registry under its name, with the
      // principal, the organization row and the open claim made in one transaction and the commit reported after it, as any claim of a
      // root is (#10145: no raw write of the `urn`, which left the registry and the principal table on another name).
      const claim = await reserveRootClaim(PLATFORM);
      const platform = await db.$transaction(async (tx) => {
        const principal = await tx.principal.create({ data: { name: PLATFORM, kind: 'org', status: 'active' } });
        const org = await tx.organization.create({ data: { id: generateId(), name: 'Platform', urn: PLATFORM, principalId: principal.id } });
        await tx.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
        await confirmClaimInTx(tx, claim, { kind: 'org', principalId: principal.id });
        return org;
      });
      await reportClaim(db, claim);
      expect(fake.nameState(PLATFORM)).toBe('active');
      const other = await resolvers.Mutation.createOrganization({}, { name: 'Other', urn: 'otherreg' }, ctxFor(admin.id)) as { id: string };
      expect(fake.nameState(AMALIT)).toBe('free'); // before: nothing holds or has reserved it
      const refused = await failureOf(() => resolvers.Mutation.updateOrganization({}, { ref: other.id, urn: AMALIT }, ctxFor(admin.id)));
      expect(refused?.extensions?.code).toBe('CONFLICT');
      // The pool refuses after the rename reserved the name at the registry, and the reservation is given back: exactly free, not reserved.
      expect(fake.nameState(AMALIT)).toBe('free');
      expect(await principalCount(AMALIT)).toBe(0);
      expect((await db.organization.findUniqueOrThrow({ where: { id: other.id } })).urn).toBe('otherreg');
      await resolvers.Mutation.updateOrganization({}, { ref: platform.id, urn: AMALIT }, ctxFor(admin.id));
      expect((await db.organization.findUniqueOrThrow({ where: { id: platform.id } })).urn).toBe(AMALIT);
      expect(fake.nameState(AMALIT)).toBe('active');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('#9896 every claiming door refuses', () => {
  it('createOrganization refuses amalit.ai, amalit.com and amalit.eu.example with CONFLICT and creates nothing', async () => {
    const owner = await person('owner');
    for (const urn of ['amalit.ai', 'amalit.com', 'amalit.eu.example']) {
      const err = await failureOf(() => resolvers.Mutation.createOrganization({}, { name: 'X', urn }, ctxFor(owner.id)));
      expect(err?.extensions?.code, urn).toBe('CONFLICT');
      expect(err?.message, urn).not.toMatch(/reserved/i);
    }
    // An upper-case root never reaches the pool (the org-root rule refuses it first): still a refusal, nothing created.
    const upper = await failureOf(() => resolvers.Mutation.createOrganization({}, { name: 'X', urn: 'Amalit.AI' }, ctxFor(owner.id)));
    expect(upper?.name).toBe('UrnParseError'); // the org-root grammar refuses upper case before the pool is asked
    expect(upper?.message).toMatch(/must be lowercase/);
    expect(await db.organization.count()).toBe(0);
    await resolvers.Mutation.createOrganization({}, { name: 'Y', urn: 'amalitlab.com' }, ctxFor(owner.id));
    expect(await principalCount('amalitlab.com')).toBe(1);
  });

  it('updateOrganization refuses a rename of an ordinary organization to any amalit.* name, its own admin or not', async () => {
    const admin = await person('org-admin');
    const org = await orgHolding('acme.test', admin);
    for (const urn of ['amalit.ai', 'amalit.com', 'amalit.eu.example']) {
      const err = await failureOf(() => resolvers.Mutation.updateOrganization({}, { ref: org.id, urn }, ctxFor(admin.id)));
      expect(err?.extensions?.code, urn).toBe('CONFLICT');
    }
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('acme.test');
    expect(await principalCount('amalit.ai')).toBe(0);
  });

  it('the handle rename (updateMyProfile) refuses amalit.bot in any case, and takes amalitbot', async () => {
    // A user handle has no dot (`normalizeHandle`), so no handle can start with `amalit.`: the door refuses on the grammar before the
    // pool is asked, and the pool's own refusal (above) is the backstop behind it. Either way the claim fails and nothing changes.
    const user = await person('plain-user');
    for (const handle of ['amalit.bot', 'Amalit.Bot', 'AMALIT.AI']) {
      const err = await failureOf(() => resolvers.Mutation.updateMyProfile({}, { handle }, ctxFor(user.id)));
      expect(err?.name, handle).toBe('UrnParseError'); // the handle grammar has no dot
      expect(err?.message, handle).toMatch(/must not contain a "."/);
    }
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).handle).toBe('plain-user');
    expect(await principalCount('amalit.bot')).toBe(0);
    await resolvers.Mutation.updateMyProfile({}, { handle: 'amalitbot' }, ctxFor(user.id));
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).handle).toBe('amalitbot');
  });

  it('a generated handle never starts with amalit.', async () => {
    for (const seeds of [['amalit.ai'], ['Amalit.AI', 'amalit.com'], ['amalit']]) {
      for (let i = 0; i < 3; i++) expect(isAmalitRoot(await generateUniqueHandle(db, { seeds })), seeds.join()).toBe(false);
    }
  });

  it('the bootstrap service user is refused an amalit.* handle as taken, and a near miss is created', async () => {
    const err = await failureOf(() => mintServiceUser(db, { handle: 'amalit.svc' }));
    expect(err).toBeInstanceOf(BootstrapTokenError);
    expect(err!.message).toMatch(/not a legal handle|already taken/); // a handle has no dot; either refusal stops the creation
    expect(await db.user.count()).toBe(0);
    expect((await mintServiceUser(db, { handle: 'amalitsvc' })).user.handle).toBe('amalitsvc');
  });
});

describe('#9896 the platform organization\'s own rename', () => {
  /** The platform organization: it holds the platform root today, as the server that moved it does. */
  async function platformOrg() {
    const admin = await person('platform-admin');
    const org = await orgHolding(PLATFORM, admin);
    return { admin, org };
  }

  it('renames to exactly amalit.ai by the ordinary rename: the new root is minted, the old one is released and stays refused', async () => {
    const { admin, org } = await platformOrg();
    await resolvers.Mutation.updateOrganization({}, { ref: org.id, urn: AMALIT }, ctxFor(admin.id));
    const after = await db.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect(after.urn).toBe(AMALIT);
    expect((await db.principal.findUniqueOrThrow({ where: { name: AMALIT } })).status).toBe('active');
    expect((await db.principal.findUniqueOrThrow({ where: { name: PLATFORM } })).status).toBe('released');
    // Afterwards the old root is a former name: refused to everyone, the organization included; and amalit.ai is now held.
    expect(await checkRootAvailable(db, PLATFORM)).toBe('taken');
    const other = await person('someone');
    await expect(mintPrincipal(db, { kind: 'org', name: PLATFORM })).rejects.toBeInstanceOf(RootNameTakenError);
    const back = await failureOf(() => resolvers.Mutation.updateOrganization({}, { ref: org.id, urn: PLATFORM }, ctxFor(admin.id)));
    expect(back?.extensions?.code).toBe('CONFLICT');
    expect((await failureOf(() => resolvers.Mutation.createOrganization({}, { name: 'Z', urn: AMALIT }, ctxFor(other.id))))?.extensions?.code).toBe('CONFLICT');
  });

  it('is recognized by the stored current root only: no caller, role or flag decides it', async () => {
    const { org } = await platformOrg();
    // A platform administrator (the ADMIN role) who is not a member of the platform organization renames ANOTHER organization: refused.
    const root = await person('root-admin', ['ADMIN']);
    const acme = await orgHolding('acme.test', root);
    const err = await failureOf(() => resolvers.Mutation.updateOrganization({}, { ref: acme.id, urn: AMALIT }, ctxFor(root.id, ['ADMIN'])));
    expect(err?.extensions?.code).toBe('CONFLICT');
    expect((await db.organization.findUniqueOrThrow({ where: { id: acme.id } })).urn).toBe('acme.test');
    // The platform organization's own administrator renaming a different organization: refused too.
    const platformAdmin = (await db.orgMember.findFirstOrThrow({ where: { organizationId: org.id } })).userId;
    await db.orgMember.create({ data: { organizationId: acme.id, userId: platformAdmin, role: 'ADMIN' } });
    const err2 = await failureOf(() => resolvers.Mutation.updateOrganization({}, { ref: acme.id, urn: AMALIT }, ctxFor(platformAdmin)));
    expect(err2?.extensions?.code).toBe('CONFLICT');
    expect(await principalCount(AMALIT)).toBe(0);
  });

  it('is only that one target: amalit.com, us.amalit.ai and every other amalit.* name stay refused to the platform organization', async () => {
    const { admin, org } = await platformOrg();
    for (const urn of ['amalit.com', 'amalit.eu.example', 'us.amalit.ai', 'amalit.ai.x']) {
      const err = await failureOf(() => resolvers.Mutation.updateOrganization({}, { ref: org.id, urn }, ctxFor(admin.id)));
      expect(err?.extensions?.code, urn).toBe('CONFLICT');
    }
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe(PLATFORM);
    // And the mint itself takes no word from the caller: amalit.ai by a plain claim is refused though the platform exists.
    await expect(mintPrincipal(db, { kind: 'org', name: AMALIT })).rejects.toBeInstanceOf(RootNameTakenError);
  });

  it('the ordinary rename\'s own checks are not relaxed: a non-administrator of the platform organization is refused', async () => {
    const { org } = await platformOrg();
    const member = await person('just-a-member');
    await db.orgMember.create({ data: { organizationId: org.id, userId: member.id, role: 'READER' } });
    const err = await failureOf(() => resolvers.Mutation.updateOrganization({}, { ref: org.id, urn: AMALIT }, ctxFor(member.id)));
    expect(err?.extensions?.code).toBe('FORBIDDEN');
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe(PLATFORM);
    expect(await principalCount(AMALIT)).toBe(0);
  });
});

describe('#9896 the pool\'s own reading of renamingOrganizationId (it is not a permission)', () => {
  const adminOf = () => person('pool-admin');

  it('allows exactly: kind org, name amalit.ai, and an organization whose STORED root is the platform\'s', async () => {
    const platform = await orgHolding(PLATFORM, await adminOf());
    const ok = await mintPrincipal(db, { kind: 'org', name: AMALIT, renamingOrganizationId: platform.id });
    expect(ok.id).toBeTruthy();
    expect(await principalCount(AMALIT)).toBe(1);
  });

  it.each(['AMALIT.AI', 'Amalit.Ai'])('accepts %s for the platform organization\'s id: the name is lower-cased before it is judged, so it is amalit.ai (#10145)', async (name) => {
    const platform = await orgHolding(PLATFORM, await adminOf());
    const ok = await mintPrincipal(db, { kind: 'org', name, renamingOrganizationId: platform.id });
    expect(ok.id).toBeTruthy();
    expect(await principalCount(AMALIT)).toBe(1);
    expect((await db.principal.findUniqueOrThrow({ where: { id: ok.id } })).name).toBe(AMALIT); // stored lower case
  });

  it('refuses every other pairing with the typed taken error and writes nothing', async () => {
    const platform = await orgHolding(PLATFORM, await adminOf());
    const ordinary = await orgHolding('ordinary.test', await person('pool-admin-2'));
    const cases: Array<[string, Parameters<typeof mintPrincipal>[1]]> = [
      ['kind user with the platform id', { kind: 'user', name: AMALIT, renamingOrganizationId: platform.id }],
      ['an ordinary organization\'s id', { kind: 'org', name: AMALIT, renamingOrganizationId: ordinary.id }],
      ['a nonexistent id', { kind: 'org', name: AMALIT, renamingOrganizationId: 'no-such-org' }],
      ['an empty id', { kind: 'org', name: AMALIT, renamingOrganizationId: '' }],
      ['another amalit.* name with the platform id', { kind: 'org', name: 'amalit.com', renamingOrganizationId: platform.id }],
      ['the former root us.amalit.ai with the platform id', { kind: 'org', name: 'us.amalit.ai', renamingOrganizationId: platform.id }],
      // Refused for the id, not for the letter case: `mintUnder` lower-cases the name first, so this is `amalit.ai` with an ordinary organization's
      // id. The upper-case name with the platform's id is pinned as accepted below.
      ['the upper-case name with an ordinary organization\'s id (refused for the id, not the case)', { kind: 'org', name: 'AMALIT.AI', renamingOrganizationId: ordinary.id }],
    ];
    for (const [label, opts] of cases) {
      await expect(mintPrincipal(db, opts), label).rejects.toBeInstanceOf(RootNameTakenError);
    }
    expect(await principalCount(AMALIT)).toBe(0);
    expect(await principalCount('amalit.com')).toBe(0);
  });

  it('a soft-deleted organization holding the platform root is refused', async () => {
    const platform = await orgHolding(PLATFORM, await adminOf());
    await db.organization.update({ where: { id: platform.id }, data: { deletedAt: new Date() } });
    await expect(mintPrincipal(db, { kind: 'org', name: AMALIT, renamingOrganizationId: platform.id })).rejects.toBeInstanceOf(RootNameTakenError);
    expect(await principalCount(AMALIT)).toBe(0);
  });

  it('a db without the organization table is refused (fail closed)', async () => {
    const platform = await orgHolding(PLATFORM, await adminOf());
    await expect(mintPrincipal({ principal: db.principal } as never, { kind: 'org', name: AMALIT, renamingOrganizationId: platform.id })).rejects.toBeInstanceOf(RootNameTakenError);
  });

  it('the rule reads the platform\'s root from the move table: exactly one, the root the parser reads the former name as', () => {
    expect([...new Set(FORMER_ORG_ROOTS.values())]).toEqual([PLATFORM]);
  });

  it('only the organization rename passes the id, and nothing else in src or scripts names the option', () => {
    const root = fileURLToPath(new URL('../../..', import.meta.url));
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === 'generated' || name === 'node_modules') continue;
        const full = join(dir, name);
        if (statSync(full).isDirectory()) { walk(full); continue; }
        if (!/\.(ts|mjs)$/.test(name) || name.endsWith('.test.ts')) continue;
        if (/\brenamingOrganizationId\b/.test(readFileSync(full, 'utf8'))) hits.push(relative(root, full).split(sep).join('/'));
      }
    };
    walk(join(root, 'src')); walk(join(root, 'scripts'));
    expect(hits.sort()).toEqual([
      'src/modules/auth/lib/org/organizationRenameGate.ts', // the rename preview's gate hands the organization it previews to the probe (#10026)
      'src/modules/auth/lib/org/renameOrganizationRoot.ts',
      'src/modules/auth/lib/principal/mintPrincipal.ts',
    ]);
  });

  // #10145: `isPlatformOwnRename` reads the organization's row with a plain `findUnique`, which is sound only because the organization's row is
  // already locked by whoever renames it. The doc on that function names the callers; this keeps the doc true. A textual pin: each call, in any
  // spelling of its first argument, must sit in a transaction (after comments are stripped) that selects THIS call's `organizationId` FOR UPDATE.
  it('every call of renameOrganizationRootInTx follows a FOR UPDATE of the organization it renames, in its own transaction, and these are all the calls', () => {
    const root = fileURLToPath(new URL('../../..', import.meta.url));
    const calls: string[] = [];
    const unlocked: string[] = [];
    const stripComments = (t: string) => t.replace(/\/\*[^]*?\*\//g, (c) => c.replace(/[^\n]/g, ' ')).replace(/\/\/[^\n]*/g, (c) => ' '.repeat(c.length));
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === 'generated' || name === 'node_modules') continue;
        const full = join(dir, name);
        if (statSync(full).isDirectory()) { walk(full); continue; }
        if (!/\.(ts|mjs)$/.test(name) || name.endsWith('.test.ts')) continue;
        const text = stripComments(readFileSync(full, 'utf8'));
        const file = relative(root, full).split(sep).join('/');
        // Every call, whatever the first argument is called; the definition (`function renameOrganizationRootInTx`) is not a call.
        for (const m of text.matchAll(/(?<!function\s)\brenameOrganizationRootInTx\s*[(<]/g)) {
          calls.push(file);
          const before = text.slice(0, m.index);
          const opener = Math.max(before.lastIndexOf('$transaction('), before.lastIndexOf('withClaimedRoot('));
          const id = /organizationId:\s*([\w.]+)/.exec(text.slice(m.index, m.index + 600))?.[1];
          const lock = id === undefined ? null : new RegExp(`FROM organizations WHERE id = \\$\\{${id.replace(/\./g, '\\.')}\\} FOR UPDATE`);
          if (!lock || !lock.test(before.slice(opener))) unlocked.push(`${file}@${m.index}`);
        }
      }
    };
    walk(join(root, 'src')); walk(join(root, 'scripts'));
    expect(calls.sort()).toEqual([
      'src/modules/auth/api/graphql/schema/resolvers.mutation.org.ts',
      'src/modules/fed/lib/registryRename.ts',
      'src/modules/fed/lib/reportOpenClaim.ts',
      'src/modules/fed/lib/reportOpenClaim.ts',
    ]);
    expect(unlocked).toEqual([]);
  });
});

describe('#9896 a name already held keeps working', () => {
  it('recording a held amalit.* user handle or org root still works (the ensure* backfills), and the holder can rename away', async () => {
    const user = await db.user.create({ data: { id: generateId(), handle: 'amalit.old', roles: ['READER'] } });
    await ensureUserPrincipal(db, user);
    expect(await principalCount('amalit.old')).toBe(1);
    const org = await db.organization.create({ data: { id: generateId(), name: 'Old', urn: 'amalit.old.com' } });
    await ensureOrgPrincipal(db, { id: org.id, urn: org.urn, principalId: org.principalId });
    expect(await principalCount('amalit.old.com')).toBe(1);
    // Taken for everyone else, and the holder renames away.
    expect(await checkRootAvailable(db, 'amalit.old')).toBe('taken');
    const holder = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    await resolvers.Mutation.updateMyProfile({}, { handle: 'fresh-name' }, ctxFor(holder.id));
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).handle).toBe('fresh-name');
  });

  it('an update that leaves a held amalit.* organization root as it is is not refused', async () => {
    const admin = await person('org-admin');
    const org = await orgHolding('amalit.old.com', admin);
    await resolvers.Mutation.updateOrganization({}, { ref: org.id, name: 'Renamed display name' }, ctxFor(admin.id));
    await resolvers.Mutation.updateOrganization({}, { ref: org.id, urn: 'amalit.old.com' }, ctxFor(admin.id));
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('amalit.old.com');
  });
});

describe('#9896 the seed and a fresh stack', () => {
  it('the seed names the platform organization platform-co: no amalit.* root, so the guard never touches it', async () => {
    const src = readFileSync(fileURLToPath(new URL('../../../prisma/seed.ts', import.meta.url)), 'utf8');
    const roots = [...src.matchAll(/urn:\s*'([^'$]+)'/g)].map((m) => m[1]!);
    expect(roots).toContain('platform-co');
    for (const r of roots) expect(isAmalitRoot(r), r).toBe(false);
    for (const r of roots.filter((x) => !x.includes(':'))) expect(await checkRootAvailable(db, r), r).toBe('free');
  });
});

describe('#9896 who calls the pool\'s claim functions', () => {
  it('only the doors listed here claim a root; a new door must go through the shared predicate and be added', () => {
    const top = fileURLToPath(new URL('../../..', import.meta.url));
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === 'generated' || name === 'node_modules') continue;
        const full = join(dir, name);
        if (statSync(full).isDirectory()) { walk(full); continue; }
        if (!/\.(ts|mjs)$/.test(name) || name.endsWith('.test.ts') || full.includes('/test/')) continue;
        // Comments are not calls: a doc line that names the function must not move the count.
        const src = readFileSync(full, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        const n = (src.match(/\b(?:mintPrincipal|checkRootAvailable)\s*\(/g) ?? []).length;
        if (n > 0) hits.push(`${relative(top, full).split(sep).join('/')}:${n}`);
      }
    };
    walk(join(top, 'src')); walk(join(top, 'scripts'));
    expect(hits.sort()).toEqual([
      'src/modules/auth/api/graphql/schema/resolvers.mutation.org.ts:1', // createOrganization
      'src/modules/auth/lib/org/organizationRenameGate.ts:1', // the rename preview's probe (#9898): `checkRootAvailable`, so an amalit.* root reads taken, as the mint refuses it
      'src/modules/auth/lib/org/renameOrganizationRoot.ts:1', // updateOrganization and the open-claims job
      'src/modules/auth/lib/principal/mintPrincipal.ts:4', // the pool: the probe's and the claim's definitions, and the ensure* recordings' call
      'src/modules/auth/lib/user/createLinkedUser.ts:1', // S8b (#8933): an account from a link; `mintPrincipal`, so the pool's predicate refuses an amalit.* root
      'src/modules/auth/lib/user/renameUserHandle.ts:1', // the handle rename
      'src/modules/auth/lib/userHandle.ts:1', // the probe behind generated names and the availability check
    ]);
  });
});
