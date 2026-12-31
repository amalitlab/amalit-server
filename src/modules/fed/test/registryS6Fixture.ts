/**
 * amalit-server#8930 (S6) — what the tests of the preflight, the backfill and the operator's rename share: a server `eu` joined to the registry's fake with a
 * spy on what it sends (the names it reserves, in order, the reservation tokens it was given, the confirms), and accounts in the states S6 reads.
 */
import { vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import type { RegistryClient } from '@amalit/registry-client';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { fillFedSlots } from '../fill.js';

const realFetch = globalThis.fetch;

export interface Joined {
  fake: FakeRegistry;
  /** Another server of the registry, `us`. */
  other: RegistryClient;
  /** The names `eu` reserved, in the order it asked. */
  reserved: string[];
  /** The reservation tokens the registry gave `eu`: a canary for what a script must never print. */
  tokens: string[];
  confirms: () => number;
  /** The paths `eu` called, in order. */
  paths: string[];
}

export async function joinFake(opts: { claimLimitPerDay?: number } = {}): Promise<Joined> {
  await cleanDb(db);
  const fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu', ...(opts.claimLimitPerDay !== undefined ? { claimLimitPerDay: opts.claimLimitPerDay } : {}) });
  const other = (await fake.addServer({ id: 'us', url: 'https://us.example.test' })).client;
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  setRegistryClientForTests(null);
  const j: Joined = { fake, other, reserved: [], tokens: [], confirms: () => j.paths.filter((p) => p.endsWith('/v1/names/confirm')).length, paths: [] };
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = String(input instanceof Request ? input.url : input);
    const path = new URL(url).pathname;
    j.paths.push(path);
    const res = await fake.fetch(input, init);
    if (path === '/v1/names/reserve') {
      j.reserved.push(JSON.parse(String(init?.body)).name);
      try {
        const token = ((await res.clone().json()) as { reservation?: string }).reservation;
        if (token) j.tokens.push(token);
      } catch { /* a refusal has no token */ }
    }
    return res;
  }) as typeof fetch;
  fillFedSlots();
  return j;
}

export function leaveFake(): void {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
}

/** Another server holds `name` (reserve, confirm, commit). */
export async function takeAtOtherServer(j: Joined, name: string, kind: 'user' | 'org' = 'user'): Promise<void> {
  const { reservation } = await j.other.reserve(name);
  await j.other.confirm({ reservation, kind });
  await j.other.commit(reservation);
}

export async function userWithPrincipal(handle: string, extra: { identityProvider?: 'APP'; email?: string | null } = {}) {
  const principal = await db.principal.create({ data: { name: handle, kind: 'user' } });
  const user = await db.user.create({ data: { handle, principalId: principal.id, ...(extra.email !== undefined ? { email: extra.email } : {}), ...(extra.identityProvider ? { identityProvider: extra.identityProvider } : {}) } });
  return { id: user.id, principalId: principal.id };
}

export async function userWithoutPrincipal(handle: string, extra: { email?: string | null } = {}) {
  const user = await db.user.create({ data: { handle, ...(extra.email !== undefined ? { email: extra.email } : {}) } });
  return { id: user.id };
}

export async function orgWithPrincipal(urn: string) {
  const principal = await db.principal.create({ data: { name: urn, kind: 'org' } });
  const org = await db.organization.create({ data: { name: `Org ${urn}`, urn, principalId: principal.id } });
  return { id: org.id, principalId: principal.id };
}

export async function orgWithoutPrincipal(urn: string) {
  const org = await db.organization.create({ data: { name: `Org ${urn}`, urn } });
  return { id: org.id };
}

export const receiptCount = () => db.registryReceipt.count();
