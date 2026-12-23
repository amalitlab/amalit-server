/**
 * #6936 (spec FIT deltas 1-2; cor:dmo:050:13): hadron_list_memories labels every non-personal row with what a write
 * would do, for every caller, not only a platform ADMIN/OWNER: each listed label equals canWriteToMemory.
 *   Acme owns Agent R and a knowledge memory; Ana owns Agent N (no organization); the callers are Acme's ADMIN and OWNER,
 *   Acme's CONTRIBUTOR and READER, Ana, an App's ordinary member, and a platform ADMIN who manages nothing.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import type { PrismaClient } from '../../generated/prisma/index.js';
import { canReadMemory, canWriteToMemory, filterWritableMemoryIds } from '../../modules/core/mcp/access-control.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
type User = { id: string; roles: string[] };

const authOf = (u: User) => ({ userId: u.id, roles: u.roles, clientId: `user:${u.id}` }) as AuthContext;
const ctxOf = (u: User) => ({ db, ...authOf(u) }) as unknown as Context;
const mcp = (auth: AuthContext) => createTestableMcpServer(auth, { sessionId: `lm-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
const text = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join('\n');
const make = async (name: string, roles: string[] = ['READER']): Promise<User> => {
  const row = await db.user.create({ data: { id: generateId(), name, handle: `${name}-${generateId().slice(-6).toLowerCase()}`, roles: roles as any } });
  return { id: row.id, roles };
};

let acme: { id: string };
let teamAppId: string;
let admin: User, owner: User, contributor: User, reader: User, ana: User, pat: User, appMember: User;
let agentR: { id: string; systemMemoryId: string };
let agentN: { id: string; systemMemoryId: string };
let knowledge: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  acme = await db.organization.create({ data: { id: generateId(), name: 'Acme', urn: `acme-${generateId().toLowerCase()}.example` } });
  [admin, owner, contributor, reader, ana, pat, appMember] = [
    await make('admin'), await make('owner'), await make('contrib'), await make('reader'), await make('ana'), await make('pat', ['ADMIN']), await make('appmember'),
  ];
  await db.orgMember.createMany({ data: [
    { organizationId: acme.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: acme.id, userId: owner.id, role: 'OWNER' },
    { organizationId: acme.id, userId: contributor.id, role: 'CONTRIBUTOR' },
    { organizationId: acme.id, userId: reader.id, role: 'READER' },
    { organizationId: acme.id, userId: appMember.id, role: 'READER' },
  ] });
  const r = await M.createAgent({}, { orgRef: acme.id, name: 'Agent R' }, ctxOf(admin));
  agentR = { id: r.id, systemMemoryId: r.systemMemoryId };
  const n = await M.createAgent({}, { name: 'Agent N' }, ctxOf(ana));
  agentN = { id: n.id, systemMemoryId: n.systemMemoryId };
  knowledge = await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'acme-k', urn: `${acme.id.toLowerCase()}:acme-k`, organizationId: acme.id, visibility: 'ORGANIZATION' } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: acme.id, name: 'Acme team', urn: `${acme.id.toLowerCase()}:team-6936` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agentR.id } });
  teamAppId = app.id;
  await db.appMember.create({ data: { appId: app.id, userId: appMember.id, role: 'member' } });
  await db.appMember.create({ data: { appId: app.id, userId: pat.id, role: 'member' } });
  await db.orgMember.create({ data: { organizationId: acme.id, userId: pat.id, role: 'READER' } });
});

const urnOf = async (id: string) => `hrn:mem:${(await db.memory.findUniqueOrThrow({ where: { id }, select: { urn: true } })).urn}`;
type Label = 'read-write' | 'read-only' | 'absent';

/** The label a caller is shown for a memory: the trimmed line's trailing level, or absent when it is not listed. */
async function labelOf(caller: User, memoryId: string): Promise<Label> {
  const listed = text(await mcp(authOf(caller)).callTool('hadron_list_memories', {}));
  const urn = await urnOf(memoryId);
  const line = listed.split('\n').map((l) => l.trim()).find((l) => l.includes(`**${urn}**`));
  if (!line) return 'absent';
  if (line.endsWith('(read-write)')) return 'read-write';
  if (line.endsWith('(read-only)')) return 'read-only';
  throw new Error(`a listed line with no access label: ${line}`);
}

describe('#6936 hadron_list_memories: every label says what a write would do, for every caller', () => {
  // Hard-coded expectations, so a wiring that degenerates (always ask the gate, never ask it) cannot pass by
  // agreeing with itself. R = Acme's Agent, N = Ana's person-owned Agent, K = Acme's knowledge memory.
  type Row = [who: string, pick: () => User, r: Label, n: Label, k: Label];
  const ROWS: Row[] = [
    ['Acme ADMIN (manages R)', () => admin, 'read-write', 'absent', 'read-write'],
    ['Acme OWNER (manages R)', () => owner, 'read-write', 'absent', 'read-write'],
    ['Acme CONTRIBUTOR', () => contributor, 'read-only', 'absent', 'read-write'],
    ['Acme READER', () => reader, 'absent', 'absent', 'read-only'],
    ['an App member (org READER)', () => appMember, 'read-only', 'absent', 'read-only'],
    ['Ana (owner of the person-owned N)', () => ana, 'absent', 'read-write', 'absent'],
    ['Pat (platform ADMIN, manages nothing)', () => pat, 'read-only', 'absent', 'read-write'],
  ];

  it.each(ROWS)('%s', async (who, pick, r, n, k) => {
    const caller = pick();
    expect(await labelOf(caller, agentR.systemMemoryId), `${who}: R's system memory`).toBe(r);
    expect(await labelOf(caller, agentN.systemMemoryId), `${who}: N's system memory`).toBe(n);
    expect(await labelOf(caller, knowledge.id), `${who}: the knowledge memory`).toBe(k);
  });

  it('and each shown label agrees with the write gate (the control that a write is really allowed or refused)', async () => {
    for (const [who, pick] of ROWS) {
      const auth = authOf(pick());
      for (const id of [agentR.systemMemoryId, agentN.systemMemoryId, knowledge.id]) {
        const shown = await labelOf(pick(), id);
        if (shown === 'absent') continue;
        expect(shown, `${who}: ${id}`).toBe((await canWriteToMemory(db, auth, id)) ? 'read-write' : 'read-only');
      }
    }
  });

  it('an App key is judged on its own credential, never as a person: no read-write on the Agent system memory it does not manage', async () => {
    const key = { appId: teamAppId, roles: [] as string[], clientId: `app:${teamAppId}` } as unknown as AuthContext;
    const listed = text(await mcp(key).callTool('hadron_list_memories', {}));
    const urn = await urnOf(agentR.systemMemoryId);
    const line = listed.split('\n').map((l) => l.trim()).find((l) => l.includes(`**${urn}**`));
    expect(await canWriteToMemory(db, key, agentR.systemMemoryId)).toBe(false);
    // Exact: listed read-only when the read gate admits the key, absent when it does not; never read-write.
    const readable = await canReadMemory(db, key, agentR.systemMemoryId);
    expect(line === undefined ? 'absent' : line.endsWith('(read-only)') ? 'read-only' : 'other', `an App key's line: ${line}`).toBe(readable ? 'read-only' : 'absent');
  });

  it('the write-gate batch costs the same number of statements for 2 and for 32 ordinary rows (the batch alone, called without the listing\'s access map)', async () => {
    const ordinary = async (n: number) => (await Promise.all(Array.from({ length: n }, (_, i) => db.memory.create({ data: {
      id: generateId(), class: 'knowledge', name: `k${i}`, urn: `${acme.id.toLowerCase()}:k-${generateId().toLowerCase()}`, organizationId: acme.id, visibility: 'ORGANIZATION',
    } })))).map((m) => m.id);
    let queries = 0;
    const counted = db.$extends({ query: { $allOperations: async ({ args, query }) => { queries++; return query(args); } } }) as unknown as PrismaClient;
    const run = async (ids: string[]) => { queries = 0; const out = await filterWritableMemoryIds(counted, authOf(reader), ids); return { out, queries }; };
    const few = await ordinary(2);
    const many = [...few, ...await ordinary(30)];
    const small = await run([agentR.systemMemoryId, knowledge.id, ...few]);
    const large = await run([agentR.systemMemoryId, knowledge.id, ...many]);
    expect(small.queries).toBeGreaterThan(0);
    expect(large.queries).toBe(small.queries);
  });

  // #7952: the batch costs a constant number of statements for App-class rows too, whoever asks and whatever the row's shape: an
  // organization App's team-space rows and a person-owned App's team space. Counted with the batch alone. Not covered here: a
  // worker's working memory and a narrowed worker credential (follow-up #8100), and an Agent's `system` row, which costs per row.
  describe('the write-gate batch is constant for App-class rows (#7952)', () => {
    const appRows = async (n: number, shape: 'team' | 'owned') => (await Promise.all(Array.from({ length: n }, (_, i) => db.memory.create({ data: {
      id: generateId(), class: 'app', name: `a${i}`, urn: `${acme.id.toLowerCase()}:a-${generateId().toLowerCase()}`,
      ...(shape === 'team' ? { organizationId: acme.id, appId: teamAppId } : { ownerUserId: ana.id, appId: ownedAppId }),
    } })))).map((m) => m.id);
    let ownedAppId: string;
    beforeEach(async () => {
      ownedAppId = (await db.app.create({ data: { id: generateId(), ownerUserId: ana.id, name: 'Ana team', urn: `ana-${generateId().toLowerCase()}.example:team-7952` } as never })).id;
      await db.appMember.create({ data: { appId: ownedAppId, userId: appMember.id, role: 'member' } });
    });
    const cases: Array<[string, () => User, 'team' | 'owned']> = [
      ['an organization member in the App, on its team-space rows', () => appMember, 'team'],
      ['an organization reader outside the App, on its team-space rows', () => reader, 'team'],
      ['a platform ADMIN, on its team-space rows', () => pat, 'team'],
      ['the person who owns the App, on its team-space rows', () => ana, 'owned'],
      ['a member of a person-owned App, on its team-space rows', () => appMember, 'owned'],
      ['a person outside a person-owned App, on its team-space rows', () => reader, 'owned'],
    ];
    it('knowledge rows mixed with App rows cost the same for 2 and for 10 of each, and agree with the one-row gate', async () => {
      const kRows = async (n: number) => (await Promise.all(Array.from({ length: n }, (_, i) => db.memory.create({ data: {
        id: generateId(), class: 'knowledge', name: `k${i}`, urn: `${acme.id.toLowerCase()}:k-${generateId().toLowerCase()}`, organizationId: acme.id, visibility: 'ORGANIZATION',
      } as never })))).map((m) => m.id);
      for (const who of [contributor, appMember, ana]) {
        let queries = 0;
        const counted = db.$extends({ query: { $allOperations: async ({ args, query }) => { queries++; return query(args); } } }) as unknown as PrismaClient;
        const auth = authOf(who);
        const run = async (ids: string[]) => { queries = 0; const out = await filterWritableMemoryIds(counted, auth, ids); return { out, queries }; };
        const few = [...await kRows(2), ...await appRows(2, 'team'), ...await appRows(2, 'owned')];
        const many = [...few, ...await kRows(8), ...await appRows(8, 'team'), ...await appRows(8, 'owned')];
        const small = await run(few);
        const large = await run(many);
        expect(large.queries, `${small.queries} statements for 6 rows, ${large.queries} for 30`).toBe(small.queries);
        for (const id of many) expect(large.out.has(id), `agrees with the one-row gate on ${id}`).toBe(await canWriteToMemory(db, auth, id));
      }
    }, 60_000);
    for (const [label, who, shape] of cases) {
      it(`${label}: the same number of statements for 2 and for 32 rows, the same answers as the one-row gate`, async () => {
        let queries = 0;
        const counted = db.$extends({ query: { $allOperations: async ({ args, query }) => { queries++; return query(args); } } }) as unknown as PrismaClient;
        const auth = authOf(who());
        const run = async (ids: string[]) => { queries = 0; const out = await filterWritableMemoryIds(counted, auth, ids); return { out, queries }; };
        const few = await appRows(2, shape);
        const many = [...few, ...await appRows(30, shape)];
        const small = await run(few);
        const large = await run(many);
        expect(small.queries).toBeGreaterThan(0);
        expect(large.queries, `${label}: ${small.queries} statements for 2 rows, ${large.queries} for 32`).toBe(small.queries);
        for (const id of many) expect(large.out.has(id), `the batch agrees with the one-row gate on ${id}`).toBe(await canWriteToMemory(db, auth, id));
      });
    }
  });

  // #6936 ruling (Bill, team chat #198882, 2026-12-22): a knowledge or App row the access map already grants READ_WRITE is
  // not asked of the write gate (the gate costs queries per such row), so its label is the access map's answer. This test
  // pins only the AGREEING cases: the rows the gate refuses by rule here are an install memory (a `system` row, asked of
  // the gate regardless) and a soft-deleted memory (not listed), next to an App row the gate allows. No fixture can make
  // the map grant READ_WRITE on a knowledge or App row the gate refuses, so the skip path itself has no disagreeing case
  // to pin. #7952 made the gate constant for such rows and removed the skip: every non-personal row's label is the gate's answer.
  it('the cases that agree with the gate: an install memory is read-only, a deleted memory is not listed, an App row the gate allows is read-write', async () => {
    const install = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'install', urn: `${acme.id.toLowerCase()}:install-6936`, organizationId: acme.id, appId: teamAppId, isInstallMemory: true, installOfAgentId: agentR.id } });
    const deleted = await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'gone', urn: `${acme.id.toLowerCase()}:gone-6936`, organizationId: acme.id, visibility: 'ORGANIZATION', deletedAt: new Date() } });
    const appRow = await db.memory.create({ data: { id: generateId(), class: 'app', name: 'app-row', urn: `${acme.id.toLowerCase()}:app-row-6936`, organizationId: acme.id, appId: teamAppId } });
    for (const [who, caller] of [['Acme ADMIN', admin], ['Acme OWNER', owner]] as const) {
      expect(await labelOf(caller, install.id), `${who}: install memory`).toBe('read-only');
      expect(await canWriteToMemory(db, authOf(caller), install.id), `${who}: gate refuses the install memory`).toBe(false);
      expect(await labelOf(caller, deleted.id), `${who}: deleted memory`).toBe('absent');
      expect(await canWriteToMemory(db, authOf(caller), deleted.id), `${who}: gate refuses the deleted memory`).toBe(false);
      const shown = await labelOf(caller, appRow.id);
      expect(shown, `${who}: App row`).toBe((await canWriteToMemory(db, authOf(caller), appRow.id)) ? 'read-write' : 'read-only');
    }
  });
});
