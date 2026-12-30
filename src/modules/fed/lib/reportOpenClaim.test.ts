/**
 * amalit-server#8927 (S3b) — one open claim is reported, and recovered when the commit window has passed. Run against the registry's fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import type { RegistryClient } from '@amalit/registry-client';

const sent = vi.hoisted(() => vi.fn(async (_m: { to: string; subject: string; html: string }) => ({ data: { id: 'm1' }, error: null })));
vi.mock('resend', () => ({ Resend: class { emails = { send: sent }; } }));

import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { redirectLogOutput } from '../../../shared/lib/log/index.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { provisionEmailUser } from '../../auth/auth/userProvision.js';
import { setRegistryClientForTests } from './registryClient.js';
import { fillFedSlots } from '../fill.js';
import { MAX_CLAIM_ATTEMPTS, reportOpenClaim } from './reportOpenClaim.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;
let other: RegistryClient;
let lines: string[];
let restoreLog: () => void;

const ctxOf = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] }) as Context;
const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
const onlyClaim = async () => (await db.registryClaim.findMany()).at(0)!;

beforeEach(async () => {
  await cleanDb(db);
  sent.mockClear();
  process.env.RESEND_API_KEY = 'test-key';
  process.env.EMAIL_FROM = 'noreply@example.test';
  fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  other = (await fake.addServer({ id: 'us', url: 'https://us.example.test' })).client;
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  setRegistryClientForTests(null);
  globalThis.fetch = fake.fetch;
  fillFedSlots();
  lines = [];
  restoreLog = redirectLogOutput((l) => lines.push(l), 'info');
});
afterEach(() => {
  restoreLog();
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
});

/** Another server of the registry claims `name` (reserve, confirm, commit). */
async function takeAtOtherServer(name: string, kind: 'user' | 'org' = 'user'): Promise<void> {
  const { reservation } = await other.reserve(name);
  await other.confirm({ reservation, kind });
  await other.commit(reservation);
}

/** A sign-up whose report failed: the user, and the claim row it left. */
async function signUpWithOpenClaim(email: string, how: 'network' | 'drop-answer' = 'network') {
  fake.failNext('/v1/names/commit', how);
  const u = await provisionEmailUser(db, email);
  const user = await db.user.findUniqueOrThrow({ where: { id: u.id } });
  return { user, claim: await onlyClaim() };
}

/** A user with a stored receipt who renamed; the rename's report failed, so its claim row is open. */
async function renameWithOpenClaim(email: string, newHandle: string, how: 'network' | 'drop-answer' = 'network') {
  const u = await provisionEmailUser(db, email);
  const before = await db.user.findUniqueOrThrow({ where: { id: u.id } });
  fake.failNext('/v1/names/commit', how);
  await M.updateMyProfile({}, { handle: newHandle }, ctxOf(u.id));
  return { before, claim: await onlyClaim() };
}

describe('the report of an open claim', () => {
  it('crash after the local commit, before the report: the receipt is stored, the row is gone, identity_id is the receipt sub', async () => {
    const { user, claim } = await signUpWithOpenClaim('crash8927@example.test');
    expect(await db.registryReceipt.count()).toBe(0);
    expect(await reportOpenClaim(db, claim)).toBe('reported');
    expect(await db.registryClaim.count()).toBe(0);
    const receipt = await db.registryReceipt.findUniqueOrThrow({ where: { principalId: user.principalId! } });
    expect(receipt.holderServer).toBe('eu');
    const after = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.identityId).toBe(user.identityId);
    expect(fake.nameState(user.handle!)).toBe('active');
  });

  it('if only the answer was lost, the retry gets the same receipt', async () => {
    const { user, claim } = await signUpWithOpenClaim('lost8927@example.test', 'drop-answer');
    expect(await reportOpenClaim(db, claim)).toBe('reported');
    const stored = await db.registryReceipt.findUniqueOrThrow({ where: { principalId: user.principalId! } });
    const again = await (await import('./registryClient.js')).getRegistryClient()!.commit(claim.reservation);
    expect(again.receipt).toBe(stored.receipt);
  });

  it('the registry down: attempts rises and nothing else changes', async () => {
    const { claim } = await signUpWithOpenClaim('down8927@example.test');
    fake.setDown(true);
    expect(await reportOpenClaim(db, claim)).toBe('later');
    const after = await onlyClaim();
    expect(after.attempts).toBe(claim.attempts + 1);
    expect({ ...after, attempts: 0 }).toEqual({ ...claim, attempts: 0 });
    expect(await db.registryReceipt.count()).toBe(0);
  });

  it('after 20 failed attempts with another code the claim is stuck', async () => {
    const { claim } = await signUpWithOpenClaim('code8927@example.test');
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (String(input instanceof Request ? input.url : input).includes('/v1/names/commit')) {
        return new Response(JSON.stringify({ error: { code: 'SOMETHING_ELSE' } }), { status: 403, headers: { 'content-type': 'application/json' } });
      }
      return fake.fetch(input, init);
    }) as typeof fetch;
    await db.registryClaim.update({ where: { id: claim.id }, data: { attempts: MAX_CLAIM_ATTEMPTS - 1 } });
    expect(await reportOpenClaim(db, (await onlyClaim()))).toBe('stuck');
    const row = await onlyClaim();
    expect(row.stuckAt).not.toBeNull();
    expect(lines.join('\n')).toContain('fed.claim.stuck');
  });
});

describe('the report comes after the commit window', () => {
  it('the same name is claimed again: the new receipt and a new id replace the old id', async () => {
    const { user, claim } = await signUpWithOpenClaim('late8927@example.test');
    fake.advance(901);
    expect(await reportOpenClaim(db, claim)).toBe('reclaimed');
    expect(fake.nameState(user.handle!)).toBe('active');
    expect(await db.registryClaim.count()).toBe(0);
    const after = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.identityId).toBeTruthy();
    expect(after.identityId).not.toBe(user.identityId);
    const stored = await db.registryReceipt.findUniqueOrThrow({ where: { principalId: user.principalId! } });
    expect(JSON.parse(Buffer.from(stored.receipt.split('.')[1]!, 'base64url').toString()).sub).toBe(after.identityId);
    expect(await db.user.count({ where: { identityId: user.identityId } })).toBe(0);
  });

  it('if the name is taken, the account gets a new generated name, is told, and the operator sees the event', async () => {
    const { user, claim } = await signUpWithOpenClaim('taken8927@example.test');
    fake.advance(901);
    await takeAtOtherServer(user.handle!);
    expect(await reportOpenClaim(db, claim)).toBe('renamed');
    const after = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.handle).not.toBe(user.handle);
    expect(after.principalId).not.toBe(user.principalId);
    expect(fake.nameState(after.handle!)).toBe('active');
    expect(await db.registryReceipt.count({ where: { principalId: after.principalId! } })).toBe(1);
    expect(await db.registryClaim.count()).toBe(0);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]![0]).toMatchObject({ to: 'taken8927@example.test' });
    expect(sent.mock.calls[0]![0].html).toContain(after.handle!);
    expect(lines.join('\n')).toContain('fed.claim.root_replaced');
  });

  it('a commit that landed with its answer lost, the server down past the window: a new generated name, never two holders', async () => {
    const { user, claim } = await signUpWithOpenClaim('both8927@example.test', 'drop-answer');
    fake.advance(901);
    expect(fake.nameState(user.handle!)).toBe('active');
    expect(await reportOpenClaim(db, claim)).toBe('renamed');
    const after = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.handle).not.toBe(user.handle);
    expect(fake.nameState(user.handle!)).toBe('active');
    for (const name of [user.handle!, after.handle!]) {
      expect(await db.user.count({ where: { handle: name } })).toBe(name === after.handle ? 1 : 0);
    }
  });

  it('an organization whose slug is gone gets <slug>-<8 hex>', async () => {
    const owner = await provisionEmailUser(db, 'orgowner8927@example.test');
    fake.failNext('/v1/names/commit', 'network');
    const org = await M.createOrganization({}, { name: 'Acme', urn: 'acme8927' }, ctxOf(owner.id));
    const claim = await onlyClaim();
    fake.advance(901);
    await takeAtOtherServer('acme8927', 'org');
    expect(await reportOpenClaim(db, claim)).toBe('renamed');
    const row = await db.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect(row.urn).toMatch(/^acme8927-[0-9a-f]{8}$/);
    expect(fake.nameState(row.urn)).toBe('active');
    expect(await db.registryReceipt.count({ where: { principalId: row.principalId! } })).toBe(1);
  });
});

describe('a rename reported after the commit window', () => {
  it('is claimed again with the previous receipt: the new name is active and the id is the same', async () => {
    const { before, claim } = await renameWithOpenClaim('ren8927@example.test', 'renamed8927');
    fake.advance(901);
    expect(await reportOpenClaim(db, claim)).toBe('reclaimed');
    expect(fake.nameState('renamed8927')).toBe('active');
    const after = await db.user.findUniqueOrThrow({ where: { id: before.id } });
    expect(after.identityId).toBe(before.identityId);
    expect(after.handle).toBe('renamed8927');
    expect(await db.registryClaim.count()).toBe(0);
    expect(await db.registryReceipt.count({ where: { principalId: after.principalId! } })).toBe(1);
    expect(await db.registryReceipt.count({ where: { principalId: before.principalId! } })).toBe(0);
  });

  it('with the new name taken and the old name still active, the account goes back to its old name and principal', async () => {
    const { before, claim } = await renameWithOpenClaim('back8927@example.test', 'newback8927');
    const oldReceipt = await db.registryReceipt.findUniqueOrThrow({ where: { principalId: before.principalId! } });
    fake.advance(901);
    await takeAtOtherServer('newback8927');
    expect(await reportOpenClaim(db, claim)).toBe('reverted');
    const after = await db.user.findUniqueOrThrow({ where: { id: before.id } });
    expect(after.handle).toBe(before.handle);
    expect(after.principalId).toBe(before.principalId);
    expect((await db.principal.findUniqueOrThrow({ where: { id: before.principalId! } })).status).toBe('active');
    expect((await db.registryReceipt.findUniqueOrThrow({ where: { principalId: before.principalId! } })).receipt).toBe(oldReceipt.receipt);
    expect(fake.nameState(before.handle!)).toBe('active');
    expect(await db.registryClaim.count()).toBe(0);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]![0].html).toContain(before.handle!);
  });

  it('with the new name taken and the old name retired, the claim is stuck and an admin is told', async () => {
    const { before, claim } = await renameWithOpenClaim('stuck8927@example.test', 'newstuck8927', 'drop-answer');
    fake.advance(901);
    expect(fake.nameState(before.handle!)).toBe('retired');
    expect(await reportOpenClaim(db, claim)).toBe('stuck');
    expect((await onlyClaim()).stuckAt).not.toBeNull();
    expect(lines.join('\n')).toContain('fed.claim.stuck');
  });

  it('after a failed report the old receipt and previous_principal_id are still there', async () => {
    const { before, claim } = await renameWithOpenClaim('keep8927@example.test', 'newkeep8927');
    expect(claim.previousPrincipalId).toBe(before.principalId);
    expect(await db.registryReceipt.count({ where: { principalId: before.principalId! } })).toBe(1);
  });
});

describe('an account that is gone', () => {
  it('deleted between the job read and its write gets no receipt and no id: the result is gone', async () => {
    const { user, claim } = await signUpWithOpenClaim('gone8927@example.test');
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (String(input instanceof Request ? input.url : input).includes('/v1/names/commit')) {
        await db.registryClaim.deleteMany({ where: { id: claim.id } });
        await db.user.delete({ where: { id: user.id } });
      }
      return fake.fetch(input, init);
    }) as typeof fetch;
    expect(await reportOpenClaim(db, claim)).toBe('gone');
    expect(await db.registryReceipt.count()).toBe(0);
    expect(await db.user.count({ where: { identityId: user.identityId } })).toBe(0);
  });
});

describe('the batch and the logs', () => {
  it('one failing claim does not stop the others (each has its own result)', async () => {
    const a = await signUpWithOpenClaim('a8927@example.test');
    const b = await signUpWithOpenClaim('b8927@example.test');
    const claims = await db.registryClaim.findMany({ orderBy: { createdAt: 'asc' } });
    expect(claims).toHaveLength(2);
    void a; void b;
    fake.failNext('/v1/names/commit', 'network');
    const results = await Promise.all(claims.map((c) => reportOpenClaim(db, c).catch(() => 'error')));
    expect(results.filter((r) => r === 'reported')).toHaveLength(1);
    expect(results.filter((r) => r === 'later')).toHaveLength(1);
  });

  it('the log lines hold no name and no token', async () => {
    const { user, claim } = await signUpWithOpenClaim('logs8927@example.test');
    fake.advance(901);
    await takeAtOtherServer(user.handle!);
    await reportOpenClaim(db, claim);
    const text = lines.join('\n');
    expect(text).toContain('fed.claim.root_replaced');
    expect(text).not.toContain(user.handle!);
    expect(text).not.toContain(claim.reservation);
  });
});
void generateId;
