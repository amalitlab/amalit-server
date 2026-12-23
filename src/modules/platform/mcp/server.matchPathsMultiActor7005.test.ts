/**
 * #7005 item 11 — `amalit_match_paths` is actor-neutral (cor:api:020:01): a connection that carries two workers' sessions
 * is not asked which of them is calling. The call names no `session` and gets an answer, over the real Streamable HTTP
 * transport, where the shared-connection registry lives.
 *
 * #7367 — no MCP tool binds a worker since #3082, so no call can make a connection ambiguous. The two bindings are
 * recorded on the registry directly; the write control shows the gate then treats the connection as ambiguous.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { serveEveryAgent } from '../test/servedBootPrompt.js';
import { startWorkerSessionGql } from '../test/startWorkerSessionGql.js';
import { generateId } from '../../../shared/lib/id.js';
import { mintUserApiKey } from '../../auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';
import { rememberConnectionBinding } from '../../../composition/mcp/transportRegistry.js';

let server: Server;
let baseUrl: string;
let token: string;
const MEMORY_URN = 'neutral7005.example:team-shared';

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });

let userId: string;
let appId: string;
let workerIds: string[];
let agentId: string;
beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Neutral 7005', urn: 'neutral7005.example' } });
  const user = await db.user.create({ data: { githubId: 700501, githubUsername: 'neutral-7005', handle: 'neutral-7005', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  const agent = await db.agent.create({ data: { id: generateId(), urn: 'neutral7005.example:engineer', name: 'engineer', organizationId: org.id } });
  const app = await db.app.create({ data: { id: generateId(), name: 'Team', urn: 'neutral7005.example:team', organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'owner' } });
  const memory = await db.memory.create({ data: {
    id: generateId(), urn: MEMORY_URN, name: 'team-shared', class: 'app',
    appId: app.id, organizationId: org.id, sharedMemoryOfAgentId: agent.id,
  } });
  await db.node.create({ data: {
    id: generateId(), memoryId: memory.id, loc: 'review:dart', name: 'Dart gate',
    properties: { appliesWhen: { changedPathGlobs: ['**/*.dart'] } },
  } });
  userId = user.id;
  appId = app.id;
  agentId = agent.id;
  workerIds = [];
  for (const name of ['Iris', 'Dara']) {
    workerIds.push((await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name, slug: name.toLowerCase() } })).id);
  }
  ({ rawKey: token } = await mintUserApiKey(db, { userId: user.id, label: null, createdBy: user.id, issuedVia: 'test' }));
  await serveEveryAgent(db);
});

describe('#7005 amalit_match_paths on a connection carrying two workers', () => {
  it('asks for no session and answers', async () => {
    const h = { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const init = await fetch(`${baseUrl}/mcp`, {
      method: 'POST', headers: h,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: '7005', version: '1' } } }),
    });
    expect(init.status).toBe(200);
    const sid = init.headers.get('mcp-session-id')!;
    let id = 10;
    const call = async (name: string, args: Record<string, unknown>) => {
      const requestId = id++;
      const res = await fetch(`${baseUrl}/mcp`, {
        method: 'POST', headers: { ...h, 'mcp-session-id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method: 'tools/call', params: { name, arguments: args } }),
      });
      expect(res.status).toBe(200);
      // The reply to this call is a JSON-RPC message with its id, bare or on a `data:` line of an event stream that may
      // carry other messages first.
      const raw = await res.text();
      const lines = raw.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice('data: '.length));
      const messages = (lines.length > 0 ? lines : [raw]).map((message) => JSON.parse(message) as {
        id?: number;
        result?: { isError?: boolean; content: Array<{ text: string }> };
        error?: { code: number; message: string };
      });
      const reply = messages.find((message) => message.id === requestId);
      const result = reply?.result;
      if (!result) throw new Error(`${name} answered no result: ${JSON.stringify(reply?.error ?? raw)}`);
      return { isError: result.isError === true, text: result.content[0].text };
    };
    try {
      for (const workerId of workerIds) {
        const session = await startWorkerSessionGql({ workerRef: workerId, userId, appId });
        rememberConnectionBinding(sid, session, { workerId, agentId });
      }
      // Control: the connection really is ambiguous, so a tool that acts for someone refuses a call naming no session.
      const write = await call('amalit_create_node', { urn: `hrn:node:${MEMORY_URN}:note`, name: 'Note' });
      expect(write.isError).toBe(true);
      expect(write.text).toContain('[session_ambiguous]');

      const out = await call('amalit_match_paths', { memoryUrn: `hrn:mem:${MEMORY_URN}`, paths: ['lib/a.dart'] });
      expect(out.isError).toBe(false);
      expect(out.text).toContain('Found 1 node(s)');
      expect(out.text).toContain('Dart gate');
    } finally {
      // Ending the transport drops the bindings recorded above from the process-wide registry.
      const closed = await fetch(`${baseUrl}/mcp`, { method: 'DELETE', headers: { ...h, 'mcp-session-id': sid } });
      expect(closed.status).toBe(200);
    }
  });
});
