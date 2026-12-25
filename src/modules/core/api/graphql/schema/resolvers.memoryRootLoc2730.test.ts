import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../../platform/test/appWithKey.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

// #7120: a memory create writes no file under GRAPHS_PATH, so this file keeps no private graph root (#2796) and
// counts no files. What covers that now: the #6892 pin (no Git mirror subscriber in tests,
// src/composition/test/gitMirrorNotSubscribedInTests6892.test.ts) and the node counts here (a create projects no
// root node since #3952). PR #7433 describes the one-off probe of every test here.

afterEach(() => vi.restoreAllMocks());

const M = resolvers.Mutation as any;
let org: any, app: any, agent: any, admin: any, outsider: any;
const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: [] });

/** Assert a refused create leaves no memory and no node. */
async function refusedWithoutResidue(create: () => Promise<unknown>) {
  await expect(create()).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  expect(await db.memory.count()).toBe(0);
  expect(await db.node.count()).toBe(0);
}

type Door = { label: string; create: (name: string, who?: string) => Promise<any> };
const doors = (): Door[] => [
  { label: 'createMemory', create: (name, who = admin.id) => M.createMemory({}, { orgRef: org.id, name }, ctx(who)) },
  { label: 'createAppMemory', create: (name, who = admin.id) => M.createAppMemory({}, { appRef: app.id, name }, ctx(who)) },
  { label: 'createMemoryInApp', create: (name, who = admin.id) => M.createMemoryInApp(
    {}, { appRef: app.id, agentRef: agent.id, memoryClass: 'app', name }, ctx(who)) },
];

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'rootloc2730.test' } });
  agent = await db.agent.create({ data: { id: generateId(), name: 'coach', urn: `${org.urn}:coach`, organizationId: org.id } });
  const seeded = await createDbAppWithKey(db, 'coach-app', org.id);
  app = seeded.app;
  await createDbAppAgent(db, app.id, agent.id);
  admin = await db.user.create({ data: { githubId: 273001, githubUsername: 'admin2730' } });
  outsider = await db.user.create({ data: { githubId: 273002, githubUsername: 'outsider2730' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await createDbAppMember(db, app.id, admin.id, 'owner');
});

// #5149: the name is no longer a root loc, so only a name that cannot be stored or yields no slug refuses. The names
// #2730 refused and creation now admits are pinned in resolvers.memoryName5149.test.ts.
// #5203 S3 (cor:urn:010:01): a name that yields no slug (':', '..') is no longer refused; it creates under the fallback
// base, pinned below and in resolvers.memoryName5149.test.ts. An empty or blank name is the refusal that replaced it.
const refusedNames: [string, string][] = [
  ['a whitespace-only name', '   '],
  ['a NUL', 'a\0b'],
];
const noSlug: [string, string][] = [
  ['a name with no slug', ':'],
  ['a parent directory', '..'],
];
const admitted: [string, string][] = [
  ['spaces', 'Has Space'],
  ['unicode', 'ünï notes'],
  ['an internal empty atom', 'a::b'],
  ['a trailing colon', 'abc:'],
  ['a slash', 'a/b'],
  ['a 300-character atom', 'x'.repeat(300)],
  ['a 256-byte atom', 'x'.repeat(256)],
  ['a multibyte atom over 255 bytes', 'a' + 'é'.repeat(128)],
  ['a long atom after a legal one', `ok:${'y'.repeat(256)}`],
  ['a 255-byte atom', 'z'.repeat(255)],
  ['a multibyte 253-byte atom', 'a' + 'é'.repeat(126)],
];

for (const door of ['createMemory', 'createAppMemory', 'createMemoryInApp']) {
  describe(`#2730 ${door} name`, () => {
    const d = () => doors().find(x => x.label === door)!;
    for (const [label, name] of refusedNames) {
      it(`refuses ${label} as BAD_USER_INPUT and leaves no residue`, async () => {
        await refusedWithoutResidue(() => d().create(name));
      });
    }
    for (const [label, name] of noSlug) {
      it(`creates ${label} under the fallback slug, with no root node (#5203 S3)`, async () => {
        const memory = await d().create(name);
        const row = await db.memory.findUniqueOrThrow({ where: { id: memory.id } });
        expect(row).toMatchObject({ organizationId: org.id, name });
        expect(row.urn.split(':').pop()).toBe('untitled');
        expect(await db.node.findMany({ where: { memoryId: memory.id } })).toEqual([]);
      });
    }
    for (const [label, name] of admitted) {
      it(`still creates a memory, and no root node (#3952), for ${label}`, async () => {
        const memory = await d().create(name);
        expect(await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).toMatchObject({ organizationId: org.id });
        expect(await db.node.findMany({ where: { memoryId: memory.id } })).toEqual([]);
      });
    }
    it('keeps the authorization refusal ahead of the name refusal', async () => {
      const code = await d().create(':', outsider.id).catch(e => e.extensions?.code);
      expect(code).not.toBe('BAD_USER_INPUT');
      expect(code).toBeDefined();
      expect(await db.memory.count()).toBe(0);
    });
  });
}

describe('#2730 MCP delegates', () => {
  const auth = () => ({ workerCredential: null, userId: admin.id, roles: [] as any[], clientId: `user:${admin.id}` });
  // #5203 S3: a name with no slug now creates (fallback base); a blank name is the input refusal, typed (#5197 F5).
  it('amalit_create_memory refuses a blank name with the input message', async () => {
    const text = await createTestableMcpServer(auth()).callToolText('amalit_create_memory', { name: '   ', org: org.id });
    expect(text).toMatch(/^\[bad_user_input\] Memory name must not be empty/);
    expect(text).not.toMatch(/internal/i);
    expect(await db.memory.count()).toBe(0);
  });
  it('amalit_create_app_memory refuses a blank name with the input message', async () => {
    const text = await createTestableMcpServer(auth()).callToolText('amalit_create_app_memory', { app: app.id, name: '   ' });
    expect(text).not.toMatch(/internal/i);
    expect(text).toMatch(/^\[bad_user_input\] /);
    expect(await db.memory.count()).toBe(0);
  });
});
