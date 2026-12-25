import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { approvedMergeProof } from '../../../test/mergeConsent.js';
import { insertSoftPasskey, softPasskey } from '../../../test/softPasskey.js';
import { orgQueries } from './resolvers.query.org.js';
import { orgMutations } from './resolvers.mutation.org.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';

beforeEach(() => cleanDb(db));
const preview = (input: { source: string; target: string; consentProof?: string }, ctx: AuthRequest) =>
  (orgQueries as any).mergeUsersPreview({}, { input }, ctx);
async function fixture() {
  const admin = await db.user.create({ data: { handle: 'preview-admin', roles: ['ADMIN'] } });
  const source = await db.user.create({ data: { handle: 'preview-source', email: 'source@example.test', googleId: 'source-google' } });
  const target = await db.user.create({ data: { handle: 'preview-target', email: 'target@example.test' } });
  const proof = await approvedMergeProof(db, source.id, target.id, admin.id);
  return { admin, source, target, proof, ctx: { db, userId: admin.id, roles: ['ADMIN'] } as AuthRequest };
}

describe('#838 consent-bound read-only user merge preview', () => {
  it('previews the target and credential outcomes without consuming the proof, then the same proof executes', async () => {
    const f = await fixture();
    const key = { proofHash: createHash('sha256').update(f.proof).digest('hex') };
    const before = await db.userMergeConsent.findUniqueOrThrow({ where: key });
    const input = { source: f.source.id, target: f.target.id, consentProof: f.proof };
    const plan = await preview(input, f.ctx);
    expect(plan.credentialsGained).toContain('googleId');
    expect(plan.credentialsLost).toContain('email');
    // #7423 F1: every row the plan reports, exactly (#7312 item 3 asked this of the 6915 test and its neighbours).
    const none = (field: string) => ({ field, winner: 'NONE', sourceDropped: false });
    expect(plan.fields).toEqual([
      { field: 'handle', winner: 'TARGET', sourceDropped: true },
      none('githubId'), none('githubUsername'),
      { field: 'googleId', winner: 'SOURCE', sourceDropped: false },
      none('appleId'),
      { field: 'email', winner: 'TARGET', sourceDropped: true },
      none('identityProvider'), none('name'), none('avatarUrl'), none('externalAppId'), none('externalId'), none('linkedAt'),
    ]);
    expect(plan.blockers).toEqual([]);
    const after = await db.userMergeConsent.findUniqueOrThrow({ where: key });
    expect(after).toEqual(before);
    expect(await db.user.findUniqueOrThrow({ where: { id: f.source.id } })).toEqual(f.source);
    expect(await db.user.findUniqueOrThrow({ where: { id: f.target.id } })).toEqual(f.target);
    const merged = await orgMutations.mergeUsers({}, { input }, f.ctx);
    expect(merged.googleId).toBe(f.source.googleId);
    expect(merged.email).toBe(f.target.email);
    expect((await db.user.findUniqueOrThrow({ where: { id: f.source.id } })).email).toBeNull();
  });

  it('returns a uniform consent refusal before looking up an unknown or deleted account', async () => {
    const f = await fixture();
    const errors = [];
    for (const input of [
      { source: 'not-a-real-user', target: f.target.id },
      { source: f.source.id, target: f.target.id, consentProof: 'wrong' },
      { source: f.target.id, target: f.source.id, consentProof: f.proof },
    ]) {
      try { await preview(input, f.ctx); throw new Error('unexpected success'); }
      catch (e: any) { errors.push({ message: e.message, extensions: e.extensions }); }
    }
    expect(errors).toHaveLength(3);
    expect(errors.every(e => e.extensions?.code === 'MERGE_CONSENT_REQUIRED')).toBe(true);
    expect(errors[0]).toEqual(errors[1]);
    expect(errors[1]).toEqual(errors[2]);
  });

  it('rejects disallowed credential contexts before looking up accounts', async () => {
    const f = await fixture();
    for (const ctx of [
      { ...f.ctx, apiKeyId: 'key' }, { ...f.ctx, appId: 'app' }, { ...f.ctx, appKeyId: 'app-key' }, { ...f.ctx, sessionId: 'session' },
      { ...f.ctx, roles: ['READER'] }, { ...f.ctx, userId: undefined },
      { ...f.ctx, impersonation: { adminUserId: f.admin.id, reason: 'test' } },
    ]) await expect(preview({ source: 'unknown', target: 'unknown' }, ctx as AuthRequest))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
});

describe('#838 proof and field combinations', () => {
  it.each(['one approval', 'expired', 'spent', 'wrong requester', 'deleted source'])(
    'conceals %s with the same consent refusal', async scenario => {
      const f = await fixture();
      const key = { proofHash: createHash('sha256').update(f.proof).digest('hex') };
      if (scenario === 'one approval') await db.userMergeConsent.update({ where: key, data: { targetLoginAt: null, targetLoginMethod: null } });
      if (scenario === 'expired') await db.userMergeConsent.update({ where: key, data: { expiresAt: new Date(0) } });
      if (scenario === 'spent') await db.userMergeConsent.update({ where: key, data: { consumedAt: new Date() } });
      if (scenario === 'deleted source') await db.user.update({ where: { id: f.source.id }, data: { deletedAt: new Date() } });
      const ctx = scenario === 'wrong requester' ? { ...f.ctx, userId: f.target.id } : f.ctx;
      await expect(preview({ source: f.source.id, target: f.target.id, consentProof: f.proof }, ctx))
        .rejects.toMatchObject({ extensions: { code: 'MERGE_CONSENT_REQUIRED' } });
    },
  );
  it.each([false, true])('differentially predicts identity transfers when target identities are present: %s', async occupied => {
    const f = await fixture();
    await db.user.update({ where: { id: f.source.id }, data: { githubId: 123451, githubUsername: 'source-gh', appleId: 'source-apple', roles: ['OWNER'] } });
    if (occupied) await db.user.update({ where: { id: f.target.id }, data: { githubId: 123452, githubUsername: 'target-gh', googleId: 'target-google', appleId: 'target-apple' } });
    const source = await db.user.findUniqueOrThrow({ where: { id: f.source.id } });
    const target = await db.user.findUniqueOrThrow({ where: { id: f.target.id } });
    const input = { source: source.id, target: target.id, consentProof: f.proof };
    const plan = await preview(input, f.ctx);
    const merged = await orgMutations.mergeUsers({}, { input }, f.ctx);
    for (const field of ['githubId', 'githubUsername', 'googleId', 'appleId', 'email'] as const) {
      const outcome = plan.fields.find((x: { field: string }) => x.field === field);
      expect(merged[field]).toEqual(outcome.winner === 'SOURCE' ? source[field] : target[field]);
    }
    expect(source.roles).toContain('OWNER');
    expect(plan.targetRoles).toEqual(target.roles);
    expect(merged.roles).toEqual(target.roles);
    const tombstone = await db.user.findUniqueOrThrow({ where: { id: source.id } });
    for (const field of ['githubId', 'githubUsername', 'googleId', 'appleId', 'email'] as const) expect(tombstone[field]).toBeNull();
  });
});

describe('#838 collision privacy and merge consequences', () => {
  it('does not expose a collision on another person’s private App to a platform admin', async () => {
    const f = await fixture();
    const owner = await db.user.create({ data: { handle: 'private-app-owner' } });
    const app = await db.app.create({ data: { ownerUserId: owner.id, name: 'Private', urn: 'private-app-owner:private' } });
    await db.appMember.createMany({ data: [
      { appId: app.id, userId: f.source.id, role: 'member' },
      { appId: app.id, userId: f.target.id, role: 'member' },
    ] });
    const input = { source: f.source.id, target: f.target.id, consentProof: f.proof };
    const hidden = await preview(input, f.ctx);
    expect(hidden.entitlements).not.toEqual(expect.arrayContaining([expect.objectContaining({ resourceId: app.id })]));
    await db.appMember.create({ data: { appId: app.id, userId: f.admin.id, role: 'member' } });
    const memberOnly = await preview(input, f.ctx);
    expect(memberOnly.entitlements).not.toEqual(expect.arrayContaining([expect.objectContaining({ resourceId: app.id })]));
    await db.appMember.update({ where: { appId_userId: { appId: app.id, userId: f.admin.id } }, data: { role: 'owner' } });
    const visible = await preview(input, f.ctx);
    expect(visible.entitlements).toContainEqual({ kind: 'app', resourceId: app.id, rule: 'target-wins' });
  });
  it('reports the source sign-ins and all API keys that execution ends or revokes', async () => {
    const f = await fixture();
    await db.signIn.create({ data: { userId: f.source.id, method: 'email', expiresAt: new Date(Date.now() + 60_000) } });
    await db.userApiKey.create({ data: { userId: f.source.id, keyHash: '838-fixture-key', keyPreview: 'test', oauthScopes: [] } });
    const input = { source: f.source.id, target: f.target.id, consentProof: f.proof };
    const result = await preview(input, f.ctx);
    expect(result.credentialEffects).toMatchObject({ signIns: 1, apiKeys: 1 });
    // The source's email is overwritten by the target's (plan.credentialsLost), then the two effects this fixture seeds.
    // #7423 F7: compared as a set; the order is no part of the contract (cor:api:010:02).
    expect([...result.credentialsLost].sort()).toEqual(['email', 'signIns', 'apiKeys'].sort());
    await orgMutations.mergeUsers({}, { input }, f.ctx);
    expect(await db.signIn.count({ where: { userId: f.source.id, endedAt: null } })).toBe(0);
    expect(await db.userApiKey.count({ where: { userId: f.source.id, revokedAt: null } })).toBe(0);
  });
});

describe('#838 blocker and external identity predictions', () => {
  it('lists a live passkey as a blocker without spending the proof or exposing passkey details', async () => {
    const f = await fixture();
    await insertSoftPasskey(db, f.source.id, softPasskey(), { label: 'private label' });
    const input = { source: f.source.id, target: f.target.id, consentProof: f.proof };
    const result = await preview(input, f.ctx);
    expect(result.blockers).toEqual([{ code: 'MERGE_SOURCE_HAS_PASSKEYS', count: 1 }]);
    expect(JSON.stringify(result.blockers)).not.toContain('private label');
    await expect(orgMutations.mergeUsers({}, { input }, f.ctx)).rejects.toMatchObject({ extensions: { code: 'MERGE_SOURCE_HAS_PASSKEYS' } });
    expect((await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: createHash('sha256').update(f.proof).digest('hex') } })).consumedAt).toBeNull();
  });
  it.each([false, true])('predicts a paired external identity when the target is occupied: %s', async occupied => {
    const f = await fixture();
    const app1 = await db.app.create({ data: { ownerUserId: f.source.id, name: 'External one', urn: 'preview-source:external-one' } });
    const app2 = await db.app.create({ data: { ownerUserId: f.target.id, name: 'External two', urn: 'preview-target:external-two' } });
    await db.user.update({ where: { id: f.source.id }, data: { externalAppId: app1.id, externalId: 'external-source' } });
    if (occupied) await db.user.update({ where: { id: f.target.id }, data: { externalAppId: app2.id, externalId: 'external-target' } });
    const source = await db.user.findUniqueOrThrow({ where: { id: f.source.id } });
    const target = await db.user.findUniqueOrThrow({ where: { id: f.target.id } });
    const input = { source: source.id, target: target.id, consentProof: f.proof };
    const plan = await preview(input, f.ctx);
    expect(plan.fields.find((x: { field: string }) => x.field === 'externalId').winner).toBe(occupied ? 'TARGET' : 'SOURCE');
    expect(occupied ? plan.credentialsLost : plan.credentialsGained).toContain('externalId');
    const merged = await orgMutations.mergeUsers({}, { input }, f.ctx);
    expect(merged.externalId).toBe(occupied ? target.externalId : source.externalId);
    expect(merged.externalAppId).toBe(occupied ? target.externalAppId : source.externalAppId);
  });
});

it('lists a count-only blocker when either account is named in an open alarm', async () => {
  const f = await fixture();
  const app = await db.app.create({ data: { ownerUserId: f.admin.id, name: 'Alarm app', urn: 'preview-admin:alarm-app' } });
  await db.agentTeamEvent.create({ data: { appId: app.id, type: 'test.alarm', severity: 'alarm', chain: [{ userId: f.source.id }], payload: {} } });
  const input = { source: f.source.id, target: f.target.id, consentProof: f.proof };
  const result = await preview(input, f.ctx);
  expect(result.blockers).toEqual([{ code: 'MERGE_USER_IN_OPEN_ALARMS', count: 1 }]);
  expect(JSON.stringify(result.blockers)).not.toContain(app.id);
  await expect(orgMutations.mergeUsers({}, { input }, f.ctx)).rejects.toMatchObject({ extensions: { code: 'MERGE_USER_IN_OPEN_ALARMS', alarmCount: 1 } });
});

it('previews after both real fresh-login approvals and leaves that proof spendable', async () => {
  const f = await fixture();
  const { beginUserMergeConsent, approveUserMergeConsent } = await import('../../../lib/userMergeConsent.js');
  const { transportRateIdentity } = await import('../../../lib/rateLimit/identity.js');
  const { proof } = await beginUserMergeConsent(db, f.source.id, f.target.id, f.admin.id, transportRateIdentity({ workerCredential: null, userId: f.admin.id }));
  const key = { proofHash: createHash('sha256').update(proof).digest('hex') };
  const issued = await db.userMergeConsent.findUniqueOrThrow({ where: key });
  const context = (userId: string): AuthRequest => ({ workerCredential: null, db, userId, roles: ['READER'], login: { at: issued.createdAt.getTime(), method: 'email' } });
  await approveUserMergeConsent(context(f.source.id), proof, f.source.id, f.target.id);
  await approveUserMergeConsent(context(f.target.id), proof, f.source.id, f.target.id);
  const before = await db.userMergeConsent.findUniqueOrThrow({ where: key });
  const input = { source: f.source.id, target: f.target.id, consentProof: proof };
  expect((await preview(input, f.ctx)).blockers).toEqual([]);
  expect(await db.userMergeConsent.findUniqueOrThrow({ where: key })).toEqual(before);
  await expect(orgMutations.mergeUsers({}, { input }, f.ctx)).resolves.toMatchObject({ id: f.target.id });
});

it('does not adopt a GitHub id when the target already has only a GitHub username', async () => {
  const f = await fixture();
  await db.user.update({ where: { id: f.source.id }, data: { githubId: 838123, githubUsername: 'source-partial-gh' } });
  await db.user.update({ where: { id: f.target.id }, data: { githubUsername: 'target-partial-gh' } });
  const input = { source: f.source.id, target: f.target.id, consentProof: f.proof };
  const plan = await preview(input, f.ctx);
  expect(plan.credentialsLost).toContain('githubId');
  expect(plan.credentialsGained).not.toContain('githubId');
  const merged = await orgMutations.mergeUsers({}, { input }, f.ctx);
  expect(merged.githubId).toBeNull();
  expect(merged.githubUsername).toBe('target-partial-gh');
});

it('rechecks the requester role before resolving either account after proof validation', async () => {
  const f = await fixture();
  await db.user.update({ where: { id: f.admin.id }, data: { roles: ['READER'] } });
  for (const source of [f.source.id, 'not-a-real-user']) {
    await expect(preview({ source, target: f.target.id, consentProof: f.proof }, f.ctx))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  }
});

/**
 * #8246: the preview-then-merge differential for the columns the first grid left out. Each row seeds a source and a target, reads
 * both back, asks the preview, executes the merge on the same proof and compares EVERY field below with the merged user: a row the
 * plan calls SOURCE must hold the source's value, TARGET the target's, NONE null. A change to `planUserMerge` for one field (its
 * winner, or the value it writes) turns a row red. A field that disagrees is a bug to report on #8246, not to fix in this file.
 */
const GRID_FIELDS = ['externalAppId', 'externalId', 'linkedAt', 'identityProvider', 'name', 'avatarUrl'] as const;
type GridField = typeof GRID_FIELDS[number];
const S_AT = new Date('2026-01-02T03:04:05.000Z');
const T_AT = new Date('2026-06-07T08:09:10.000Z');
/** Source / target presence of each of the three profile columns, rotated so every pattern meets every field. */
const PROFILE = {
  identityProvider: { source: 'GITHUB', target: 'EMAIL' },
  name: { source: 'Source Name', target: 'Target Name' },
  avatarUrl: { source: 'https://example.test/source.png', target: 'https://example.test/target.png' },
} as const;
const PATTERNS: Array<{ source: boolean; target: boolean }> = [
  { source: true, target: true }, { source: true, target: false }, { source: false, target: true }, { source: false, target: false },
];
const profileRow = (shift: number) => {
  const source: Record<string, string | null> = {}; const target: Record<string, string | null> = {};
  (['identityProvider', 'name', 'avatarUrl'] as const).forEach((field, i) => {
    const p = PATTERNS[(i + shift) % PATTERNS.length]!;
    source[field] = p.source ? PROFILE[field].source : null;
    target[field] = p.target ? PROFILE[field].target : null;
  });
  return { source, target };
};
type Seed = { source: Record<string, unknown>; target: Record<string, unknown> };
/** The external group needs real Apps for externalAppId; `a1`/`a2` are theirs. */
const externalRows: Array<[string, (a1: string, a2: string) => Seed]> = [
  ['source linked, target empty', (a1) => ({ source: { externalAppId: a1, externalId: 'ext-s', linkedAt: S_AT }, target: {} })],
  ['both linked, both with linkedAt', (a1, a2) => ({ source: { externalAppId: a1, externalId: 'ext-s', linkedAt: S_AT }, target: { externalAppId: a2, externalId: 'ext-t', linkedAt: T_AT } })],
  ['source linked, target empty but for a linkedAt', (a1) => ({ source: { externalAppId: a1, externalId: 'ext-s', linkedAt: S_AT }, target: { linkedAt: T_AT } })],
  ['source linked, target has only an externalAppId', (a1, a2) => ({ source: { externalAppId: a1, externalId: 'ext-s', linkedAt: S_AT }, target: { externalAppId: a2 } })],
  ['source linked, target has only an externalId', (a1) => ({ source: { externalAppId: a1, externalId: 'ext-s', linkedAt: S_AT }, target: { externalId: 'ext-t' } })],
  ['source empty, target linked', (_a1, a2) => ({ source: {}, target: { externalAppId: a2, externalId: 'ext-t', linkedAt: T_AT } })],
  ['source has only a linkedAt, target empty', () => ({ source: { linkedAt: S_AT }, target: {} })],
  ['source has only an externalId, target empty', () => ({ source: { externalId: 'ext-s' }, target: {} })],
  ['both empty', () => ({ source: {}, target: {} })],
];

describe('#8246 differential grid: externalAppId, externalId, linkedAt and the identityProvider / name / avatarUrl group', () => {
  const rows: Array<[string, number, Seed | ((a1: string, a2: string) => Seed)]> = [];
  externalRows.forEach(([label, seed], i) => rows.push([`external: ${label}; profile rotation ${i % 4}`, i % 4, seed]));
  for (let shift = 0; shift < 4; shift++) rows.push([`profile only, rotation ${shift}`, shift, { source: {}, target: {} }]);

  it.each(rows)('%s: every listed field of the merged user is the one the preview named', async (_label, shift, seedOf) => {
    const f = await fixture();
    const a1 = (await db.app.create({ data: { ownerUserId: f.source.id, name: 'Grid one', urn: 'preview-source:grid-one' } })).id;
    const a2 = (await db.app.create({ data: { ownerUserId: f.target.id, name: 'Grid two', urn: 'preview-target:grid-two' } })).id;
    const seed = typeof seedOf === 'function' ? seedOf(a1, a2) : seedOf;
    const profile = profileRow(shift);
    await db.user.update({ where: { id: f.source.id }, data: { ...seed.source, ...profile.source } as never });
    await db.user.update({ where: { id: f.target.id }, data: { ...seed.target, ...profile.target } as never });
    const source = await db.user.findUniqueOrThrow({ where: { id: f.source.id } });
    const target = await db.user.findUniqueOrThrow({ where: { id: f.target.id } });
    const input = { source: source.id, target: target.id, consentProof: f.proof };
    const plan = await preview(input, f.ctx);
    await orgMutations.mergeUsers({}, { input }, f.ctx);
    const merged = await db.user.findUniqueOrThrow({ where: { id: target.id } });
    for (const field of GRID_FIELDS) {
      const outcome = plan.fields.find((x: { field: string }) => x.field === field);
      expect(outcome, `the plan lists ${field}`).toBeDefined();
      const expected = outcome.winner === 'SOURCE' ? source[field as GridField] : outcome.winner === 'TARGET' ? target[field as GridField] : null;
      expect(merged[field as GridField], `${field}: the plan said ${outcome.winner}`).toEqual(expected);
    }
  });
});
