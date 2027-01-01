/**
 * amalit-server#9748, the follow-ups of #9724 (#9719; hrn:node:hadronmemory.com:specs:cor:aut:020:03, the exception named in
 * hrn:node:hadronmemory.com:specs:cor:aut:040). Real database, real advisory locks.
 *
 * - The door's re-stage after PasskeyNowRequired. A passkey that the deletion's fresh read saw and that is
 *   revoked again before the re-stage leaves nothing to ask for: the call answers the retryable PASSKEY_STATE_CHANGED
 *   (it answered INTERNAL_SERVER_ERROR before), with nothing deleted and nothing staged. Sent again, the same call deletes.
 * - The three rows #9724 lacked: the passkey switches off, an administrator with no passkey deleting their OWN
 *   account, and a server whose signing surface is not configured (production with no PASSKEY_RP_ID).
 * - amalit-server#9833: the same switches-off race on a call that names ANOTHER account answers PASSKEY_STATE_CHANGED.
 *
 * Review findings are cited in comments, not in describe or test titles.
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
/** #9854: one text for both paths (the account's own passkeys revoked, or the switches turned off): it fits each. The code is what clients branch on. */
const PASSKEY_STATE_MESSAGE = 'The passkey state changed while this was being done; nothing was changed. Send the same request again.';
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
 * The fresh read's query (the count in `confirmDeletionWithoutPasskey`, requests.ts), matched on its words, not its spacing
 * or case (amalit-server#9833), so a reflow of that query does not lose it. The gate's own count reads `count(*) AS n,`
 * (a comma before FROM) and runs on a transaction, so it never matches. The scenario tests assert `ran()`, so a change to
 * the fresh read's words turns them red instead of leaving the wrapper silent.
 */
const FRESH_READ = /^\s*SELECT\s+count\s*\(\s*\*\s*\)\s+AS\s+n\s+FROM\s+"?passkey_credentials"?\s+WHERE\s+"?owner_id"?\s*=\s*\?/i;

/**
 * The door's database, with one difference: the deletion's fresh read of the live passkeys is wrapped, and `then` runs
 * right after it. The wrapper knows that read by its own query (`FRESH_READ`), not by being the first read of
 * passkey_credentials on this client, so another read placed ahead of it cannot fire `then` too early (#9788). Nothing
 * else is changed. (The passkey cannot be registered from inside that read: its INSERT waits on the user row the deletion
 * holds FOR UPDATE, which is why the fresh read is enough.)
 */
function afterFreshRead(then: () => Promise<unknown> | void): { client: typeof db; ran: () => boolean } {
  let done = false;
  const client = new Proxy(db, {
    get(target, prop) {
      if (prop === '$queryRaw') {
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          // A tagged template only (a Prisma.sql value passes straight through).
          const text = Array.isArray(strings) ? strings.join('?') : '';
          if (done || !FRESH_READ.test(text)) return target.$queryRaw(strings, ...values);
          done = true;
          try { return await target.$queryRaw(strings, ...values); } finally { await then(); }
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { client, ran: () => done };
}
/** Every live passkey of `userId` is revoked (committed) right after the fresh read: the deletion gives way, the re-stage finds none. */
const revokedRightAfterFreshRead = (userId: string) => afterFreshRead(() => revokeAll(userId));
/** The passkey switches are turned off right after the fresh read: the deletion gives way, the re-stage's gate answers null. */
const switchesOffRightAfterFreshRead = () => afterFreshRead(() => { vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'false'); });

beforeEach(async () => {
  await cleanDb(db);
  const tag = () => generateId().slice(0, 8).toLowerCase();
  mia = (await db.user.create({ data: { email: `${generateId()}@q9748.test`, handle: `mia-${tag()}` } })).id;
  ben = (await db.user.create({ data: { email: `${generateId()}@q9748.test`, handle: `ben-${tag()}` } })).id;
  admin = (await db.user.create({ data: { email: `${generateId()}@q9748.test`, handle: `adm-${tag()}`, roles: ['ADMIN'] } })).id;
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

/**
 * As in deleteUserNoPasskey9719.test.ts (3): holding the organization's anchor parks Mia's deletion of her own account
 * after staging passed her as having no passkey and after its snapshot was taken; the passkey committed meanwhile is one
 * only the fresh read sees. `wrapped` then acts right after that read, before the door's re-stage. Returns the refusal.
 */
async function parkedOwnDeletion(wrapped: { client: typeof db; ran: () => boolean }): Promise<{ e: Refusal; ran: () => boolean }> {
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
  const deletion = refusal(orgMutations.deleteUser(undefined, {}, person(mia, { db: wrapped.client })));
  expect(await parkedBehind(holderPid)).toBe(true);
  expect(await requests()).toEqual([]);
  release();
  await holder;
  return { e: await deletion, ran: wrapped.ran };
}

// amalit-server#9748 (L-F2, B-F6); the switches row, #9788.
describe('deleteUser of one\'s own account: the passkey the deletion gave way to is gone before the re-stage', () => {
  beforeEach(switchesOn);

  it('revoked again: PASSKEY_STATE_CHANGED, nothing deleted, nothing staged; the same call sent again deletes', async () => {
    const { e, ran } = await parkedOwnDeletion(revokedRightAfterFreshRead(mia));
    // The fresh read ran and saw the passkey (the deletion gave way), and the re-stage then found none.
    expect(ran()).toBe(true);
    expect(e.extensions).toEqual({ code: 'PASSKEY_STATE_CHANGED' });
    expect(e.message).toBe(PASSKEY_STATE_MESSAGE);
    expect(await isLive(mia)).toBe(true);
    expect(await requests()).toEqual([]);
    expect(await db.passkeyCredential.count({ where: { ownerId: mia, revokedAt: null } })).toBe(0);
    // Retryable: the passkey came and went, and Mia still has none live: the same call deletes.
    expect(await orgMutations.deleteUser(undefined, {}, person(mia))).toBe(true);
    expect(await isLive(mia)).toBe(false);
    expect(await requests()).toEqual([]);
  });

  it('the switches turned off: PASSKEY_STATE_CHANGED too; the same call sent again deletes', async () => {
    const { e, ran } = await parkedOwnDeletion(switchesOffRightAfterFreshRead());
    expect(ran()).toBe(true);
    expect(e.extensions).toEqual({ code: 'PASSKEY_STATE_CHANGED' });
    expect(e.message).toBe(PASSKEY_STATE_MESSAGE);
    expect(await isLive(mia)).toBe(true);
    expect(await requests()).toEqual([]);
    // The passkey is still live; with the switches off it is not asked for: the same call deletes.
    expect(await db.passkeyCredential.count({ where: { ownerId: mia, revokedAt: null } })).toBe(1);
    expect(await orgMutations.deleteUser(undefined, {}, person(mia))).toBe(true);
    expect(await isLive(mia)).toBe(false);
  });
});

/**
 * amalit-server#9833: a call that names ANOTHER account, and the passkey switches turned off while it is judged. The door
 * reads the switches on and opens its staging transaction; the gate inside reads them again and, off, answers null for any
 * target. The door then reads them once more: off now, the null is the race, and the answer is the retryable
 * PASSKEY_STATE_CHANGED; still on, the null is unexplained and the call fails closed with INTERNAL_SERVER_ERROR. Either
 * way nothing is deleted, staged or audited.
 */
describe('deleteUser naming another account: the gate answers null during the call', () => {
  beforeEach(switchesOn);

  /** The door's database, whose first `$transaction` (the door's staging) turns the switches off as it opens and runs `after` once it has ended. */
  function switchesOffDuringStaging(after: () => void = () => {}, off = 'PASSKEY_REGISTRATION_ENABLED'): { client: typeof db; flipped: () => boolean } {
    let flipped = false;
    const client = new Proxy(db, {
      get(target, prop) {
        if (prop === '$transaction' && !flipped) {
          flipped = true;
          return (...args: unknown[]) => {
            vi.stubEnv(off, 'false');
            return (target.$transaction as (...a: unknown[]) => Promise<unknown>)(...args).finally(after);
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    return { client: client as typeof db, flipped: () => flipped };
  }
  const nothingDone = async () => {
    expect(await isLive(ben)).toBe(true);
    expect(await requests()).toEqual([]);
    expect(await db.userDeletionAudit.count()).toBe(0);
  };

  it('the switches are off when the door reads them again: PASSKEY_STATE_CHANGED, nothing deleted, staged or audited; sent again, the call deletes', async () => {
    const { client, flipped } = switchesOffDuringStaging();
    const e = await refusal(orgMutations.deleteUser(undefined, { userRef: ben, reason: 'spam account' }, person(admin, { roles: ['ADMIN'], db: client })));
    expect(flipped()).toBe(true);
    expect(e.extensions).toEqual({ code: 'PASSKEY_STATE_CHANGED' });
    // #9854: the administrator's own passkeys did not change, the switches did: the text says neither "your passkeys" nor more than
    // that the passkey state changed; the code is what clients branch on, and it stays.
    expect(e.message).toBe(PASSKEY_STATE_MESSAGE);
    expect(e.message).not.toMatch(/your passkeys/i);
    await nothingDone();
    // Retryable: judged afresh with the switches off, the administrator deletes the account.
    expect(await orgMutations.deleteUser(undefined, { userRef: ben, reason: 'spam account' }, person(admin, { roles: ['ADMIN'] }))).toBe(true);
    expect(await isLive(ben)).toBe(false);
    expect(await db.userDeletionAudit.count()).toBe(1);
  });

  it('only the signing switch is off when the door reads them again: PASSKEY_STATE_CHANGED too, nothing deleted, staged or audited; sent again, the call deletes', async () => {
    // #9854: registration counts only with signing (`signingSurfacePolicy`), so signing off alone turns the door's third read off.
    // A third read of the registration variable alone would still see it on and fail closed: INTERNAL_SERVER_ERROR.
    const { client, flipped } = switchesOffDuringStaging(undefined, 'PASSKEY_SIGNING_ENABLED');
    const e = await refusal(orgMutations.deleteUser(undefined, { userRef: ben, reason: 'spam account' }, person(admin, { roles: ['ADMIN'], db: client })));
    expect(flipped()).toBe(true);
    expect(process.env.PASSKEY_REGISTRATION_ENABLED).toBe('true');
    expect(e.extensions).toEqual({ code: 'PASSKEY_STATE_CHANGED' });
    expect(e.message).toBe(PASSKEY_STATE_MESSAGE);
    await nothingDone();
    expect(await orgMutations.deleteUser(undefined, { userRef: ben, reason: 'spam account' }, person(admin, { roles: ['ADMIN'] }))).toBe(true);
    expect(await isLive(ben)).toBe(false);
    expect(await db.userDeletionAudit.count()).toBe(1);
  });

  it('the switches are on again when the door reads them again: the null is unexplained, INTERNAL_SERVER_ERROR, nothing deleted, staged or audited', async () => {
    const { client, flipped } = switchesOffDuringStaging(() => { vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true'); });
    const e = await refusal(orgMutations.deleteUser(undefined, { userRef: ben, reason: 'spam account' }, person(admin, { roles: ['ADMIN'], db: client })));
    expect(flipped()).toBe(true);
    expect(e.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });
    // #9854: the failure the branch names, not any other fault that carries the same code.
    expect(e.message).toBe('The deletion could not be staged for confirmation.');
    await nothingDone();
  });
});

// amalit-server#9788 (#9754 BLIND F5).
describe('the revoke wrapper keys on the fresh read itself, not on the first passkey read', () => {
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

// amalit-server#9748 (B-F7).
describe('deleteUser rows #9724 lacked', () => {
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

// amalit-server#9748 (B-F4).
describe('the fresh read sees every passkey because registration is the one way in, and it takes the anchor', () => {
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
    // A text scan is a tripwire, not a proof: it catches the shapes a create is written in here, and a write it cannot
    // see (built by reflection, or reached through a generic helper) still needs a reviewer. #9754 BLIND F1, #9788 and
    // amalit-server#9833 widened it: a raw INSERT (any spacing or quoting, COPY too); every Prisma method of the model
    // that can add a row (create, createMany, createManyAndReturn, upsert) on any receiver, by dot, optional chaining or
    // bracket access, with or without a type argument (nested generics and `=>` included) before the parenthesis; and
    // the model's delegate taken as a value (aliased, destructured, or passed on), since a create through an alias is
    // otherwise invisible to a scan.
    const model = String.raw`(?:\.\s*|\[\s*['"\`])passkeyCredential(?:['"\`]\s*\])?`; // .passkeyCredential, ?.passkeyCredential, ['passkeyCredential']
    const adds = '(?:create|createMany|createManyAndReturn|upsert)';
    // An optional type argument (it stops at a `;`, lazily, so `>>` and `=>` inside are passed over), then the call.
    const call = String.raw`\s*(?:<[^;]*?>)?\s*(?:\?\.)?\s*\(`;
    const creates = [
      /INSERT\s+INTO\s+(?:"?public"?\.)?"?passkey_credentials"?/i,
      /COPY\s+(?:"?public"?\.)?"?passkey_credentials"?/i,
      // `\b` after the method keeps `createdAt` and the like out.
      new RegExp(String.raw`${model}\s*\??\.\s*${adds}\b${call}`),
      new RegExp(String.raw`${model}\s*\[\s*['"\`]${adds}['"\`]\s*\]${call}`),
      // The delegate as a value: not followed by a member access (`.`, `?.` or `[`), by more of a longer name, or by the
      // closing quote of a bracket access (which the pattern would otherwise leave unread to reach a match).
      new RegExp(String.raw`${model}(?!\s*(?:\?\.|\.|\[|\w|['"\`]))`),
      /\{[^{}]*\bpasskeyCredential\b[^{}]*\}\s*=/,
    ];
    // Each shape must be caught.
    const mustCatch = [
      'INSERT INTO passkey_credentials (id) VALUES ($1)',
      'insert into "public"."passkey_credentials" (id) values ($1)',
      'COPY passkey_credentials FROM STDIN',
      'await tx.passkeyCredential.create({ data })',
      'await db.passkeyCredential.createMany<T>({ data })',
      'await db.passkeyCredential.upsert<Args>(args)',
      'await db.passkeyCredential.createManyAndReturn<Prisma.Args<Foo<Bar>>>({ data })',
      'await db.passkeyCredential.create<(a: X) => Y>({ data })',
      'await tx?.passkeyCredential?.create({ data })',
      'await db.passkeyCredential.create?.({ data })',
      "await db['passkeyCredential'].create({ data })",
      'await db["passkeyCredential"]["upsert"](args)',
      "await db.passkeyCredential['createMany']({ data })",
      'const pc = tx.passkeyCredential;',
      'const pc = tx.passkeyCredential, other = 1',
      'helper(db.passkeyCredential)',
      "const pc = db['passkeyCredential'];",
      'const { passkeyCredential } = tx;',
      'const { passkeyCredential: pc, user } = db;',
    ];
    // Reads and other writes that must not match.
    const mustPass = [
      'await tx.passkeyCredential.count({ where: { ownerId } })',
      'await db.passkeyCredential.findMany<T>({ where })',
      'await db.passkeyCredential?.findFirst({ where })',
      'await db.passkeyCredential.update({ where, data: { createdAt: now } })',
      "await db['passkeyCredential'].findUnique({ where })",
      "type PasskeyRow = Awaited<ReturnType<AuthRequest['db']['passkeyCredential']['findMany']>>[number];",
      'SELECT count(*) AS n FROM passkey_credentials WHERE owner_id = $1',
      'const passkeyCredentialCount = 0;',
    ];
    expect(mustCatch.filter((line) => !creates.some((re) => re.test(line)))).toEqual([]);
    expect(mustPass.filter((line) => creates.some((re) => re.test(line)))).toEqual([]);
    const inserting = files.filter((f) => { const t = readFileSync(f, 'utf8'); return creates.some((re) => re.test(t)); }).map((f) => relative(root, f));
    expect(inserting).toEqual(['src/modules/auth/lib/passkeys/registration.ts']);
  });
});
