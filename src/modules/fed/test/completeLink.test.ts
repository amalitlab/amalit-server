/**
 * amalit-server#8933 (S8b) — completing a link on server `b`, after S8a's start, for a person whose name `a` holds. Run against the
 * registry's fake. The provider leg is stood in for by the proof result it writes (`link_proof_results`); the leg itself is pinned in
 * `src/composition/test/linkProofLeg8933.test.ts`.
 */
import { createPrivateKey, type JsonWebKey } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { PrismaClient } from '../../../generated/prisma/index.js';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { buildLink, type BindMethod, type RegistryClient } from '@amalit/registry-client';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { setFeedCursor, setPrefixLength } from '../lib/registryState.js';
import { acceptLinkStart, AcceptLinkRefused, sha256Hex } from '../lib/acceptLinkStart.js';
import { CompleteLinkRefused, completeLink, REFUSED_LINK_KEEP_DAYS } from '../lib/completeLink.js';
import { pullFeed } from '../lib/pullFeed.js';
import { runRegistryRowSweep } from '../jobs/sweepRegistryRows.js';
import { storeReceipt } from '../lib/receiptStore.js';

type Server = { kid: string; privateJwk: JsonWebKey; client: RegistryClient };
const realFetch = globalThis.fetch;
let fake: FakeRegistry;
let a: Server;
let c: Server;

const TEAM_B = 'TEAMB12345';

beforeEach(async () => {
  await cleanDb(db);
  fake = new FakeRegistry();
  a = await fake.addServer({ id: 'a', url: 'https://a.example.test', canSuspend: true });
  const b = await fake.addServer({ id: 'b', url: 'https://b.example.test' });
  c = await fake.addServer({ id: 'c', url: 'https://c.example.test' });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'b');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...b.privateJwk, kid: b.kid }]));
  vi.stubEnv('GOOGLE_CLIENT_ID', 'g'); vi.stubEnv('GOOGLE_CLIENT_SECRET', 'g');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'h'); vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', 'h');
  vi.stubEnv('APPLE_CLIENT_ID', 'x'); vi.stubEnv('APPLE_TEAM_ID', TEAM_B); vi.stubEnv('APPLE_KEY_ID', 'k'); vi.stubEnv('APPLE_PRIVATE_KEY', 'p');
  vi.stubEnv('FRONTEND_URL', 'https://portal.example.test');
  setRegistryClientForTests(null);
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => fake.fetch(input, init)) as typeof fetch;
  await setFeedCursor(db, 0n);
  await setPrefixLength(db, 2);
  fake.setPrefixLength(2);
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
});

/** A person whose name `a` holds: the receipt and the identity id. */
async function personAtA(name = 'pat'): Promise<{ receipt: string; sub: string }> {
  const { reservation } = await a.client.reserve(name);
  const { id } = await a.client.confirm({ reservation, kind: 'user' });
  const { receipt } = await a.client.commit(reservation);
  return { receipt, sub: id! };
}

/** The holder renames the person: a new receipt for the same id. */
async function renameAtA(previousReceipt: string, name: string): Promise<string> {
  const { reservation } = await a.client.reserve(name);
  await a.client.confirm({ reservation, kind: 'user', previousReceipt });
  return (await a.client.commit(reservation)).receipt;
}

interface Proof { m: BindMethod; value: string; team?: string }

/** A link `from` issues for `to`, carrying `proof`. */
async function linkOf(from: 'a' | 'c', receipt: string, proof: Proof, o: { earlierHops?: string[]; to?: string } = {}): Promise<string> {
  const key = from === 'a' ? a : c;
  const { token } = await buildLink({
    issuer: from, kid: key.kid, privateKey: createPrivateKey({ key: key.privateJwk, format: 'jwk' }), audience: o.to ?? 'b',
    receipt, earlierHops: o.earlierHops ?? [], proof,
  });
  return token;
}

const hopsOf = (token: string): string[] => (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { hops: string[] }).hops;

/** The provider leg's result, as `completeLinkProofLeg` writes it. */
async function proved(ceremony: string, provider: 'google' | 'github' | 'apple', accountId: string): Promise<void> {
  await db.linkProofResult.create({
    data: { ceremonyHash: sha256Hex(ceremony), provider, accountId, expiresAt: new Date(Date.now() + 300_000) },
  });
}

const code = (p: Promise<unknown>) => p.then(
  () => 'accepted',
  (e: unknown) => (e instanceof CompleteLinkRefused || e instanceof AcceptLinkRefused ? e.code : `other: ${String(e)}`),
);

/** Start, prove, complete. */
async function accept(token: string, provider: 'google' | 'github' | 'apple', accountId: string) {
  const { ceremony } = await acceptLinkStart(db, token);
  await proved(ceremony, provider, accountId);
  return { ceremony, out: await completeLink(db, { link: token, ceremony }) };
}

/** An account of this server with the id, its handle and principal. */
async function existing(sub: string, handle: string, data: Record<string, unknown>) {
  const user = await db.user.create({ data: { handle, identityId: sub, ...data } });
  const principal = await db.principal.create({ data: { name: handle, kind: 'user' } });
  await db.user.update({ where: { id: user.id }, data: { principalId: principal.id } });
  return { ...user, principalId: principal.id };
}

const G = '108123456789012345678';
const H = '4242';
const AP = '001234.abcdef0123456789.1234';

describe('#8933 a link completed with the sign-in in bind creates the account', () => {
  for (const [provider, m, value, team] of [['google', 'google', G, undefined], ['github', 'github', H, undefined], ['apple', 'apple', AP, TEAM_B]] as const) {
    it(`${provider}: the receipt's id and handle, the sign-in attached, the receipt and hop stored, the pending row gone`, async () => {
      const pat = await personAtA();
      const token = await linkOf('a', pat.receipt, { m, value, ...(team ? { team } : {}) });
      const { out } = await accept(token, provider, value);
      expect(out).toMatchObject({ result: 'created', provider });
      const user = await db.user.findUniqueOrThrow({ where: { id: out.userId } });
      expect(user).toMatchObject({ handle: 'pat', identityId: pat.sub, roles: ['READER'], email: null });
      if (provider === 'google') expect(user).toMatchObject({ googleId: G, identityProvider: 'GOOGLE' });
      if (provider === 'github') expect(user).toMatchObject({ githubId: Number(H), identityProvider: 'GITHUB' });
      if (provider === 'apple') expect(user).toMatchObject({ appleId: AP, identityProvider: 'APPLE' });
      const principal = await db.principal.findUniqueOrThrow({ where: { id: user.principalId! }, include: { registryReceipt: true } });
      expect(principal).toMatchObject({ name: 'pat', status: 'active', kind: 'user' });
      expect(principal.registryReceipt).toMatchObject({ receipt: pat.receipt, hops: hopsOf(token), holderServer: 'a' });
      expect(await db.registryPendingLink.count()).toBe(0);
      expect(await db.linkProofResult.count()).toBe(0);
    });
  }

  it('completing makes no registry call', async () => {
    const pat = await personAtA();
    const token = await linkOf('a', pat.receipt, { m: 'google', value: G });
    const { ceremony } = await acceptLinkStart(db, token);
    await proved(ceremony, 'google', G);
    const before = fake.calls().length;
    await completeLink(db, { link: token, ceremony });
    expect(fake.calls().length).toBe(before);
  });
});

describe('#8933 the proof', () => {
  it('a Google account other than the one in bind is refused; the same for GitHub', async () => {
    const pat = await personAtA();
    const g = await linkOf('a', pat.receipt, { m: 'google', value: G });
    expect(await code(accept(g, 'google', '999'))).toBe('LINK_PROOF_FAILED');
    const h = await linkOf('a', pat.receipt, { m: 'github', value: H });
    expect(await code(accept(h, 'github', '4243'))).toBe('LINK_PROOF_FAILED');
    expect(await db.user.count()).toBe(0);
    expect(await db.registryPendingLink.count()).toBe(0);
  });

  it('a different Apple account (same team) is refused', async () => {
    const pat = await personAtA();
    const t = await linkOf('a', pat.receipt, { m: 'apple', value: AP, team: TEAM_B });
    expect(await code(accept(t, 'apple', '001234.other.1234'))).toBe('LINK_PROOF_FAILED');
  });

  it('Apple across teams is refused whatever the account', async () => {
    const pat = await personAtA();
    const t = await linkOf('a', pat.receipt, { m: 'apple', value: AP, team: 'OTHERTEAM1' });
    expect(await code(acceptLinkStart(db, t))).toBe('LINK_REFUSED');
  });

  it('#10110 BLIND F11: Apple\'s team changed between start and complete: the proof fails at complete too', async () => {
    const pat = await personAtA();
    const t = await linkOf('a', pat.receipt, { m: 'apple', value: AP, team: TEAM_B });
    const { ceremony } = await acceptLinkStart(db, t);
    await proved(ceremony, 'apple', AP);
    vi.stubEnv('APPLE_TEAM_ID', 'OTHERTEAM1');
    expect(await code(completeLink(db, { link: t, ceremony }))).toBe('LINK_PROOF_FAILED');
    expect(await db.user.count()).toBe(0);
  });

  it('#10110 BLIND F11: a GitHub id outside the users.github_id range is refused, not a fault', async () => {
    const pat = await personAtA();
    const big = '2147483648';
    const t = await linkOf('a', pat.receipt, { m: 'github', value: big });
    expect(await code(accept(t, 'github', big))).toBe('LINK_PROOF_FAILED');
    expect(await db.user.count()).toBe(0);
  });

  it('a proof by another provider than bind.m is refused', async () => {
    const pat = await personAtA();
    const t = await linkOf('a', pat.receipt, { m: 'google', value: G });
    expect(await code(accept(t, 'github', G))).toBe('LINK_PROOF_FAILED');
  });

  it('no proof result (the leg never ran, or ran more than five minutes ago) is refused', async () => {
    const pat = await personAtA();
    const t = await linkOf('a', pat.receipt, { m: 'google', value: G });
    const { ceremony } = await acceptLinkStart(db, t);
    await db.linkProofResult.create({ data: { ceremonyHash: sha256Hex(ceremony), provider: 'google', accountId: G, expiresAt: new Date(Date.now() - 1) } });
    expect(await code(completeLink(db, { link: t, ceremony }))).toBe('LINK_PROOF_FAILED');
  });
});

describe('#8933 an id that already has an account here: never a sign-in', () => {
  it('a valid link, completed with the Google account in bind but not attached to the account, is refused and the attempt recorded', async () => {
    const pat = await personAtA();
    const mine = await existing(pat.sub, 'pat', { githubId: 7 });
    const t = await linkOf('a', pat.receipt, { m: 'google', value: G });
    expect(await code(accept(t, 'google', G))).toBe('LINK_REFUSED');
    const after = await db.user.findUniqueOrThrow({ where: { id: mine.id } });
    expect(after.googleId).toBeNull();
    const rows = await db.registryRefusedLink.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      identityId: pat.sub, existingUserId: mine.id, issuerServer: 'a', hopCount: 1, proofMethod: 'google',
      receipt: pat.receipt, hops: hopsOf(t), proofAccountId: G,
    });
    const keep = rows[0]!.expiresAt!.getTime() - Date.now();
    expect(keep).toBeGreaterThan((REFUSED_LINK_KEEP_DAYS - 1) * 86_400_000);
    expect(keep).toBeLessThanOrEqual(REFUSED_LINK_KEEP_DAYS * 86_400_000);
    expect(await db.registryPendingLink.count()).toBe(0);
    expect(await db.registryReceipt.count()).toBe(0);
  });

  it('#10110 BLIND F11: a deleted account with the id is never attached: refused and recorded, still deleted', async () => {
    const pat = await personAtA();
    // Under an older handle: S8a's start refuses a name a deleted account still holds, before this branch is reached.
    const gone = await existing(pat.sub, 'pat-old', { googleId: G, deletedAt: new Date() });
    expect(await code(accept(await linkOf('a', pat.receipt, { m: 'google', value: G }), 'google', G))).toBe('LINK_REFUSED');
    expect((await db.user.findUniqueOrThrow({ where: { id: gone.id } })).deletedAt).not.toBeNull();
    expect(await db.registryRefusedLink.count({ where: { existingUserId: gone.id } })).toBe(1);
  });

  it('with the proven sign-in attached: the stored receipt and chain are replaced, and nothing else', async () => {
    const pat = await personAtA();
    const mine = await existing(pat.sub, 'pat', { googleId: G });
    await storeReceipt(db, { principalId: mine.principalId, receipt: 'old.receipt.token', hops: ['h'], holderServer: 'z' });
    const t = await linkOf('a', pat.receipt, { m: 'google', value: G });
    const { out } = await accept(t, 'google', G);
    expect(out).toEqual({ result: 'updated', userId: mine.id, provider: 'google' });
    expect(await db.registryReceipt.findUnique({ where: { principalId: mine.principalId } })).toMatchObject({ receipt: pat.receipt, hops: hopsOf(t), holderServer: 'a' });
    expect(await db.user.count()).toBe(1);
    expect(await db.registryRefusedLink.count()).toBe(0);
  });

  it('an account whose handle was renamed at the holder gets the new handle locally, from a link straight from the holder', async () => {
    const pat = await personAtA();
    const mine = await existing(pat.sub, 'pat', { googleId: G });
    const renamed = await renameAtA(pat.receipt, 'pat2');
    const { out } = await accept(await linkOf('a', renamed, { m: 'google', value: G }), 'google', G);
    expect(out.result).toBe('updated');
    const user = await db.user.findUniqueOrThrow({ where: { id: mine.id } });
    expect(user.handle).toBe('pat2');
    expect(await db.principal.findUnique({ where: { name: 'pat' } })).toMatchObject({ status: 'released', releaseReason: 'rename' });
    expect(await db.registryReceipt.findUnique({ where: { principalId: user.principalId! } })).toMatchObject({ receipt: renamed });
    expect(await db.registryReceipt.findUnique({ where: { principalId: mine.principalId } })).toBeNull();
  });

  it('#10110 SECOND F1: a rename into a name held here by another account refuses LINK_HANDLE_TAKEN_HERE and changes nothing', async () => {
    const pat = await personAtA();
    const mine = await existing(pat.sub, 'pat', { googleId: G });
    // An account of this server alone (no identity id) holds the new name, with no principal: the rename's update is what finds it.
    await db.user.create({ data: { handle: 'pat2' } });
    const renamed = await renameAtA(pat.receipt, 'pat2');
    const t = await linkOf('a', renamed, { m: 'google', value: G });
    const { ceremony } = await acceptLinkStart(db, t);
    await proved(ceremony, 'google', G);
    expect(await code(completeLink(db, { link: t, ceremony }))).toBe('LINK_HANDLE_TAKEN_HERE');
    expect(await db.user.findUniqueOrThrow({ where: { id: mine.id } })).toMatchObject({ handle: 'pat', principalId: mine.principalId });
    // Rolled back whole: the link stays pending until it expires, and so does its proof.
    expect(await db.registryPendingLink.count()).toBe(1);
    expect(await db.linkProofResult.count()).toBe(1);
  });

  it('#10110 SECOND F3, BLIND F3: two links of one person completed at once create one account; the other updates it', async () => {
    const pat = await personAtA();
    const starts = [];
    for (let i = 0; i < 2; i++) {
      const t = await linkOf('a', pat.receipt, { m: 'google', value: G });
      const { ceremony } = await acceptLinkStart(db, t);
      await proved(ceremony, 'google', G);
      starts.push({ link: t, ceremony });
    }
    // Made deterministic: a transaction of the test holds registry_receipts, which a complete writes after it creates the user, so the
    // first complete waits there with its user row inserted and not committed. The second then runs beside it: with the per-identity
    // lock it waits for the first and updates the account; without it, it inserts a second user and fails on the unique index.
    const blocker = new Client({ connectionString: process.env.DATABASE_URL });
    await blocker.connect();
    // The second complete runs on a client of its own: the shared one would not run two interactive transactions side by side.
    const other = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
    const waiting = async () => Number((await blocker.query(
      `SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type IN ('Lock', 'Advisory') AND pid <> pg_backend_pid()`,
    )).rows[0].n);
    // Each wait is short: a complete's transaction has Prisma's five seconds in all.
    const until = async (n: number) => { for (let i = 0; i < 60 && (await waiting()) < n; i++) await new Promise((r) => setTimeout(r, 25)); };
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE registry_receipts IN EXCLUSIVE MODE');
      const settle = (p: Promise<{ result: string }>) => p.then((o) => o.result, (e: unknown) => `fault: ${String(e).slice(0, 80)}`);
      const first = settle(completeLink(db, starts[0]!));
      await until(1);
      const second = settle(completeLink(other, starts[1]!));
      await until(2);
      await blocker.query('COMMIT');
      expect([await first, await second]).toEqual(['created', 'updated']);
    } finally {
      await blocker.end();
      await other.$disconnect();
    }
    expect(await db.user.count({ where: { identityId: pat.sub } })).toBe(1);
    expect(await db.registryPendingLink.count()).toBe(0);
  });

  it('gate condition 1: the holder, then C with an older receipt: the account is not renamed backwards', async () => {
    const pat = await personAtA();
    // C received the person earlier, under the old name.
    const toC = await linkOf('a', pat.receipt, { m: 'google', value: G }, { to: 'c' });
    const renamed = await renameAtA(pat.receipt, 'pat2');
    // The holder's link creates the account at B under the new name.
    const first = await accept(await linkOf('a', renamed, { m: 'google', value: G }), 'google', G);
    expect(first.out.result).toBe('created');
    // Then C, which stores the old receipt, sends the person to B.
    const fromC = await linkOf('c', pat.receipt, { m: 'google', value: G }, { earlierHops: hopsOf(toC) });
    const { out } = await accept(fromC, 'google', G);
    expect(out.result).toBe('unchanged');
    const user = await db.user.findUniqueOrThrow({ where: { id: first.out.userId } });
    expect(user.handle).toBe('pat2');
    expect(await db.registryReceipt.findUnique({ where: { principalId: user.principalId! } })).toMatchObject({ receipt: renamed });
    expect(await db.principal.findUnique({ where: { name: 'pat2' } })).toMatchObject({ status: 'active' });
  });
});

describe('#8933 no merging', () => {
  it('the proven sign-in belongs to another account here: refused, both accounts unchanged', async () => {
    const other = await db.user.create({ data: { handle: 'someone', googleId: G } });
    const pat = await personAtA();
    const t = await linkOf('a', pat.receipt, { m: 'google', value: G });
    expect(await code(accept(t, 'google', G))).toBe('LINK_SIGN_IN_IN_USE');
    expect(await db.user.findMany({ select: { id: true, googleId: true, identityId: true } })).toEqual([{ id: other.id, googleId: G, identityId: null }]);
    expect(await db.principal.findUnique({ where: { name: 'pat' } })).toBeNull();
  });
});

describe('#8933 the link itself', () => {
  it('suspended meanwhile: a suspension that arrives between start and complete refuses the link', async () => {
    const pat = await personAtA();
    const t = await linkOf('a', pat.receipt, { m: 'google', value: G });
    const { ceremony } = await acceptLinkStart(db, t);
    await proved(ceremony, 'google', G);
    await a.client.suspend(pat.sub);
    await pullFeed(db);
    expect((await db.registryPendingLink.findUniqueOrThrow({ where: { jti: hopsJti(t) } })).flaggedAt).not.toBeNull();
    expect(await code(completeLink(db, { link: t, ceremony }))).toBe('LINK_REFUSED');
    expect(await db.user.count()).toBe(0);
  });

  it('an abandoned link leaves only its used jti after the sweep', async () => {
    const pat = await personAtA();
    const t = await linkOf('a', pat.receipt, { m: 'google', value: G });
    await acceptLinkStart(db, t);
    await db.$executeRaw`UPDATE registry_pending_links SET expires_at = expires_at - interval '1 hour'`;
    await runRegistryRowSweep(db);
    expect(await db.registryPendingLink.count()).toBe(0);
    expect(await db.registryUsedLinkId.count()).toBe(1);
    expect(await db.registryReceipt.count()).toBe(0);
    expect(await db.user.count()).toBe(0);
  });

  it('#10110 SECURITY F1: a token altered after the start (same jti, same ceremony) is refused; nothing created or renamed, the row kept', async () => {
    const pat = await personAtA();
    const mine = await existing(pat.sub, 'pat', { googleId: G });
    const t = await linkOf('a', pat.receipt, { m: 'google', value: G });
    const { ceremony } = await acceptLinkStart(db, t);
    await proved(ceremony, 'google', G);
    // The parts completeLink reads without verifying: bind, the receipt's name, the issuer and the hops. Only link_hash ties them to
    // the token S8a verified.
    const [head, body, sig] = t.split('.') as [string, string, string];
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as Record<string, unknown> & { receipt: string };
    const [rh, rb, rs] = claims.receipt.split('.') as [string, string, string];
    const receipt = { ...JSON.parse(Buffer.from(rb, 'base64url').toString()), name: 'mallory' };
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const forged = [head, enc({ ...claims, iss: 'a', hops: [(claims.hops as string[])[0]!], bind: { ...(claims.bind as object), m: 'github' },
      receipt: [rh, enc(receipt), rs].join('.') }), sig].join('.');
    expect(await code(completeLink(db, { link: forged, ceremony }))).toBe('LINK_REFUSED');
    expect(await db.user.findUniqueOrThrow({ where: { id: mine.id } })).toMatchObject({ handle: 'pat' });
    expect(await db.user.count()).toBe(1);
    expect(await db.registryPendingLink.count()).toBe(1);
    expect(await db.linkProofResult.count()).toBe(1);
  });

  it('a wrong or missing ceremony secret is refused and leaves the pending row', async () => {
    const pat = await personAtA();
    const t = await linkOf('a', pat.receipt, { m: 'google', value: G });
    const { ceremony } = await acceptLinkStart(db, t);
    await proved(ceremony, 'google', G);
    expect(await code(completeLink(db, { link: t, ceremony: 'x'.repeat(43) }))).toBe('LINK_REFUSED');
    expect(await code(completeLink(db, { link: t, ceremony: undefined }))).toBe('LINK_REFUSED');
    expect(await db.registryPendingLink.count()).toBe(1);
    expect((await completeLink(db, { link: t, ceremony })).result).toBe('created');
  });

  it('a completed link cannot be completed again', async () => {
    const pat = await personAtA();
    const t = await linkOf('a', pat.receipt, { m: 'google', value: G });
    const { ceremony } = await accept(t, 'google', G);
    await proved(ceremony, 'google', G);
    expect(await code(completeLink(db, { link: t, ceremony }))).toBe('LINK_REFUSED');
    expect(await db.user.count()).toBe(1);
  });

  it('after exp the link cannot be completed', async () => {
    const pat = await personAtA();
    const t = await linkOf('a', pat.receipt, { m: 'google', value: G });
    const { ceremony } = await acceptLinkStart(db, t);
    await proved(ceremony, 'google', G);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 301_000);
      expect(await code(completeLink(db, { link: t, ceremony }))).toBe('LINK_REFUSED');
    } finally { vi.useRealTimers(); }
    expect(await db.user.count()).toBe(0);
  });

  it('the email proof is S8c\'s: refused here', async () => {
    const pat = await personAtA();
    const t = await linkOf('a', pat.receipt, { m: 'email', value: 'pat@example.test' });
    vi.stubEnv('RESEND_API_KEY', 'k'); vi.stubEnv('EMAIL_FROM', 'noreply@example.test');
    const { ceremony } = await acceptLinkStart(db, t);
    expect(await code(completeLink(db, { link: t, ceremony }))).toBe('LINK_REFUSED');
  });

  it('an island refuses and reads nothing', async () => {
    vi.stubEnv('REGISTRY_URL', '');
    expect(await code(completeLink(db, { link: 'a.b.c', ceremony: 'x' }))).toBe('LINK_REFUSED');
  });
});

describe('#8933 released names (QAIL, QAIV, Xan 8125171850)', () => {
  it('a name released by a deletion is taken over for the person whose receipt names it, and its reason is cleared', async () => {
    const pat = await personAtA();
    const gone = await db.principal.create({ data: { name: 'pat', kind: 'user', status: 'released', releasedAt: new Date(), releaseReason: 'deletion' } });
    const { out } = await accept(await linkOf('a', pat.receipt, { m: 'google', value: G }), 'google', G);
    const user = await db.user.findUniqueOrThrow({ where: { id: out.userId } });
    expect(user.principalId).toBe(gone.id);
    expect(await db.principal.findUniqueOrThrow({ where: { id: gone.id } })).toMatchObject({ status: 'active', releasedAt: null, releaseReason: null });
  });

  it('a name released by a rename is refused', async () => {
    const pat = await personAtA();
    const t = await linkOf('a', pat.receipt, { m: 'google', value: G });
    const { ceremony } = await acceptLinkStart(db, t);
    await proved(ceremony, 'google', G);
    // Released after the start: completeLink's own check, not only S8a's.
    await db.principal.create({ data: { name: 'pat', kind: 'user', status: 'released', releasedAt: new Date(), releaseReason: 'rename' } });
    expect(await code(completeLink(db, { link: t, ceremony }))).toBe('LINK_HANDLE_TAKEN_HERE');
    expect(await db.user.count()).toBe(0);
  });

  it('a released row with no reason is refused (QAIV)', async () => {
    const pat = await personAtA();
    const t = await linkOf('a', pat.receipt, { m: 'google', value: G });
    const { ceremony } = await acceptLinkStart(db, t);
    await proved(ceremony, 'google', G);
    await db.principal.create({ data: { name: 'pat', kind: 'user', status: 'released', releasedAt: new Date() } });
    expect(await code(completeLink(db, { link: t, ceremony }))).toBe('LINK_HANDLE_TAKEN_HERE');
  });
});

describe('#8933 the refused attempt expires', () => {
  it('the sweep empties the receipt, the chain and the proven sign-in at expires_at, and keeps the attempt', async () => {
    const pat = await personAtA();
    await db.user.create({ data: { handle: 'pat', identityId: pat.sub } });
    await code(accept(await linkOf('a', pat.receipt, { m: 'google', value: G }), 'google', G));
    await db.$executeRaw`UPDATE registry_refused_links SET expires_at = now() AT TIME ZONE 'UTC' - interval '1 minute'`;
    const swept = await runRegistryRowSweep(db);
    expect(swept).toMatchObject({ ran: true, value: { refusedLinksEmptied: 1 } });
    expect(await db.registryRefusedLink.findFirstOrThrow()).toMatchObject({ receipt: null, hops: null, proofAccountId: null, proofMethod: 'google' });
  });
});

/** The link's jti. */
function hopsJti(token: string): string {
  return (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { jti: string }).jti;
}

