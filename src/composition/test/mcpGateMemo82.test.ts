/**
 * hadron-internal#82 item 3 (cor:acl:010:01): the MCP point read gate (`canReadMemory`) is asked once per memory per TOOL CALL, not once per hit.
 * The memo is the one `withMemoryAccessMemo` opens around each tool call; it is never kept on the connection's auth object, so a grant revoked between
 * two reads of one session is judged afresh, its key carries the gate's options, and a check made inside a transaction never reads or fills it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { canReadMemory, EXPLICIT_REF } from '../../modules/core/mcp/access-control.js';
import { forgetMemoizedMemoryAccess, withMemoryAccessMemo } from '../../modules/core/lib/auth/memoryAccessMemo.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

let reader: string, owner: string;
let home: string, shared1: string, shared2: string, shared3: string;
let auth: AuthContext;
const memory = (slug: string, userId: string) =>
  db.memory.create({ data: { id: generateId(), name: slug, urn: `gm82:${slug}`, class: 'personal', userId, ownerUserId: userId, vectorIndexEnabled: false } as never }).then((m) => m.id);
const share = (memoryId: string) => db.memoryShare.create({ data: { memoryId, granteeId: reader, grantorId: owner, role: 'reader' } });

beforeEach(async () => {
  await cleanDb(db);
  const user = async (handle: string) => (await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: ['READER'] } })).id;
  [reader, owner] = [await user('gm82-reader'), await user('gm82-owner')];
  home = await memory('home', reader);
  [shared1, shared2, shared3] = [await memory('s1', owner), await memory('s2', owner), await memory('s3', owner)];
  for (const m of [shared1, shared2, shared3]) await share(m);
  auth = { workerCredential: null, userId: reader, roles: ['READER'], clientId: `user:${reader}`, signInCredential: true };
});
afterEach(() => vi.restoreAllMocks());

describe('gate asks per tool call', () => {
  it('an MCP find of 50 hits whose edges reach 3 memories asks the gate at most 3 times for them', async () => {
    const targets = [shared1, shared2, shared3];
    const far = await Promise.all(targets.map((m, i) => db.node.create({ data: { id: generateId(), memoryId: m, loc: `far:${i}`, name: `far-${i}` } })));
    for (let i = 0; i < 50; i++) {
      const n = await db.node.create({ data: { id: generateId(), memoryId: home, loc: `hit:${i}`, name: `hit ${i}`, content: 'gm82probe' } });
      await db.edge.create({ data: { id: generateId(), memoryId: home, loc: `e:${i}`, name: `e-${i}`, sourceId: n.id, targetId: far[i % 3]!.id } as never });
    }
    const asked = vi.spyOn(db.memory, 'findUnique');
    const out = await createTestableMcpServer(auth).callToolText('amalit_find_nodes', { query: 'gm82probe', brief: true, memoryUrn: 'hrn:mem:gm82:home', limit: 50 });
    expect(out).toContain('far:0'); // the edges are shown: the asks were real answers
    // A gate ask is the read of the row the gate judges (its select carries `userMemoryOfAgentId`); other reads of a memory are not asks.
    const asksFor = (id: string) => asked.mock.calls.filter(([a]) => {
      const arg = a as { where?: { id?: string }; select?: Record<string, unknown> };
      return arg?.where?.id === id && arg.select !== undefined && 'userMemoryOfAgentId' in arg.select;
    }).length;
    for (const m of [shared1, shared2, shared3]) {
      expect(asksFor(m), `asks for ${m}`).toBeGreaterThanOrEqual(1); // the count is real: a refactor of the row read must not make it 0
      expect(asksFor(m), `asks for ${m}`).toBeLessThanOrEqual(1);
    }
  });
});

describe('the memo is a tool call\'s, not the session\'s', () => {
  it('same MCP session: read, revoke the share, read again: the second read is refused', async () => {
    const near = await db.node.create({ data: { id: generateId(), memoryId: home, loc: 'near', name: 'near', content: 'x' } });
    const far = await db.node.create({ data: { id: generateId(), memoryId: shared1, loc: 'far', name: 'far' } });
    await db.edge.create({ data: { id: generateId(), memoryId: home, loc: 'e:far', name: 'to-far', sourceId: near.id, targetId: far.id } as never });
    const session = createTestableMcpServer(auth);
    const urn = 'hrn:node:gm82:home:near';
    expect(await session.callToolText('amalit_get_node', { urn })).toContain('to-far');
    await db.memoryShare.deleteMany({ where: { memoryId: shared1, granteeId: reader } });
    expect(await session.callToolText('amalit_get_node', { urn })).not.toContain('to-far');
  });
});

describe('what the memo keys on', () => {
  it('within one scope: one ask per (memory, options); the options are part of the key', async () => {
    const asked = vi.spyOn(db.memory, 'findUnique');
    await withMemoryAccessMemo(async () => {
      expect(await canReadMemory(db, auth, shared1)).toBe(true);
      expect(await canReadMemory(db, auth, shared1)).toBe(true);
      expect(asked).toHaveBeenCalledTimes(1);
      expect(await canReadMemory(db, auth, shared1, EXPLICIT_REF)).toBe(true);
      expect(asked).toHaveBeenCalledTimes(2);
      expect(await canReadMemory(db, auth, shared1, { withoutShare: true })).toBe(false); // the share arm left out: another answer
      expect(await canReadMemory(db, auth, shared1)).toBe(true);
    });
  });

  it('a check inside a transaction neither reads nor fills it', async () => {
    await withMemoryAccessMemo(async () => {
      expect(await canReadMemory(db, auth, shared1)).toBe(true);
      await db.memoryShare.deleteMany({ where: { memoryId: shared1, granteeId: reader } });
      expect(await db.$transaction((tx) => canReadMemory(tx as never, auth, shared1))).toBe(false); // judged afresh, not the memo's true
      expect(await canReadMemory(db, auth, shared1)).toBe(true); // the scope's own client keeps its answer for the rest of this call
    });
  });

  it('forgetMemoizedMemoryAccess (the App pin changed mid-call) drops it: the next ask is judged afresh', async () => {
    await withMemoryAccessMemo(async () => {
      expect(await canReadMemory(db, auth, shared1)).toBe(true);
      await db.memoryShare.deleteMany({ where: { memoryId: shared1, granteeId: reader } });
      expect(await canReadMemory(db, auth, shared1)).toBe(true); // kept for the rest of this call
      forgetMemoizedMemoryAccess();
      expect(await canReadMemory(db, auth, shared1)).toBe(false);
    });
  });

  it('is keyed on the caller the gate judges: a pure App key whose binding is refused between two asks is judged afresh', async () => {
    const org = await db.organization.create({ data: { name: 'gm82org', urn: `gm82org-${generateId().slice(-6)}.example` } });
    const app = await db.app.create({ data: { name: 'gm82app', urn: `${org.urn}:app`, organizationId: org.id } });
    // The key reaches its own App's memory as a holder: the arm a refused binding closes.
    const open = await db.memory.create({ data: { id: generateId(), name: 'appmem', urn: `${org.urn}:appmem`, class: 'app', appId: app.id, organizationId: org.id } as never });
    const key = { workerCredential: null, appId: app.id, roles: [], clientId: `app:${app.id}`, requestSession: { sessionId: undefined, refused: false } } as unknown as AuthContext;
    await withMemoryAccessMemo(async () => {
      expect(await canReadMemory(db, key, open.id)).toBe(true);
      (key as { requestSession?: unknown }).requestSession = { sessionId: undefined, refused: true }; // the request's binding is refused mid-call: gateCaller now yields another caller object
      expect(await canReadMemory(db, key, open.id)).toBe(false);
    });
  });

  it('outside a tool call nothing is kept', async () => {
    expect(await canReadMemory(db, auth, shared1)).toBe(true);
    await db.memoryShare.deleteMany({ where: { memoryId: shared1, granteeId: reader } });
    expect(await canReadMemory(db, auth, shared1)).toBe(false);
  });
});
