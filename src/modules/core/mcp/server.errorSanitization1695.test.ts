import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mintUserApiKey } from '../../auth/middleware/auth.js';
import { Prisma } from '../../../generated/prisma/index.js';
import { GraphQLError } from 'graphql';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { nodeMutations } from '../api/graphql/schema/resolvers.mutation.node.js';
import { objectMutations, objectQueries } from '../api/graphql/schema/resolvers.object.js';
import * as locValidation from '../lib/validateLoc.js';
import * as urnValidation from '../../../shared/lib/urn.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';

let mcp: ReturnType<typeof createTestableMcpServer>;
let server: Server;
let baseUrl: string;
let userId: string;
let memoryId: string;
const memoryUrn = 'sanitize1695.example:knowledge';
const urn = `hrn:node:${memoryUrn}:test`;
const privateDetail = 'Invalid `prisma.node.upsert()` at /srv/hadron/src/private.ts:123 memory_id=private-memory-1695 Unknown argument session';
const failure = () => new Prisma.PrismaClientValidationError(privateDetail, { clientVersion: Prisma.prismaVersion.client });
// Resolver maps include heterogeneous GraphQL signatures; the spies only
// replace an async failure at the delegation boundary.
// #7499 PR 3: the node write tools call core's own `nodeMutations` (the composed map serves the same functions, pinned by
// `moduleResolverMapsMatchComposed.test.ts`), so the spies sit there.
const mutations = nodeMutations as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
// The object tools call core's own maps (#7499), so a spy on the composed copy would not reach them.
const ownMutations = objectMutations as unknown as typeof mutations;
const ownQueries = objectQueries as unknown as typeof mutations;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), urn: 'sanitize1695.example', name: 'Sanitization' } });
  const user = await db.user.create({ data: { githubId: 169501, githubUsername: 'sanitize1695', roles: ['READER'] } });
  userId = user.id;
  await db.orgMember.create({ data: { userId: user.id, organizationId: org.id, role: 'ADMIN' } });
  memoryId = (await db.memory.create({ data: { id: generateId(), urn: memoryUrn, name: 'knowledge', class: 'knowledge', organizationId: org.id } })).id;
  mcp = createTestableMcpServer({ workerCredential: null, userId: user.id, roles: ['READER'] });
});
afterEach(() => vi.restoreAllMocks());

function assertSanitized(result: unknown) {
  // #1789: the generic envelope, with the request id as structured data and as text.
  const requestId = (result as { structuredContent: { error: { requestId: string } } }).structuredContent.error.requestId;
  expect(result).toEqual({
    isError: true,
    content: [{ type: 'text', text: `[INTERNAL_SERVER_ERROR] Internal server error. Request id: ${requestId}` }],
    structuredContent: { error: { code: 'INTERNAL_SERVER_ERROR', requestId, message: 'Internal server error.' } },
  });
  expect(JSON.stringify(result)).not.toMatch(/prisma|private-memory|\/srv\/|Unknown argument/i);
}

describe('#1695 MCP raw-fallback sites', () => {
  it.each([
    ['amalit_create_task', mutations, 'createTaskNode', { urn, name: 'Test' }],
    ['amalit_update_task', mutations, 'updateTaskNode', { urn, content: 'Test' }],
    ['amalit_create_review', mutations, 'createReviewNode', { urn, name: 'Test' }],
    ['amalit_update_review', mutations, 'updateReviewNode', { urn, content: 'Test' }],
    ['amalit_update_node_data', mutations, 'updateNodeData', { nodeUrn: urn, data: {} }],
    ['amalit_create_object', ownMutations, 'createObject', { memoryUrn, type: 'item', fields: {} }],
    ['amalit_update_object', ownMutations, 'updateObject', { ref: urn, fields: {} }],
    ['amalit_delete_object', ownMutations, 'deleteObject', { ref: urn }],
    ['amalit_replace_text', mutations, 'searchReplaceInNodes', { oldText: 'a', newText: 'b', nodeUrns: [urn] }],
  ])('%s redacts a deep Prisma failure and reports failure', async (tool, map, resolver, args) => {
    const error = failure();
    vi.spyOn(map, resolver).mockRejectedValueOnce(error);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    assertSanitized(await mcp.callTool(tool, args));
    expect(log).toHaveBeenCalledWith('[mcp] internal_fault', expect.objectContaining({ error }));
  });

  it.each([
    ['amalit_get_object', 'object', { ref: urn }],
    ['amalit_find_objects', 'findObjects', { memoryUrn, type: 'item' }],
  ])('%s redacts read/query Prisma failures', async (tool, resolver, args) => {
    vi.spyOn(ownQueries, resolver).mockRejectedValueOnce(failure());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    assertSanitized(await mcp.callTool(tool, args));
  });

  it.each(['amalit_create_parent_node', 'amalit_create_node'])('%s guards the validateLoc catch', async (tool) => {
    vi.spyOn(locValidation, 'validateLoc').mockImplementationOnce(() => { throw failure(); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    assertSanitized(await mcp.callTool(tool, { urn, name: 'Test' }));
  });

  it('the governed door guards its URN-parse catch', async () => {
    vi.spyOn(urnValidation, 'assertFullyQualifiedUrn').mockImplementationOnce(() => { throw failure(); });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    assertSanitized(await mcp.callTool('amalit_create_task', { urn, name: 'Test' }));
    expect(log).toHaveBeenCalledWith('[mcp] internal_fault', expect.objectContaining({ site: 'amalit_create_task:parseUrn' }));
  });

  it('the governed door guards its validateLoc catch', async () => {
    vi.spyOn(locValidation, 'validateLoc').mockImplementationOnce(() => { throw failure(); });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    assertSanitized(await mcp.callTool('amalit_create_task', { urn, name: 'Test' }));
    expect(log).toHaveBeenCalledWith('[mcp] internal_fault', expect.objectContaining({ site: 'amalit_create_task:validateLoc' }));
  });

  it('redacts a wrapper that retained only the Prisma message', async () => {
    vi.spyOn(mutations, 'createTaskNode').mockRejectedValueOnce(new GraphQLError(privateDetail));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    assertSanitized(await mcp.callTool('amalit_create_task', { urn, name: 'Test' }));
  });

  it('actor-neutral reads also get the registration boundary', async () => {
    vi.spyOn(db.memory, 'findMany').mockRejectedValueOnce(failure());
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    assertSanitized(await mcp.callTool('amalit_list_memories', {}));
    expect(log).toHaveBeenCalledWith('[mcp] internal_fault', expect.objectContaining({ site: 'amalit_list_memories:handler' }));
  });

  it('a GraphQL wrapper and its code cannot launder Prisma details', async () => {
    vi.spyOn(mutations, 'createTaskNode').mockRejectedValueOnce(new GraphQLError(privateDetail, {
      originalError: failure(), extensions: { code: 'BAD_USER_INPUT', debug: privateDetail },
    }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    assertSanitized(await mcp.callTool('amalit_create_task', { urn, name: 'Test' }));
  });

  it('preserves a typed domain refusal', async () => {
    vi.spyOn(mutations, 'createTaskNode').mockRejectedValueOnce(new GraphQLError('Authoring needs the required task.', { extensions: { code: 'AUTHOR_TASK_REQUIRED' } }));
    expect(await mcp.callToolText('amalit_create_task', { urn, name: 'Test' })).toBe('[author_task_required] Authoring needs the required task.');
  });

  it('real HTTP governed door redacts an actual Prisma unknown-argument failure', async () => {
    const { rawKey } = await mintUserApiKey(db, { userId, label: null, createdBy: userId, issuedVia: 'test' });
    const headers = { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const init = await fetch(`${baseUrl}/mcp`, {
      method: 'POST', headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'sanitization-1695', version: '1' } } }),
    });
    expect(init.status).toBe(200);
    await init.text();
    const sid = init.headers.get('mcp-session-id')!;
    vi.spyOn(mutations, 'createTaskNode').mockImplementationOnce(async (_parent, args) => {
      const { input } = args as { input: { memoryId: string; loc: string } };
      // Reach a REAL Prisma write validation fault at the delegated seam.
      // The door's advertised args are valid; the internal resolver is faulty.
      return db.node.create({ data: { memoryId: input.memoryId, loc: input.loc, name: 'Test', session: 'private-memory-1695' } as never });
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST', headers: { ...headers, 'mcp-session-id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'amalit_create_task', arguments: { urn, name: 'Test' } } }),
    });
    expect(response.status).toBe(200);
    const wire = await response.text();
    const data = wire.split('\n').find((line) => line.startsWith('data: '));
    assertSanitized(JSON.parse(data ? data.slice(6) : wire).result);
    expect(log).toHaveBeenCalledWith('[mcp] internal_fault', expect.objectContaining({ error: expect.any(Prisma.PrismaClientValidationError) }));
    expect(await db.node.count({ where: { memoryId, loc: 'test' } })).toBe(0);
    await fetch(`${baseUrl}/mcp`, { method: 'DELETE', headers: { ...headers, 'mcp-session-id': sid } });
  });
});

describe('#1788 five main write doors over real HTTP', () => {
  it.each([
    ['amalit_create_node', { urn: `hrn:node:${memoryUrn}:new`, name: 'New' }],
    ['amalit_create_parent_node', { urn: `hrn:node:${memoryUrn}:new`, name: 'New' }],
    ['amalit_update_node', { urn, name: 'Changed' }],
    ['amalit_delete_node', { urn }],
    ['amalit_move_node', { urn, targetUrn: `hrn:node:${memoryUrn}:moved` }],
  ])('%s redacts a database-trigger failure at the actual write', async (tool, args) => {
    await db.node.create({ data: { id: generateId(), memoryId, loc: 'test', name: 'Original' } });
    const { rawKey } = await mintUserApiKey(db, { userId, label: null, createdBy: userId, issuedVia: 'test' });
    const headers = { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const init = await fetch(`${baseUrl}/mcp`, {
      method: 'POST', headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'five-doors-1788', version: '1' } } }),
    });
    expect(init.status).toBe(200);
    await init.text();
    const sid = init.headers.get('mcp-session-id')!;
    // This is the independent QA fault schedule: no resolver/Prisma mocks.
    await db.$executeRawUnsafe(`CREATE FUNCTION fail_node_write_1788() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'LEAKMARK secret table nodes private-detail-1788'; END $$`);
    await db.$executeRawUnsafe('CREATE TRIGGER fail_node_write_1788 BEFORE INSERT OR UPDATE OR DELETE ON nodes FOR EACH ROW EXECUTE FUNCTION fail_node_write_1788()');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST', headers: { ...headers, 'mcp-session-id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } }),
      });
      expect(response.status).toBe(200);
      const wire = await response.text();
      const data = wire.split('\n').find((line) => line.startsWith('data: '));
      const result = JSON.parse(data ? data.slice(6) : wire).result;
      assertSanitized(result);
      expect(JSON.stringify(result)).not.toMatch(/LEAKMARK|private-detail|ConnectorError|PostgresError|P0001/);
      expect(log).toHaveBeenCalledWith('[mcp] internal_fault', expect.objectContaining({
        error: expect.any(Prisma.PrismaClientUnknownRequestError),
        site: `${tool}:handler`,
      }));
      expect(await db.node.findMany({ where: { memoryId }, select: { loc: true, name: true, deletedAt: true } })).toEqual([{ loc: 'test', name: 'Original', deletedAt: null }]);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER fail_node_write_1788 ON nodes');
      await db.$executeRawUnsafe('DROP FUNCTION fail_node_write_1788()');
      await fetch(`${baseUrl}/mcp`, { method: 'DELETE', headers: { ...headers, 'mcp-session-id': sid } });
    }
  });
});
