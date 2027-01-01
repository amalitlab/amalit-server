/**
 * amalit-server#8928 (S12; D-2026-12-25-011, D-2026-12-25-002, QAHP, QAHQ): the server's own reserved words by mode.
 *
 * - On an island the server's list rules, as before.
 * - In registry mode the registry's list decides: the local words other than the five fixed roots are not applied, and a word
 *   the registry reserves is refused by the claim (`NAME_TAKEN` → `RootNameTakenError`). Freed there, it can be claimed.
 * - `ama`, `hrn`, `urn`, `platform`, `server` are refused in the pool in both modes, whatever the registry's list says, with no
 *   registry call. `tmp-` roots stay refused in both modes.
 *
 * Lives in `fed`: it runs `auth`'s pool and claim with the registry's fake and `fed`'s fillers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { authNeeds } from '../../auth/needs.js';
import {
  checkRootAvailable, FIXED_ROOT_NAMES, isLocallyReservedRoot, mintPrincipal, mintTemporaryPrincipal, RESERVED_ROOT_NAMES,
  RootNameInvalidError, RootNameTakenError,
} from '../../auth/lib/principal/mintPrincipal.js';
import { reserveRootClaim, withClaimedRoot } from '../../auth/lib/registry/claimedRoot.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { fillFedSlots } from '../fill.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;

/** The fake has no "free a word" operation; an operator freeing a word removes its row, which is what this does. */
const freeAtRegistry = (word: string) => {
  // Fails loudly if the fake's internals change: a delete that finds no row frees nothing.
  expect((fake as unknown as { names: Map<string, unknown> }).names.delete(word), `the fake held ${word}`).toBe(true);
};

async function enterRegistryMode(): Promise<void> {
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  setRegistryClientForTests(null);
  fillFedSlots();
  expect(authNeeds.use('registryMode')()).toBe('registry');
}

beforeEach(async () => {
  await cleanDb(db);
  fake = new FakeRegistry();
  // Every registry call goes to the fake, and is counted, in both modes.
  globalThis.fetch = fake.fetch;
  for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, undefined);
  setRegistryClientForTests(null);
  fillFedSlots();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
});

const MODES = [
  { mode: 'island', enter: async () => { expect(authNeeds.use('registryMode')()).toBe('island'); } },
  { mode: 'registry', enter: enterRegistryMode },
] as const;

/** A claim of `name` as an org, the way a claiming door runs it: reserve, mint in the transaction, confirm, report. */
async function claimOrgRoot(name: string): Promise<string> {
  return withClaimedRoot(db, await reserveRootClaim(name), async (tx, claim) => {
    const { id } = await mintPrincipal(tx, { kind: 'org', name: claim.name });
    return { value: id, minted: { kind: 'org', principalId: id } };
  });
}

describe('#8928 on an island the server\'s own list rules', () => {
  it('`hadron` cannot be minted, and the probe says taken', async () => {
    expect(await checkRootAvailable(db, 'hadron')).toBe('taken');
    await expect(mintPrincipal(db, { kind: 'org', name: 'hadron' })).rejects.toBeInstanceOf(RootNameTakenError);
    await expect(claimOrgRoot('hadron')).rejects.toBeInstanceOf(RootNameTakenError);
    expect(fake.calls()).toEqual([]);
  });

  it('the fixed roots are exactly the five of QAHP', () => {
    expect([...FIXED_ROOT_NAMES].sort()).toEqual(['ama', 'hrn', 'platform', 'server', 'urn']);
  });

  it('every local word is reserved', () => {
    for (const w of [...RESERVED_ROOT_NAMES, ...FIXED_ROOT_NAMES]) expect(isLocallyReservedRoot(w), w).toBe(true);
  });
});

describe('#8928 in registry mode the registry\'s list decides', () => {
  beforeEach(enterRegistryMode);

  it('the local list is not applied: only the five fixed roots stay local', () => {
    for (const w of RESERVED_ROOT_NAMES) expect(isLocallyReservedRoot(w), w).toBe(FIXED_ROOT_NAMES.has(w));
    for (const w of FIXED_ROOT_NAMES) expect(isLocallyReservedRoot(w), w).toBe(true);
  });

  it('`hadron` is refused because the registry says NAME_TAKEN', async () => {
    expect(fake.nameState('hadron')).toBe('reserved');
    await expect(claimOrgRoot('hadron')).rejects.toBeInstanceOf(RootNameTakenError);
    // The first claim of a server with no cursor reads the feed's position first (amalit-server#8929); the name is asked once, last.
    const paths = fake.calls().map((c) => c.path);
    expect(paths.filter((p) => p === '/v1/names/reserve')).toEqual(['/v1/names/reserve']);
    expect(paths.at(-1)).toBe('/v1/names/reserve');
    expect(await db.principal.count({ where: { name: 'hadron' } })).toBe(0);
  });

  it('and is accepted once the registry frees it: the claim succeeds', async () => {
    freeAtRegistry('hadron');
    expect(fake.nameState('hadron')).toBe('free');
    await claimOrgRoot('hadron');
    expect(fake.nameState('hadron')).toBe('active');
    expect(await db.principal.count({ where: { name: 'hadron', kind: 'org' } })).toBe(1);
  });

  it('with `server` freed at the fake registry, minting it is still refused, by the pool and by the claim', async () => {
    // The operator's row goes. (The fake, like `@amalit/urn-lib-js`, still answers the five fixed roots as reserved, so the
    // refusal asserted here is the pool's own, with no registry call.)
    freeAtRegistry('server');
    // The pool's own refusal: these never ask the registry.
    expect(await checkRootAvailable(db, 'server')).toBe('taken');
    await expect(mintPrincipal(db, { kind: 'org', name: 'server' })).rejects.toBeInstanceOf(RootNameTakenError);
    expect(fake.calls()).toEqual([]);
    // And the whole claim: refused, nothing minted, nothing left active at the registry.
    await expect(claimOrgRoot('server')).rejects.toSatisfy((e) => e instanceof RootNameTakenError || e instanceof RootNameInvalidError);
    expect(await db.principal.count({ where: { name: 'server' } })).toBe(0);
    expect(fake.nameState('server')).not.toBe('active');
  });
});

describe.each(MODES)('#8928 in both modes: $mode', ({ mode, enter }) => {
  beforeEach(async () => { await enter(); });

  it('`checkRootAvailable` agrees with the mint for a local name', async () => {
    const names = [...RESERVED_ROOT_NAMES, ...FIXED_ROOT_NAMES, 'tmp-x', 'free-name-8928'];
    for (const name of names) {
      const available = await checkRootAvailable(db, name);
      let minted = true;
      try {
        await db.$transaction(async (tx) => {
          await mintPrincipal(tx, { kind: 'org', name });
          throw new Error('rollback');
        });
      } catch (err) {
        if (err instanceof RootNameTakenError) minted = false;
        else if ((err as Error).message !== 'rollback') throw err;
      }
      expect({ name, available }, mode).toEqual({ name, available: minted ? 'free' : 'taken' });
    }
  });

  it('`ama`, `hrn`, `urn`, `platform` and `server` are refused, with no registry call', async () => {
    for (const name of FIXED_ROOT_NAMES) {
      expect(await checkRootAvailable(db, name), name).toBe('taken');
      await expect(mintPrincipal(db, { kind: 'user', name })).rejects.toBeInstanceOf(RootNameTakenError);
      await expect(mintPrincipal(db, { kind: 'org', name })).rejects.toBeInstanceOf(RootNameTakenError);
    }
    expect(fake.calls()).toEqual([]);
  });

  it('a `tmp-` root is refused as a claim; the server\'s own temporary handle still mints', async () => {
    expect(await checkRootAvailable(db, 'tmp-pick')).toBe('taken');
    await expect(mintPrincipal(db, { kind: 'user', name: 'tmp-pick' })).rejects.toBeInstanceOf(RootNameTakenError);
    // A claim, the issue's case: refused in both modes (by the registry or by the pool), with nothing minted.
    await expect(claimOrgRoot('tmp-pick')).rejects.toSatisfy((e) => e instanceof RootNameTakenError || e instanceof RootNameInvalidError);
    expect(await db.principal.count({ where: { name: 'tmp-pick' } })).toBe(0);
    if (mode === 'registry') expect(fake.nameState('tmp-pick')).not.toBe('active');
    await expect(mintTemporaryPrincipal(db, { kind: 'user', name: 'tmp-own-8928' })).resolves.toMatchObject({ id: expect.any(String) });
  });
});
