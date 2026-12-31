/**
 * amalit-server#8924 (S3a) — a new account claims its name at the registry: reserve, confirm as the last statement of the
 * creating transaction, commit, store the receipt. Run against the registry's fake, through the email path (the four paths
 * share one wrapper; `signUpClaims.test.ts` covers each path).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { provisionEmailUser } from '../../auth/auth/userProvision.js';
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';
import { reserveGeneratedHandle, withClaimedRoot, reserveRootClaim } from '../../auth/lib/registry/claimedRoot.js';
import { RootNameInvalidError } from '../../auth/lib/principal/mintPrincipal.js';
import { RegistryClientError } from '@amalit/registry-client';
import { getRegistryClient, setRegistryClientForTests } from './registryClient.js';
import { fillFedSlots } from '../fill.js';
import { hasOpenClaim, reportRoot } from './rootClaims.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;

async function join(f: FakeRegistry): Promise<void> {
  const { privateJwk, kid } = await f.addServer({ id: 'eu' });
  vi.stubEnv('REGISTRY_URL', f.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
}

beforeEach(async () => {
  await cleanDb(db);
  fake = new FakeRegistry();
  await join(fake);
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

const routes = () => fake.calls().map((c) => `${c.method} ${c.path}`);
const claims = () => db.registryClaim.findMany();

describe('a new account claims its name', () => {
  it('reserves, confirms, commits, stores the receipt and deletes the claim row; identity_id is the receipt sub', async () => {
    const user = await provisionEmailUser(db, 'new8924@example.test');
    expect(routes().filter((r) => r.includes('/v1/names/'))).toEqual([
      expect.stringContaining('/v1/names/reserve'),
      expect.stringContaining('/v1/names/confirm'),
      expect.stringContaining('/v1/names/commit'),
    ]);
    const row = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.principalId).toBeTruthy();
    expect(row.identityId).toBeTruthy();
    const receipt = await db.registryReceipt.findUniqueOrThrow({ where: { principalId: row.principalId! } });
    expect(receipt.hops).toEqual([]);
    expect(receipt.holderServer).toBe('eu');
    expect(JSON.parse(Buffer.from(receipt.receipt.split('.')[1]!, 'base64url').toString()).sub).toBe(row.identityId);
    expect(await claims()).toEqual([]);
    expect(fake.nameState(row.handle!)).toBeDefined();
  });

  it('confirm is the last statement of the creating transaction: the body has ended and its rows are not yet visible', async () => {
    const order: string[] = [];
    const seen: Record<string, number> = {};
    const inner = fake.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (String(input instanceof Request ? input.url : input).includes('/v1/names/confirm')) {
        order.push('confirm');
        seen.usersAtConfirm = await db.user.count({ where: { email: 'o8924@example.test' } }); // outside the transaction: uncommitted
      }
      return inner(input, init);
    }) as typeof fetch;
    setRegistryClientForTests(null);
    const claim = await reserveRootClaim('order8924');
    const statements: string[] = [];
    let txCount = 0;
    const recording = new Proxy(db, {
      get(t, p) {
        if (p !== '$transaction') {
          const v = Reflect.get(t, p, t);
          return typeof v === 'function' ? v.bind(t) : v;
        }
        return (cb: (tx: never) => Promise<unknown>) =>
          t.$transaction((tx) => {
            if (txCount++ > 0) return cb(tx as never); // the report's own transaction, after the commit, is not the creating one
            const wrap = (target: any, path: string): any =>
              new Proxy(target, {
                get(o, k) {
                  const v = Reflect.get(o, k, o);
                  const name = `${path}${String(k)}`;
                  if (typeof v === 'function') return (...a: unknown[]) => { statements.push(order.includes('confirm') ? `after:${name}` : name); return v.apply(o, a); };
                  return v && typeof v === 'object' ? wrap(v, `${name}.`) : v;
                },
              });
            return cb(wrap(tx, '') as never);
          });
      },
    }) as typeof db;
    await withClaimedRoot(recording, claim, async (tx, c) => {
      const u = await tx.user.create({ data: { email: 'o8924@example.test', handle: c.name, identityProvider: 'EMAIL', roles: ['READER'] } });
      const p = await tx.principal.create({ data: { kind: 'user', name: c.name, status: 'active' } as never });
      await tx.user.update({ where: { id: u.id }, data: { principalId: p.id } });
      order.push('body-end');
      return { value: u, minted: { kind: 'user' as const, userId: u.id, principalId: p.id } };
    });
    expect(order).toEqual(['body-end', 'confirm']);
    expect(seen.usersAtConfirm).toBe(0);
    // After the confirm only the claim row and the identity id are written.
    expect(statements.filter((s) => s.startsWith('after:'))).toEqual(['after:registryClaim.create', expect.stringMatching(/^after:(user\.update|\$executeRaw|\$queryRaw)/)]);
    const row = await db.user.findUniqueOrThrow({ where: { email: 'o8924@example.test' } });
    expect(row.identityId).toBeTruthy(); // set after the confirm, in the same transaction
  });

  it('a name the registry calls invalid reaches the caller as RootNameInvalidError, and nothing is held', async () => {
    await expect(reserveRootClaim('Not A Name!')).rejects.toBeInstanceOf(RootNameInvalidError);
    expect(await claims()).toEqual([]);
  });

  it('the local commit fails after the confirm: no user, no claim row, and the name is free again after the window', async () => {
    // A proxy whose transaction throws after the callback (the confirm) has returned.
    const failing = new Proxy(db, {
      get(t, p) {
        if (p === '$transaction') {
          return (cb: (tx: never) => Promise<unknown>) =>
            t.$transaction(async (tx) => {
              await cb(tx as never);
              throw new Error('commit failed');
            });
        }
        const v = Reflect.get(t, p, t);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    }) as typeof db;
    const second = await reserveRootClaim('late8924d');
    await expect(
      withClaimedRoot(failing, second, async (tx, c) => {
        const u = await tx.user.create({ data: { email: 'lc2-8924@example.test', handle: c.name, identityProvider: 'EMAIL', roles: ['READER'] } });
        const p = await tx.principal.create({ data: { kind: 'user', name: c.name, status: 'active' } as never });
        return { value: u, minted: { kind: 'user' as const, userId: u.id, principalId: p.id } };
      }),
    ).rejects.toThrow('commit failed');
    expect(await db.user.findUnique({ where: { email: 'lc2-8924@example.test' } })).toBeNull();
    expect(await db.registryClaim.count({ where: { name: 'late8924d' } })).toBe(0);
    expect(routes().filter((r) => r.includes('/v1/names/release'))).toHaveLength(1); // the reservation was given back
    // The wrapper gives the reservation back; if the registry kept it, its 15-minute window frees it.
    fake.advance(901);
    expect(fake.nameState('late8924d')).toBe('free');
  });

  it('a confirm whose answer was lost fails the sign-up with nothing local, and the name is free after the window', async () => {
    fake.failNext('/v1/names/confirm', 'drop-answer');
    await expect(provisionEmailUser(db, 'drop8924@example.test')).rejects.toBeInstanceOf(RegistryUnavailable);
    expect(await db.user.findUnique({ where: { email: 'drop8924@example.test' } })).toBeNull();
    expect(await claims()).toEqual([]);
    expect(await db.principal.count()).toBe(0);
    fake.advance(3660);
    const again = await provisionEmailUser(db, 'drop8924@example.test');
    expect(again.email).toBe('drop8924@example.test');
  });

  it('a lost confirm answer for a known name: nothing local, and that name is free after the window', async () => {
    const claim = await reserveRootClaim('lost8924');
    fake.failNext('/v1/names/confirm', 'drop-answer');
    await expect(
      withClaimedRoot(db, claim, async (tx, c) => {
        const u = await tx.user.create({ data: { email: 'lost8924@example.test', handle: c.name, identityProvider: 'EMAIL', roles: ['READER'] } });
        const p = await tx.principal.create({ data: { kind: 'user', name: c.name, status: 'active' } as never });
        return { value: u, minted: { kind: 'user' as const, userId: u.id, principalId: p.id } };
      }),
    ).rejects.toBeDefined();
    expect(await db.user.findUnique({ where: { email: 'lost8924@example.test' } })).toBeNull();
    fake.advance(901);
    expect(fake.nameState('lost8924')).toBe('free');
  });

  it('registry down: the sign-up fails REGISTRY_UNAVAILABLE and leaves no user or principal row; sign-in of an existing user works', async () => {
    const existing = await provisionEmailUser(db, 'there8924@example.test');
    fake.setDown(true);
    await expect(provisionEmailUser(db, 'gone8924@example.test')).rejects.toBeInstanceOf(RegistryUnavailable);
    expect(await db.user.findUnique({ where: { email: 'gone8924@example.test' } })).toBeNull();
    const again = await provisionEmailUser(db, 'there8924@example.test');
    expect(again.id).toBe(existing.id);
  });

  it('a candidate the registry calls taken is replaced by the next, with no error', async () => {
    fake.reserveWord('holger');
    const claim = await reserveGeneratedHandle(db, { seeds: ['holger'] });
    expect(claim.name).toMatch(/^holger-[0-9a-f]{8}$/);
    expect(claim.reservation).not.toBeNull();
  });

  it('a generated candidate the registry calls invalid is replaced by the next, with no error', async () => {
    const real = getRegistryClient()!;
    const refusing = Object.create(real) as typeof real;
    refusing.reserve = async (name: string) => {
      if (name === 'holger') throw new RegistryClientError('NAME_INVALID');
      return real.reserve(name);
    };
    setRegistryClientForTests(refusing);
    const claim = await reserveGeneratedHandle(db, { seeds: ['holger'] });
    expect(claim.name).toMatch(/^holger-[0-9a-f]{8}$/);
    expect(claim.reservation).not.toBeNull();
  });

  it('abandoned before the confirm: the reservation is released', async () => {
    const claim = await reserveRootClaim('abandon8924');
    await expect(withClaimedRoot(db, claim, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(routes().some((r) => r.includes('/v1/names/release'))).toBe(true);
    expect(await claims()).toEqual([]);
    expect(fake.nameState('abandon8924')).toBe('free');
  });

  it('a body that mints nothing releases the reservation once and confirms nothing (an existing user took the update branch)', async () => {
    const claim = await reserveRootClaim('nomint8924');
    await withClaimedRoot(db, claim, async () => ({ value: 1, minted: null }));
    expect(routes().filter((r) => r.includes('/v1/names/release'))).toHaveLength(1);
    expect(routes().some((r) => r.includes('/v1/names/confirm'))).toBe(false);
    expect(fake.nameState('nomint8924')).toBe('free');
  });

  it('a sign-up of 61 minutes whose generated name was taken meanwhile takes the next candidate, with no error', async () => {
    const claim = await reserveGeneratedHandle(db, { seeds: ['sloth8924'] });
    expect(claim.name).toBe('sloth8924');
    fake.advance(3660);
    const { client } = await fake.addServer({ id: 'us' });
    await client.reserve('sloth8924'); // another server takes the name the person's reservation lost
    const user = await withClaimedRoot(
      db,
      claim,
      async (tx, c) => {
        const u = await tx.user.create({ data: { email: 'sloth8924@example.test', handle: c.name, identityProvider: 'EMAIL', roles: ['READER'] } });
        const p = await tx.principal.create({ data: { kind: 'user', name: c.name, status: 'active' } as never });
        return { value: u, minted: { kind: 'user' as const, userId: u.id, principalId: p.id } };
      },
      { regenerate: () => reserveGeneratedHandle(db, { seeds: ['sloth8924'] }) },
    );
    expect(user.handle).toMatch(/^sloth8924-[0-9a-f]{8}$/);
    expect(fake.nameState(user.handle!)).toBe('active');
  });

  it('a sign-up that took 61 minutes reserves once more and succeeds', async () => {
    const claim = await reserveRootClaim('slow8924');
    fake.advance(3660);
    const value = await withClaimedRoot(db, claim, async (tx, c) => {
      const u = await tx.user.create({ data: { email: 'slow8924@example.test', handle: c.name, identityProvider: 'EMAIL', roles: ['READER'] } });
      const p = await tx.principal.create({ data: { kind: 'user', name: c.name, status: 'active' } as never });
      return { value: u, minted: { kind: 'user' as const, userId: u.id, principalId: p.id } };
    });
    expect(value.handle).toBe('slow8924');
    expect(await claims()).toEqual([]);
  });

  it('a report for a claim row that names no principal refuses and leaves the row for S3b', async () => {
    const claim = await reserveRootClaim('nopr8924');
    await getRegistryClient()!.confirm({ reservation: claim.reservation!.token, kind: 'user' });
    await db.registryClaim.create({ data: { reservation: claim.reservation!.token, name: 'nopr8924', kind: 'user' } });
    await expect(reportRoot(db, claim.reservation)).rejects.toThrow('names no principal');
    expect(await claims()).toHaveLength(1);
    expect(await db.registryReceipt.count()).toBe(0);
  });

  it('a failed report does not fail the sign-up: the claim row stays and no receipt is stored', async () => {
    fake.failNext('/v1/names/commit', 'network');
    const user = await provisionEmailUser(db, 'report8924@example.test');
    const open = await claims();
    expect(open).toHaveLength(1);
    expect(open[0]!.principalId).toBe((await db.user.findUniqueOrThrow({ where: { id: user.id } })).principalId);
    expect(await db.registryReceipt.count()).toBe(0);
  });

  it('a confirm that answers after 4 seconds fails the sign-up within 5 seconds and leaves no row', async () => {
    const realConfirm = fake.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (String(input instanceof Request ? input.url : input).includes('/v1/names/confirm')) await new Promise((r) => setTimeout(r, 4000));
      return realConfirm(input, init);
    }) as typeof fetch;
    setRegistryClientForTests(null);
    const started = Date.now();
    await expect(provisionEmailUser(db, 'late8924@example.test')).rejects.toBeInstanceOf(RegistryUnavailable);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await db.user.findUnique({ where: { email: 'late8924@example.test' } })).toBeNull();
    expect(await claims()).toEqual([]);
  }, 15_000);
});

describe('hasOpenClaim (amalit-server#8927)', () => {
  it('is true until the receipt is stored', async () => {
    fake.failNext('/v1/names/commit', 'network');
    const user = await provisionEmailUser(db, 'open8927@example.test');
    const row = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(await hasOpenClaim(db, row.principalId!)).toBe(true);
    const [claim] = await claims();
    await reportRoot(db, { name: claim!.name, token: claim!.reservation });
    expect(await hasOpenClaim(db, row.principalId!)).toBe(false);
  });

  it('is true for the old principal of a rename while its claim is open', async () => {
    const user = await provisionEmailUser(db, 'prev8927@example.test');
    const row = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    await db.registryClaim.create({ data: { reservation: 'rsv_prev8927', name: 'x8927', kind: 'user', principalId: 'p-new', previousPrincipalId: row.principalId } });
    expect(await hasOpenClaim(db, row.principalId!)).toBe(true);
    expect(await hasOpenClaim(db, 'someone-else')).toBe(false);
  });
});
