/**
 * amalit-server#8931 (S7) — a link to another server: what is offered, what is issued, what the token holds. Run against the registry's fake;
 * the link is verified as the target server would, with the package's own `verifyLink`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { matchesBind, verifyLink } from '@amalit/registry-client';

const sent = vi.hoisted(() => vi.fn(async (_m: { to: string; subject: string; html: string }) => ({ data: { id: 'm1' }, error: null })));
vi.mock('resend', () => ({ Resend: class { emails = { send: sent }; } }));

import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { redirectLogOutput } from '../../../shared/lib/log/index.js';
import { provisionEmailUser } from '../../auth/auth/userProvision.js';
import { setRegistryClientForTests } from './registryClient.js';
import { refreshDirectory } from './directoryCopy.js';
import { fillFedSlots } from '../fill.js';
import { issueLink, normalizeServerUrl } from './issueLink.js';
import { linkOptions } from './linkOptions.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;
let lines: string[];
let restoreLog: () => void;

beforeEach(async () => {
  await cleanDb(db);
  process.env.RESEND_API_KEY = 'test-key';
  process.env.EMAIL_FROM = 'noreply@example.test';
  fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'a', url: 'https://a.example.test' });
  await fake.addServer({ id: 'b', url: 'https://B.Example.test/' });
  await fake.addServer({ id: 'c', url: 'https://c.example.test' });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'a');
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

/** A person with a receipt, a verified email, and a fresh directory copy. */
async function person(extra: Record<string, unknown> = {}): Promise<string> {
  const u = await provisionEmailUser(db, 'pat@example.test');
  await db.user.update({ where: { id: u.id }, data: { emailCodeVerifiedAt: new Date(), ...extra } });
  await refreshDirectory(db);
  return u.id;
}

const ageDirectory = (minutes: number) =>
  db.$executeRaw`UPDATE registry_state SET directory_fetched_at = clock_timestamp() AT TIME ZONE 'UTC' - make_interval(mins => ${minutes}::int)`;

const tokenOf = (url: string) => url.split('#')[1]!;
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());

async function verifyAtB(token: string) {
  const directory = fake.directory();
  return verifyLink(token, {
    self: 'b', registry: fake.url, directory, directoryFetchedAt: new Date(), now: new Date(),
    claimJti: async () => true, fetchBlocked: async () => [],
    accepts: { google: true, github: true, email: true, appleTeam: 'TEAM1' },
  });
}

describe('linkOptions', () => {
  it('offers the joined servers but this one, and the email proof only for a verified address', async () => {
    const id = await person();
    const o = await linkOptions(db, id);
    expect(o).toEqual({ available: true, servers: [{ id: 'b', url: 'https://B.Example.test/' }, { id: 'c', url: 'https://c.example.test' }], proofs: ['email'] });
    await db.user.update({ where: { id }, data: { emailCodeVerifiedAt: null } });
    expect((await linkOptions(db, id)).proofs).toEqual([]);
  });

  it('offers google, github and apple by what is set (apple only with a team configured)', async () => {
    const id = await person({ googleId: 'g-1', githubId: 77, appleId: 'ap-1' });
    expect((await linkOptions(db, id)).proofs).toEqual(['google', 'github', 'email']);
    vi.stubEnv('APPLE_TEAM_ID', 'TEAM1');
    expect((await linkOptions(db, id)).proofs).toEqual(['google', 'github', 'apple', 'email']);
  });

  it('leaves out a server the directory lists as suspended', async () => {
    const id = await person();
    fake.setServerState('c', 'suspended');
    await refreshDirectory(db);
    expect((await linkOptions(db, id)).servers.map((s) => s.id)).toEqual(['b']);
  });

  it('says ISLAND on an island, REGISTRY_CLAIM_OPEN with no receipt or an open claim, ACCOUNT_SUSPENDED when suspended', async () => {
    const id = await person();
    await db.user.update({ where: { id }, data: { registrySuspendedAt: new Date() } });
    expect(await linkOptions(db, id)).toMatchObject({ available: false, reason: 'ACCOUNT_SUSPENDED', servers: [], proofs: [] });
    await db.user.update({ where: { id }, data: { registrySuspendedAt: null } });
    await db.registryReceipt.deleteMany();
    expect(await linkOptions(db, id)).toMatchObject({ available: false, reason: 'REGISTRY_CLAIM_OPEN' });
    vi.stubEnv('REGISTRY_URL', '');
    vi.stubEnv('REGISTRY_SERVER_ID', '');
    vi.stubEnv('REGISTRY_SERVER_KEYRING', '');
    expect(await linkOptions(db, id)).toMatchObject({ available: false, reason: 'ISLAND' });
  });

  it('is available at 59 minutes of copy age and COPIES_STALE at 61', async () => {
    const id = await person();
    await ageDirectory(59);
    expect((await linkOptions(db, id)).available).toBe(true);
    await ageDirectory(61);
    expect(await linkOptions(db, id)).toMatchObject({ available: false, reason: 'COPIES_STALE' });
  });
});

describe('issueLink', () => {
  it('issues a link the target accepts: 300 seconds, one bind, no address and no provider id in it, the target recorded', async () => {
    const id = await person({ googleId: 'g-secret-1' });
    const before = fake.calls().length;
    const { url, expiresAt } = await issueLink(db, { userId: id, targetServer: 'b', proof: 'google' });
    expect(url.startsWith('https://b.example.test/auth/link#')).toBe(true);
    const claims = claimsOf(tokenOf(url));
    expect(claims.exp - claims.iat).toBe(300);
    expect(expiresAt.getTime()).toBe(claims.exp * 1000);
    expect(claims.aud).toBe('b');
    const verified = await verifyAtB(tokenOf(url));
    expect(verified.bind.m).toBe('google');
    expect(matchesBind(verified, { m: 'google', value: 'g-secret-1' })).toBe(true);
    expect(matchesBind(verified, { m: 'google', value: 'someone-else' })).toBe(false);
    for (const secret of ['g-secret-1', 'pat@example.test']) {
      expect(url).not.toContain(secret);
      expect(JSON.stringify(verified)).not.toContain(secret);
    }
    expect(fake.calls().length).toBe(before);
    expect(await db.registryLinkTarget.findMany({ where: { userId: id } })).toHaveLength(1);
  });

  it('carries the apple team, and the email in its lower-cased form', async () => {
    vi.stubEnv('APPLE_TEAM_ID', 'TEAM1');
    const id = await person({ appleId: 'ap-1' });
    const apple = await verifyAtB(tokenOf((await issueLink(db, { userId: id, targetServer: 'b', proof: 'apple' })).url));
    expect(apple.bind).toMatchObject({ m: 'apple', team: 'TEAM1' });
    await db.user.update({ where: { id }, data: { email: 'Pat@Example.Test', emailCodeVerifiedAt: new Date() } });
    const email = await verifyAtB(tokenOf((await issueLink(db, { userId: id, targetServer: 'b', proof: 'email' })).url));
    expect(matchesBind(email, { m: 'email', value: 'pat@example.test' })).toBe(true);
  });

  it('refuses a proof the account was not offered (an unverified email, an unset provider) as BAD_USER_INPUT', async () => {
    const id = await person();
    await expect(issueLink(db, { userId: id, targetServer: 'b', proof: 'github' })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    await db.user.update({ where: { id }, data: { emailCodeVerifiedAt: null } });
    await expect(issueLink(db, { userId: id, targetServer: 'b', proof: 'email' })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  });

  it('refuses COPIES_STALE at 61 minutes, issues at 59', async () => {
    const id = await person();
    await ageDirectory(59);
    await expect(issueLink(db, { userId: id, targetServer: 'b', proof: 'email' })).resolves.toBeTruthy();
    await ageDirectory(61);
    await expect(issueLink(db, { userId: id, targetServer: 'b', proof: 'email' })).rejects.toMatchObject({ extensions: { code: 'COPIES_STALE' } });
  });

  it('gives nothing for no receipt or an open claim', async () => {
    const id = await person();
    await db.registryReceipt.deleteMany();
    await expect(issueLink(db, { userId: id, targetServer: 'b', proof: 'email' })).rejects.toMatchObject({ extensions: { code: 'REGISTRY_CLAIM_OPEN' } });
  });

  it('gives nothing while a claim of the name is open, though a receipt is stored (the issue rule)', async () => {
    const id = await person();
    const { principalId } = await db.user.findUniqueOrThrow({ where: { id }, select: { principalId: true } });
    expect(await db.registryReceipt.count()).toBe(1);
    await db.registryClaim.create({ data: { reservation: 'res-open-1', name: 'pat-renamed', kind: 'user', principalId: principalId! } });
    expect(await linkOptions(db, id)).toMatchObject({ available: false, reason: 'REGISTRY_CLAIM_OPEN' });
    await expect(issueLink(db, { userId: id, targetServer: 'b', proof: 'email' })).rejects.toMatchObject({ extensions: { code: 'REGISTRY_CLAIM_OPEN' } });
    expect(await db.registryLinkTarget.count()).toBe(0);
  });

  it('gives nothing to a suspended account', async () => {
    const id = await person();
    await db.user.update({ where: { id }, data: { registrySuspendedAt: new Date() } });
    await expect(issueLink(db, { userId: id, targetServer: 'b', proof: 'email' })).rejects.toMatchObject({ extensions: { code: 'ACCOUNT_SUSPENDED' } });
  });

  it('answers UNAUTHENTICATED for an account that is gone', async () => {
    await expect(issueLink(db, { userId: 'nobody', targetServer: 'b', proof: 'email' })).rejects.toMatchObject({ extensions: { code: 'UNAUTHENTICATED' } });
  });

  it('refuses a server that is this one, not joined, or unknown, with one code', async () => {
    const id = await person();
    fake.setServerState('c', 'suspended');
    await refreshDirectory(db);
    for (const target of ['a', 'c', 'zzz', '', 'https://a.example.test']) {
      await expect(issueLink(db, { userId: id, targetServer: target, proof: 'email' })).rejects.toMatchObject({ extensions: { code: 'LINK_TARGET_UNKNOWN' } });
    }
  });

  it('matches a typed address to the directory case-insensitively, with or without the trailing slash', async () => {
    const id = await person();
    for (const typed of ['https://b.example.test', 'HTTPS://B.EXAMPLE.TEST/', ' b.example.test ']) {
      expect((await issueLink(db, { userId: id, targetServer: typed, proof: 'email' })).url).toMatch(/^https:\/\/b\.example\.test\/auth\/link#/);
    }
    expect(normalizeServerUrl('ftp://x')).toBeNull();
  });

  it('keeps one target row for two links, and carries an onward link as hops 1 then 2', async () => {
    const id = await person();
    const first = claimsOf(tokenOf((await issueLink(db, { userId: id, targetServer: 'b', proof: 'email' })).url));
    await issueLink(db, { userId: id, targetServer: 'b', proof: 'email' });
    expect(await db.registryLinkTarget.count({ where: { userId: id } })).toBe(1);
    expect(first.hops).toHaveLength(1);
    const principalId = (await db.user.findUniqueOrThrow({ where: { id } })).principalId!;
    const stored = await db.registryReceipt.findUniqueOrThrow({ where: { principalId } });
    await db.registryReceipt.update({ where: { principalId }, data: { hops: [first.hops[0]] } });
    const onward = claimsOf(tokenOf((await issueLink(db, { userId: id, targetServer: 'c', proof: 'email' })).url));
    expect(onward.hops).toHaveLength(2);
    expect(stored.receipt).toBe(onward.receipt);
  });

  it('writes the link to no log line and no registry table', async () => {
    const id = await person();
    const { url } = await issueLink(db, { userId: id, targetServer: 'b', proof: 'email' });
    const token = tokenOf(url);
    expect(lines.join('\n')).not.toContain(token);
    const tables = await db.$queryRaw<Array<{ t: string }>>`SELECT table_name AS t FROM information_schema.tables WHERE table_name LIKE 'registry\\_%'`;
    for (const { t } of tables) {
      const rows = await db.$queryRawUnsafe<unknown[]>(`SELECT row_to_json(x)::text AS j FROM "${t}" x`);
      expect(JSON.stringify(rows)).not.toContain(token);
    }
  });
});

describe('issueLink: the writer rule of #9595', () => {
  it('refuses an account with no identity id, and writes no target', async () => {
    const id = await person();
    await db.user.update({ where: { id }, data: { identityId: null } });
    await expect(issueLink(db, { userId: id, targetServer: 'b', proof: 'email' })).rejects.toMatchObject({ extensions: { code: 'REGISTRY_CLAIM_OPEN' } });
    expect(await db.registryLinkTarget.count()).toBe(0);
  });
});

/**
 * Polls until a backend of this database waits on a lock another backend holds (`pg_stat_activity` says `Lock` and `pg_blocking_pids` names a holder), so a test
 * that must release the holder only after the second backend is blocked does not guess how long that takes (#9858, a fixed 400 ms wait under load). Bounded:
 * it fails with a message, it never waits for ever.
 */
async function waitUntilBlockedOnLock(timeoutMs = 15_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const [row] = await db.$queryRaw<Array<{ waiting: bigint }>>`
      SELECT count(*) AS waiting FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND cardinality(pg_blocking_pids(pid)) > 0`;
    if (Number(row!.waiting) > 0) return;
    if (Date.now() > until) throw new Error(`no backend of this database was waiting on a lock after ${timeoutMs} ms: issueLink never blocked on the account row`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('issueLink: judged after the account lock', () => {
  it('sees a suspension that commits while it waits for the lock', async () => {
    const id = await person();
    let holding!: () => void;
    const locked = new Promise<void>((r) => { holding = r; });
    let letGo!: () => void;
    const gate = new Promise<void>((r) => { letGo = r; });
    const other = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${id} FOR UPDATE`;
      holding();
      await gate;
      await tx.user.update({ where: { id }, data: { registrySuspendedAt: new Date() } });
    });
    await locked;
    const issued = issueLink(db, { userId: id, targetServer: 'b', proof: 'email' }).then(() => 'issued', (e: { extensions?: { code?: string } }) => e.extensions?.code);
    await waitUntilBlockedOnLock();
    letGo();
    await other;
    expect(await issued).toBe('ACCOUNT_SUSPENDED');
    expect(await db.registryLinkTarget.count()).toBe(0);
  }, 30_000);
});
