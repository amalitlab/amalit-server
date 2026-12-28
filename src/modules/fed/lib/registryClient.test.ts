/** amalit-server#8921 — what a caller sees when the registry cannot serve, and what the admin is told. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateServerKeyPair, RegistryClient, RegistryClientError } from '@amalit/registry-client';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { redirectLogOutput } from '../../../shared/lib/log/index.js';
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';
import { callRegistry, getRegistryClient, setRegistryClientForTests } from './registryClient.js';

let fake: FakeRegistry;
let lines: string[];
let restoreLog: () => void;

beforeEach(async () => {
  fake = new FakeRegistry();
  const { client } = await fake.addServer({ id: 'eu' });
  setRegistryClientForTests(client);
  lines = [];
  restoreLog = redirectLogOutput((line) => lines.push(line), 'info');
});
afterEach(() => {
  restoreLog();
  setRegistryClientForTests(null);
  vi.useRealTimers();
});

const adminCodes = () => lines.map((l) => JSON.parse(l)).filter((l) => l.event === 'fed.registry.refused').map((l) => [l.level, l.code]);
const failWith = (code: string) => callRegistry(async () => { throw new RegistryClientError(code); });
const refused = async (p: Promise<unknown>) => {
  const error = await p.then(() => { throw new Error('not refused'); }, (e) => e);
  expect(error).toBeInstanceOf(RegistryUnavailable);
  expect(error.extensions.code).toBe('REGISTRY_UNAVAILABLE');
};

describe('#8921 callRegistry', () => {
  it('passes an answer through', async () => {
    await expect(callRegistry((c) => c.reserve('alice'))).resolves.toHaveProperty('reservation');
  });

  it('registry down maps to REGISTRY_UNAVAILABLE, with no admin line', async () => {
    fake.setDown(true);
    await refused(callRegistry((c) => c.reserve('alice')));
    expect(adminCodes()).toEqual([]);
  });

  it('RATE_LIMITED maps to REGISTRY_UNAVAILABLE, with no admin line', async () => {
    await refused(failWith('RATE_LIMITED'));
    expect(adminCodes()).toEqual([]);
  });

  it('SERVER_SUSPENDED maps and logs one line; a second failure inside a minute logs none, a later one does', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
    fake.setServerState('eu', 'suspended');
    await refused(callRegistry((c) => c.reserve('alice')));
    expect(adminCodes()).toEqual([['error', 'SERVER_SUSPENDED']]);
    vi.setSystemTime(new Date('2026-12-28T12:00:59.999Z'));
    await refused(callRegistry((c) => c.reserve('alice')));
    expect(adminCodes()).toHaveLength(1);
    vi.setSystemTime(new Date('2026-12-28T12:01:00.000Z'));
    await refused(callRegistry((c) => c.reserve('alice')));
    expect(adminCodes()).toHaveLength(2);
  });

  it.each([
    'SERVER_SUSPENDED', 'SERVER_NOT_JOINED', 'SERVER_REVOKED', 'KEY_NOT_ACTIVE',
    'UNAUTHENTICATED', 'REQUEST_SIGNATURE_INVALID', 'REQUEST_EXPIRED', 'CLAIM_LIMIT_REACHED',
  ])('%s gives REGISTRY_UNAVAILABLE and one admin line', async (code) => {
    await refused(failWith(code));
    expect(adminCodes()).toEqual([['error', code]]);
  });

  it('the admin line carries the code and nothing else of the error', async () => {
    await refused(callRegistry(async () => {
      throw Object.assign(new RegistryClientError('KEY_NOT_ACTIVE'), { detail: 'MARKER' });
    }));
    const [line] = lines.filter((l) => l.includes('fed.registry.refused'));
    expect(line).not.toContain('MARKER');
    expect(Object.keys(JSON.parse(line)).filter((k) => !['level', 'time', 'msg', 'release', 'service'].includes(k)).sort()).toEqual(['code', 'event']);
  });

  it('a key the registry does not know as this server\'s is REGISTRY_UNAVAILABLE, not a raw refusal', async () => {
    const { privateJwk, kid } = await generateServerKeyPair();
    setRegistryClientForTests(new RegistryClient({ registryUrl: fake.url, serverId: 'eu', key: { kid, privateJwk }, fetch: fake.fetch }));
    await refused(callRegistry((c) => c.reserve('alice')));
    expect(adminCodes()).toHaveLength(1);
  });

  it('NAME_TAKEN passes through, and so does an error that is not the registry\'s', async () => {
    const other = await fake.addServer({ id: 'us' });
    await other.client.reserve('alice');
    await expect(callRegistry((c) => c.reserve('alice'))).rejects.toMatchObject({ code: 'NAME_TAKEN' });
    const mine = new TypeError('mine');
    await expect(callRegistry(async () => { throw mine; })).rejects.toBe(mine);
    expect(adminCodes()).toEqual([]);
  });

  it('on an island there is no client, and calling is a programming error', async () => {
    setRegistryClientForTests(null);
    expect(getRegistryClient()).toBeNull();
    await expect(callRegistry(async () => 1)).rejects.toThrow(/registryMode/);
  });
});
