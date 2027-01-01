/**
 * #6936 (spec FIT deltas 1-2; cor:dmo:050:13): amalit_list_memories labels every non-personal row with what a write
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
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { issueWorkerSessionCredential } from '../../modules/platform/lib/workerSessionCredential.js';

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

const urnOf = async (id: string) => `ama:mem:${(await db.memory.findUniqueOrThrow({ where: { id }, select: { urn: true } })).urn}`;
type Label = 'read-write' | 'read-only' | 'absent';

/** The label a caller is shown for a memory: the trimmed line's trailing level, or absent when it is not listed. */
async function labelOf(caller: User, memoryId: string): Promise<Label> {
  const listed = text(await mcp(authOf(caller)).callTool('amalit_list_memories', {}));
  const urn = await urnOf(memoryId);
  const line = listed.split('\n').map((l) => l.trim()).find((l) => l.includes(`**${urn}**`));
  if (!line) return 'absent';
  if (line.endsWith('(read-write)')) return 'read-write';
  if (line.endsWith('(read-only)')) return 'read-only';
  throw new Error(`a listed line with no access label: ${line}`);
}

describe('#6936 amalit_list_memories: every label says what a write would do, for every caller', () => {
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
    const listed = text(await mcp(key).callTool('amalit_list_memories', {}));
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
  // organization App's team-space rows and a person-owned App's team space. Counted with the batch alone. A worker's working
  // memory and a narrowed worker credential are counted below (#8100). Not covered anywhere here: an Agent's `system` row, which
  // costs per row.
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

  // #8100 (follow-up of #7952): the two arms the cases above do not reach. A worker's working memory is answered from the caller's
  // working-memory reach (`workingMemoryReach.reach`), and a worker session's credential narrows the holder's answer
  // (`narrowToCredentialReach`); the batch asks each once. Counted with the batch alone for 2 and for 32 rows. Each answer is
  // pinned (a constant-count batch that answers wrong would pass an equality with the one-row gate that shares its rows), and
  // it equals the one-row gate's.
  describe('the write-gate batch is constant for a worker\'s working memory and for a worker credential (#8100)', () => {
    let seq = 0;
    let ownedAppId: string;
    const agentRId = () => agentR.id;
    /** `n` Workers of `appId`, each with a working-memory row of its own, held by `holder` (or by nobody): the memory ids. */
    const workingMemories = async (n: number, o: { appId: string; ownerUserId?: string; holder: User | null; agentId?: string }): Promise<string[]> => {
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        const k = ++seq;
        const memory = await db.memory.create({ data: {
          id: generateId(), class: 'app', name: `wm${k}`, urn: `${acme.id.toLowerCase()}:wm-${generateId().toLowerCase()}`, appId: o.appId,
          ...(o.ownerUserId ? { ownerUserId: o.ownerUserId } : { organizationId: acme.id }),
        } as never });
        await db.worker.create({ data: {
          ...WORKER_SIGNATURE_DEFAULTS, appId: o.appId, agentId: o.agentId ?? agentRId(), name: `W${k}`, slug: `w${k}`, memoryId: memory.id,
          ...(o.holder ? { heldByUserId: o.holder.id, heldAt: new Date() } : {}),
        } });
        ids.push(memory.id);
      }
      return ids;
    };
    /** The batch alone, counted: the statements it runs and the rows it admits. */
    const batch = async (auth: AuthContext, ids: string[]) => {
      let queries = 0;
      const counted = db.$extends({ query: { $allOperations: async ({ args, query }) => { queries++; return query(args); } } }) as unknown as PrismaClient;
      const out = await filterWritableMemoryIds(counted, auth, ids);
      return { out, queries };
    };
    const agrees = async (auth: AuthContext, ids: string[], out: Set<string>, label: string) => {
      for (const id of ids) expect(out.has(id), `${label}: the batch agrees with the one-row gate on ${id}`).toBe(await canWriteToMemory(db, auth, id));
    };

    beforeEach(async () => {
      ownedAppId = (await db.app.create({ data: { id: generateId(), ownerUserId: ana.id, name: 'Ana team', urn: `ana-${generateId().toLowerCase()}.example:team-8100` } as never })).id;
      await db.appAgent.create({ data: { appId: ownedAppId, agentId: agentN.id } });
    });

    // Worker rows of an organization App. `writes` is what the caller does with every one of them: the holder and a manager write
    // them, an organization ADMIN or a participant who holds none does not, a platform ADMIN does.
    const orgCases: Array<[string, () => User, boolean]> = [
      ['the holder of the Workers (org CONTRIBUTOR)', () => contributor, true],
      ['an organization OWNER who holds none (reaches them as their owner)', () => owner, true],
      ['an organization ADMIN who holds none (hadron-internal#130: the role reaches no Worker\'s memory)', () => admin, false],
      ['a platform ADMIN who holds none', () => pat, true],
      ['an App member who holds none', () => appMember, false],
      ['an organization READER who holds none', () => reader, false],
    ];
    for (const [label, who, writes] of orgCases) {
      it(`${label}: the same number of statements for 2 and for 32 working-memory rows, ${writes ? 'all written' : 'none written'}, as the one-row gate answers`, async () => {
        const auth = authOf(who());
        const few = await workingMemories(2, { appId: teamAppId, holder: contributor });
        const many = [...few, ...await workingMemories(30, { appId: teamAppId, holder: contributor })];
        const small = await batch(auth, few);
        const large = await batch(auth, many);
        expect(small.queries).toBeGreaterThan(0);
        expect(large.queries, `${label}: ${small.queries} statements for 2 rows, ${large.queries} for 32`).toBe(small.queries);
        expect(small.out.size).toBe(writes ? few.length : 0);
        expect(large.out.size).toBe(writes ? many.length : 0);
        await agrees(auth, many, large.out, label);
      }, 60_000);
    }

    // A person-owned App's Worker rows carry the App owner's id: the owner arm, then the working-memory reach.
    const ownedCases: Array<[string, () => User, boolean]> = [
      ['the holder of a person-owned App\'s Workers (not its owner, not a member)', () => contributor, true],
      ['the App\'s owner', () => ana, true],
      ['a person who holds none and is no member of the App', () => reader, false],
    ];
    for (const [label, who, writes] of ownedCases) {
      it(`${label}: the same number of statements for 2 and for 32 working-memory rows of a person-owned App, ${writes ? 'all written' : 'none written'}`, async () => {
        const auth = authOf(who());
        const o = { appId: ownedAppId, ownerUserId: ana.id, holder: contributor, agentId: agentN.id };
        const few = await workingMemories(2, o);
        const many = [...few, ...await workingMemories(30, o)];
        const small = await batch(auth, few);
        const large = await batch(auth, many);
        expect(small.queries).toBeGreaterThan(0);
        expect(large.queries, `${label}: ${small.queries} statements for 2 rows, ${large.queries} for 32`).toBe(small.queries);
        expect(small.out.size).toBe(writes ? few.length : 0);
        expect(large.out.size).toBe(writes ? many.length : 0);
        await agrees(auth, many, large.out, label);
      }, 60_000);
    }

    // A worker session's credential. Admin administers Acme and a second organization; the credential is of a Worker of Acme's
    // team App, so it narrows him to Acme and takes away another Worker's working memory (a write never reaches it), while his own
    // token (no credential) writes all of it. The rows he loses are the point: a batch that ignored the narrowing would admit them.
    it('a worker credential that narrows: the same number of statements for 2 and for 32 rows, the narrowed rows refused, as the one-row gate answers', async () => {
      const away = await db.organization.create({ data: { id: generateId(), name: 'Away', urn: `away-${generateId().toLowerCase()}.example` } });
      // An OWNER of both: the owner of an organization's Worker memories (hadron-internal#130), which an ADMIN is not.
      await db.orgMember.create({ data: { organizationId: away.id, userId: admin.id, role: 'OWNER' } });
      await db.orgMember.updateMany({ where: { organizationId: acme.id, userId: admin.id }, data: { role: 'OWNER' } });
      const [ownMemory] = await workingMemories(1, { appId: teamAppId, holder: admin });
      const ownWorker = await db.worker.findFirstOrThrow({ where: { memoryId: ownMemory } });
      const session = await db.session.create({ data: { id: generateId(), appId: teamAppId, workerId: ownWorker.id, agentId: agentR.id, userId: admin.id } });
      const raw = await issueWorkerSessionCredential(db as never, {
        sessionId: session.id, workerId: ownWorker.id, appId: teamAppId, holderUserId: admin.id, holdAt: ownWorker.heldAt, lineage: { kind: 'token' },
      });
      expect(raw.length).toBeGreaterThan(0);
      const credential = await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: session.id } });
      const own: AuthContext = authOf(admin);
      const narrowed = {
        userId: admin.id, appId: teamAppId, organizationId: acme.id, sessionId: session.id, roles: [],
        workerCredential: Object.freeze({ id: credential.id, sessionId: session.id, workerId: ownWorker.id }),
      } as unknown as AuthContext;
      const knowledge = async (n: number, organizationId: string) => (await Promise.all(Array.from({ length: n }, (_, i) => db.memory.create({ data: {
        id: generateId(), class: 'knowledge', name: `c${i}`, urn: `${organizationId.toLowerCase()}:c-${generateId().toLowerCase()}`, organizationId, visibility: 'ORGANIZATION',
      } as never })))).map((m) => m.id);
      const mix = async (n: number) => ({
        acme: await knowledge(n, acme.id), away: await knowledge(n, away.id),
        others: await workingMemories(n, { appId: teamAppId, holder: contributor }), own: n === 2 ? [ownMemory!] : [],
      });
      const few = await mix(2);
      const more = await mix(8);
      const fewIds = [...few.acme, ...few.away, ...few.others, ...few.own];
      const manyIds = [...fewIds, ...more.acme, ...more.away, ...more.others];
      const small = await batch(narrowed, fewIds);
      const large = await batch(narrowed, manyIds);
      expect(small.queries).toBeGreaterThan(0);
      expect(large.queries, `${small.queries} statements for ${fewIds.length} rows, ${large.queries} for ${manyIds.length}`).toBe(small.queries);
      // What the credential keeps: Acme's knowledge and its own working memory. What it takes away: the other organization, and
      // the other Workers' working memory.
      expect([...large.out].sort()).toEqual([...few.acme, ...more.acme, ...few.own].sort());
      // The control that the narrowing is what removed them: his own token writes every one of those rows.
      const unnarrowed = await batch(own, manyIds);
      expect(unnarrowed.out.size).toBe(manyIds.length);
      await agrees(narrowed, manyIds, large.out, 'the narrowed credential');
      await agrees(own, manyIds, unnarrowed.out, 'his own token');
    }, 120_000);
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
