/**
 * #9058: the GitHub sign-in identifies the account by GitHub's numeric id, as the Google and Apple paths do by their
 * provider id. The username is a label: it is used only to claim a live row that has no GitHub id yet (a seeded or
 * admin-made row), and it never changes a stored id. Driven end to end through the real callback, with GitHub's HTTP
 * calls stubbed.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const { createServer } = await import('../../../composition/server.js');
const { db } = await import('../../../shared/integrations/db/client.js');
const { cleanDb } = await import('../../../shared/test/helpers.js');

const realFetch = globalThis.fetch;
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
let server: Server | undefined;
let base: string;

/** The GitHub profile the stubbed API returns for the next callback. */
let ghIdentity = { id: 0, login: '', name: 'Someone' as string | null, avatar_url: 'https://a.example/x.png' };
/** The organizations the stubbed API reports the signed-in GitHub account as a member of. */
let ghOrgs: Array<{ login: string }> = [];

beforeEach(async () => {
  await cleanDb(db);
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'gh-client');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', 'gh-secret');
  vi.stubEnv('GITHUB_ORG', '');
  vi.stubEnv('BASE_URL', 'https://api.example.test');
  vi.stubEnv('FRONTEND_URL', 'https://portal.example.test');
  ghOrgs = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'gh-token' });
    if (url === 'https://api.github.com/user') return Response.json(ghIdentity);
    if (url === 'https://api.github.com/user/orgs') return Response.json(ghOrgs);
    return realFetch(input, init);
  });
  server = httpServer(await createServer());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => e ? reject(e) : resolve()));
  server = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/**
 * One full GitHub sign-in as `profile`. Returns the callback's status and, when it handed off to the portal, the user
 * id the handoff code names (the account the browser would be signed in to).
 */
async function signInAs(profile: { id: number; login: string }): Promise<{ status: number; userId: string | null }> {
  ghIdentity = { ...ghIdentity, ...profile };
  const start = await realFetch(`${base}/auth/github?client_state=${'c'.repeat(64)}`, { redirect: 'manual' });
  expect(start.status).toBe(302);
  const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
  const cb = await realFetch(`${base}/auth/github/callback?code=gh-code&state=${state}`, { redirect: 'manual' });
  if (cb.status !== 302) return { status: cb.status, userId: null };
  const code = new URL(cb.headers.get('location')!).searchParams.get('code')!;
  const row = await db.authHandoffCode.findUniqueOrThrow({ where: { codeHash: sha256(code) }, select: { userId: true } });
  return { status: cb.status, userId: row.userId };
}

async function makeUser(data: { handle: string; githubId: number | null; githubUsername: string | null; deleted?: boolean }) {
  const u = await db.user.create({
    data: {
      handle: data.handle,
      githubId: data.githubId,
      githubUsername: data.githubUsername,
      identityProvider: 'GITHUB',
      roles: ['READER'],
    },
  });
  if (data.deleted) await db.user.update({ where: { id: u.id }, data: { deletedAt: new Date() } });
  return u;
}

const row = (id: string) =>
  db.user.findUniqueOrThrow({ where: { id }, select: { githubId: true, githubUsername: true, deletedAt: true } });

describe('GitHub sign-in matches the account by its GitHub id (#9058)', () => {
  it('(a) a different GitHub id with a username stored on an account does not reach that account or change its id', async () => {
    const holder = await makeUser({ handle: 'holder-a', githubId: 905_801, githubUsername: 'octo-a' });

    const r = await signInAs({ id: 905_802, login: 'octo-a' });

    expect(r.status).toBe(302);
    expect(r.userId).not.toBeNull();
    expect(r.userId).not.toBe(holder.id);
    expect((await row(holder.id)).githubId).toBe(905_801);
    const created = await db.user.findUniqueOrThrow({ where: { githubId: 905_802 } });
    expect(created.id).toBe(r.userId);
  });

  it('(b) the same id with a new login is a rename: the same account, username updated', async () => {
    const acct = await makeUser({ handle: 'renamer-b', githubId: 905_811, githubUsername: 'octo-b-old' });

    const r = await signInAs({ id: 905_811, login: 'octo-b-new' });

    expect(r).toEqual({ status: 302, userId: acct.id });
    expect(await row(acct.id)).toMatchObject({ githubId: 905_811, githubUsername: 'octo-b-new' });
    expect(await db.user.count({ where: { deletedAt: null } })).toBe(1);
  });

  it('(b) a rename onto a login another account still holds signs in to the renamer and releases the login', async () => {
    const acct = await makeUser({ handle: 'renamer-b2', githubId: 905_821, githubUsername: 'octo-b2-old' });
    const stale = await makeUser({ handle: 'stale-b2', githubId: 905_822, githubUsername: 'octo-b2-new' });

    const r = await signInAs({ id: 905_821, login: 'octo-b2-new' });

    expect(r).toEqual({ status: 302, userId: acct.id });
    expect(await row(acct.id)).toMatchObject({ githubId: 905_821, githubUsername: 'octo-b2-new' });
    expect(await row(stale.id)).toMatchObject({ githubId: 905_822, githubUsername: null, deletedAt: null });
  });

  it('(c) a row with no GitHub id is claimed by its username, once', async () => {
    const seeded = await makeUser({ handle: 'seeded-c', githubId: null, githubUsername: 'octo-c' });

    const first = await signInAs({ id: 905_831, login: 'octo-c' });
    expect(first).toEqual({ status: 302, userId: seeded.id });
    expect(await row(seeded.id)).toMatchObject({ githubId: 905_831, githubUsername: 'octo-c' });

    // Claimed: the row now has an id, so a second GitHub id with the same login is somebody else.
    const second = await signInAs({ id: 905_832, login: 'octo-c' });
    expect(second.status).toBe(302);
    expect(second.userId).not.toBe(seeded.id);
    expect((await row(seeded.id)).githubId).toBe(905_831);
  });

  it('(d) the incoming account takes the login; the stale holder keeps its id and account and signs in by id', async () => {
    const stale = await makeUser({ handle: 'stale-d', githubId: 905_841, githubUsername: 'octo-d' });

    const incoming = await signInAs({ id: 905_842, login: 'octo-d' });
    expect(incoming.status).toBe(302);
    expect(await row(incoming.userId!)).toMatchObject({ githubId: 905_842, githubUsername: 'octo-d' });
    expect(await row(stale.id)).toMatchObject({ githubId: 905_841, githubUsername: null, deletedAt: null });

    const back = await signInAs({ id: 905_841, login: 'octo-d-renamed' });
    expect(back).toEqual({ status: 302, userId: stale.id });
    expect(await row(stale.id)).toMatchObject({ githubId: 905_841, githubUsername: 'octo-d-renamed' });
  });

  describe('(e) soft-deleted accounts are never signed in to', () => {
    it('by id: a deleted account that still holds the id is refused, unchanged, and no account is made', async () => {
      const gone = await makeUser({ handle: 'gone-e1', githubId: 905_851, githubUsername: 'octo-e1', deleted: true });
      const usersBefore = await db.user.count();

      const r = await signInAs({ id: 905_851, login: 'octo-e1' });

      expect(r.status).toBe(403);
      expect(r.userId).toBeNull();
      expect(await db.authHandoffCode.count()).toBe(0);
      expect(await row(gone.id)).toMatchObject({ githubId: 905_851, githubUsername: 'octo-e1' });
      expect((await row(gone.id)).deletedAt).not.toBeNull();
      expect(await db.user.count()).toBe(usersBefore);
    });

    it('by username: a deleted row with no GitHub id is not claimed; the sign-in gets its own account', async () => {
      const gone = await makeUser({ handle: 'gone-e2', githubId: null, githubUsername: 'octo-e2', deleted: true });

      const r = await signInAs({ id: 905_861, login: 'octo-e2' });

      expect(r.status).toBe(302);
      expect(r.userId).not.toBe(gone.id);
      expect((await row(gone.id)).githubId).toBeNull();
      expect(await row(r.userId!)).toMatchObject({ githubId: 905_861, githubUsername: 'octo-e2', deletedAt: null });
    });

    it('by username: a deleted row holding the login under another id keeps its id; the sign-in gets its own account', async () => {
      const gone = await makeUser({ handle: 'gone-e3', githubId: 905_871, githubUsername: 'octo-e3', deleted: true });

      const r = await signInAs({ id: 905_872, login: 'octo-e3' });

      expect(r.status).toBe(302);
      expect(r.userId).not.toBe(gone.id);
      expect((await row(gone.id)).githubId).toBe(905_871);
      expect(await row(r.userId!)).toMatchObject({ githubId: 905_872, githubUsername: 'octo-e3' });
    });
  });

  it('the GITHUB_ORG check still runs first: a non-member is refused before any account is read or written', async () => {
    vi.stubEnv('GITHUB_ORG', 'the-org');
    const acct = await makeUser({ handle: 'member-f', githubId: 905_881, githubUsername: 'octo-f-old' });
    ghOrgs = [{ login: 'another-org' }];

    const denied = await signInAs({ id: 905_881, login: 'octo-f-new' });
    expect(denied.status).toBe(403);
    expect((await row(acct.id)).githubUsername).toBe('octo-f-old');

    ghOrgs = [{ login: 'The-Org' }];
    expect(await signInAs({ id: 905_881, login: 'octo-f-new' })).toEqual({ status: 302, userId: acct.id });
  });
});
