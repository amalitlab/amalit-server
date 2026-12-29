/**
 * amalit-server#9361 (option 1): the split apply's `LOCK TABLE … NOWAIT` (the first statement that fences the tables) answers the typed
 * refusal SPLIT_TABLES_BUSY when a writer holds one of them, instead of the raw Postgres 55P03. The code is read from the driver error
 * (`code` / `meta.code`), never from message text; only that statement is mapped; the refusal leaves the transaction rolled back.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { waitUntilTablesUnlocked } from '../../../shared/test/tableLocks.js';
import { generateId } from '../../../shared/lib/id.js';
import { previewMemberSplitGroup, applyMemberSplitGroup, SPLIT_LOCKED_TABLES } from './appMemberSplitExecutor.js';

vi.mock('../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let owner: string, source: string, a: string, b: string, root: string, child: string;
let proofs: any[];
beforeEach(async () => {
  await cleanDb(db);
  await waitUntilTablesUnlocked(db, SPLIT_LOCKED_TABLES);
  const user = await db.user.create({ data: { githubId: Math.floor(Math.random() * 10000000), githubUsername: generateId(), handle: `u-${generateId()}` } });
  owner = user.id;
  const org = await db.organization.create({ data: { name: 'Split', urn: `s-${generateId()}.example` } });
  const agent = await db.agent.create({ data: { name: 'Agent', urn: `${org.urn}:agent`, organizationId: org.id, createdBy: owner } });
  const app = async (name: string) => (await db.app.create({ data: { name, urn: `${org.urn}:${name}`, organizationId: org.id } })).id;
  a = await app('a'); b = await app('b');
  for (const appId of [a, b]) {
    await db.appAgent.create({ data: { appId, agentId: agent.id } });
    await db.appMember.create({ data: { appId, userId: owner, role: 'member' } });
  }
  const memory = await db.memory.create({ data: { name: 'legacy', urn: `${org.urn}:legacy`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, userMemoryOfAgentId: agent.id } });
  source = memory.id;
  root = (await db.node.create({ data: { memoryId: source, loc: 'chat:anywhere', name: 'chat', nodeType: 'record', data: { scope: 'private' }, createdBy: owner } })).id;
  child = (await db.node.create({ data: { memoryId: source, loc: 'chat:anywhere:msg', name: 'message', content: 'private B message', createdBy: owner } })).id;
  proofs = [{ sourceMemoryId: source, provenance: { creatingApp: { appId: a, evidenceRef: 'reviewed-source' }, chats: [{ rootNodeId: root, appId: b, evidenceRef: 'reviewed-chat' }] } }];
});

/** A second connection holds `table` in ROW EXCLUSIVE (what a writer holds); it conflicts with the apply's EXCLUSIVE lock. */
function holdTable(table: string) {
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  let ready!: () => void;
  let failed!: (e: unknown) => void;
  const isReady = new Promise<void>((r, j) => { ready = r; failed = j; });
  // The transaction ends in a `finally` whichever way the holder goes: a failed LOCK rejects `isReady` (no hang) and ends the transaction.
  const done = db.$transaction(async (tx) => {
    try { await tx.$executeRawUnsafe(`LOCK TABLE ${table} IN ROW EXCLUSIVE MODE`); ready(); await released; }
    catch (e) { failed(e); throw e; }
    finally { release(); }
  }, { timeout: 30_000, maxWait: 10_000 });
  done.catch(() => undefined);
  return { isReady, release, done };
}

const refusal = async (input: Parameters<typeof applyMemberSplitGroup>[1], target: Parameters<typeof applyMemberSplitGroup>[0] = db) => {
  try { await applyMemberSplitGroup(target, input); } catch (e) { return e as any; }
  return null;
};

/** A client whose transactions hand `hook` every `$executeRawUnsafe` and `$queryRaw`, so a test can raise a driver error from one statement. */
function client(hook: (kind: 'pre' | 'lock' | 'later' | 'run', run: () => Promise<unknown>) => Promise<unknown>) {
  let locked = false;
  return {
    $transaction: (cb: (tx: any) => Promise<unknown>, opts?: unknown) =>
      (db as any).$transaction((tx: any) => cb(new Proxy(tx, {
        get(t, p) {
          const v = t[p];
          if (p === '$executeRawUnsafe') {
            return (sql: string, ...args: unknown[]) => {
              if (/^LOCK TABLE /.test(sql)) { return hook('lock', async () => { const r = await t.$executeRawUnsafe(sql, ...args); locked = true; return r; }); }
              return t.$executeRawUnsafe(sql, ...args);
            };
          }
          // The user advisory-lock statement (a tagged `$executeRaw`) is the one statement that runs before the table lock.
          if (p === '$executeRaw') return (...args: unknown[]) => (locked ? t.$executeRaw(...args) : hook('pre', () => t.$executeRaw(...args)));
          if (p === '$queryRaw') return (...args: unknown[]) => (locked ? hook('later', () => t.$queryRaw(...args)) : t.$queryRaw(...args));
          if (p === 'appMemberSplitRun' && locked) return { findUnique: (...args: unknown[]) => hook('run', () => v.findUnique(...args)) };
          return typeof v === 'function' ? v.bind(t) : v;
        },
      })), opts),
  } as any;
}
const driverError = (code: string, via: 'code' | 'meta') =>
  Object.assign(new Error(`Invalid \`prisma.$executeRawUnsafe()\` invocation: ${code}`), via === 'code' ? { code } : { code: 'P2010', meta: { code } });

describe('#9361 the split apply answers SPLIT_TABLES_BUSY when a writer holds a listed table', () => {
  it.each(['org_members', 'apps', 'nodes'])('refuses with SPLIT_TABLES_BUSY, not 55P03, while a second connection holds %s', async (table) => {
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    const held = holdTable(table);
    await held.isReady;
    let err: any;
    try { err = await refusal({ ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash }); } finally { held.release(); await held.done; }
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('SPLIT_TABLES_BUSY');
  }, 30_000);

  it('writes nothing when it refuses, and the same apply succeeds once the table is free', async () => {
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    const held = holdTable('org_members');
    await held.isReady;
    try { expect((await refusal({ ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash }))?.message).toBe('SPLIT_TABLES_BUSY'); } finally { held.release(); await held.done; }
    expect(await db.appMemberSplitRun.count()).toBe(0);
    expect(await db.memory.count({ where: { appMemberHolding: true } })).toBe(0);
    expect((await db.node.findUniqueOrThrow({ where: { id: child } })).memoryId).toBe(source);
    await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
    expect(await db.appMemberSplitRun.count()).toBe(1);
  }, 30_000);

  it.each(['code', 'meta'] as const)('maps a 55P03 raised by the LOCK statement (driver %s field)', async (via) => {
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    const c = client((kind) => (kind === 'lock' ? Promise.reject(driverError('55P03', via)) : Promise.resolve()));
    expect((await refusal({ ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash }, c))?.message).toBe('SPLIT_TABLES_BUSY');
  });

  it('reads the code from the driver error, never from message text', async () => {
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    const textOnly = new Error('55P03: could not obtain lock on relation "org_members"');
    const c = client((kind) => (kind === 'lock' ? Promise.reject(textOnly) : Promise.resolve()));
    expect(await refusal({ ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash }, c)).toBe(textOnly);
  });

  it('passes every other error of the LOCK statement through unchanged', async () => {
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    const other = driverError('40P01', 'code');
    const c = client((kind) => (kind === 'lock' ? Promise.reject(other) : Promise.resolve()));
    expect(await refusal({ ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash }, c)).toBe(other);
  });

  it('does not map a 55P03 raised before the LOCK statement (the user advisory lock), so widening the catch to cover it fails here', async () => {
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    const pre = driverError('55P03', 'meta');
    const c = client((kind, run) => (kind === 'pre' ? Promise.reject(pre) : run()));
    expect(await refusal({ ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash }, c)).toBe(pre);
  });

  it.each([['any later statement', 'later', 'meta'], ['the completed-run read right after the lock', 'run', 'code']] as const)(
    'does not map a 55P03 raised by %s', async (_name, target, via) => {
      const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
      const later = driverError('55P03', via);
      const c = client((kind, run) => (kind === target ? Promise.reject(later) : run()));
      expect(await refusal({ ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash }, c)).toBe(later);
    });

  it('leaves the other refusals as they were while the tables are free', async () => {
    expect((await refusal({ ownerUserId: owner, proofs, expectedProofHash: '0'.repeat(64) }))?.message).toBe('STALE_SPLIT_PROOF');
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect((await refusal({ ownerUserId: owner, proofs, expectedProofHash: 'not-a-hash' }))?.message).toBe('STALE_SPLIT_PROOF');
    const r = await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
    expect(await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash })).toEqual(r);
  });
});
