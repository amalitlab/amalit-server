/**
 * amalit-server#9393 — leftovers of S3a (#8924): the 3-second confirm ends by an abort signal, and `reportRoot` judges the holder
 * and the claim row before the registry commit. Each pin names the change it fails without.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { provisionEmailUser } from '../../auth/auth/userProvision.js';
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';
import { reserveRootClaim } from '../../auth/lib/registry/claimedRoot.js';
import { callRegistry, getRegistryClient, setRegistryClientForTests } from './registryClient.js';
import { redirectLogOutput } from '../../../shared/lib/log/index.js';
import { fillFedSlots } from '../fill.js';
import { reportRoot, CONFIRM_TIMEOUT_MS } from './rootClaims.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;
const isConfirm = (input: Parameters<typeof fetch>[0]) => String(input instanceof Request ? input.url : input).includes('/v1/names/confirm');
const routes = () => fake.calls().map((c) => `${c.method} ${c.path}`);
const commits = () => routes().filter((r) => r.includes('/v1/names/commit'));

// #9733: the last test's registry rows would stay in this worker's database for the next file (a server started there refuses to boot).
afterAll(async () => { await cleanDb(db); });
beforeEach(async () => {
  await cleanDb(db);
  fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  setRegistryClientForTests(null);
  globalThis.fetch = fake.fetch;
  fillFedSlots();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
});

/** A reservation the registry confirmed, and the open claim row a sign-up would have written for it. */
async function openClaim(name: string, principalId: string | null) {
  const claim = await reserveRootClaim(name);
  await getRegistryClient()!.confirm({ reservation: claim.reservation!.token, kind: 'user' });
  await db.registryClaim.create({ data: { reservation: claim.reservation!.token, name, kind: 'user', principalId } });
  return claim;
}

describe('the 3-second confirm is ended by an abort signal', () => {
  it('a confirm that outlasts the limit has its request aborted, and the sign-up fails with nothing local', async () => {
    let aborted = false;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (!isConfirm(input)) return fake.fetch(input, init);
      // Holds the answer until the request is cut off (or far past the limit, so a missing abort fails on the assertion, not by hanging).
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, CONFIRM_TIMEOUT_MS + 2_000);
        init?.signal?.addEventListener('abort', () => { aborted = true; clearTimeout(t); resolve(); }, { once: true });
      });
      throw new Error('cut off');
    }) as typeof fetch;
    setRegistryClientForTests(null);
    await expect(provisionEmailUser(db, 'abort9393@example.test')).rejects.toBeInstanceOf(RegistryUnavailable);
    expect(aborted).toBe(true);
    expect(await db.user.findUnique({ where: { email: 'abort9393@example.test' } })).toBeNull();
    expect(await db.registryClaim.count()).toBe(0);
  }, 15_000);

  it('an answer that arrives after the limit, from a request that ignores the abort, is not read as a confirm', async () => {
    const LATE_MS = CONFIRM_TIMEOUT_MS + 300;
    let lateAnswer: Promise<unknown> = Promise.resolve();
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (!isConfirm(input)) return fake.fetch(input, init);
      // The confirm is committed at the registry and answered LATE_MS later, whatever the abort said; `lateAnswer` settles when it is.
      lateAnswer = new Promise((r) => setTimeout(r, LATE_MS)).then(() => fake.fetch(input, init));
      return lateAnswer as Promise<Response>;
    }) as typeof fetch;
    setRegistryClientForTests(null);
    await expect(provisionEmailUser(db, 'late9393@example.test')).rejects.toBeInstanceOf(RegistryUnavailable);
    // The sign-up has failed at the limit; now wait for the stub's own late answer (no fixed sleep) and judge again.
    await lateAnswer;
    await new Promise((r) => setTimeout(r, 50));
    expect(await db.user.findUnique({ where: { email: 'late9393@example.test' } })).toBeNull();
    expect(await db.registryClaim.count()).toBe(0);
    expect(commits()).toEqual([]);
  }, 15_000);
});

describe('callRegistry with a signal', () => {
  it('an aborted call ends the request, is RegistryUnavailable, and writes no admin refusal line', async () => {
    const lines: string[] = [];
    const restoreLog = redirectLogOutput((line) => lines.push(line), 'info');
    try {
      let sawAbort = false;
      globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        await new Promise<void>((resolve) => {
          if (init?.signal?.aborted) { sawAbort = true; resolve(); return; }
          init?.signal?.addEventListener('abort', () => { sawAbort = true; resolve(); }, { once: true });
        });
        throw new Error('cut off');
      }) as typeof fetch;
      setRegistryClientForTests(null);
      const controller = new AbortController();
      const call = callRegistry((c) => c.reserve('abortdirect9464'), { signal: controller.signal });
      controller.abort();
      await expect(call).rejects.toBeInstanceOf(RegistryUnavailable);
      expect(sawAbort).toBe(true);
      // #9464: an abort is a transport failure (REGISTRY_UNAVAILABLE), which no admin is told about; only TELL_ADMIN codes write the line.
      expect(lines.map((l) => JSON.parse(l)).filter((l) => l.event === 'fed.registry.refused')).toEqual([]);
    } finally {
      restoreLog();
    }
  });
});

describe('reportRoot judges before the registry commit', () => {
  it('with the settings cleared it rejects, makes no commit call and leaves the claim row', async () => {
    const claim = await openClaim('cleared9393', 'principal-x');
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, '');
    await expect(reportRoot(db, claim.reservation)).rejects.toThrow('cannot name its holder');
    expect(commits()).toEqual([]);
    expect(await db.registryClaim.count()).toBe(1);
    expect(await db.registryReceipt.count()).toBe(0);
  });

  it('with an empty server id it rejects the same way, with no commit call', async () => {
    const claim = await openClaim('empty9393', 'principal-x');
    vi.stubEnv('REGISTRY_SERVER_ID', '');
    await expect(reportRoot(db, claim.reservation)).rejects.toThrow('cannot name its holder');
    expect(commits()).toEqual([]);
    expect(await db.registryClaim.count()).toBe(1);
  });

  it('a claim row that names no principal is refused with no commit call: the name is not committed without a receipt to store', async () => {
    const claim = await openClaim('nopr9393', null);
    await expect(reportRoot(db, claim.reservation)).rejects.toThrow('names no principal');
    expect(commits()).toEqual([]);
    expect(await db.registryClaim.count()).toBe(1);
    expect(await db.registryReceipt.count()).toBe(0);
  });

  it('a claim row that is gone already is left alone: no commit call, no receipt', async () => {
    const claim = await reserveRootClaim('gone9393');
    await getRegistryClient()!.confirm({ reservation: claim.reservation!.token, kind: 'user' });
    await reportRoot(db, claim.reservation);
    expect(commits()).toEqual([]);
    expect(await db.registryReceipt.count()).toBe(0);
  });

  it('a claim row with a principal is committed once and its receipt stored for that principal', async () => {
    const user = await provisionEmailUser(db, 'ok9393@example.test'); // the whole path, for the positive control
    const row = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(commits()).toHaveLength(1);
    expect(await db.registryReceipt.count({ where: { principalId: row.principalId! } })).toBe(1);
    expect(await db.registryClaim.count()).toBe(0);
  });
});
