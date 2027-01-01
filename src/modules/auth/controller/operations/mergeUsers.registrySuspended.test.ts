/**
 * amalit-server#8929 (S9, item 7; cor:api:010:02, Decided, Bo 2026-12-29) — a suspended account is not merged. On a server whose
 * policy is `block`, a merge is refused when either account has `registry_suspended_at` set. The suspension mark goes with the
 * merged-away account, so a merge would let a suspended person sign in again through the other account. The refusal is checked in the
 * preview and again under the merge's row locks, and it spends no approval. With `ignore` a suspension blocks no sign-in, so no merge.
 *
 * No registry call anywhere: the column is read on the two rows the merge already holds. In `auth`: the registry settings are set for the
 * test with the environment, and `fed`'s slot is not needed (an island answers the guard's `registryMode` question through the slot's
 * default, so the settings are what this test sets, and the slot is filled below).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { approvedMergeProof } from '../../test/mergeConsent.js';
import { authNeeds } from '../../needs.js';
import { mergeUsers as consolidate } from './mergeUsers.js';
import { orgQueries } from '../../api/graphql/schema/resolvers.query.org.js';
import type { AuthRequest } from '../../lib/auth/authRequest.js';

const preview = (input: { source: string; target: string; consentProof?: string }, ctx: AuthRequest) =>
  (orgQueries as any).mergeUsersPreview({}, { input }, ctx);

async function fixture(opts: { suspend?: 'source' | 'target' | null } = {}) {
  const admin = await db.user.create({ data: { handle: 'ms-admin', roles: ['ADMIN'] } });
  const at = new Date();
  const source = await db.user.create({ data: { handle: 'ms-source', email: 'ms-source@example.test', registrySuspendedAt: opts.suspend === 'source' ? at : null } });
  const target = await db.user.create({ data: { handle: 'ms-target', email: 'ms-target@example.test', registrySuspendedAt: opts.suspend === 'target' ? at : null } });
  const proof = await approvedMergeProof(db, source.id, target.id, admin.id);
  const ctx = { db, userId: admin.id, roles: ['ADMIN'] } as AuthRequest;
  const merge = () => consolidate(db, { sourceUserId: source.id, targetUserId: target.id, actorUserId: admin.id, consentProof: proof });
  return { admin, source, target, proof, ctx, merge };
}
const consentRow = (proof: string) => db.userMergeConsent.findUnique({ where: { proofHash: createHash('sha256').update(proof).digest('hex') } });

beforeEach(async () => {
  await cleanDb(db);
  vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'block');
  authNeeds.provide('registryMode', 'fed', () => 'registry');
});
afterEach(() => {
  vi.unstubAllEnvs();
  authNeeds.provide('registryMode', 'fed', () => 'island');
});

describe.each(['source', 'target'] as const)('a merge whose %s is suspended', (side) => {
  it('is refused (MERGE_ACCOUNT_SUSPENDED) and nothing changed', async () => {
    const f = await fixture({ suspend: side });
    await expect(f.merge()).rejects.toMatchObject({ extensions: { code: 'MERGE_ACCOUNT_SUSPENDED' } });
    expect(await db.user.findUniqueOrThrow({ where: { id: f.source.id } })).toEqual(f.source);
    expect(await db.user.findUniqueOrThrow({ where: { id: f.target.id } })).toEqual(f.target);
  });
});

describe('the preview', () => {
  it('of a pair with a suspended account lists MERGE_ACCOUNT_SUSPENDED (count 1), and of a pair with none does not', async () => {
    const bad = await fixture({ suspend: 'source' });
    const plan = await preview({ source: bad.source.id, target: bad.target.id, consentProof: bad.proof }, bad.ctx);
    expect(plan.blockers).toContainEqual({ code: 'MERGE_ACCOUNT_SUSPENDED', count: 1 });
    await cleanDb(db);
    const ok = await fixture();
    const clean = await preview({ source: ok.source.id, target: ok.target.id, consentProof: ok.proof }, ok.ctx);
    expect(clean.blockers.map((b: { code: string }) => b.code)).not.toContain('MERGE_ACCOUNT_SUSPENDED');
  });
});

describe('the policy', () => {
  it('with `ignore`, a pair with a suspended account merges', async () => {
    vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'ignore');
    const f = await fixture({ suspend: 'source' });
    await f.merge();
    expect((await db.user.findUniqueOrThrow({ where: { id: f.source.id } })).deletedAt).not.toBeNull();
  });

  it('amalit-server#9738: a suspension on this server refuses the merge on an island too, either side, and the preview lists it', async () => {
    authNeeds.provide('registryMode', 'fed', () => 'island');
    for (const side of ['source', 'target'] as const) {
      await cleanDb(db);
      const f = await fixture();
      await db.user.update({ where: { id: f[side].id }, data: { localSuspendedAt: new Date() } });
      await expect(f.merge()).rejects.toMatchObject({ extensions: { code: 'MERGE_ACCOUNT_SUSPENDED' } });
      expect((await db.user.findUniqueOrThrow({ where: { id: f.source.id } })).deletedAt).toBeNull();
      const plan = await preview({ source: f.source.id, target: f.target.id, consentProof: f.proof }, f.ctx);
      expect(plan.blockers).toContainEqual({ code: 'MERGE_ACCOUNT_SUSPENDED', count: 1 });
    }
  });

  it('on an island the registry guard never refuses', async () => {
    authNeeds.provide('registryMode', 'fed', () => 'island');
    const f = await fixture({ suspend: 'target' });
    await f.merge();
    expect((await db.user.findUniqueOrThrow({ where: { id: f.source.id } })).deletedAt).not.toBeNull();
  });
});

describe('checked again at execution, and spending no approval', () => {
  it('a suspension set after the preview refuses the merge at execution', async () => {
    const f = await fixture();
    const plan = await preview({ source: f.source.id, target: f.target.id, consentProof: f.proof }, f.ctx);
    expect(plan.blockers).toEqual([]);
    await db.user.update({ where: { id: f.target.id }, data: { registrySuspendedAt: new Date() } }); // the push arrives between approval and execution
    await expect(f.merge()).rejects.toMatchObject({ extensions: { code: 'MERGE_ACCOUNT_SUSPENDED' } });
  });

  it('a merge refused this way spends no approval: after `lifted`, the same approval runs the merge', async () => {
    const f = await fixture({ suspend: 'source' });
    await expect(f.merge()).rejects.toMatchObject({ extensions: { code: 'MERGE_ACCOUNT_SUSPENDED' } });
    const kept = await consentRow(f.proof);
    expect(kept).not.toBeNull();
    expect(kept!.consumedAt ?? null).toBeNull();
    await db.user.update({ where: { id: f.source.id }, data: { registrySuspendedAt: null } }); // the registry lifted it
    await f.merge();
    expect((await db.user.findUniqueOrThrow({ where: { id: f.source.id } })).deletedAt).not.toBeNull();
  });
});
