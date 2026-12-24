/**
 * #5431 (hrn:node:hadronmemory.com:specs:cor:dmo:060:04) — a deployment cap on retained node revisions, over each
 * memory's `maxRevCount`. Effective cap = min(memory, `PLATFORM_MAX_REV_COUNT` or the built-in 10), applied when a
 * node is next written; `Memory.effectiveMaxRevCount` reads it and `maxRevCount` keeps the stored value.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServerOnCleanDb } from '../../../test/startServerFixture.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { mintUserApiKey } from '../../../../modules/auth/middleware/auth.js';
import { resolvers, type Context } from './resolvers.js';

let server: Server;
let baseUrl: string;
let userId: string;
let rawKey: string;
let orgId: string;
let memoryId: string;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'cap5431', urn: 'cap5431' } });
  orgId = org.id;
  userId = (await db.user.create({ data: { id: generateId(), handle: 'cap5431', githubUsername: 'cap5431', roles: ['ADMIN'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  rawKey = (await mintUserApiKey(db, { userId, label: 'k', createdBy: userId, issuedVia: 'test', oauthScopes: ['account'] })).rawKey;
  memoryId = (await resolvers.Mutation.createMemory({}, { orgRef: orgId, name: 'mem', maxRevCount: 50 }, ctx())).id;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function ctx(): Context {
  return { workerCredential: null, db, roles: ['ADMIN'], userId };
}

const edit = (ref: string, content: string) =>
  resolvers.Mutation.updateNode({}, { input: { ref, content } } as never, ctx());

const setCap = (maxRevCount: number) => db.memory.update({ where: { id: memoryId }, data: { maxRevCount } });

const kept = async (nodeId: string) =>
  (await db.nodeRevision.findMany({ where: { nodeId }, select: { revNo: true }, orderBy: { revNo: 'asc' } })).map((r) => r.revNo);

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** A node holding `count` revisions (numbers 1..count), written while the deployment allowed that many. */
async function nodeWithHistory(count: number): Promise<string> {
  vi.stubEnv('PLATFORM_MAX_REV_COUNT', '1000');
  const n = await db.node.create({ data: { id: generateId(), memoryId, loc: 'n', name: 'n', nodeType: 'info', content: 'c0' } });
  for (let i = 1; i <= count; i++) await edit(n.id, `c${i}`);
  expect(await kept(n.id)).toEqual(range(1, count));
  vi.stubEnv('PLATFORM_MAX_REV_COUNT', undefined);
  return n.id;
}

describe('the platform revision cap at prune time (#5431)', () => {
  it('with no deployment setting the built-in 10 beats a memory that asks for 50, on the next write', async () => {
    const id = await nodeWithHistory(30);
    // No sweep: unsetting the variable alone removed nothing.
    expect(await kept(id)).toHaveLength(30);
    await edit(id, 'next');
    expect(await kept(id)).toEqual(range(22, 31));
  });

  it('a deployment value wins over the built-in 10, above it', async () => {
    const id = await nodeWithHistory(20);
    vi.stubEnv('PLATFORM_MAX_REV_COUNT', '15');
    await edit(id, 'next');
    expect(await kept(id)).toEqual(range(7, 21));
  });

  it('a deployment value wins over the built-in 10, below it', async () => {
    const id = await nodeWithHistory(8);
    vi.stubEnv('PLATFORM_MAX_REV_COUNT', '4');
    await edit(id, 'next');
    expect(await kept(id)).toEqual(range(6, 9));
  });

  it('a memory may keep fewer than the platform cap', async () => {
    const id = await nodeWithHistory(8);
    await setCap(3);
    vi.stubEnv('PLATFORM_MAX_REV_COUNT', '100');
    await edit(id, 'next');
    expect(await kept(id)).toEqual(range(7, 9));
  });

  it('keeps an approved revision past the platform cap, on top of the newest ones', async () => {
    vi.stubEnv('PLATFORM_MAX_REV_COUNT', '2');
    const n = await db.node.create({ data: { id: generateId(), memoryId, loc: 'a', name: 'a', nodeType: 'info', content: 'approved' } });
    await resolvers.Mutation.approveNode(null, { nodeRef: n.id }, ctx());
    for (let i = 1; i <= 6; i++) await edit(n.id, `c${i}`);
    expect(await kept(n.id)).toEqual([1, 5, 6]);
  });
});

describe('reading the effective cap (#5431)', () => {
  async function read(): Promise<unknown> {
    const response = await fetch(`${baseUrl}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${rawKey}` },
      body: JSON.stringify({ query: 'query($r: ID!) { memory(ref: $r) { maxRevCount effectiveMaxRevCount } }', variables: { r: memoryId } }),
    });
    return response.json();
  }

  it('reports the platform cap beside the stored value, read per call', async () => {
    expect(await read()).toEqual({ data: { memory: { maxRevCount: 50, effectiveMaxRevCount: 10 } } });
    vi.stubEnv('PLATFORM_MAX_REV_COUNT', '25');
    expect(await read()).toEqual({ data: { memory: { maxRevCount: 50, effectiveMaxRevCount: 25 } } });
    await setCap(3);
    expect(await read()).toEqual({ data: { memory: { maxRevCount: 3, effectiveMaxRevCount: 3 } } });
  });
});

describe('PLATFORM_MAX_REV_COUNT parsing (#5431)', () => {
  // A fresh module per case: the warn line is once per process.
  async function load() {
    vi.resetModules();
    return import('../../../../modules/core/lib/platformRevCap.js');
  }

  it.each(['0', '-1', '+12', '1.5', '1e3', '0x10', ' 12', '012', 'secret-value', '9007199254740992', '9'.repeat(400)])(
    'falls back to 10 for %j, warning once and never echoing the value',
    async (value) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { platformMaxRevCount } = await load();
        expect(platformMaxRevCount({ PLATFORM_MAX_REV_COUNT: value })).toBe(10);
        expect(platformMaxRevCount({ PLATFORM_MAX_REV_COUNT: value })).toBe(10);
        expect(warn.mock.calls).toEqual([
          ['platform_max_rev_count_env_invalid: PLATFORM_MAX_REV_COUNT must be a positive whole number; using 10'],
        ]);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it('takes the largest integer a number holds exactly', async () => {
    const { platformMaxRevCount } = await load();
    expect(platformMaxRevCount({ PLATFORM_MAX_REV_COUNT: String(Number.MAX_SAFE_INTEGER) })).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each([undefined, ''])('treats %j as unset: 10, with no warn line', async (value) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { platformMaxRevCount } = await load();
      expect(platformMaxRevCount({ PLATFORM_MAX_REV_COUNT: value })).toBe(10);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
