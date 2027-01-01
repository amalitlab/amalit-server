/**
 * #9384 PR 1 (#6909 part 1 follow-ups, from #9257's seats; cor:sec:040:02, cor:sec:040:04):
 *
 * - (a) No door changes an encrypted memory's class, so the class a held key records stays true: `updateMemory` takes no
 *   class, `mergeMemories` and `transferMemoryOwnership` refuse an encrypted memory, and a promotion to an Agent's system
 *   memory refuses a personal one. (The cache's own refusal of a class change is pinned in
 *   `modules/core/lib/sessionKeyCacheHolding9384.test.ts`.)
 * - (b) A `node.written` local handler runs as nobody: started inside the owner's request, it sees no actor, no key owner
 *   and no held personal key, as the same handler does when the broker delivers it.
 * - (c) `setMemorySourceToken` judges the memory under its row lock, so a token and an encryption never both land on a
 *   personal memory, in either order.
 * - (d) A write the locked-memory check refuses is an MCP error result (`isError: true`), never a success that wrote
 *   nothing: `amalit_create_node`, `amalit_update_node` and `amalit_create_parent_node`.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { generateId } from '../../shared/lib/id.js';
import { parseDataKey } from '../../shared/lib/crypto.js';
import { hasRequestFirstEncryption, requestFirstEncryptionStorage, requestKeyStorage } from '../../modules/core/lib/requestKeys.js';
import { sessionKeyCache } from '../../modules/core/lib/sessionKeyCache.js';
import { hasRequestOperationKey, requestOperationKeyStorage } from '../../shared/lib/requestOperationKey.js';
import { makeKeyVerifier } from '../../modules/core/lib/memoryUnlock.js';
import { encryptWithSecret } from '../../modules/platform/test/encryptMemoryWithSecret.js';
import { currentActor, currentKeyOwner, emptyActor, requestActorStorage } from '../../shared/lib/requestActor.js';
import { publishRequestCaller } from '../../modules/core/lib/auth/requestCaller.js';
import {
  clearNodeWrittenLocalHandlers, publishNodeWritten, registerNodeWrittenLocalHandler,
} from '../../modules/core/lib/events/nodeWritten.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const DATA_KEY = Buffer.alloc(32, 84).toString('base64');
const SENTINEL = 'sentinel 9384 plaintext';

let owner: { id: string; handle: string };
let grantee: { id: string; handle: string };
const clients: Client[] = [];

const ownerCtx = (): Context => ({ workerCredential: null, db, userId: owner.id, roles: ['READER'], signInCredential: true }) as Context;
const authOf = (userId: string): AuthContext => ({ workerCredential: null, userId, roles: ['READER'], clientId: `user:${userId}`, signInCredential: true });
/** The MCP door publishes the caller per HTTP request (`bindPresentedSession`); the testable server has no HTTP layer. */
const asCaller = <T>(auth: AuthContext, fn: () => T): T => requestActorStorage.run(emptyActor(), () => { publishRequestCaller(auth); return fn(); });
const settle = <T>(p: Promise<T>) => p.then((value) => ({ value }), (error: unknown) => ({ error: error as { extensions?: { code?: string; reason?: string }; message?: string } }));
const codeOf = (r: { error: { extensions?: { code?: string } } } | { value: unknown }) => ('error' in r ? r.error.extensions?.code : 'NO_ERROR');
const memoryRow = (id: string) => db.memory.findUniqueOrThrow({ where: { id } });

async function newMemory(memoryClass: 'personal' | 'private', slug: string) {
  const row = await db.memory.create({ data: {
    id: generateId(), name: slug, urn: `${owner.handle}:${slug}`, class: memoryClass,
    userId: owner.id, ownerUserId: owner.id, vectorIndexEnabled: false,
  } });
  await db.node.create({ data: { id: generateId(), memoryId: row.id, loc: 'probe', name: 'Probe', content: SENTINEL } });
  return row;
}

/** An encrypted personal memory, built as `encryptedPersonal6909.test.ts` does: encrypted as private, then reclassed. */
async function encryptedPersonal(slug: string) {
  const row = await newMemory('private', slug);
  await encryptWithSecret({}, { memoryRef: row.id, dataKey: DATA_KEY }, ownerCtx());
  await db.memory.update({ where: { id: row.id }, data: { class: 'personal' } });
  return row;
}

/** The owner unlocks the memory over MCP, as themselves. */
async function ownerUnlocks(memoryId: string) {
  const out = await asCaller(authOf(owner.id), () =>
    createTestableMcpServer(authOf(owner.id), { sessionId: 'sess-owner-9384' }).callToolText('amalit_unlock_memory', { memoryUrn: memoryId, dataKey: DATA_KEY }));
  expect(out).toContain('unlocked');
}

async function raw(): Promise<Client> {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  clients.push(c);
  return c;
}
const pidOf = async (c: Client) => Number((await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid);
/** Wait until some other backend is blocked behind `pid`: the mutation under test has reached the row lock. */
async function waitUntilBlockedBehind(pid: number): Promise<void> {
  const until = Date.now() + 10_000;
  for (;;) {
    const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    if (n > 0) return;
    if (Date.now() > until) throw new Error(`nothing blocked behind pid ${pid} within 10 s`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const tag = generateId().slice(-8).toLowerCase();
  owner = await db.user.create({ data: { handle: `owner9384-${tag}`, roles: ['READER'] } });
  grantee = await db.user.create({ data: { handle: `grantee9384-${tag}`, roles: ['READER'] } });
});
afterEach(async () => {
  sessionKeyCache.clear();
  clearNodeWrittenLocalHandlers();
  for (const c of clients.splice(0)) await c.end().catch(() => undefined);
});
afterAll(() => sessionKeyCache.clear());

describe('#9384 (a): no door changes an encrypted memory\'s class', () => {
  it('updateMemory, mergeMemories, transferMemoryOwnership and a system-memory promotion leave it personal', async () => {
    const row = await encryptedPersonal('class-doors');
    const other = await newMemory('private', 'merge-source');

    // updateMemory has no class argument: one passed anyway is not read.
    await M.updateMemory(null, { ref: row.id, class: 'private', name: 'renamed 9384' }, ownerCtx());
    expect(await memoryRow(row.id)).toMatchObject({ class: 'personal', name: 'renamed 9384' });

    expect(codeOf(await settle(M.mergeMemories(null, { input: { source: other.id, target: row.id } }, ownerCtx()))))
      .toBe('ENCRYPTED_MEMORY_MERGE_UNSUPPORTED');
    // The door that changes a class: to an organization the owner administers, as `resolvers.memoryTransfer.test.ts` does.
    const org = await db.organization.create({ data: { id: generateId(), name: 'Org 9384', urn: `org9384-${owner.handle.slice(-8)}` } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
    expect(codeOf(await settle(M.transferMemoryOwnership(null, { memoryRef: row.id, orgRef: org.id, targetClass: 'knowledge' }, ownerCtx()))))
      .toBe('ENCRYPTED_MEMORY_TRANSFER_UNSUPPORTED');
    expect(codeOf(await settle(M.createAgent(null, { name: 'Promoter 9384', systemMemoryRef: row.id }, ownerCtx()))))
      .toBe('BAD_USER_INPUT');

    expect((await memoryRow(row.id)).class).toBe('personal');
  });
});

describe('#9384 (b): a node.written local handler runs as nobody', () => {
  it('started inside the owner\'s request, it sees no actor, no key owner and no held personal key', async () => {
    const row = await encryptedPersonal('detached');
    await ownerUnlocks(row.id);
    let seen: { actor: unknown; keyOwner: string | null; key: boolean } | undefined;
    const ran = new Promise<void>((resolve) => {
      registerNodeWrittenLocalHandler('probe-9384', async () => {
        seen = { actor: { ...currentActor() }, keyOwner: currentKeyOwner(), key: sessionKeyCache.getByMemoryId(row.id) !== null };
        resolve();
      });
    });
    await asCaller(authOf(owner.id), async () => {
      // Control: the request itself is the owner's, and is served the key.
      expect(currentKeyOwner()).toBe(owner.id);
      expect(sessionKeyCache.getByMemoryId(row.id)).not.toBeNull();
      await publishNodeWritten({ nodeId: generateId(), memoryId: row.id } as never);
    });
    await ran;
    expect(seen).toEqual({ actor: { workerId: null, agentId: null }, keyOwner: null, key: false });
  });

  it('started inside a request that staged a key and a first-encryption secret, it sees neither', async () => {
    const row = await newMemory('private', 'detached-staged');
    let seen: { key: boolean; firstEncryption: boolean } | undefined;
    const ran = new Promise<void>((resolve) => {
      registerNodeWrittenLocalHandler('probe-staged-9384', async () => {
        seen = { key: sessionKeyCache.getByMemoryId(row.id) !== null, firstEncryption: hasRequestFirstEncryption(row.id) };
        resolve();
      });
    });
    await requestKeyStorage.run(new Map([[row.id, parseDataKey(DATA_KEY)]]), () =>
      requestFirstEncryptionStorage.run(new Map([[row.id, { dataKey: DATA_KEY }]]), async () => {
        // Control: the request itself sees both.
        expect(sessionKeyCache.getByMemoryId(row.id)).not.toBeNull();
        expect(hasRequestFirstEncryption(row.id)).toBe(true);
        await publishNodeWritten({ nodeId: generateId(), memoryId: row.id } as never);
      }));
    await ran;
    expect(seen).toEqual({ key: false, firstEncryption: false });
  });

  // #9508 item 1 (from #9397's LOCAL seat F3, cor:sec:040:04): an operation key is good for that one request; detached work
  // outlives it, so it holds none of the request's key scopes, this one too (#1796).
  it('started inside a request that staged an App operation key, it sees none', async () => {
    let seen: { operationKey: boolean } | undefined;
    const ran = new Promise<void>((resolve) => {
      registerNodeWrittenLocalHandler('probe-operation-key-9508', async () => {
        seen = { operationKey: hasRequestOperationKey() };
        resolve();
      });
    });
    await requestOperationKeyStorage.run({ key: parseDataKey(DATA_KEY) }, async () => {
      // Control: the request itself holds it.
      expect(hasRequestOperationKey()).toBe(true);
      await publishNodeWritten({ nodeId: generateId(), memoryId: generateId() } as never);
    });
    await ran;
    expect(seen).toEqual({ operationKey: false });
  });
});

describe('#9508 item 3: amalit_unlock_memory refuses a re-set that names another class than the held entry', () => {
  it('answers the refusal text, not a sanitized fault, and leaves the held key as it was', async () => {
    const row = await encryptedPersonal('unlock-class');
    await ownerUnlocks(row.id); // held as `personal`, for the owner
    // The row now reads `private` (no door does this; a stale or wrong class is what the cache refuses, #9384).
    await db.memory.update({ where: { id: row.id }, data: { class: 'private' } });
    const out = await asCaller(authOf(owner.id), () =>
      createTestableMcpServer(authOf(owner.id), { sessionId: 'sess-other-9508' }).callToolText('amalit_unlock_memory', { memoryUrn: row.id, dataKey: DATA_KEY }));
    expect(out).toContain('already held for another memory class');
    expect(out).not.toContain('unlocked');
    // Unchanged: still the owner's personal entry, served to the owner only.
    expect(await asCaller(authOf(owner.id), async () => sessionKeyCache.getByMemoryId(row.id))).not.toBeNull();
    expect(await asCaller(authOf(grantee.id), async () => sessionKeyCache.getByMemoryId(row.id))).toBeNull();
  });
});

describe('#9384 (c): setMemorySourceToken and encryptMemory never both land on a personal memory', () => {
  it('order 1: an encryption that holds the row first is seen by setMemorySourceToken after its wait, which refuses', async () => {
    const row = await newMemory('personal', 'token-after');
    const holder = await raw();
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM memories WHERE id = $1 FOR UPDATE', [row.id]);
    await holder.query('UPDATE memories SET is_encrypted = true, key_verifier = $2 WHERE id = $1',
      [row.id, makeKeyVerifier(parseDataKey(DATA_KEY))]);
    const setting = settle(M.setMemorySourceToken({}, { ref: row.id, token: 'ghp_x9384' }, ownerCtx()));
    await waitUntilBlockedBehind(await pidOf(holder));
    await holder.query('COMMIT');
    const result = await setting;
    expect('error' in result && result.error.extensions).toMatchObject({ code: 'BAD_USER_INPUT', reason: 'MEMORY_ENCRYPTED' });
    const after = await memoryRow(row.id);
    expect(after.sourceTokenEncrypted).toBeNull();
    expect(after.sourceTokenExpiresAt).toBeNull();
  });

  it('order 2: a token that holds the row first is seen by encryptMemory after its wait, which refuses', async () => {
    const row = await newMemory('personal', 'token-before');
    const holder = await raw();
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM memories WHERE id = $1 FOR UPDATE', [row.id]);
    await holder.query(`UPDATE memories SET source_token_encrypted = 'held-token-9384' WHERE id = $1`, [row.id]);
    const encrypting = settle(encryptWithSecret({}, { memoryRef: row.id, dataKey: DATA_KEY }, ownerCtx()));
    await waitUntilBlockedBehind(await pidOf(holder));
    await holder.query('COMMIT');
    expect(codeOf(await encrypting)).toBe('MEMORY_HAS_GIT_MIRROR');
    expect((await memoryRow(row.id)).isEncrypted).toBe(false);
  });
});

describe('#9384 (d): a write the locked-memory check refuses is an MCP error result', () => {
  it('a grantee with a legacy writer share, while the owner holds the key: amalit_create_node is an error and writes nothing', async () => {
    const row = await encryptedPersonal('legacy-writer');
    // createMemoryShare refuses an encrypted memory; a row left from before the encryption is written directly.
    await db.memoryShare.create({ data: { memoryId: row.id, granteeId: grantee.id, grantorId: owner.id, role: 'writer' } });
    await ownerUnlocks(row.id);
    const out = await asCaller(authOf(grantee.id), () => createTestableMcpServer(authOf(grantee.id), { sessionId: 'sess-grantee-9384' })
      .callTool('amalit_create_node', { urn: `hrn:node:${row.urn}:grantee-wrote`, name: 'Grantee', content: 'grantee wrote 9384' }));
    expect(out.content.map((c) => c.text).join('\n')).toContain('encrypted and locked');
    expect((out as { isError?: boolean }).isError).toBe(true);
    expect(await db.node.findFirst({ where: { memoryId: row.id, loc: 'grantee-wrote' } })).toBeNull();
  });

  it.each([
    ['amalit_create_node', (urn: string) => ({ urn: `hrn:node:${urn}:locked-new`, name: 'New', content: 'x' })],
    ['amalit_update_node', (urn: string) => ({ urn: `hrn:node:${urn}:probe`, content: 'overwrite 9384' })],
    ['amalit_create_parent_node', (urn: string) => ({ urn: `hrn:node:${urn}:locked-section`, name: 'Section', description: 'd' })],
  ] as const)('the owner, locked: %s is an error result and writes nothing', async (tool, args) => {
    const row = await encryptedPersonal(`locked-${tool.slice(7, 17).replace(/_/g, '-')}`);
    const nodesBefore = await db.node.findMany({ where: { memoryId: row.id }, orderBy: { id: 'asc' } });
    const out = await asCaller(authOf(owner.id), () => createTestableMcpServer(authOf(owner.id), { sessionId: 'sess-owner-locked-9384' })
      .callTool(tool, args(row.urn)));
    expect(out.content.map((c) => c.text).join('\n')).toContain('encrypted and locked');
    expect((out as { isError?: boolean }).isError).toBe(true);
    expect(await db.node.findMany({ where: { memoryId: row.id }, orderBy: { id: 'asc' } })).toEqual(nodesBefore);
  });
});
