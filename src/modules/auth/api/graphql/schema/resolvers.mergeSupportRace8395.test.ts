/**
 * amalit-server#8395 (cor:api:010:02 'Executing it'; option A, Xabat's CHECKED gate): an org-support starter's standing is
 * re-judged inside the merge transaction under lock, so a demotion, a removal from the org or the org's deletion that commits
 * while the merge runs either waits for the merge or is seen by it. Never a merge that completes after the change committed.
 *
 * The interleaving is forced: another transaction holds the consent row, so the merge stops after it has judged the starter's
 * standing and before it spends the proof. The revoking change runs then, and the merge is released after it.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { orgMutations } from './resolvers.mutation.org.js';
import { approveUserMergeConsent, lockMergeOrgSupportStanding, mayStartUserMerge } from '../../../lib/userMergeConsent.js';
import { AUDIT_USER_COLUMNS, mergeUsers } from '../../../controller/operations/mergeUsers.js';
import { isDeadlock } from '../../../../../shared/lib/serializableRetry.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';

beforeEach(() => cleanDb(db));

const hash = (proof: string) => createHash('sha256').update(proof).digest('hex');
const person = (userId: string, extra: Partial<AuthRequest> = {}): AuthRequest =>
  ({ workerCredential: null, db, userId, roles: ['READER'], signInCredential: true, ...extra });

async function supportMerge() {
  const [source, target, support] = await Promise.all(['source', 'target', 'support']
    .map((n) => db.user.create({ data: { handle: `r8395-${n}` } })));
  const orgId = 'r8395-org';
  await db.organization.create({ data: { id: orgId, name: orgId, urn: `${orgId}.example` } });
  for (const [userId, role] of [[support.id, 'ADMIN'], [source.id, 'READER'], [target.id, 'READER']] as const)
    await db.orgMember.create({ data: { organizationId: orgId, userId, role } });
  const { proof } = await orgMutations.beginMergeUsersConsent({}, { source: source.id, target: target.id }, person(support.id));
  for (const id of [source.id, target.id]) {
    const c = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(proof) } });
    await approveUserMergeConsent(person(id, { login: { at: c.createdAt.getTime(), method: 'email' } }), proof, source.id, target.id);
  }
  return { source, target, support, orgId, proof };
}

/**
 * Run `body` while another transaction holds the consent row, so a merge spending that proof stops after it judged the
 * starter's standing. The hold always ends, even when `body` throws.
 */
async function withConsentHeld<T>(proof: string, body: (release: () => void) => Promise<T>): Promise<T> {
  let release!: () => void; const ended = new Promise<void>((r) => { release = r; });
  let held!: () => void; const isHeld = new Promise<void>((r) => { held = r; });
  const holder = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM user_merge_consents WHERE proof_hash = ${hash(proof)} FOR UPDATE`;
    held();
    await ended;
  }, { timeout: 60_000, maxWait: 10_000 });
  await isHeld;
  let result: T;
  try {
    result = await body(release);
  } catch (e) {
    release();
    await holder.catch(() => undefined); // the body's error is the one to see
    throw e;
  }
  release();
  await holder; // the body succeeded: a failed hold is a failure of the test
  return result;
}

/** Wait until a backend of this database waits on a lock while running a statement on `table`. */
async function waitingOn(table: string) {
  for (let i = 0; i < 200; i++) {
    const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${'%' + table + '%'}`;
    if (Number(n) > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  const a = await db.$queryRaw`SELECT pid, state, wait_event_type, wait_event, left(query,200) q FROM pg_stat_activity WHERE datname = current_database() AND state <> 'idle'`;
  throw new Error(`nothing waited on ${table}: ${JSON.stringify(a, (_k, v) => typeof v === 'bigint' ? String(v) : v)}`);
}

describe('#8395 the org-support starter\'s standing is judged under lock for the whole merge', () => {
  it.each([
    ['the starter is demoted to READER', (s: Awaited<ReturnType<typeof supportMerge>>) =>
      db.orgMember.update({ where: { organizationId_userId: { organizationId: s.orgId, userId: s.support.id } }, data: { role: 'READER' } })],
    // updateMany: a merge that commits first moves the source's membership onto the target, so the removal then matches no row.
    ['the source account leaves the org', (s: Awaited<ReturnType<typeof supportMerge>>) =>
      db.orgMember.updateMany({ where: { organizationId: s.orgId, userId: s.source.id }, data: { deletedAt: new Date() } })],
    ['the org is deleted', (s: Awaited<ReturnType<typeof supportMerge>>) =>
      db.organization.update({ where: { id: s.orgId }, data: { deletedAt: new Date() } })],
  ])('%s while the merge runs: the merge is refused with nothing moved, or it committed before the change did', async (_n, revoke) => {
    const s = await supportMerge();
    const done: string[] = [];
    const { outcome, changedWhilePaused, change } = await withConsentHeld(s.proof, async (release) => {
      const merge = mergeUsers(db, { sourceUserId: s.source.id, targetUserId: s.target.id, actorUserId: s.support.id, consentProof: s.proof })
        .then(() => 'OK' as const, (e: { extensions?: { code?: string } }) => String(e.extensions?.code ?? e));
      await waitingOn('user_merge_consents'); // the merge has judged the standing and waits to spend the proof
      const change = revoke(s).then(() => { done.push('change'); });
      await new Promise((r) => setTimeout(r, 1_000)); // a change the merge does not hold back commits in this second
      // Committed while the merge was still paused after judging the standing. (After the release, promise order is no
      // commit order: mergeUsers does after-commit work, so a change the merge held back may resolve first.)
      const changedWhilePaused = done.includes('change');
      release();
      return { outcome: await merge, changedWhilePaused, change };
    });
    await change;

    // The acceptance (#8395) admits either: a merge that committed first, or a refusal with nothing moved. Which one the lock
    // produces is the database's choice, so both branches stay.
    if (outcome === 'OK') {
      expect(changedWhilePaused).toBe(false);
      // #8420 item 7: the merge did commit: the source is merged away and its record is written.
      expect(await db.userMerge.count()).toBe(1);
      expect((await db.user.findUniqueOrThrow({ where: { id: s.source.id } })).deletedAt).not.toBeNull();
    } else {
      expect(outcome).toBe('FORBIDDEN');
      expect(await db.userMerge.count()).toBe(0);
      expect((await db.user.findUniqueOrThrow({ where: { id: s.source.id } })).deletedAt).toBeNull();
    }
  });

  // #8420 item 6: the org the source created (the merge rewrites it, so the lock is FOR NO KEY UPDATE) and one it did not (held FOR SHARE).
  it.each([['on an org the source created', true], ['on an org the source did not create', false]])('the org is deleted through deleteOrganization, %s: the merge is refused or commits first, never deadlocks', async (_n, sourceCreated) => {
    const s = await supportMerge();
    // The merge rewrites this org's audit column (created_by = source), so it must not hold the row only FOR SHARE.
    if (sourceCreated) await db.organization.update({ where: { id: s.orgId }, data: { createdBy: s.source.id } });
    const admin = await db.user.create({ data: { handle: 'r8395-admin', roles: ['ADMIN'] } });
    let deadlocks = 0;
    const { outcome, deletion } = await withConsentHeld(s.proof, async (release) => {
      // A merge deadlock is re-run now (#8420 item 4), so "never deadlocks" is the count of the merge's attempts that ended
      // in 40P01, not its outcome. Other re-runs (40001) are not counted. A test cannot force the merge to be the victim
      // from the production side, so a count of 0 says nothing about the re-run: mergeUsers.retry.test.ts pins that.
      const mergeDb = new Proxy(db, { get: (t, k, r) => k !== '$transaction' ? Reflect.get(t, k, r)
        : (...a: Parameters<typeof db.$transaction>) => (Reflect.apply(t.$transaction, t, a) as Promise<unknown>)
          .catch((e: unknown) => { if (isDeadlock(e)) deadlocks++; throw e; }) });
      const merge = mergeUsers(mergeDb, { sourceUserId: s.source.id, targetUserId: s.target.id, actorUserId: s.support.id, consentProof: s.proof })
        .then(() => 'OK', (e: { code?: string; meta?: { code?: string }; extensions?: { code?: string } }) =>
          String(e.extensions?.code ?? e.meta?.code ?? e.code ?? e));
      await waitingOn('user_merge_consents');
      const deletion = orgMutations.deleteOrganization({}, { ref: `${s.orgId}.example` }, { db, userId: admin.id, roles: ['ADMIN'] } as unknown as AuthRequest)
        .then(() => 'DELETED', (e: { code?: string; meta?: { code?: string } }) => String(e.meta?.code ?? e.code ?? e));
      await waitingOn('organizations'); // the deletion waits on the org row
      release();
      return { outcome: await merge, deletion: await deletion };
    });
    expect(['OK', 'FORBIDDEN']).toContain(outcome);
    expect(deletion).toBe('DELETED');
    expect(deadlocks).toBe(0);
    if (outcome === 'FORBIDDEN') expect(await db.userMerge.count()).toBe(0);
  }, 30_000);

  /** A merge paused after its standing check while `change` runs: did the change finish within 3 s (DONE) or wait (BLOCKED)? */
  async function changeDuringMerge(proof: string, actorId: string, s: Awaited<ReturnType<typeof supportMerge>>,
    change: () => Promise<unknown>): Promise<'DONE' | 'BLOCKED'> {
    return withConsentHeld(proof, async (release) => {
      const merge = mergeUsers(db, { sourceUserId: s.source.id, targetUserId: s.target.id, actorUserId: actorId, consentProof: proof });
      try {
        await waitingOn('user_merge_consents');
        const pending = change().then(() => 'DONE' as const);
        const got = await Promise.race([pending, new Promise<'BLOCKED'>((r) => setTimeout(() => r('BLOCKED'), 3_000))]);
        release();
        await expect(merge).resolves.toMatchObject({ id: s.target.id });
        await pending;
        return got;
      } finally {
        release(); // a throwing waitingOn must not leave the merge paused or unobserved
        await merge.catch(() => undefined);
      }
    });
  }

  it('a merge started by the target account takes no org lock: a change to the source\'s org role does not wait for the merge', async () => {
    const s = await supportMerge();
    // A holder-started merge of the same pair: the holder's standing needs no membership, so contention there buys nothing.
    await db.userMergeConsent.deleteMany({});
    const { proof } = await orgMutations.beginMergeUsersConsent({}, { source: s.source.id, target: s.target.id }, person(s.target.id));
    for (const id of [s.source.id, s.target.id]) {
      const c = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(proof) } });
      await approveUserMergeConsent(person(id, { login: { at: c.createdAt.getTime(), method: 'email' } }), proof, s.source.id, s.target.id);
    }
    expect(await changeDuringMerge(proof, s.target.id, s, () => db.orgMember.update({
      where: { organizationId_userId: { organizationId: s.orgId, userId: s.source.id } }, data: { role: 'CONTRIBUTOR' } }))).toBe('DONE');
  });

  it('only orgs that hold all three are locked: a role change in another org of an account does not wait for the merge', async () => {
    const s = await supportMerge();
    const other = 'r8395-other';
    await db.organization.create({ data: { id: other, name: other, urn: `${other}.example` } });
    await db.orgMember.create({ data: { organizationId: other, userId: s.target.id, role: 'READER' } });
    await db.orgMember.create({ data: { organizationId: other, userId: s.support.id, role: 'ADMIN' } });
    expect(await changeDuringMerge(s.proof, s.support.id, s, () => db.orgMember.update({
      where: { organizationId_userId: { organizationId: other, userId: s.target.id } }, data: { role: 'CONTRIBUTOR' } }))).toBe('DONE');
  });

  type Seeded = Awaited<ReturnType<typeof supportMerge>>;
  const member = (s: Seeded, who: 'source' | 'target') => ({ organizationId_userId: { organizationId: s.orgId, userId: s[who].id } });

  // QA note (AT0.18549.1.3): the other order, a change that committed before the merge started.
  it.each<[string, (s: Seeded) => Promise<unknown>]>([
    ['the starter is demoted to READER', (s) =>
      db.orgMember.update({ where: { organizationId_userId: { organizationId: s.orgId, userId: s.support.id } }, data: { role: 'READER' } })],
    ['the org is deleted', (s) => db.organization.update({ where: { id: s.orgId }, data: { deletedAt: new Date() } })],
    ['the source account\'s membership is revoked', (s) => db.orgMember.update({ where: member(s, 'source'), data: { deletedAt: new Date() } })],
    ['the source account\'s membership row is removed', (s) => db.orgMember.delete({ where: member(s, 'source') })],
    ['the target account\'s membership is revoked', (s) => db.orgMember.update({ where: member(s, 'target'), data: { deletedAt: new Date() } })],
    ['the target account\'s membership row is removed', (s) => db.orgMember.delete({ where: member(s, 'target') })],
  ])('%s before the merge starts: the merge is refused with nothing moved', async (_n, revoke) => {
    const s = await supportMerge();
    await revoke(s);
    await expect(mergeUsers(db, { sourceUserId: s.source.id, targetUserId: s.target.id, actorUserId: s.support.id, consentProof: s.proof }))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await db.userMerge.count()).toBe(0);
    expect((await db.user.findUniqueOrThrow({ where: { id: s.source.id } })).deletedAt).toBeNull();
  });

  // The lock's column lists are written by hand in its SQL. Every audit column the merge rewrites on these two tables
  // must lock its row strongly, or the merge upgrades a shared lock (deadlock). A column added to the table fails here.
  it.each((['organizations', 'org_members'] as const).flatMap((table) =>
    AUDIT_USER_COLUMNS[table].map((column) => [table, column] as const)))(
    'the lock holds a %s row more than FOR SHARE when %s names the source', async (table, column) => {
      const s = await supportMerge();
      // The starter's own membership row: the merge neither moves nor deletes it, so only the audit column marks it written.
      const where = table === 'organizations' ? Prisma.sql`id = ${s.orgId}`
        : Prisma.sql`organization_id = ${s.orgId} AND user_id = ${s.support.id}`;
      const from = Prisma.raw(table);
      const shareable = () => db.$queryRaw`SELECT 1 FROM ${from} WHERE ${where} FOR SHARE NOWAIT`.then(() => true,
        (e: { meta?: { code?: string } }) => { if (e.meta?.code === '55P03') return false; throw e; });
      const probe = () => db.$transaction(async (tx) => {
        await lockMergeOrgSupportStanding(tx, s.support.id, s.source.id, s.target.id);
        return shareable(); // a second connection
      });
      expect(await probe()).toBe(true); // nothing names the source yet: held shared
      await db.$executeRaw`UPDATE ${from} SET ${Prisma.raw(column)} = ${s.source.id} WHERE ${where}`;
      expect(await probe()).toBe(false);
    });

  it('refuses to lock on the pool client, where the lock would not last to the merge\'s commit', async () => {
    const s = await supportMerge();
    const support = await db.user.findUniqueOrThrow({ where: { id: s.support.id } });
    await expect(mayStartUserMerge(db, support, s.source.id, s.target.id, { lock: true })).rejects.toThrow(/merge transaction/);
  });
});
