/**
 * #8946 (QAHQ = a, cor:urn:010:01): no person or org claims a root that starts with `tmp-`.
 *
 * What this pins, door by door:
 *   - the probe (`checkRootAvailable`) and the mint (`mintPrincipal`) agree, on the lower-cased name, and refuse with the
 *     same typed `RootNameTakenError` / `CONFLICT` as a reserved word; a bare `tmp-` is 'invalid'; `tmpx`, `tmp` and
 *     `tm-p-x` are not refused;
 *   - the server's own temporary handle goes through `mintTemporaryPrincipal` and nowhere else: the public door refuses the
 *     very name the seam mints, and the seam mints nothing without the prefix;
 *   - the refusal is at the CLAIM doors, not in the pool: a user whose handle is already `tmp-old` and has no principal row
 *     still gets one (`ensureUserPrincipal`, `ensureUserHandle`), and so does such an org (`ensureOrgPrincipal`);
 *   - a handle or org rename to a `tmp-` name is refused, a rename AWAY from `tmp-old` is allowed, and an update that leaves
 *     the held name unchanged is not refused;
 *   - a handle derived from a seed that would start with `tmp-` drops the stem, so a sign-up succeeds (Google pinned), and the
 *     bootstrap service user's claim is refused.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative, sep } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { UrnParseError } from '../../shared/lib/urn.js';
import {
  checkRootAvailable, ensureOrgPrincipal, ensureUserPrincipal, isTmpRoot, mintPrincipal, mintTemporaryPrincipal,
  RESERVED_ROOT_NAMES, RootNameInvalidError, RootNameTakenError,
} from '../../modules/auth/lib/principal/mintPrincipal.js';
import { ensureUserHandle, generateUniqueHandle, isHandleTaken } from '../../modules/auth/lib/userHandle.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { resolveGoogleUser } from '../../modules/auth/auth/google.js';
import { BootstrapTokenError, mintServiceUser } from '../../modules/auth/admin/mint-bootstrap-token.js';

beforeEach(async () => {
  await cleanDb(db);
});

const ctxFor = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const failureOf = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { return e as Error & { extensions?: Record<string, unknown> }; } return null; };
/** The library's refusal of a new claim: a `UrnParseError`, which `formatError` answers as BAD_USER_INPUT (formatError.test.ts). */
const expectReservedPrefixRefusal = (err: Error | null, name: string) => {
  expect(err, name).toBeInstanceOf(UrnParseError);
  expect((err as UrnParseError).reason, name).toBe('reserved-word-slug');
};
const principalCount = (name: string) => db.principal.count({ where: { name: name.toLowerCase() } });

/** A user that already holds `handle` and has its principal row (a `tmp-` root that exists today). */
async function holder(handle: string) {
  const user = await db.user.create({ data: { id: generateId(), handle, roles: ['READER'] } });
  const principal = await db.principal.create({ data: { name: handle, kind: 'user', status: 'active' } });
  return db.user.update({ where: { id: user.id }, data: { principalId: principal.id } });
}

describe('#8946 the prefix test', () => {
  it('isTmpRoot is the lower-cased prefix test and nothing else', () => {
    for (const n of ['tmp-x', 'TMP-x', 'Tmp-X.com', 'tmp-', 'tmp-a-b']) expect(isTmpRoot(n), n).toBe(true);
    for (const n of ['tmpx', 'tmp', 'tm-p-x', 'x-tmp-y', 'atmp-x', '']) expect(isTmpRoot(n), n).toBe(false);
  });
});

describe('#8946 the probe and the claim mint agree', () => {
  it('answers taken for tmp-x and TMP-x, invalid for a bare tmp-, taken for tmp-x.com, and free for the near misses', async () => {
    expect(await checkRootAvailable(db, 'tmp-x')).toBe('taken');
    expect(await checkRootAvailable(db, 'TMP-x')).toBe('taken');
    expect(await checkRootAvailable(db, 'Tmp-X')).toBe('taken');
    expect(await checkRootAvailable(db, 'tmp-x.com')).toBe('taken');
    expect(await checkRootAvailable(db, 'tmp-')).toBe('invalid');
    for (const free of ['tmpx', 'tmp', 'tm-p-x', 'xtmp-y']) expect(await checkRootAvailable(db, free), free).toBe('free');
    expect(await isHandleTaken(db, 'tmp-x')).toBe(true);
    expect(await isHandleTaken(db, 'tmpx')).toBe(false);
  });

  it('mintPrincipal refuses a tmp- claim with the typed taken error for either kind, in any case, and writes nothing', async () => {
    for (const [kind, name] of [['user', 'tmp-x'], ['user', 'TMP-x'], ['org', 'tmp-x.com'], ['org', 'Tmp-X.COM']] as const) {
      await expect(mintPrincipal(db, { kind, name }), name).rejects.toBeInstanceOf(RootNameTakenError);
      expect(await principalCount(name), name).toBe(0);
    }
    await expect(mintPrincipal(db, { kind: 'user', name: 'tmp-' })).rejects.toBeInstanceOf(RootNameInvalidError);
  });

  it('mintPrincipal still mints the names next to the prefix', async () => {
    for (const name of ['tmpx', 'tmp', 'tm-p-x']) {
      await mintPrincipal(db, { kind: 'user', name });
      expect(await principalCount(name), name).toBe(1);
    }
  });

  it('the refusal is the same typed error as a reserved word, apart from the name', async () => {
    const reserved = [...RESERVED_ROOT_NAMES][0]!;
    const a = await failureOf(() => mintPrincipal(db, { kind: 'user', name: reserved }));
    const b = await failureOf(() => mintPrincipal(db, { kind: 'user', name: 'tmp-x' }));
    expect(a).toBeInstanceOf(RootNameTakenError);
    expect(b).toBeInstanceOf(RootNameTakenError);
    expect(b!.message).toBe(a!.message.replace(reserved, 'tmp-x'));
  });
});

describe('#8946 the internal seam for the server\'s own temporary handles', () => {
  it('mints a tmp-<code>-… root of either kind, which the public door refuses', async () => {
    const user = await mintTemporaryPrincipal(db, { kind: 'user', name: 'tmp-a1b2c3-d4' });
    const org = await mintTemporaryPrincipal(db, { kind: 'org', name: 'TMP-a1b2c3-d5.test' });
    expect(user.id).toBeTruthy();
    expect(org.id).toBeTruthy();
    expect(await principalCount('tmp-a1b2c3-d5.test')).toBe(1); // stored lower-cased
    expect(await checkRootAvailable(db, 'tmp-a1b2c3-d4')).toBe('taken');
    await expect(mintPrincipal(db, { kind: 'user', name: 'tmp-a1b2c3-d6' })).rejects.toBeInstanceOf(RootNameTakenError);
  });

  it('mints nothing without the prefix: a caller\'s bug is a plain error, not a typed refusal', async () => {
    const err = await failureOf(() => mintTemporaryPrincipal(db, { kind: 'user', name: 'plain-name' }));
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RootNameTakenError);
    expect(err!.message).toMatch(/does not start with "tmp-"/);
    expect(await principalCount('plain-name')).toBe(0);
  });

  it('still refuses a name that is already claimed and an illegal one', async () => {
    await mintTemporaryPrincipal(db, { kind: 'user', name: 'tmp-dup-1' });
    await expect(mintTemporaryPrincipal(db, { kind: 'org', name: 'TMP-DUP-1' })).rejects.toBeInstanceOf(RootNameTakenError);
    await expect(mintTemporaryPrincipal(db, { kind: 'user', name: 'tmp-' })).rejects.toBeInstanceOf(RootNameInvalidError);
    await expect(mintTemporaryPrincipal(db, { kind: 'user', name: 'tmp-bad name' })).rejects.toBeInstanceOf(RootNameInvalidError);
  });
});

describe('#8946 a root that already starts with tmp- keeps working', () => {
  it('a user whose handle is tmp-old and has no principal row still gets one (ensureUserPrincipal)', async () => {
    const user = await db.user.create({ data: { id: generateId(), handle: 'tmp-old', roles: ['READER'] } });
    expect(user.principalId).toBeNull();
    await ensureUserPrincipal(db, user);
    const after = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.principalId).not.toBeNull();
    expect((await db.principal.findUniqueOrThrow({ where: { id: after.principalId! } })).name).toBe('tmp-old');
    // Idempotent, and the name is now claimed for everyone else.
    await ensureUserPrincipal(db, after);
    expect(await principalCount('tmp-old')).toBe(1);
    expect(await checkRootAvailable(db, 'tmp-old')).toBe('taken');
  });

  it('the lazy backfill through ensureUserHandle (a memory or app owner) records tmp-old and returns it', async () => {
    const user = await db.user.create({ data: { id: generateId(), handle: 'TMP-Old', roles: ['READER'] } });
    expect(await ensureUserHandle(db, user.id)).toBe('tmp-old');
    expect(await principalCount('tmp-old')).toBe(1);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).principalId).not.toBeNull();
  });

  it('an org whose root is tmp-old.com and has no principal row still gets one (ensureOrgPrincipal)', async () => {
    const org = await db.organization.create({ data: { id: generateId(), name: 'Old', urn: 'tmp-old.com' } });
    await ensureOrgPrincipal(db, { id: org.id, urn: org.urn, principalId: org.principalId });
    expect(await principalCount('tmp-old.com')).toBe(1);
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).principalId).not.toBeNull();
  });

  it('a held mint is only a recording: it still refuses an illegal name and a claimed one', async () => {
    await expect(mintPrincipal(db, { kind: 'user', name: 'tmp-', held: true })).rejects.toBeInstanceOf(RootNameInvalidError);
    await mintPrincipal(db, { kind: 'user', name: 'tmp-held', held: true });
    await expect(mintPrincipal(db, { kind: 'org', name: 'tmp-held', held: true })).rejects.toBeInstanceOf(RootNameTakenError);
  });
});

describe('#8946 the handle rename door (updateMyProfile)', () => {
  // #8959 (urn-lib-js 0.2.0): the library refuses the prefix before the pool is asked, so a new claim answers
  // BAD_USER_INPUT / `reserved-word-slug` (as `hrn` and `server` do), no longer CONFLICT "already taken": the name is not taken.
  it('refuses a rename to another tmp- name, in any case, with the library refusal (UrnParseError) and no change', async () => {
    const user = await holder('tmp-old');
    for (const handle of ['tmp-new', 'TMP-NEW', 'Tmp-new']) {
      const err = await failureOf(() => resolvers.Mutation.updateMyProfile({}, { handle }, ctxFor(user.id)));
      expectReservedPrefixRefusal(err, handle);
    }
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).handle).toBe('tmp-old');
    expect(await principalCount('tmp-new')).toBe(0);
  });

  it('refuses a plain user the same claim', async () => {
    const user = await holder('plain-user');
    const err = await failureOf(() => resolvers.Mutation.updateMyProfile({}, { handle: 'tmp-pick' }, ctxFor(user.id)));
    expectReservedPrefixRefusal(err, 'tmp-pick');
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).handle).toBe('plain-user');
  });

  it('allows a rename away from tmp-old, and releases the old name', async () => {
    const user = await holder('tmp-old');
    await resolvers.Mutation.updateMyProfile({}, { handle: 'fresh-name' }, ctxFor(user.id));
    const after = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.handle).toBe('fresh-name');
    expect((await db.principal.findUniqueOrThrow({ where: { name: 'tmp-old' } })).status).toBe('released');
  });

  it('does not refuse an update that leaves the held tmp- handle as it is', async () => {
    const user = await holder('tmp-old');
    await resolvers.Mutation.updateMyProfile({}, { name: 'A new name' }, ctxFor(user.id));
    await resolvers.Mutation.updateMyProfile({}, { name: 'Again', handle: 'tmp-old' }, ctxFor(user.id));
    const after = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.handle).toBe('tmp-old');
    expect(after.name).toBe('Again');
    expect((await db.principal.findUniqueOrThrow({ where: { name: 'tmp-old' } })).status).toBe('active');
  });
});

describe('#8946 the org doors (createOrganization, updateOrganization)', () => {
  it('createOrganization refuses tmp-x.com with the library refusal (UrnParseError), creates no org, and still takes tmpx.com', async () => {
    const owner = await holder('owner');
    const err = await failureOf(() => resolvers.Mutation.createOrganization({}, { name: 'X', urn: 'tmp-x.com' }, ctxFor(owner.id)));
    expectReservedPrefixRefusal(err, 'tmp-x.com');
    // An upper-case org root never reaches the pool: the existing lower-case rule refuses it first (the pool's own case
    // handling for an org mint is pinned above).
    expect(await failureOf(() => resolvers.Mutation.createOrganization({}, { name: 'X', urn: 'TMP-X.com' }, ctxFor(owner.id)))).not.toBeNull();
    expect(await db.organization.count()).toBe(0);
    expect(await principalCount('tmp-x.com')).toBe(0);
    await resolvers.Mutation.createOrganization({}, { name: 'Y', urn: 'tmpx.com' }, ctxFor(owner.id));
    expect(await principalCount('tmpx.com')).toBe(1);
  });

  async function oldOrg() {
    const owner = await holder('owner');
    const principal = await db.principal.create({ data: { name: 'tmp-old.com', kind: 'org', status: 'active' } });
    const org = await db.organization.create({ data: { id: generateId(), name: 'Old', urn: 'tmp-old.com', principalId: principal.id } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
    return { owner, org };
  }

  it('updateOrganization refuses a rename to another tmp- root, and allows a rename away from tmp-old.com', async () => {
    const { owner, org } = await oldOrg();
    const err = await failureOf(() => resolvers.Mutation.updateOrganization({}, { ref: org.id, urn: 'tmp-new.com' }, ctxFor(owner.id)));
    expectReservedPrefixRefusal(err, 'tmp-new.com');
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('tmp-old.com');

    await resolvers.Mutation.updateOrganization({}, { ref: org.id, urn: 'plain.com' }, ctxFor(owner.id));
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('plain.com');
    expect((await db.principal.findUniqueOrThrow({ where: { name: 'tmp-old.com' } })).status).toBe('released');
  });

  it('updateOrganization does not refuse an update that leaves the held tmp- root as it is', async () => {
    const { owner, org } = await oldOrg();
    await resolvers.Mutation.updateOrganization({}, { ref: org.id, name: 'Renamed display name' }, ctxFor(owner.id));
    await resolvers.Mutation.updateOrganization({}, { ref: org.id, urn: 'tmp-old.com' }, ctxFor(owner.id));
    const after = await db.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect(after.urn).toBe('tmp-old.com');
    expect(after.name).toBe('Renamed display name');
  });
});

describe('#8946 a derived handle drops the stem rather than fail', () => {
  it('a seed tmp-x yields a free handle that does not start with tmp-', async () => {
    const handle = await generateUniqueHandle(db, { seeds: ['tmp-x'] });
    expect(isTmpRoot(handle)).toBe(false);
    expect(await isHandleTaken(db, handle)).toBe(false);
    // Every attempt falls back to a bare random handle, never a tmp- stem plus a suffix.
    for (let i = 0; i < 5; i++) expect(isTmpRoot(await generateUniqueHandle(db, { seeds: ['TMP-X'] }))).toBe(false);
  });

  it('a seed tmp whose own handle is taken drops the stem too, where tmp- plus a suffix would be refused', async () => {
    await mintPrincipal(db, { kind: 'user', name: 'tmp' });
    const handle = await generateUniqueHandle(db, { seeds: ['tmp'] });
    expect(isTmpRoot(handle)).toBe(false);
    expect(handle).not.toBe('tmp');
    expect(await isHandleTaken(db, handle)).toBe(false);
  });

  it('a seed that is free and not tmp- still keeps its readable stem when it collides', async () => {
    await mintPrincipal(db, { kind: 'user', name: 'ada' });
    const handle = await generateUniqueHandle(db, { seeds: ['ada'] });
    expect(handle).toMatch(/^ada-[0-9a-f]{8}$/);
  });

  it('a Google sign-up whose name and email would derive tmp-x gets a handle without the prefix', async () => {
    const user = await resolveGoogleUser({
      sub: 'g-sub-tmp', email: 'tmp-x@example.com', emailVerified: true, name: 'tmp-x', picture: null, authTime: null,
    });
    expect(isTmpRoot(user.handle)).toBe(false);
    expect(await principalCount(user.handle)).toBe(1);
    expect(await db.user.count()).toBe(1);
  });
});

describe('#8946 the bootstrap service user passes through the probe', () => {
  it('refuses a tmp- handle and creates nothing; a near miss is created', async () => {
    const err = await failureOf(() => mintServiceUser(db, { handle: 'tmp-svc' }));
    expect(err).toBeInstanceOf(BootstrapTokenError);
    // #8959: the strict handle check (`normalizeHandle`) now refuses the prefix before the pool probe is reached.
    expect(err!.message).toMatch(/not a legal handle/);
    expect(await db.user.count()).toBe(0);
    expect(await principalCount('tmp-svc')).toBe(0);
    const ok = await mintServiceUser(db, { handle: 'tmpsvc' });
    expect(ok.user.handle).toBe('tmpsvc');
  });
});

describe('#8946 who may record a held name', () => {
  it('only the two ensure* backfills in the pool pass `held: true`; no resolver, sign-up or tool does', () => {
    const root = fileURLToPath(new URL('../..', import.meta.url));
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === 'generated' || name === 'node_modules') continue;
        const full = join(dir, name);
        if (statSync(full).isDirectory()) { walk(full); continue; }
        if (!name.endsWith('.ts') || name.endsWith('.test.ts') || full.includes('/test/')) continue;
        const src = readFileSync(full, 'utf8');
        const n = (src.match(/\bheld:\s*true/g) ?? []).length;
        if (n > 0) hits.push(`${relative(root, full).split(sep).join('/')}:${n}`);
      }
    };
    walk(root);
    // The two recordings in `ensureUserPrincipal` and `ensureOrgPrincipal`, and the doc line that names the option.
    expect(hits.sort()).toEqual(['modules/auth/lib/principal/mintPrincipal.ts:3']);
  });
});
