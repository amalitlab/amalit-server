/** #1162: empty ended stints are repairable; persisted attribution is not. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { waitForLockWaitersBlockedBy, backendPid } from '../../../../../shared/test/lockWait.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { generateDataKey } from '../../../../../shared/lib/crypto.js';
import { encryptNodeFieldsWithKey } from '../../../../core/lib/nodeCrypto.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { deleteUserAccount } from '../../../../auth/controller/operations/deleteUser.js';
import { miscastHasReferences } from '../../../lib/workerMiscastRepair.js';
import { addInstallWorker } from '../../../test/installWorker.js';

const M = resolvers.Mutation as any;
let ctx: Context;
let appId: string;
let agentId: string;
let otherMemoryId: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Repair', urn: 'repair1162.com' } });
  const user = await db.user.create({ data: { id: generateId(), githubId: 116200, githubUsername: 'repair1162' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  ctx = { workerCredential: null, db, userId: user.id, roles: ['READER'] };
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Repair role', personaRole: 'test-worker' }, ctx);
  agentId = agent.id;
  otherMemoryId = agent.systemMemoryId;
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Repair team', urn: `${org.urn}:team` } });
  appId = app.id;
  await db.appAgent.create({ data: { appId, agentId } });
  // #8876: the install's own Worker, so deleting the cast one is not deleting the Agent's last (WORKER_LAST_OF_INSTALL).
  await addInstallWorker(db, appId, agentId);
  // #8882: this file pins a Worker with its own working memory, so the App has no main Agent (a main Agent's Workers work
  // in the App's shared memory; src/modules/team/test/mainAgentSharedMemory8882.test.ts).
  await db.app.update({ where: { id: appId }, data: { mainAgentId: null } });
  await serveEveryAgent(db); // #2712: binds need a served prompt
});

afterEach(() => sessionKeyCache.clear());

const cast = () => M.castWorker({}, { appRef: appId, agentRef: agentId, name: 'Miscast' }, ctx);
// Proposed input under scope review. This fixture explicitly attests synthetic
// identity has never appeared outside this isolated test DB. No crawler claim.
const remove = (workerRef: string) => M.deleteWorker({}, { workerRef, confirmNoExternalAttribution: true }, ctx);
const preview = (workerRef: string) => (resolvers.Query as any).deleteWorkerPreview({}, { workerRef }, ctx);

describe('#6744 encrypted history and never-started proof', () => {
  const encrypted = async (value: unknown, revision = false) => {
    const key = generateDataKey();
    const data = encryptNodeFieldsWithKey({ data: value as Record<string, unknown> }, key).data;
    const node = await db.node.create({ data: { memoryId: otherMemoryId, loc: `cipher-${generateId()}`, name: 'Cipher', ...(revision ? {} : { data: data as never }) } });
    if (revision) await db.nodeRevision.create({ data: { nodeId: node.id, memoryId: otherMemoryId, loc: node.loc, name: node.name, tags: [], changes: [], data: data as never } });
    return key;
  };
  const allowed = async (id: string) => {
    expect(await preview(id)).toEqual({ workerId: id, attestationRequired: true });
    expect(await remove(id)).toBe(true);
  };
  const refused = async (id: string) => {
    for (const action of [preview, remove]) await expect(action(id)).rejects.toMatchObject({ extensions: { code: 'WORKER_IN_USE' } });
  };
  it.each([false, true])('admits a never-started worker with an unreadable encrypted %s revision', async (revision) => {
    const worker = await cast();
    await encrypted({ authorWorkerId: 'someone-else' }, revision);
    await allowed(worker.id);
  });
  it('refuses unreadable ciphertext after an ended empty session', async () => {
    const worker = await cast();
    await db.session.create({ data: { id: generateId(), appId, agentId, workerId: worker.id, endedAt: new Date() } });
    await encrypted({ authorWorkerId: 'someone-else' });
    await refused(worker.id);
  });
  it('refuses after a real account erasure removes the worker session', async () => {
    const worker = await cast();
    const person = await db.user.create({ data: { handle: `erased-${generateId()}` } });
    const session = await db.session.create({ data: { id: generateId(), appId, agentId, userId: person.id, workerId: worker.id, endedAt: new Date() } });
    await deleteUserAccount(db, { targetUserId: person.id, actorUserId: person.id });
    expect(await db.session.findUnique({ where: { id: session.id } })).toBeNull();
    const erased = await db.user.findUniqueOrThrow({ where: { id: person.id } });
    const current = await db.worker.findUniqueOrThrow({ where: { id: worker.id } });
    expect(erased.deletedAt!.getTime()).toBeGreaterThanOrEqual(current.createdAt.getTime() - 300_000);
    await encrypted({ authorWorkerId: 'someone-else' });
    // A non-UTC connection must not shift the stored cast time when comparing it with the tombstone.
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL TIME ZONE 'Pacific/Auckland'`;
      expect(await miscastHasReferences(tx, current)).toBe(true);
    }, { timeout: 30_000 });
    await refused(worker.id);
  }, 15_000);
  it('keeps a readable encrypted reference to the worker', async () => {
    const worker = await cast();
    const key = await encrypted({ authorWorkerId: worker.id });
    sessionKeyCache.set('6744-readable', otherMemoryId, key, { memoryClass: 'private' });
    await refused(worker.id);
  });
  it('treats a wrong resident key as unreadable for a provably never-started worker', async () => {
    const worker = await cast();
    await encrypted({ authorWorkerId: 'someone-else' });
    sessionKeyCache.set('6744-wrong-key', otherMemoryId, generateDataKey(), { memoryClass: 'private' });
    await allowed(worker.id);
  });
  it('refuses a started worker with ciphertext that a resident wrong key cannot decrypt', async () => {
    const worker = await cast();
    await db.session.create({ data: { id: generateId(), appId, agentId, workerId: worker.id, endedAt: new Date() } });
    await encrypted({ authorWorkerId: 'someone-else' });
    sessionKeyCache.set('6744-started-wrong-key', otherMemoryId, generateDataKey(), { memoryClass: 'private' });
    await refused(worker.id);
  });
  it.each([
    { ageMs: 299_000, admits: false },
    { ageMs: 301_000, admits: true },
  ])('judges a tombstone $ageMs ms before the cast on both doors', async ({ ageMs, admits }) => {
    const worker = await cast();
    const person = await db.user.create({ data: { handle: `boundary-${generateId()}` } });
    // Both timestamps come from the DB, independent of the client/session timezone and test runtime.
    await db.$executeRaw`UPDATE users u SET deleted_at = w.created_at - (${ageMs}::integer * INTERVAL '1 millisecond')
      FROM workers w WHERE u.id = ${person.id} AND w.id = ${worker.id}`;
    await encrypted({ authorWorkerId: 'someone-else' });
    if (admits) await allowed(worker.id); else await refused(worker.id);
  });
  it('admits when the only erased account predates the cast and the clock margin', async () => {
    await db.user.create({ data: { handle: `old-${generateId()}`, deletedAt: new Date(Date.now() - 600_000) } });
    const worker = await cast();
    await encrypted({ authorWorkerId: 'someone-else' });
    await allowed(worker.id);
  });
  it('refuses after an unrelated account is erased after the cast', async () => {
    const worker = await cast();
    const person = await db.user.create({ data: { handle: `unrelated-${generateId()}` } });
    await deleteUserAccount(db, { targetUserId: person.id, actorUserId: person.id });
    await encrypted({ authorWorkerId: 'someone-else' });
    await refused(worker.id);
  });
  it('preview observes an erasure committed after its session read', async () => {
    const worker = await cast();
    const person = await db.user.create({ data: { handle: `between-${generateId()}` } });
    await encrypted({ authorWorkerId: 'someone-else' });
    let erased = false;
    const client = new Proxy(db, { get(object, key) {
      if (key === '$transaction') return (callback: any, options: any) => object.$transaction(tx => callback(new Proxy(tx, { get(transaction, modelKey) {
        if (modelKey === 'session') return new Proxy(transaction.session, { get(model, method) {
          if (method === 'findMany') return async (args: any) => {
            const rows = await model.findMany(args);
            if (!erased && args.where?.workerId === worker.id) {
              erased = true;
              await deleteUserAccount(db, { targetUserId: person.id, actorUserId: person.id });
            }
            return rows;
          };
          const value = (model as any)[method]; return typeof value === 'function' ? value.bind(model) : value;
        } });
        const value = (transaction as any)[modelKey]; return typeof value === 'function' ? value.bind(transaction) : value;
      } })), options);
      const value = (object as any)[key]; return typeof value === 'function' ? value.bind(object) : value;
    } });
    await expect((resolvers.Query as any).deleteWorkerPreview({}, { workerRef: worker.id }, { ...ctx, db: client })).rejects.toMatchObject({ extensions: { code: 'WORKER_IN_USE' } });
    expect(erased).toBe(true);
  }, 15_000);
  it('still refuses an edited generated ticker on both doors', async () => {
    await M.createAgentTickerTemplate({}, { agentRef: agentId, input: { name: 'Base tick', cadenceSeconds: 600 } }, ctx);
    const worker = await cast();
    const ticker = await db.ticker.findFirstOrThrow({ where: { generatedForWorkerId: worker.id } });
    await M.updateTicker({}, { ref: ticker.id, input: { cadenceSeconds: 900 } }, ctx);
    await encrypted({ authorWorkerId: 'someone-else' });
    await refused(worker.id);
  });
  it('still refuses another worker subscription on both doors', async () => {
    await M.createAgentTickerTemplate({}, { agentRef: agentId, input: { name: 'Base tick', cadenceSeconds: 600 } }, ctx);
    const worker = await cast();
    const other = await M.castWorker({}, { appRef: appId, agentRef: agentId, name: 'Other' }, ctx);
    const ticker = await db.ticker.findFirstOrThrow({ where: { generatedForWorkerId: worker.id } });
    await db.tickerSubscription.create({ data: { tickerId: ticker.id, workerId: other.id } });
    await encrypted({ authorWorkerId: 'someone-else' });
    await refused(worker.id);
  });
});

describe('#1162 never-referenced repair', () => {
  it('normally ends an empty bound stint, then removes it without dangling sessions', async () => {
    const worker = await cast();
    const session = await M.startSession({}, { input: { id: generateId(), appRef: appId, workerRef: worker.id, tool: 'test' } }, ctx);
    await M.endSession({}, { id: session.id }, ctx);
    await M.releaseWorker({}, { workerRef: worker.id }, ctx);
    expect(await remove(worker.id)).toBe(true);
    expect(await db.worker.findUnique({ where: { id: worker.id } })).toBeNull();
    expect(await db.session.findUnique({ where: { id: session.id } })).toBeNull();
    expect(await db.memory.findUnique({ where: { id: worker.memoryId } })).toBeNull();
  });

  // #3082: 'MCP exposes the same empty-stint repair gate' removed (amalit_delete_worker is disabled on MCP); the gate is the
  // deleteWorker resolver, pinned by the first test above.

  it('keeps an open binding in use', async () => {
    const worker = await cast();
    await M.startSession({}, { input: { id: generateId(), appRef: appId, workerRef: worker.id, tool: 'test' } }, ctx);
    await expect(remove(worker.id)).rejects.toMatchObject({ extensions: { code: 'WORKER_IN_USE' } });
  });

  it('reports omitted and false external confirmation as errors (resolver; #3082 moved from MCP)', async () => {
    const worker = await cast();
    for (const confirmation of [undefined, false]) {
      await expect(
        M.deleteWorker({}, { workerRef: worker.id, confirmNoExternalAttribution: confirmation }, ctx),
      ).rejects.toMatchObject({ extensions: { code: 'WORKER_EXTERNAL_ATTRIBUTION_UNCONFIRMED' } });
      expect(await db.worker.findUnique({ where: { id: worker.id } })).not.toBeNull();
    }
  });

  it('a never-bound verified-empty casting remains removable', async () => {
    const worker = await cast();
    expect(await remove(worker.id)).toBe(true);
    expect(await cast()).toMatchObject({ name: 'Miscast' });
  });

  it('does not erase a first no-FK reference committed while deletion waits', async () => {
    const worker = await cast();
    let release!: () => void;
    let locked!: (pid: number) => void;
    const lockedPromise = new Promise<number>((resolve) => { locked = resolve; });
    const releasePromise = new Promise<void>((resolve) => { release = resolve; });
    const holder = db.$transaction(async (tx) => {
      const pid = await backendPid(tx);
      await tx.$queryRaw`SELECT id FROM workers WHERE id = ${worker.id} FOR KEY SHARE`;
      locked(pid);
      await releasePromise;
    }, { timeout: 20_000 });
    const holderPid = await lockedPromise;
    const deletion = remove(worker.id).then(() => 'deleted', (error: unknown) => (error as { extensions?: { code?: string } }).extensions?.code ?? 'unexpected');
    try {
      await waitForLockWaitersBlockedBy(db as any, holderPid);
      await db.node.create({ data: {
        id: generateId(), memoryId: otherMemoryId, loc: 'first-reference', name: 'First work',
        createdByWorkerId: worker.id,
      } });
    } finally { release(); }
    await holder;
    // #8655: the first reference committed under the door's snapshot aborts it (40001): a retryable abort, not yet a census answer.
    expect(await deletion).toBe('WORKER_CHANGED_CONCURRENTLY');
    expect(await db.worker.findUnique({ where: { id: worker.id } })).not.toBeNull();
    // The retry re-runs the census and finds the reference.
    await expect(remove(worker.id)).rejects.toMatchObject({ extensions: { code: 'WORKER_IN_USE' } });
  });

  it('refuses a REPEATABLE READ first reference after its snapshot Worker is deleted', async () => {
    const worker = await cast();
    const nodeId = generateId();
    let snapshotReady!: () => void;
    let write!: () => void;
    const ready = new Promise<void>(resolve => { snapshotReady = resolve; });
    const proceed = new Promise<void>(resolve => { write = resolve; });
    const writer = db.$transaction(async tx => {
      // Establish an old snapshot without taking a Worker-row lock.
      expect(await tx.worker.findUnique({ where: { id: worker.id } })).not.toBeNull();
      snapshotReady();
      await proceed;
      await tx.node.create({ data: {
        id: nodeId, memoryId: otherMemoryId, loc: 'stale-snapshot', name: 'Stale writer',
        createdByWorkerId: worker.id,
      } });
    }, { isolationLevel: 'RepeatableRead', timeout: 20_000 }).then(
      () => 'committed', (error: unknown) => (error as { code?: string }).code ?? 'unexpected',
    );
    await ready;
    try {
      expect(await remove(worker.id)).toBe(true);
      expect(await db.worker.findUnique({ where: { id: worker.id } })).toBeNull();
    } finally { write(); }
    expect(await writer).toBe('P2034');
    expect(await db.node.findUnique({ where: { id: nodeId } })).toBeNull();
  });

  it('returns a typed rejection naming the missing Worker and writer', async () => {
    const missing = generateId();
    await expect(db.node.create({ data: {
      id: generateId(), memoryId: otherMemoryId, loc: 'dangling', name: 'Dangling', createdByWorkerId: missing,
    } })).rejects.toMatchObject({ extensions: {
      code: 'WORKER_REFERENCE_NOT_FOUND', workerRef: missing, writer: 'nodes', referenceKind: 'worker',
    } });
  });

  it('keeps legacy dangling attribution unchanged during an import upsert', async () => {
    const missing = generateId();
    const nodeId = generateId();
    // Simulate a row predating this migration, on this test's private DB only.
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('ALTER TABLE nodes DISABLE TRIGGER worker_reference_fence_1162');
      await tx.node.create({ data: { id: nodeId, memoryId: otherMemoryId, loc: 'legacy', name: 'Legacy', createdByWorkerId: missing } });
      await tx.$executeRawUnsafe('ALTER TABLE nodes ENABLE TRIGGER worker_reference_fence_1162');
    });
    const kept = await db.node.upsert({ where: { id: nodeId },
      create: { id: nodeId, memoryId: otherMemoryId, loc: 'legacy', name: 'Imported', createdByWorkerId: missing },
      update: { name: 'Imported', createdByWorkerId: missing },
    });
    expect(kept.createdByWorkerId).toBe(missing);
    const worker = await cast();
    const imported = await db.node.create({ data: { id: generateId(), memoryId: otherMemoryId, loc: 'imported', name: 'Imported', createdByWorkerId: worker.id } });
    expect(imported.createdByWorkerId).toBe(worker.id);
  });

  for (const kind of ['chat', 'worklog', 'memory', 'bind'] as const) {
    it(`fences a first ${kind} reference committed while deletion waits`, async () => {
      const worker = await cast();
      let release!: () => void;
      let locked!: (pid: number) => void;
      const ready = new Promise<number>((resolve) => { locked = resolve; });
      const done = new Promise<void>((resolve) => { release = resolve; });
      const holder = db.$transaction(async (tx) => {
        const pid = await backendPid(tx);
        await tx.$queryRaw`SELECT id FROM workers WHERE id = ${worker.id} FOR KEY SHARE`;
        locked(pid); await done;
      }, { timeout: 20_000 });
      const holderPid = await ready;
      const deletion = remove(worker.id).then(() => 'deleted', (error: unknown) => (error as { extensions?: { code?: string } }).extensions?.code ?? 'unexpected');
      try {
        await waitForLockWaitersBlockedBy(db as any, holderPid);
        if (kind === 'bind') {
          await db.session.create({ data: { id: generateId(), appId, workerId: worker.id } });
        } else {
          await db.node.create({ data: {
            id: generateId(), memoryId: kind === 'memory' ? worker.memoryId : otherMemoryId,
            loc: 'racing', name: 'Racing reference',
            ...(kind === 'chat' ? { data: { authorWorkerId: worker.id } } : {}),
            ...(kind === 'worklog' ? { properties: { workerId: worker.id } } : {}),
          } });
        }
      } finally { release(); }
      await holder;
      // #8655: aborted by the reference committed under its snapshot (a retryable abort); the retry's census finds it.
      expect(await deletion).toBe('WORKER_CHANGED_CONCURRENTLY');
      expect(await db.worker.findUnique({ where: { id: worker.id } })).not.toBeNull();
      await expect(remove(worker.id)).rejects.toMatchObject({ extensions: { code: 'WORKER_IN_USE' } });
    });
  }

  it('rejects a first reference whose Worker was deleted while the writer waited', async () => {
    const worker = await cast();
    let release!: () => void;
    let locked!: (pid: number) => void;
    const ready = new Promise<number>((resolve) => { locked = resolve; });
    const done = new Promise<void>((resolve) => { release = resolve; });
    // Stage the winning delete transaction at the same two locks the resolver
    // takes; actual PostgreSQL triggers and the waiting publisher remain live.
    const deletion = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM workers WHERE id = ${worker.id} FOR UPDATE`;
      await tx.$executeRaw`INSERT INTO worker_reference_fences(subject_id) VALUES (${worker.id})
        ON CONFLICT (subject_id) DO UPDATE SET version = worker_reference_fences.version + 1`;
      locked(await backendPid(tx)); await done;
      await tx.worker.delete({ where: { id: worker.id } });
    }, { timeout: 20_000 });
    const holderPid = await ready;
    const publication = db.node.create({ data: {
      id: generateId(), memoryId: otherMemoryId, loc: 'late-publication', name: 'Late work', createdByWorkerId: worker.id,
    } }).then(() => null, (error: unknown) => error);
    try { await waitForLockWaitersBlockedBy(db, holderPid); } finally { release(); }
    await deletion;
    expect(await publication).toMatchObject({ extensions: { code: 'WORKER_REFERENCE_NOT_FOUND', workerRef: worker.id, writer: 'nodes' } });
    expect(await db.node.count({ where: { memoryId: otherMemoryId, loc: 'late-publication' } })).toBe(0);
  });

  it('preserves authored revision history outside the working memory', async () => {
    const worker = await cast();
    const node = await db.node.create({ data: { memoryId: otherMemoryId, loc: 'revised', name: 'Revised' } });
    await db.nodeRevision.create({ data: {
      nodeId: node.id, memoryId: otherMemoryId, loc: node.loc, name: node.name,
      tags: [], changes: [], editedByWorkerId: worker.id,
    } });
    await expect(remove(worker.id)).rejects.toMatchObject({ extensions: { code: 'WORKER_IN_USE' } });
  });

  it('preserves tombstoned assets in working memory', async () => {
    const worker = await cast();
    await db.asset.create({ data: {
      memoryId: worker.memoryId, filename: 'work.txt', mimeType: 'text/plain', sizeBytes: 1,
      storageKey: generateId(), deletedAt: new Date(),
    } });
    await expect(remove(worker.id)).rejects.toMatchObject({ extensions: { code: 'WORKER_IN_USE' } });
  });

  it('preserves a known PR attribution on an ended released session despite confirmation', async () => {
    const worker = await cast();
    const session = await M.startSession({}, { input: { id: generateId(), appRef: appId, workerRef: worker.id, tool: 'test' } }, ctx);
    await db.session.update({ where: { id: session.id }, data: { prNumber: 1162 } });
    await M.endSession({}, { id: session.id }, ctx);
    await M.releaseWorker({}, { workerRef: worker.id }, ctx);
    await expect(remove(worker.id)).rejects.toMatchObject({ extensions: { code: 'WORKER_IN_USE' } });
  });

  it('refuses unreadable legacy ciphertext and checks it when an existing key is present', async () => {
    const worker = await cast();
    // A prior binding keeps the original conservative unreadable-history rule (#6744).
    await db.session.create({ data: { id: generateId(), appId, agentId, workerId: worker.id, endedAt: new Date() } });
    const key = generateDataKey();
    const data = encryptNodeFieldsWithKey({ data: { authorWorkerId: worker.id } }, key).data;
    await db.node.create({ data: { memoryId: otherMemoryId, loc: 'legacy-cipher', name: 'Legacy', data: data as never } });
    await expect(remove(worker.id)).rejects.toMatchObject({ extensions: { code: 'WORKER_IN_USE' } });
    sessionKeyCache.set('legacy-test-key', otherMemoryId, key, { memoryClass: 'private' });
    await expect(remove(worker.id)).rejects.toMatchObject({ extensions: { code: 'WORKER_IN_USE' } });
  });

  it('does not count readable ciphertext belonging only to another identity as this Worker use', async () => {
    const worker = await cast();
    const other = await M.castWorker({}, { appRef: appId, agentRef: agentId, name: 'Other' }, ctx);
    const key = generateDataKey();
    const data = encryptNodeFieldsWithKey({ data: { authorWorkerId: other.id } }, key).data;
    await db.node.create({ data: { memoryId: otherMemoryId, loc: 'other-cipher', name: 'Other', data: data as never } });
    sessionKeyCache.set('other-test-key', otherMemoryId, key, { memoryClass: 'private' });
    expect(await remove(worker.id)).toBe(true);
  });

  it('preserves encrypted cross-App chat authored by an explicit sessionRef without ambient attribution', async () => {
    const sourceApp = await db.app.findUniqueOrThrow({ where: { id: appId } });
    const other = await db.app.create({ data: { organizationId: sourceApp.organizationId, name: 'Other team', urn: 'repair1162.com:encrypted' } });
    await db.appAgent.create({ data: { appId: other.id, agentId } });
    await M.createTeamChatMessage({}, { appRef: other.id, body: 'Human setup' }, ctx);
    const root = await db.node.findFirstOrThrow({
      // loc-scope-ok: the fixture App and class scope this chat root.
      where: { loc: 'chats:team', memory: { appId: other.id, class: 'app' } },
    });
    sessionKeyCache.set('repair-cipher-key', root.memoryId, generateDataKey(), { memoryClass: 'private' });
    await db.memory.update({ where: { id: root.memoryId }, data: { isEncrypted: true } });
    const worker = await cast();
    const session = await M.startSession({}, { input: { id: generateId(), appRef: appId, workerRef: worker.id, tool: 'test' } }, ctx);
    const message = await M.createTeamChatMessage({}, { appRef: other.id, body: 'Encrypted authored work', sessionRef: session.id }, ctx);
    await M.endSession({}, { id: session.id }, ctx);
    await M.releaseWorker({}, { workerRef: worker.id }, ctx);
    sessionKeyCache.clear(); // new explicit stamps protect even when the body is locked
    await expect(remove(worker.id)).rejects.toMatchObject({ extensions: { code: 'WORKER_IN_USE' } });
    expect((await db.node.findUniqueOrThrow({ where: { id: message.nodeId } })).createdByWorkerId).toBe(worker.id);
  });

  for (const field of ['createdByWorkerId', 'updatedByWorkerId'] as const) {
    it(`preserves a tombstoned node outside working memory attributed by ${field}`, async () => {
      const worker = await cast();
      const node = await db.node.create({ data: {
        id: generateId(), memoryId: otherMemoryId, loc: 'history', name: 'Historical work',
        [field]: worker.id, deletedAt: new Date(),
      } });
      await expect(remove(worker.id)).rejects.toMatchObject({ extensions: { code: 'WORKER_IN_USE' } });
      expect(await db.worker.findUnique({ where: { id: worker.id } })).not.toBeNull();
      expect(await db.node.findUnique({ where: { id: node.id } })).not.toBeNull();
    });
  }

  for (const [label, column, key] of [
    ['cross-App chat authorship', 'data', 'authorWorkerId'],
    ['worklog artifact', 'properties', 'workerId'],
  ] as const) {
    it(`preserves a tombstoned ${label} by immutable id without a session proxy`, async () => {
      const worker = await cast();
      const foreignApp = await db.app.create({ data: {
        id: generateId(), organizationId: (await db.app.findUniqueOrThrow({ where: { id: appId } })).organizationId,
        name: 'Other team', urn: 'repair1162.com:other',
      } });
      const memory = await db.memory.create({ data: {
        id: generateId(), urn: 'repair1162.com:other-history', name: 'Other history',
        class: 'app', appId: foreignApp.id,
        organizationId: foreignApp.organizationId,
      } });
      await db.node.create({ data: {
        id: generateId(), memoryId: memory.id, loc: 'preserved', name: 'Preserved attribution',
        [column]: { [key]: worker.id }, deletedAt: new Date(),
      } });
      await expect(remove(worker.id)).rejects.toMatchObject({ extensions: { code: 'WORKER_IN_USE' } });
      expect(await db.worker.findUnique({ where: { id: worker.id } })).not.toBeNull();
    });
  }

  it('preserves an append-only task event naming the worker even after assignment moved', async () => {
    const worker = await cast();
    await db.agentTeamEvent.create({ data: {
      id: generateId(), appId, type: 'task.assigned', actorUserId: ctx.userId,
      subjectWorkerId: worker.id, payload: {},
    } });
    await expect(remove(worker.id)).rejects.toMatchObject({ extensions: { code: 'WORKER_IN_USE' } });
  });

  it('does not treat omitted external-history confirmation as verified absence', async () => {
    const worker = await cast();
    await expect(M.deleteWorker({}, { workerRef: worker.id }, ctx)).rejects.toBeDefined();
    expect(await db.worker.findUnique({ where: { id: worker.id } })).not.toBeNull();
  });
});
