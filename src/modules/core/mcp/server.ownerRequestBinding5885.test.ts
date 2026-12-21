/** #5885: the CURRENT request's session binding survives the real MCP delegation boundary. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { createServer } from '../../../composition/server.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolveAppForRequest } from '../../auth/auth/user-app-resolution.js';
import { hashUserApiKey, USER_API_KEY_PREFIX } from '../../auth/middleware/auth.js';

let server: Server, url: string, token: string, nodeId: string, urn: string, sessionId: string, agentId: string, userId: string;
let rpc = 1;
beforeAll(async () => {
  await cleanDb(db);
  server = createHttpServer(await createServer());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
afterAll(async () => {
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise<void>(resolve => server.close(() => resolve()));
});
beforeEach(async () => {
  await cleanDb(db);
  const user = await db.user.create({ data: { handle: `owner5885${generateId().slice(-8)}` } }); userId = user.id;
  const agent = await db.agent.create({ data: { name: 'agent', urn: `key5885:agent`, ownerUserId: userId } }); agentId = agent.id;
  const app = await db.app.create({ data: { name: 'app', urn: 'key5885:app', ownerUserId: userId } });
  await createDbAppAgent(db, app.id, agent.id);
  await createDbAppMember(db, app.id, userId, 'owner');
  expect(await resolveAppForRequest(userId, db)).toMatchObject({ kind: 'resolved', appId: app.id });
  const memory = await db.memory.create({ data: { id: generateId(), urn: 'key5885:personal', name: 'personal', class: 'personal', userId, ownerUserId: userId, appId: app.id, userMemoryOfAgentId: agentId } });
  const node = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'bound', name: 'bound', data: { k: 'before' } } });
  nodeId = node.id; urn = `hrn:node:${memory.urn}:bound`;
  await db.agentSubscription.create({ data: { userId, agentId, activatedAt: new Date(), revokedAt: new Date() } });
  sessionId = generateId();
  await db.session.create({ data: { id: sessionId, appId: app.id, userId, agentId, memoryId: memory.id } });
  token = USER_API_KEY_PREFIX + randomBytes(32).toString('hex');
  await db.userApiKey.create({ data: { userId, keyHash: hashUserApiKey(token), keyPreview: token.slice(-4), oauthScopes: [] } });
});
async function post(body: unknown, transport?: string, namedSession?: string) {
  return fetch(url, { method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${token}`,
    ...(transport ? { 'mcp-session-id': transport } : {}), ...(namedSession ? { 'x-hadron-session': namedSession } : {}) }, body: JSON.stringify(body) });
}
async function open() {
  const response = await post({ jsonrpc: '2.0', id: rpc++, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'key5885', version: '1' } } });
  expect(response.status).toBe(200); await response.text();
  const transport = response.headers.get('mcp-session-id'); expect(transport).toBeTruthy();
  const ready = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, transport!); await ready.text();
  return transport!;
}
async function update(transport: string, value: string, namedSession?: string) {
  const response = await post({ jsonrpc: '2.0', id: rpc++, method: 'tools/call', params: { name: 'amalit_update_node_data', arguments: { nodeUrn: urn, data: { k: value } } } }, transport, namedSession);
  const raw = await response.text();
  const body = JSON.parse(raw.split('\n').find(line => line.startsWith('data:'))?.slice(5) ?? raw);
  return { status: response.status, text: body.result?.content?.[0]?.text ?? '', error: body.error };
}
const state = async () => ({ data: (await db.node.findUniqueOrThrow({ where: { id: nodeId } })).data, revisions: await db.nodeRevision.count({ where: { nodeId } }) });

describe('#5885 real hdr_user MCP transport', () => {
  it('request-only bound session revoked: refuses without writing; unbound owner succeeds; live binding succeeds', async () => {
    const transport = await open(); // no session on initialization
    const before = await state();
    const refused = await update(transport, 'revoked', sessionId);
    expect(refused.text).not.toContain('Node data merged');
    expect(await state()).toEqual(before);
    const direct = await update(transport, 'direct');
    expect(direct.text).toContain('Node data merged');
    await db.agentSubscription.update({ where: { userId_agentId: { userId, agentId } }, data: { revokedAt: null } });
    const live = await update(transport, 'live', sessionId);
    expect(live.text).toContain('Node data merged');
    expect((await state()).data).toEqual({ k: 'live' });
  }, 30000);
  it('the same real key and node allow an unbound owner and a live request-only session', async () => {
    const transport = await open();
    const direct = await update(transport, 'direct');
    expect(direct.text).toContain('Node data merged');
    await db.agentSubscription.update({ where: { userId_agentId: { userId, agentId } }, data: { revokedAt: null } });
    const live = await update(transport, 'live', sessionId);
    expect(live.text).toContain('Node data merged');
    expect((await state()).data).toEqual({ k: 'live' });
  }, 30000);
  it('request-refused session revoked: refuses without changing data or revision', async () => {
    const transport = await open();
    const before = await state();
    const refused = await update(transport, 'refused', generateId());
    expect(refused.text).not.toContain('Node data merged');
    expect(await state()).toEqual(before);
  }, 30000);
});
