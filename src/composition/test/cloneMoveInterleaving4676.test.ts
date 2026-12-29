/**
 * #4676 (follow-ups of #4649 S2, #1213): pins for the clone path.
 *
 * Billie's DESIGN addendum: a two-way clone and move over the SAME memory pair. A clone takes its source memory and its destination
 * memory in one handshake (the sorted memory-structure keys, `lockMemoryStructures`) BEFORE any node or loc lock, so its source-node
 * lock then destination-loc lock hold-and-wait can only start once both memory keys are held. A move in the opposite direction needs
 * the same two keys, sorted the same way: it queues on the FIRST key, holding nothing, so no cycle can form. This pins that by
 * observation: A (clone M1 -> M2) is paused right after it is granted the lower memory key; B (move M2 -> M1) must queue on that same
 * key, holding neither the other memory key nor any loc key, and both must then finish without a deadlock.
 *
 * F5: the clone's error precedence, and that the source reconciliation it runs under the row lock rolls back with a refused clone.
 * Not pinned (documented in docs/engineering/governance-memory-key-1213.md): a clone's post-commit effects run in order after the commit,
 * so an effect that throws synchronously rejects the call although the clone is written; no effect throws today.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { holdsAdvisoryKey, isWaitingBehind, waitingOnAdvisoryKey } from '../../shared/test/lockWait.js';

const roles = new AsyncLocalStorage<'A' | 'B'>();
let backendA = -1;
let backendB = -1;
let admin: { id: string };
let m1: { id: string; urn: string };
let m2: { id: string; urn: string };
const ctx = () => ({ db, userId: admin.id, roles: ['ADMIN'] }) as Context;
const urn = (memory: { urn: string }, loc: string) => `urn:node:${memory.urn}:${loc}`;
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const hash = async (s: string) => (await db.$queryRaw<Array<{ h: number }>>`SELECT hashtext(${s}) AS h`)[0]!.h;
const deadlocks = async () => Number((await db.$queryRaw<Array<{ d: bigint }>>`SELECT deadlocks AS d FROM pg_stat_database WHERE datname = current_database()`)[0]!.d);
const mkNode = (memoryId: string, loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType: 'info', tags: [], content: loc, ...extra } });
const codeOf = async (p: Promise<unknown>) => { try { await p; return 'OK'; } catch (e) { return String((e as { extensions?: { code?: string } }).extensions?.code ?? (e as Error).message); } };

function latch() { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Pause the first transaction of role A right after it is GRANTED the one-argument advisory key `pause.key`. */
let pause: { key: number; granted: ReturnType<typeof latch>; release: ReturnType<typeof latch> } | null = null;
function installHook() {
  const orig = db.$transaction.bind(db);
  vi.spyOn(db, '$transaction').mockImplementation(((work: unknown, opts?: unknown) => {
    if (typeof work !== 'function') return orig(work as never, opts as never);
    return orig(async (tx: any) => {
      const [{ pid }] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
      if (roles.getStore() === 'A') backendA = pid;
      if (roles.getStore() === 'B') backendB = pid;
      const proxied = new Proxy(tx, {
        get(target, prop) {
          const v = Reflect.get(target, prop);
          if (prop !== '$executeRaw') return typeof v === 'function' ? v.bind(target) : v;
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            const result = await target.$executeRaw(strings, ...values);
            const p = pause;
            if (p && roles.getStore() === 'A' && /pg_advisory_xact_lock/.test(strings.join('')) && values.length === 1 && values[0] === p.key) {
              pause = null; p.granted.resolve(); await p.release.promise;
            }
            return result;
          };
        },
      });
      return (work as (t: unknown) => Promise<unknown>)(proxied);
    }, opts as never);
  }) as never);
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'o4676', urn: 'o4676' } });
  admin = await db.user.create({ data: { githubId: 46761, githubUsername: 'o4676-admin', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  m1 = await M.createMemory({}, { orgRef: org.id, name: 'm1' }, ctx());
  m2 = await M.createMemory({}, { orgRef: org.id, name: 'm2' }, ctx());
  backendA = backendB = -1;
  installHook();
});

describe('#4676 Billie: a two-way clone and move over one memory pair (hold-and-wait, no cycle)', () => {
  it('the move queues on the clone\'s first memory key holding nothing, and both finish without a deadlock', async () => {
    const s1 = await mkNode(m1.id, 'src1');
    const s2 = await mkNode(m2.id, 'src2');
    const k1 = await hash('channel-host:' + m1.id);
    const k2 = await hash('channel-host:' + m2.id);
    const [first, second] = k1 < k2 ? [k1, k2] : [k2, k1];
    const granted = latch(); const release = latch();
    pause = { key: first, granted, release };
    const before = await deadlocks();
    const a = Promise.allSettled([roles.run('A', () => M.cloneNode(null, { sourceRef: s1.id, targetUrn: urn(m2, 'clone-of-src1') }, ctx()))]);
    let b: typeof a | undefined;
    let observed: unknown;
    try {
      await Promise.race([granted.promise, sleep(8000).then(() => { throw new Error('the clone was never granted the first memory key'); })]);
      b = Promise.allSettled([roles.run('B', () => M.moveNode(null, { sourceRef: s2.id, targetUrn: urn(m1, 'moved-src2') }, ctx()))]);
      await vi.waitFor(async () => {
        expect(await waitingOnAdvisoryKey(db, backendB, first), 'B queues on the first sorted memory key').toBe(true);
        expect(await isWaitingBehind(db, backendA, backendB)).toBe(true);
      }, { timeout: 8000, interval: 10 });
      expect(await holdsAdvisoryKey(db, backendA, first), 'A holds that key').toBe(true);
      expect(await holdsAdvisoryKey(db, backendB, second), 'B holds no second memory key while it waits on the first').toBe(false);
      const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = ${backendB} AND objsubid = 2`;
      expect(Number(n), 'B holds no loc (path) key while it waits').toBe(0);
    } catch (e) { observed = e; } finally { pause = null; release.resolve(); }
    const [ra] = await a; const rb = b ? (await b)[0] : undefined;
    if (observed) throw observed;
    expect(ra.status).toBe('fulfilled');
    expect(rb?.status).toBe('fulfilled');
    expect((await deadlocks()) - before, 'no deadlock').toBe(0);
    expect(await db.node.findFirst({ where: { memoryId: m2.id, loc: 'clone-of-src1', deletedAt: null } })).not.toBeNull();
    expect(await db.node.findFirst({ where: { id: s2.id, memoryId: m1.id, loc: 'moved-src2' } })).not.toBeNull();
    expect(await db.node.findFirst({ where: { id: s1.id, memoryId: m1.id, loc: 'src1', deletedAt: null } })).not.toBeNull(); // a clone leaves its source
  }, 60_000);
});

describe('#4676 F5: clone error precedence and the source reconciliation', () => {
  it('a missing source answers NODE_NOT_FOUND before the destination is looked at', async () => {
    expect(await codeOf(M.cloneNode(null, { sourceRef: generateId(), targetUrn: 'not a urn' }, ctx()))).toBe('NODE_NOT_FOUND');
  });

  it('a placeholder source is refused as such, not as an occupied destination, and the destination keeps its content', async () => {
    const placeholder = await mkNode(m1.id, 'cite:1', { isPlaceholder: true, content: null });
    await mkNode(m2.id, 'taken', { content: 'keep me' });
    expect(await codeOf(M.cloneNode(null, { sourceRef: placeholder.id, targetUrn: urn(m2, 'taken') }, ctx()))).toBe('SPEC_PLACEHOLDER_NOT_COPYABLE');
    expect((await db.node.findFirstOrThrow({ where: { memoryId: m2.id, loc: 'taken' } })).content).toBe('keep me');
  });

  it('a live source onto an occupied destination is refused by the writer and writes nothing', async () => {
    const src = await mkNode(m1.id, 'live');
    await mkNode(m2.id, 'occupied', { content: 'keep me' });
    const code = await codeOf(M.cloneNode(null, { sourceRef: src.id, targetUrn: urn(m2, 'occupied') }, ctx()));
    expect(code).not.toBe('OK');
    expect(code).not.toBe('NODE_NOT_FOUND');
    expect((await db.node.findFirstOrThrow({ where: { memoryId: m2.id, loc: 'occupied' } })).content).toBe('keep me');
    expect(await db.node.count({ where: { memoryId: m2.id, loc: 'occupied' } })).toBe(1);
  });

  it('the source reconciliation (a revision for a raw content change) is written with the clone and rolled back with a refused one', async () => {
    const src = await mkNode(m1.id, 'raw');
    await mkNode(m2.id, 'busy', { content: 'keep me' });
    await db.node.update({ where: { id: src.id }, data: { content: 'changed by a raw writer' } }); // no revision follows it
    const revisions = () => db.nodeRevision.count({ where: { nodeId: src.id } });
    const base = await revisions();
    expect(await codeOf(M.cloneNode(null, { sourceRef: src.id, targetUrn: urn(m2, 'busy') }, ctx()))).not.toBe('OK');
    expect(await revisions(), 'a refused clone leaves no reconciliation behind').toBe(base);
    expect(await codeOf(M.cloneNode(null, { sourceRef: src.id, targetUrn: urn(m2, 'free') }, ctx()))).toBe('OK');
    expect(await revisions(), 'control: a clone that commits reconciles the source').toBe(base + 1);
    expect((await db.node.findFirstOrThrow({ where: { memoryId: m2.id, loc: 'free' } })).content).toBe('changed by a raw writer');
  });
});
