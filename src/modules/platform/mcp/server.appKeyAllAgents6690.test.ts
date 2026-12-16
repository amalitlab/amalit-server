/**
 * #6690 over the REAL MCP HTTP transport (`handleMcpRequest`): an organization App's key reads the system memory of
 * every installed, licensed Agent (cor:acl:010:01), but not on a request that names a session (cor:acl:010:04). A
 * persistent transport opened WITHOUT a session carries a later request's session in `auth.requestSession`, not in
 * `auth.sessionId`, so the fold must read `requestSession` too (hadron-server#6841, Rico's security P2). Same answer
 * as an unknown memory when refused.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../auth/middleware/auth.js';
import { sessionKeyCache } from '../../core/lib/sessionKeyCache.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';


let server: Server;
let baseUrl: string;
let appId: string;
let agentId: string;
let orgUrn: string;
let key: string;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });
afterEach(() => sessionKeyCache.clear());

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const s = generateId().toLowerCase().slice(-8);
  orgUrn = `w6690-${s}.test`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'w6690', urn: orgUrn } });
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'A', urn: `${orgUrn}:a` } })).id;
  appId = (await db.app.create({
    data: { id: generateId(), organizationId: org.id, name: 'X', urn: `${orgUrn}:x`, identifyUserMethod: 'USER_ID', createUserPermission: 'IMPLICIT' },
  })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  key = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(key), keyPreview: key.slice(-4), label: 'k' } });
});

async function gql(query: string, variables: Record<string, unknown>, opts: { session?: string; operationKey?: string } = {}) {
  const res = await fetch(`${baseUrl}/graphql`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', authorization: `Bearer ${key}`,
      ...(opts.session ? { 'x-hadron-session': opts.session } : {}),
      ...(opts.operationKey ? { 'x-hadron-operation-key': opts.operationKey } : {}),
    },
    body: JSON.stringify({ query, variables }),
  });
  return (await res.json()) as { data?: Record<string, any>; errors?: Array<{ message: string }> };
}

async function startSession(user: string, operationKey?: string) {
  const out = await gql(
    'mutation($a: ID!, $u: String) { startAgentSession(agentRef: $a, externalUserId: $u) { id memoryId } }',
    { a: agentId, u: user }, { operationKey },
  );
  expect(out.errors).toBeUndefined();
  return out.data!.startAgentSession as { id: string; memoryId: string };
}

const initializeBody = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'w6690', version: '1.0.0' } },
};
async function post(body: unknown, opts: { mcpSession?: string; hadronSession?: string }) {
  const headers: Record<string, string> = {
    accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${key}`,
  };
  if (opts.mcpSession) headers['mcp-session-id'] = opts.mcpSession;
  if (opts.hadronSession) headers['x-hadron-session'] = opts.hadronSession;
  return fetch(`${baseUrl}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
}
/** Open a transport bound (at initialize) to `hadronSession`, or to none. */
async function open(hadronSession: string | undefined): Promise<string> {
  const res = await post(initializeBody, { hadronSession });
  expect(res.status).toBe(200);
  const id = res.headers.get('mcp-session-id')!;
  await res.text();
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { mcpSession: id, hadronSession });
  return id;
}
let rpc = 10;
async function call(mcpSession: string, name: string, args: Record<string, unknown>, hadronSession?: string) {
  const res = await post({ jsonrpc: '2.0', id: rpc++, method: 'tools/call', params: { name, arguments: args } }, { mcpSession, hadronSession });
  expect(res.status).toBe(200);
  const raw = await res.text();
  const data = raw.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? raw;
  return (JSON.parse(data).result?.content?.[0]?.text ?? '') as string;
}
const getNode = (t: string, urn: string, header?: string) => call(t, 'hadron_get_node', { urn }, header);

/** hadron_get_node's answer for a memory that does not exist, with its URN swapped for `urn`. */
async function unknownAnswer(t: string, urn: string, header?: string) {
  const ghost = `${orgUrn}:ghost${generateId().toLowerCase().slice(-6)}`;
  return (await getNode(t, `hrn:node:${ghost}:diary`, header)).split(ghost).join(urn);
}

const gqlNode = (nodeUrn: string, session: string) =>
  gql('query($r: ID!) { node(ref: $r) { content } }', { r: nodeUrn }, { session });

let secondNode: { urn: string; nodeUrn: string; marker: string };

beforeEach(async () => {
  const org = await db.organization.findFirstOrThrow({ where: { urn: orgUrn } });
  const marker = `w6690-${generateId().toLowerCase().slice(-10)}`;
  const sys = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'second-def', urn: `${orgUrn}:second-def`, organizationId: org.id } });
  const second = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'B', urn: `${orgUrn}:b`, systemMemoryId: sys.id } });
  await db.appAgent.create({ data: { appId, agentId: second.id } });
  await db.node.create({ data: { id: generateId(), memoryId: sys.id, loc: 'diary', name: 'Diary', content: marker, abstract: null, data: null } as never });
  secondNode = { urn: sys.urn, nodeUrn: `hrn:node:${sys.urn}:diary`, marker };
});

describe('#6690 the App key reads the second Agent\'s definition over MCP, except on a request that names a session', () => {
  it('a transport opened without a session reads it; the same transport refuses it once a request names a live session', async () => {
    const s = await startSession('mia');
    const t = await open(undefined);
    expect(await getNode(t, secondNode.nodeUrn)).toContain(secondNode.marker);
    const named = await getNode(t, secondNode.nodeUrn, s.id);
    expect(named).not.toContain(secondNode.marker);
    expect(named).toBe(await unknownAnswer(t, secondNode.urn, s.id));
    // and it reads again on the next request that names none
    expect(await getNode(t, secondNode.nodeUrn)).toContain(secondNode.marker);
  });

  it('a request that names a session the key may not bind refuses it too (a refused binding)', async () => {
    const t = await open(undefined);
    const ghost = generateId();
    const refused = await getNode(t, secondNode.nodeUrn, ghost);
    expect(refused).not.toContain(secondNode.marker);
  });
});
