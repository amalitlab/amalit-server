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
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { orgMutations } from './resolvers.mutation.org.js';
import { approveUserMergeConsent } from '../../../lib/userMergeConsent.js';
import { mergeUsers } from '../../../controller/operations/mergeUsers.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';

beforeEach(() => cleanDb(db));

const hash = (proof: string) => createHash('sha256').update(proof).digest('hex');
const person = (userId: string, extra: Partial<AuthRequest> = {}): AuthRequest =>
  ({ db, userId, roles: ['READER'], signInCredential: true, ...extra });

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

/** Wait until a backend of this database waits on a lock while running a statement on `table`. */
async function waitingOn(table: string) {
  for (let i = 0; i < 200; i++) {
    const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${'%' + table + '%'}`;
    if (Number(n) > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`nothing waited on ${table}`);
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
    let release!: () => void; const ended = new Promise<void>((r) => { release = r; });
    let held!: () => void; const isHeld = new Promise<void>((r) => { held = r; });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM user_merge_consents WHERE proof_hash = ${hash(s.proof)} FOR UPDATE`;
      held();
      await ended;
    }, { timeout: 60_000, maxWait: 10_000 });
    await isHeld;

    const done: string[] = [];
    const merge = mergeUsers(db, { sourceUserId: s.source.id, targetUserId: s.target.id, actorUserId: s.support.id, consentProof: s.proof })
      .then(() => { done.push('merge'); return 'OK' as const; },
        (e: { extensions?: { code?: string } }) => { done.push('merge'); return String(e.extensions?.code ?? e); });
    await waitingOn('user_merge_consents'); // the merge has judged the standing and waits to spend the proof

    const change = revoke(s).then(() => { done.push('change'); });
    await new Promise((r) => setTimeout(r, 1_000)); // a change the merge does not hold back commits in this second
    // Committed while the merge was still paused after judging the standing. (After the release, promise order is no
    // commit order: mergeUsers does after-commit work, so a change the merge held back may resolve first.)
    const changedWhilePaused = done.includes('change');
    release();
    await holder;
    const outcome = await merge;
    await change;

    if (outcome === 'OK') {
      expect(changedWhilePaused).toBe(false);
    } else {
      expect(outcome).toBe('FORBIDDEN');
      expect(await db.userMerge.count()).toBe(0);
      expect((await db.user.findUniqueOrThrow({ where: { id: s.source.id } })).deletedAt).toBeNull();
    }
  });

  it('a starter who is an account holder takes no org lock: a change to an account\'s org role does not wait for the merge', async () => {
    const s = await supportMerge();
    // A holder-started merge of the same pair: the holder's standing needs no membership.
    await db.userMergeConsent.deleteMany({});
    const { proof } = await orgMutations.beginMergeUsersConsent({}, { source: s.source.id, target: s.target.id }, person(s.target.id));
    for (const id of [s.source.id, s.target.id]) {
      const c = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(proof) } });
      await approveUserMergeConsent(person(id, { login: { at: c.createdAt.getTime(), method: 'email' } }), proof, s.source.id, s.target.id);
    }
    let release!: () => void; const ended = new Promise<void>((r) => { release = r; });
    let held!: () => void; const isHeld = new Promise<void>((r) => { held = r; });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM user_merge_consents WHERE proof_hash = ${hash(proof)} FOR UPDATE`;
      held();
      await ended;
    }, { timeout: 60_000, maxWait: 10_000 });
    await isHeld;
    const merge = mergeUsers(db, { sourceUserId: s.source.id, targetUserId: s.target.id, actorUserId: s.target.id, consentProof: proof });
    await waitingOn('user_merge_consents');
    const demoted = await Promise.race([
      db.orgMember.update({ where: { organizationId_userId: { organizationId: s.orgId, userId: s.source.id } }, data: { role: 'CONTRIBUTOR' } })
        .then(() => 'DONE' as const),
      new Promise<'BLOCKED'>((r) => setTimeout(() => r('BLOCKED'), 3_000)),
    ]);
    release();
    await holder;
    await expect(merge).resolves.toMatchObject({ id: s.target.id });
    expect(demoted).toBe('DONE');
  });
});
