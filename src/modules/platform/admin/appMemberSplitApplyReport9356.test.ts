/**
 * amalit-server#9356: every test that calls the split apply goes through `withSplitRefusalReport`, so a SPLIT_TABLES_BUSY in CI names
 * the backends that hold the locked tables (the apply itself stays NOWAIT and carries no detail). It reports; it never retries.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { waitUntilTablesUnlocked } from '../../../shared/test/tableLocks.js';
import { HOLDER_ROW_CAP } from '../../../shared/test/lockWait.js';
import { withSplitRefusalReport } from '../../../shared/test/splitApplyReport.js';
import { generateId } from '../../../shared/lib/id.js';
import { previewMemberSplitGroup, applyMemberSplitGroup, SPLIT_LOCKED_TABLES } from './appMemberSplitExecutor.js';

vi.mock('../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let owner: string, proofs: any[];
// A per-process counter in a per-worker database: unique without a random draw (#9465).
let githubIdCounter = 9_356_000;
beforeEach(async () => {
  await cleanDb(db);
  await waitUntilTablesUnlocked(db, SPLIT_LOCKED_TABLES);
  owner = (await db.user.create({ data: { githubId: githubIdCounter++, githubUsername: generateId(), handle: `u-${generateId()}` } })).id;
  const org = await db.organization.create({ data: { name: 'Split', urn: `s-${generateId()}.example` } });
  const agent = await db.agent.create({ data: { name: 'Agent', urn: `${org.urn}:agent`, organizationId: org.id, createdBy: owner } });
  const app = async (name: string) => (await db.app.create({ data: { name, urn: `${org.urn}:${name}`, organizationId: org.id } })).id;
  const a = await app('a'), b = await app('b');
  for (const appId of [a, b]) {
    await db.appAgent.create({ data: { appId, agentId: agent.id } });
    await db.appMember.create({ data: { appId, userId: owner, role: 'member' } });
  }
  const source = (await db.memory.create({ data: { name: 'legacy', urn: `${org.urn}:legacy`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, userMemoryOfAgentId: agent.id } })).id;
  const root = (await db.node.create({ data: { memoryId: source, loc: 'chat:anywhere', name: 'chat', nodeType: 'record', data: { scope: 'private' }, createdBy: owner } })).id;
  await db.node.create({ data: { memoryId: source, loc: 'chat:anywhere:msg', name: 'message', content: 'B message', createdBy: owner } });
  proofs = [{ sourceMemoryId: source, provenance: { creatingApp: { appId: a, evidenceRef: 'reviewed-source' }, chats: [{ rootNodeId: root, appId: b, evidenceRef: 'reviewed-chat' }] } }];
});

const holdersOf = (message: string): any[] => {
  const body = message.split('at the refusal (#9356):\n')[1];
  return JSON.parse(body.replace(/\n\(truncated\)$/, ''));
};
const busy = () => { throw new Error('SPLIT_TABLES_BUSY'); };
const row = (relation: string | null, locktype = 'relation') => ({ pid: 1, state: 'active', wait_event_type: null, wait_event: null, locktype, relation, mode: 'RowExclusiveLock', granted: true, query: 'q' });
const readerOf = (rowsPerCall: unknown[][]) => { let n = 0; return { $queryRaw: async () => rowsPerCall[Math.min(n++, rowsPerCall.length - 1)] } as any; };

describe('#9356 withSplitRefusalReport', () => {
  it('names the backend that holds a locked table when the apply is refused, and keeps the typed refusal as the cause', async () => {
    expect(SPLIT_LOCKED_TABLES).toContain('org_members');
    const apply = withSplitRefusalReport(applyMemberSplitGroup, SPLIT_LOCKED_TABLES);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    let release!: () => void; const released = new Promise<void>((r) => { release = r; });
    let ready!: () => void; const isReady = new Promise<void>((r) => { ready = r; });
    const held = db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('LOCK TABLE org_members IN ROW EXCLUSIVE MODE');
      ready(); await released;
    }, { timeout: 30_000, maxWait: 10_000 });
    await Promise.race([isReady, held]); // #9465: a `held` that rejects before ready() must fail the test, not hang it
    let outcome: Promise<unknown>;
    try {
      outcome = apply(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
      await expect(outcome).rejects.toThrow('SPLIT_TABLES_BUSY');
    } finally { release(); await held.catch(() => undefined); }
    const err: any = await outcome!.then(() => null, (e) => e);
    expect(err.cause.message).toBe('SPLIT_TABLES_BUSY');
    const holders = holdersOf(err.message);
    expect(holders.some((h) => h.relation === 'org_members' && h.granted === true && h.mode === 'RowExclusiveLock')).toBe(true);
  });

  it('keeps the tuple, transaction and advisory rows from the first table only, and each later table only for its own relation', async () => {
    // describeLockHolders returns the shared tuple row and every locked relation on each call; call 2 also repeats table a's row, which must be dropped.
    const reader = readerOf([[row('a'), row(null, 'tuple'), row('b')], [row('a', 'relation'), row(null, 'tuple'), row('b')]]);
    const err: any = await withSplitRefusalReport(busy as any, ['a', 'b'])(reader).then(() => null, (e: any) => e);
    expect(holdersOf(err.message)).toEqual([row('a'), row(null, 'tuple'), row('b'), row('b')]);
  });

  it('marks a truncated holder list', async () => {
    const reader = readerOf([Array.from({ length: HOLDER_ROW_CAP + 1 }, () => row('a'))]);
    const err: any = await withSplitRefusalReport(busy as any, ['a'])(reader).then(() => null, (e: any) => e);
    expect(err.message).toMatch(/\n\(truncated\)$/);
    expect(holdersOf(err.message)).toHaveLength(HOLDER_ROW_CAP);
  });

  it('says so when the capture fails and still throws the typed refusal as the cause', async () => {
    const reader = { $queryRaw: async () => { throw new Error('connection gone'); } } as any;
    const err: any = await withSplitRefusalReport(busy as any, ['a'])(reader).then(() => null, (e: any) => e);
    expect(err.message).toContain('(capture failed: connection gone)');
    expect(err.cause.message).toBe('SPLIT_TABLES_BUSY');
  });

  it('copies the refusal\'s own typed fields onto the rethrown error', async () => {
    const typed = Object.assign(new Error('SPLIT_TABLES_BUSY'), { code: 'X1', extra: 7 });
    const err: any = await withSplitRefusalReport((async () => { throw typed; }) as any, ['a'])(readerOf([[]])).then(() => null, (e: any) => e);
    expect(err).toMatchObject({ code: 'X1', extra: 7 });
  });

  it('keeps the wrapped message and cause when the refusal carries own fields of those names (#9465)', async () => {
    const typed = Object.assign(new Error('SPLIT_TABLES_BUSY'), { code: 'X1' });
    Object.defineProperty(typed, 'message', { value: 'SPLIT_TABLES_BUSY', enumerable: true });
    Object.defineProperty(typed, 'cause', { value: 'own-cause', enumerable: true });
    Object.defineProperty(typed, 'stack', { value: 'own-stack', enumerable: true });
    const err: any = await withSplitRefusalReport((async () => { throw typed; }) as any, ['a'])(readerOf([[]])).then(() => null, (e: any) => e);
    expect(err.code).toBe('X1');
    expect(err.cause).toBe(typed);
    expect(err.stack).not.toBe('own-stack');
    expect(err.message).toContain('lock holders on a');
  });

  it('passes a success through, rethrows a non-Prisma error (even one with a code) untouched, and adds the Prisma code to a Prisma error', async () => {
    const reader = readerOf([[]]);
    expect(await withSplitRefusalReport((async () => 'done') as any, ['a'])(reader)).toBe('done');
    const plain = new Error('STALE_SPLIT_PROOF');
    await expect(withSplitRefusalReport((async () => { throw plain; }) as any, ['a'])(reader)).rejects.toBe(plain);
    const node = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    await expect(withSplitRefusalReport((async () => { throw node; }) as any, ['a'])(reader)).rejects.toBe(node);
    const prismaLike = Object.assign(new Error('timeout'), { code: 'P2028', meta: { x: 1 } });
    const err: any = await withSplitRefusalReport((async () => { throw prismaLike; }) as any, ['a'])(reader).then(() => null, (e: any) => e);
    expect(err.code).toBe('P2028');
    expect(err.message).toContain('prisma code=P2028');
  });
});
