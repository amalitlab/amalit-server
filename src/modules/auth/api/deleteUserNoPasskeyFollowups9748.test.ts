/**
 * amalit-server#9748, the follow-ups of #9724 (#9719; hrn:node:hadronmemory.com:specs:cor:aut:020:03, the exception named in
 * hrn:node:hadronmemory.com:specs:cor:aut:040). Real database, real advisory locks.
 *
 * - L-F2 and B-F6: the door's re-stage after PasskeyNowRequired. A passkey that the deletion's fresh read saw and that is
 *   revoked again before the re-stage leaves nothing to ask for: the call answers the retryable PASSKEY_STATE_CHANGED
 *   (it answered INTERNAL_SERVER_ERROR before), with nothing deleted and nothing staged. Sent again, the same call deletes.
 * - B-F7: the three rows #9724 lacked: the passkey switches off, an administrator with no passkey deleting their OWN
 *   account, and a server whose signing surface is not configured (production with no PASSKEY_RP_ID).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { insertSoftPasskey, softPasskey } from '../test/softPasskey.js';
import { portalPersonFields } from '../test/portalPerson.js';
import { orgMutations } from './graphql/schema/resolvers.mutation.org.js';
import type { AuthRequest } from '../lib/auth/authRequest.js';
import { lockAuthorityAnchors } from '../lib/auth/authorityAnchors.js';

const RP = 'localhost', ORIGIN = 'http://localhost:4000';
type Refusal = Error & { extensions: Record<string, unknown> };
const refusal = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (e) => e as Refusal);

let mia: string, ben: string, admin: string;
const person = (userId: string, extra: Partial<AuthRequest> = {}): AuthRequest =>
  ({ db, userId, roles: [], ...portalPersonFields(userId), ...extra } as AuthRequest);
const requests = () => db.$queryRaw<Array<{ id: string }>>`SELECT id FROM act_confirmation_requests`;
const isLive = async (id: string) => (await db.user.count({ where: { id, deletedAt: null } })) === 1;
const revokeAll = (userId: string) => db.$executeRaw`UPDATE passkey_credentials SET revoked_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE owner_id = ${userId} AND revoked_at IS NULL`;
/** True once another backend waits on the advisory lock the backend `holderPid` holds (polled up to 5 s). */
async function parkedBehind(holderPid: number): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    const [{ waiting }] = await db.$queryRaw<Array<{ waiting: bigint }>>`SELECT count(*) AS waiting
      FROM pg_locks w JOIN pg_locks h ON h.locktype = 'advisory' AND h.granted AND h.pid = ${holderPid}
        AND w.classid IS NOT DISTINCT FROM h.classid AND w.objid IS NOT DISTINCT FROM h.objid AND w.objsubid IS NOT DISTINCT FROM h.objsubid
        AND w.database IS NOT DISTINCT FROM h.database
      WHERE w.locktype = 'advisory' AND NOT w.granted AND w.pid <> ${holderPid}`;
    if (Number(waiting) > 0) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}
const switchesOn = () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', RP); vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
};

/**
 * The door's database, with one difference: the deletion's fresh read of the live passkeys is wrapped, and right after it
 * every live passkey of `userId` is revoked (committed). The wrapper knows that read by its own query
 * (`FRESH_READ`, the count in `confirmDeletionWithoutPasskey`, requests.ts), not by being the first read of
 * passkey_credentials on this client, so another read placed ahead of it cannot fire the revoke too early (#9788, #9754
 * BLIND F5). The gate's own count reads `count(*) AS n,` and runs on a transaction, so it never matches. So the deletion sees the passkey and gives way, and the door's
 * re-stage, which runs next, finds none. Nothing else is changed. (The passkey cannot be registered from inside that read:
 * its INSERT waits on the user row the deletion holds FOR UPDATE, which is why the fresh read is enough.)
 */
/** The fresh read's query text (requests.ts, `confirmDeletionWithoutPasskey`); `ran()` in the tests proves it still matches. */
const FRESH_READ = /^\s*SELECT count\(\*\) AS n FROM passkey_credentials\s+WHERE owner_id = \?/;
function revokedRightAfterFreshRead(userId: string): { client: typeof db; ran: () => boolean } {
  let done = false;
  const client = new Proxy(db, {
    get(target, prop) {
      if (prop === '$queryRaw') {
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          // A tagged template only (a Prisma.sql value passes straight through).
          const text = Array.isArray(strings) ? strings.join('?') : '';
          if (done || !FRESH_READ.test(text)) return target.$queryRaw(strings, ...values);
          done = true;
          try { return await target.$queryRaw(strings, ...values); } finally { await revokeAll(userId); }
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { client, ran: () => done };
}

beforeEach(async () => {
  await cleanDb(db);
  const tag = () => generateId().slice(0, 8).toLowerCase();
  mia = (await db.user.create({ data: { email: `${generateId()}@q9748.test`, handle: `mia-${tag()}` } })).id;
  ben = (await db.user.create({ data: { email: `${generateId()}@q9748.test`, handle: `ben-${tag()}` } })).id;
  admin = (await db.user.create({ data: { email: `${generateId()}@q9748.test`, handle: `adm-${tag()}`, roles: ['ADMIN'] } })).id;
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('#9748 L-F2 / B-F6: a passkey revoked again before the re-stage answers a retryable refusal, not INTERNAL', () => {
  beforeEach(switchesOn);

  it('PASSKEY_STATE_CHANGED: nothing deleted, nothing staged; the same call sent again deletes', async () => {
    // As in deleteUserNoPasskey9719.test.ts (3): holding the organization's anchor parks the deletion after staging passed
    // Mia as having no passkey and after its snapshot was taken; the passkey committed meanwhile is one only the fresh
    // read sees. Then it is revoked right after that read, before the door's re-stage.
    const orgId = (await db.organization.create({ data: { id: generateId(), name: 'Q9748 Org', urn: `q9748-${generateId().slice(0, 8).toLowerCase()}` } })).id;
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: mia, role: 'OWNER' } });
    let release!: () => void; const released = new Promise<void>((r) => { release = r; });
    let held!: (pid: number) => void; const holding = new Promise<number>((r) => { held = r; });
    const holder = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'org', id: orgId }], 'exclusive');
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      held(pid);
      await released;
      await insertSoftPasskey(tx as unknown as typeof db, mia, softPasskey(), { rpId: RP });
    }, { timeout: 30_000 });
    const holderPid = await holding;
    const { client, ran } = revokedRightAfterFreshRead(mia);
    const deletion = refusal(orgMutations.deleteUser(undefined, {}, person(mia, { db: client })));
    expect(await parkedBehind(holderPid)).toBe(true);
    expect(await requests()).toEqual([]);
    release();
    await holder;
    const e = await deletion;
    // The fresh read ran and saw the passkey (the deletion gave way), and the re-stage then found none.
    expect(ran()).toBe(true);
    expect(e.extensions).toEqual({ code: 'PASSKEY_STATE_CHANGED' });
    expect(await isLive(mia)).toBe(true);
    expect(await requests()).toEqual([]);
    expect(await db.passkeyCredential.count({ where: { ownerId: mia, revokedAt: null } })).toBe(0);
    // Retryable: the passkey came and went, and Mia still has none live: the same call deletes.
    expect(await orgMutations.deleteUser(undefined, {}, person(mia))).toBe(true);
    expect(await isLive(mia)).toBe(false);
    expect(await requests()).toEqual([]);
  });
});

describe('#9788 (#9754 BLIND F5): the revoke wrapper keys on the fresh read itself, not on the first passkey read', () => {
  it('another read of passkey_credentials on the door\'s client does not fire the revoke; the fresh read\'s query does', async () => {
    await insertSoftPasskey(db, mia, softPasskey(), { rpId: RP });
    const live = () => db.passkeyCredential.count({ where: { ownerId: mia, revokedAt: null } });
    const { client, ran } = revokedRightAfterFreshRead(mia);
    // A read placed ahead of the fresh read (the reorder a later change could make): the revoke must not fire here.
    await client.$queryRaw`SELECT id FROM passkey_credentials WHERE owner_id = ${mia} AND revoked_at IS NULL`;
    expect(ran()).toBe(false);
    expect(await live()).toBe(1);
    // The fresh read's own query (confirmDeletionWithoutPasskey, requests.ts): the revoke fires right after it.
    await client.$queryRaw`SELECT count(*) AS n FROM passkey_credentials
      WHERE owner_id = ${mia} AND revoked_at IS NULL AND enrollment_rp_id = ${RP}`;
    expect(ran()).toBe(true);
    expect(await live()).toBe(0);
  });
});

describe('#9748 B-F7: the rows #9724 lacked', () => {
  it('both passkey switches off: a person with no passkey deletes her own account, as before #9719', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'false');
    expect(await orgMutations.deleteUser(undefined, {}, person(mia))).toBe(true);
    expect(await isLive(mia)).toBe(false);
    expect(await requests()).toEqual([]);
  });

  it('both passkey switches off: an administrator with no passkey deletes another account with its reason, nothing staged', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'false');
    expect(await orgMutations.deleteUser(undefined, { userRef: ben, reason: 'spam account' }, person(admin, { roles: ['ADMIN'] }))).toBe(true);
    expect(await isLive(ben)).toBe(false);
    expect(await requests()).toEqual([]);
    expect(await db.userDeletionAudit.count()).toBe(1);
  });

  it('switches on: an administrator with no passkey deletes their OWN account in the call (the exception is about the account, not the role)', async () => {
    switchesOn();
    expect(await orgMutations.deleteUser(undefined, {}, person(admin, { roles: ['ADMIN'] }))).toBe(true);
    expect(await isLive(admin)).toBe(false);
    expect(await requests()).toEqual([]);
    expect(await db.userDeletionAudit.count()).toBe(0);
  });

  it('switches on, signing surface not configured (production, no PASSKEY_RP_ID): refused before anything is deleted or staged', async () => {
    switchesOn();
    vi.stubEnv('NODE_ENV', 'production'); vi.stubEnv('PASSKEY_RP_ID', '');
    const e = await refusal(orgMutations.deleteUser(undefined, {}, person(mia)));
    expect(e.message).toMatch(/PASSKEY_RP_ID is not set/);
    expect(await isLive(mia)).toBe(true);
    expect(await requests()).toEqual([]);
  });
});

describe('#9748 B-F4: the fresh read sees every passkey because registration is the one way in, and it takes the anchor', () => {
  // The lock itself is pinned by registration1631.test.ts ("finish waits on the user authority anchor ..."). This pins the
  // other half: no other source creates a passkey row (raw SQL or Prisma), so no passkey can appear past the deletion's anchor.
  it('the only write that creates a passkey outside the tests is finishRegistration\'s (passkeys/registration.ts): raw SQL or Prisma', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const { join, relative } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = fileURLToPath(new URL('../../../..', import.meta.url));
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'generated' && e.name !== 'test' && e.name !== 'node_modules') walk(p); }
        else if (/\.(ts|sql)$/.test(e.name) && !/\.test\.ts$/.test(e.name)) files.push(p);
      }
    };
    walk(join(root, 'src'));
    walk(join(root, 'prisma'));
    // #9754 BLIND F1: a raw INSERT (any spacing or quoting, COPY too), and every Prisma method of the model that can add a
    // row (create, createMany, createManyAndReturn, upsert), on the client, a transaction or any other receiver, with or
    // without a type argument before the parenthesis (#9788).
    const creates = [
      /INSERT\s+INTO\s+(?:"?public"?\.)?"?passkey_credentials"?/i,
      /COPY\s+(?:"?public"?\.)?"?passkey_credentials"?/i,
      /\.passkeyCredential\s*\.\s*(?:create|createMany|createManyAndReturn|upsert)\s*(?:<[^>]*>)?\s*\(/,
    ];
    // #9788 (#9754 BLIND delta F1): each shape must be caught, a type argument before the parenthesis included.
    const mustCatch = [
      'INSERT INTO passkey_credentials (id) VALUES ($1)',
      'COPY passkey_credentials FROM STDIN',
      'await tx.passkeyCredential.create({ data })',
      'await db.passkeyCredential.createMany<T>({ data })',
      'await db.passkeyCredential.upsert<Args>(args)',
    ];
    expect(mustCatch.filter((line) => !creates.some((re) => re.test(line)))).toEqual([]);
    const inserting = files.filter((f) => { const t = readFileSync(f, 'utf8'); return creates.some((re) => re.test(t)); }).map((f) => relative(root, f));
    expect(inserting).toEqual(['src/modules/auth/lib/passkeys/registration.ts']);
  });
});
