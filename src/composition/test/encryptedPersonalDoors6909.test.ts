/**
 * #6909 part 1: the door clears of the caller a held personal key may be served to, each pinned on its own (LOCAL and
 * SECURITY at 6cdf2bb8: each survived its removal). The owner holds the key, and the same call without the session is
 * served, so the refusal is the clear's:
 * - an MCP write bound to a session by its own argument (`composition/mcp/server.ts`, writer gate);
 * - a sessionless request whose named session is refused (`bindNamedSession`, after `sessionBindingRefused`).
 * The third clear, an actor-neutral read naming a session in its own argument, has no observable effect today: no
 * neutral tool that takes its own `session` reads a memory's content. It stays as a fail-closed default.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { generateId } from '../../shared/lib/id.js';
import { sessionKeyCache } from '../../modules/core/lib/sessionKeyCache.js';
import { encryptWithSecret } from '../../modules/platform/test/encryptMemoryWithSecret.js';
import { emptyActor, requestActorStorage } from '../../shared/lib/requestActor.js';
import { publishRequestCaller } from '../../modules/core/lib/auth/requestCaller.js';
import { bindNamedSession } from '../../modules/platform/lib/requestSessionBinding.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
void resolvers;

const DATA_KEY = Buffer.alloc(32, 70).toString('base64');
const SENTINEL = 'sentinel 6909 doors';
let owner: { id: string; handle: string };
let row: { id: string; urn: string };
let sessionId: string;

const ownerAuth = (): AuthContext => ({ workerCredential: null, userId: owner.id, roles: ['READER'], clientId: `user:${owner.id}`, signInCredential: true });
const ownerCtx = (): Context => ({ workerCredential: null, db, userId: owner.id, roles: ['READER'], signInCredential: true }) as Context;
const asCaller = <T>(auth: AuthContext, fn: () => T): T => requestActorStorage.run(emptyActor(), () => { publishRequestCaller(auth); return fn(); });

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const tag = generateId().slice(-8).toLowerCase();
  owner = await db.user.create({ data: { handle: `doors6909-${tag}`, roles: ['READER'] } });
  const memory = await db.memory.create({ data: {
    id: generateId(), name: 'diary', urn: `${owner.handle}:diary`, class: 'personal', userId: owner.id, ownerUserId: owner.id, vectorIndexEnabled: false,
  } });
  await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'probe', name: 'Probe', content: SENTINEL } });
  await encryptWithSecret({}, { memoryRef: memory.id, dataKey: DATA_KEY }, ownerCtx());
  row = memory;
  // A live session of the owner's own, which a call may name.
  const app = await db.app.create({ data: { id: generateId(), name: 'own app', urn: `${owner.handle}:app`, ownerUserId: owner.id } });
  const agent = await db.agent.create({ data: { id: generateId(), name: 'own agent', urn: `${owner.handle}:agent`, ownerUserId: owner.id } });
  sessionId = (await db.session.create({ data: { id: generateId(), type: 'CHATBOT', userId: owner.id, agentId: agent.id, appId: app.id, createdBy: owner.id } })).id;
  // The owner holds the key.
  const unlock = await asCaller(ownerAuth(), () => createTestableMcpServer(ownerAuth(), { sessionId: 'sess-owner-doors' })
    .callToolText('amalit_unlock_memory', { memoryUrn: row.id, dataKey: DATA_KEY }));
  expect(unlock).toContain('unlocked');
});
afterEach(() => sessionKeyCache.clear());
afterAll(() => sessionKeyCache.clear());

describe('#6909: each door clear of the key owner is pinned', () => {
  it('an MCP write bound to a session by its own argument is served no personal key and writes nothing', async () => {
    const mcp = createTestableMcpServer(ownerAuth(), { sessionId: 'sess-owner-doors' });
    const bound = await asCaller(ownerAuth(), () => mcp.callTool('amalit_create_node', { urn: `hrn:node:${row.urn}:bound`, name: 'B', content: 'bound wrote', session: sessionId }));
    expect(JSON.stringify(bound)).toContain('locked');
    expect(await db.node.count({ where: { memoryId: row.id, loc: 'bound' } })).toBe(0);
    const own = await asCaller(ownerAuth(), () => mcp.callTool('amalit_create_node', { urn: `hrn:node:${row.urn}:own`, name: 'O', content: 'owner wrote' }));
    expect((own as { isError?: boolean }).isError).toBeFalsy();
    expect(await db.node.count({ where: { memoryId: row.id, loc: 'own' } })).toBe(1);
  });

  it('a sessionless request whose named session is refused is served no personal key', async () => {
    const key = await requestActorStorage.run(emptyActor(), async () => {
      publishRequestCaller(ownerAuth()); // the request layer's first publish, as the person
      expect(sessionKeyCache.getByMemoryId(row.id)).not.toBeNull();
      await bindNamedSession(db, ownerAuth(), 'no-such-session', { resolution: 'none' });
      return sessionKeyCache.getByMemoryId(row.id);
    });
    expect(key).toBeNull();
  });
});
