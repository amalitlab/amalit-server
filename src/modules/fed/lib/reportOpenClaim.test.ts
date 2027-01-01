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
const subOf = (receipt: string): string => JSON.parse(Buffer.from(receipt.split('.')[1]!, 'base64url').toString()).sub;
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
    expect(after.identityId).toBe(subOf(receipt.receipt));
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
    expect(subOf(stored.receipt)).toBe(after.identityId);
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
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]![0].to).toBe('orgowner8927@example.test');
  });

  it('a slug of more than 40 characters is cut to 40 before the suffix', async () => {
    const owner = await provisionEmailUser(db, 'longowner8927@example.test');
    const slug = 'a-very-long-organization-slug-of-forty-five-chars';
    fake.failNext('/v1/names/commit', 'network');
    const org = await M.createOrganization({}, { name: 'Long', urn: slug }, ctxOf(owner.id));
    const claim = await onlyClaim();
    fake.advance(901);
    await takeAtOtherServer(slug, 'org');
    expect(await reportOpenClaim(db, claim)).toBe('renamed');
    const row = await db.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect(row.urn).toMatch(new RegExp(`^${slug.slice(0, 40)}-[0-9a-f]{8}$`));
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

describe('a claim row that outlived its account is dropped, not re-picked (blind N2)', () => {
  it('replace: the account is gone, the row is removed and the result is gone', async () => {
    const { user, claim } = await signUpWithOpenClaim('orphanr8927@example.test');
    fake.advance(901);
    await takeAtOtherServer(user.handle!);
    // The account vanishes without taking its claim row with it (the shape the review asked about).
    await db.user.delete({ where: { id: user.id } });
    expect(await db.registryClaim.count({ where: { id: claim.id } })).toBe(1);
    expect(await reportOpenClaim(db, claim)).toBe('gone');
    expect(await db.registryClaim.count({ where: { id: claim.id } })).toBe(0);
  });

  it('late claim: the same', async () => {
    const { claim, user } = await signUpWithOpenClaim('orphanl8927@example.test');
    fake.advance(901);
    await db.user.delete({ where: { id: user.id } });
    expect(await reportOpenClaim(db, claim)).toBe('gone');
    expect(await db.registryClaim.count({ where: { id: claim.id } })).toBe(0);
  });
});

describe('a claim row that outlived its account: the other branches (blind N2, P3)', () => {
  it('replace, organization: the org is gone, only that row is removed and a sibling row stays', async () => {
    const owner = await provisionEmailUser(db, 'orphanorg8927@example.test');
    fake.failNext('/v1/names/commit', 'network');
    const org = await M.createOrganization({}, { name: 'Orph', urn: 'orph8927' }, ctxOf(owner.id));
    const claim = await onlyClaim();
    const sibling = await db.registryClaim.create({ data: { reservation: 'sibling-token-8927', name: 'sibling8927', kind: 'user', principalId: null } });
    fake.advance(901);
    await takeAtOtherServer('orph8927', 'org');
    await db.organization.delete({ where: { id: org.id } });
    expect(await reportOpenClaim(db, claim)).toBe('gone');
    expect(await db.registryClaim.count({ where: { id: claim.id } })).toBe(0);
    expect(await db.registryClaim.count({ where: { id: sibling.id } })).toBe(1);
  });

  it('revert, user: the account is gone, the row is removed', async () => {
    const { before, claim } = await renameWithOpenClaim('orphanv8927@example.test', 'neworphanv8927');
    fake.advance(901);
    await takeAtOtherServer('neworphanv8927');
    await db.user.delete({ where: { id: before.id } });
    expect(await reportOpenClaim(db, claim)).toBe('gone');
    expect(await db.registryClaim.count({ where: { id: claim.id } })).toBe(0);
  });
});

describe('the batch and the logs', () => {
  it('one failing claim does not stop the others (each has its own result)', async () => {
    await signUpWithOpenClaim('a8927@example.test');
    await signUpWithOpenClaim('b8927@example.test');
    const claims = await db.registryClaim.findMany({ orderBy: { createdAt: 'asc' } });
    expect(claims).toHaveLength(2);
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

/** Runs `onCall` before the fake answers a call whose path contains `path`. */
function hookRoute(path: string, onCall: () => Promise<void>): void {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (String(input instanceof Request ? input.url : input).includes(path)) await onCall();
    return fake.fetch(input, init);
  }) as typeof fetch;
}

describe('the registry down never gives up a claim (amalit-server#8927, blind F3)', () => {
  it('after more than 20 attempts with the registry unreachable the claim is not stuck', async () => {
    const { claim } = await signUpWithOpenClaim('downlong8927@example.test');
    await db.registryClaim.update({ where: { id: claim.id }, data: { attempts: MAX_CLAIM_ATTEMPTS + 10 } });
    fake.setDown(true);
    expect(await reportOpenClaim(db, await onlyClaim())).toBe('later');
    const row = await onlyClaim();
    expect(row.stuckAt).toBeNull();
    expect(row.attempts).toBe(MAX_CLAIM_ATTEMPTS + 11);
  });
});

describe('a claim deleted while the registry is being asked stores nothing, on every recovery path (blind F4)', () => {
  it('the same name claimed again: no new claim row, no identity change', async () => {
    const { user, claim } = await signUpWithOpenClaim('glate8927@example.test');
    fake.advance(901);
    hookRoute('/v1/names/reserve', async () => { await db.registryClaim.deleteMany(); });
    expect(await reportOpenClaim(db, claim)).toBe('gone');
    expect(await db.registryClaim.count()).toBe(0);
    expect(await db.registryReceipt.count()).toBe(0);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).identityId).toBe(user.identityId);
  });

  it('a name replaced: the account keeps its handle and principal, no claim row is made', async () => {
    const { user, claim } = await signUpWithOpenClaim('grepl8927@example.test');
    fake.advance(901);
    await takeAtOtherServer(user.handle!);
    hookRoute('/v1/names/reserve', async () => { await db.registryClaim.deleteMany(); });
    expect(await reportOpenClaim(db, claim)).toBe('gone');
    const after = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.handle).toBe(user.handle);
    expect(after.principalId).toBe(user.principalId);
    expect(await db.registryClaim.count()).toBe(0);
    expect(sent).not.toHaveBeenCalled();
  });

  it('a rename taken back: the account keeps its new name, nothing is restored', async () => {
    const { before, claim } = await renameWithOpenClaim('grev8927@example.test', 'newgrev8927');
    fake.advance(901);
    await takeAtOtherServer('newgrev8927');
    hookRoute('/v1/names/check', async () => { await db.registryClaim.deleteMany(); });
    expect(await reportOpenClaim(db, claim)).toBe('gone');
    const after = await db.user.findUniqueOrThrow({ where: { id: before.id } });
    expect(after.handle).toBe('newgrev8927');
    expect((await db.principal.findUniqueOrThrow({ where: { id: before.principalId! } })).status).toBe('released');
    expect(sent).not.toHaveBeenCalled();
  });
});

describe('the lock order matches account deletion (local review P2, blind F2)', () => {
  it('a deletion that holds the user row and then removes the claim row does not deadlock with a name being replaced', async () => {
    const { user, claim } = await signUpWithOpenClaim('dead8927@example.test');
    fake.advance(901);
    await takeAtOtherServer(user.handle!);
    let locked!: () => void;
    const holding = new Promise<void>((r) => { locked = r; });
    // What deleteUser does: the user row FOR UPDATE first, then the claim rows of the person.
    const deletion = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
      locked();
      await new Promise((r) => setTimeout(r, 1500));
      await tx.registryClaim.deleteMany({ where: { id: claim.id } });
    });
    await holding;
    const [job, del] = await Promise.allSettled([reportOpenClaim(db, claim), deletion]);
    expect(del.status).toBe('fulfilled');
    expect(job).toEqual({ status: 'fulfilled', value: 'gone' });
    expect(await db.registryClaim.count()).toBe(0);
  }, 30_000);
});

describe('a confirm that lands at the registry after the 3-second local timeout (acceptance point of #9393)', () => {
  it('the sign-up fails at the limit with nothing local and no claim row; the confirmed name is held for the window, then free, and a retry succeeds', async () => {
    const { CONFIRM_TIMEOUT_MS } = await import('./rootClaims.js');
    const { RegistryUnavailable } = await import('../../auth/lib/registry/registryUnavailable.js');
    const urlOf = (input: Parameters<typeof fetch>[0]) => String(input instanceof Request ? input.url : input);
    const reserved: string[] = [];
    let confirmedAtRegistry = false;
    let aborted = false;
    let releaseTried = false;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      // The worst case: the registry is as unreachable for the give-back as it was for the answer, so only its window frees the name.
      if (urlOf(input).includes('/v1/names/release')) { releaseTried = true; throw new Error('registry unreachable'); }
      if (urlOf(input).includes('/v1/names/reserve')) {
        const body = JSON.parse(String(init?.body ?? (input instanceof Request ? await input.clone().text() : '{}')));
        if (typeof body.name === 'string') reserved.push(body.name);
      }
      const res = await fake.fetch(input, init); // the confirm takes effect at the registry
      if (!urlOf(input).includes('/v1/names/confirm')) return res;
      confirmedAtRegistry = true;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, CONFIRM_TIMEOUT_MS + 2_000);
        init?.signal?.addEventListener('abort', () => { aborted = true; clearTimeout(t); resolve(); }, { once: true });
      });
      throw new Error('answer arrived too late');
    }) as typeof fetch;
    const started = Date.now();
    // Pins the limit: ended by the 3 s abort (not by the stub's 5 s), as RegistryUnavailable.
    await expect(provisionEmailUser(db, 'slow8927@example.test')).rejects.toBeInstanceOf(RegistryUnavailable);
    const elapsed = Date.now() - started;
    expect(aborted).toBe(true);
    expect(CONFIRM_TIMEOUT_MS).toBe(3_000); // the limit's value, pinned by its literal
    expect(elapsed).toBeGreaterThanOrEqual(3_000 - 100);
    expect(elapsed).toBeLessThan(5_000); // the stub's own answer comes at 5 s: ended by the abort, not by it
    expect(confirmedAtRegistry).toBe(true);
    expect(reserved).toHaveLength(1);
    const confirmedName = reserved[0]!;
    // Nothing local, so nothing for the job to pick up.
    expect(await db.user.findUnique({ where: { email: 'slow8927@example.test' } })).toBeNull();
    expect(await db.registryClaim.count()).toBe(0);
    expect(await db.principal.count()).toBe(0);
    expect(releaseTried).toBe(true); // the give-back was tried, and lost
    // Registry side: confirmed but never committed. The name is held as `pending` for the 900-second commit window, and `free` after it.
    expect(fake.nameState(confirmedName)).toBe('pending');
    fake.advance(899);
    expect(fake.nameState(confirmedName)).toBe('pending'); // still held just before the window ends
    fake.advance(2);
    expect(fake.nameState(confirmedName)).toBe('free');
    globalThis.fetch = fake.fetch;
    const again = await provisionEmailUser(db, 'slow8927@example.test');
    expect(again.email).toBe('slow8927@example.test');
  }, 30_000);
});

describe('the notice mail escapes tenant input (blind F12)', () => {
  it('an organization name with markup is escaped', async () => {
    const { rootNoticeEmail } = await import('../../auth/auth/email.js');
    const { html } = rootNoticeEmail({ kind: 'replaced', of: 'organization', oldName: 'a', newName: 'b"<i>', organizationName: '<script>x</script> & co' });
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<i>');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt; &amp; co');
  });
});

describe('the one door from released back to active (security P3-3)', () => {
  it('restores only a principal released by a rename, with its own name', async () => {
    const { restoreReleasedPrincipal } = await import('../../auth/lib/principal/mintPrincipal.js');
    const mk = (name: string, releaseReason: string | null) =>
      db.principal.create({ data: { kind: 'user', name, status: 'released', releasedAt: new Date(), releaseReason } as never });
    const byRename = await mk('rest-rename8927', 'rename');
    const byDeletion = await mk('rest-deleted8927', 'deletion');
    await expect(db.$transaction((tx) => restoreReleasedPrincipal(tx, byDeletion.id, 'rest-deleted8927'))).rejects.toThrow();
    await expect(db.$transaction((tx) => restoreReleasedPrincipal(tx, byRename.id, 'another-name8927'))).rejects.toThrow();
    await db.$transaction((tx) => restoreReleasedPrincipal(tx, byRename.id, 'rest-rename8927'));
    expect((await db.principal.findUniqueOrThrow({ where: { id: byRename.id } })).status).toBe('active');
    expect((await db.principal.findUniqueOrThrow({ where: { id: byDeletion.id } })).status).toBe('released');
  });
});

describe('the organization notice goes to live owners of a live organization only (security P3-2)', () => {
  it('not to admins, removed owners, owners without an address, or any member of a deleted organization', async () => {
    const mkUser = (email: string | null) => db.user.create({ data: { email, identityProvider: 'EMAIL', roles: ['READER'] } as never });
    const owner = await mkUser('owner8927o@example.test');
    const admin = await mkUser('admin8927o@example.test');
    const removed = await mkUser('removed8927o@example.test');
    const noMail = await mkUser(null);
    const live = await db.organization.create({ data: { name: 'Live', urn: 'live8927o' } });
    const dead = await db.organization.create({ data: { name: 'Dead', urn: 'dead8927o', deletedAt: new Date() } });
    const member = (organizationId: string, userId: string, role: string, deletedAt: Date | null = null) =>
      db.orgMember.create({ data: { organizationId, userId, role, deletedAt } as never });
    await member(live.id, owner.id, 'OWNER');
    await member(live.id, admin.id, 'ADMIN');
    await member(live.id, removed.id, 'OWNER', new Date());
    await member(live.id, noMail.id, 'OWNER');
    await member(dead.id, owner.id, 'OWNER');
    const { ownerEmails } = await import('./reportOpenClaim.js');
    expect(await ownerEmails(db, live.id)).toEqual(['owner8927o@example.test']);
    expect(await ownerEmails(db, dead.id)).toEqual([]);
  });
});
