/**
 * Two pins on the per-call judgment of an open MCP connection's App in focus (cor:acl:090:02, cor:acl:020:01; built
 * by #8844, `rejudgeAppFocus`). Crosses the real HTTP + SDK boundary, since only a transport that outlives the request
 * keeps anything from one call to the next.
 *
 * 1. Dropping the App in focus resets `auth.organizationId` to the credential's. That is the organization taken from
 *    the App, not one the person chose: their choice is the connection's explicit selection (`amalit_set_active_org`,
 *    `activeOrgId` in server.ts, and its stored row), which the drop must leave as it is.
 * 2. The MCP surface has no resources and no prompts: tools are its only readers, and the per-call judgment runs
 *    before every request on an open session (transportRegistry.ts, `rejudgeConnectionAppFocus`, before
 *    `handleRequest`; pinned across the read and write tools in `mcpSessionPerCallAccess.test.ts`). So no reader holds
 *    a copy of `auth.appId` that could outlive a removed membership. The server is built once per connection with one
 *    capability set for every principal, so one person's connection shows it. If a resource or a prompt is ever
 *    registered, the capability check and the list and get/read cases here fail (the SDK installs no subscribe
 *    handler, so those two cases only show the methods answer nothing): the new reader must then show it reads
 *    `auth.appId` live, with its own pin in `mcpSessionPerCallAccess.test.ts` (remove the member, read it: refused).
 *    The long-lived GET stream is the one route the judgment skips by design (it dispatches nothing): a server push on
 *    it that carries content would need the same pin. The last describe below pins that it carries none today.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = await createServerOnCleanDb();
  server = createHttpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });
beforeEach(async () => { await cleanDb(db); });

type RpcMessage = { result?: { content?: Array<{ text?: string }>; capabilities?: Record<string, unknown> }; error?: { code: number; message: string } };
let nextId = 1;
async function rpc(token: string, method: string, params: Record<string, unknown>, sessionId?: string, clientId?: string): Promise<{ status: number; msg: RpcMessage; sessionId: string | null }> {
  const headers: Record<string, string> = { accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  if (clientId) headers['x-amalit-client-id'] = clientId;
  const id = nextId++;
  const res = await fetch(`${baseUrl}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
  const raw = await res.text();
  // The answer to THIS request (a notification on the same stream carries no id).
  const messages = (raw.includes('data: ') ? raw.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)) : [raw])
    .map((m) => JSON.parse(m) as RpcMessage & { id?: number });
  const msg = messages.find((m) => m.id === id);
  if (!msg) throw new Error(`no answer to request ${id} in: ${raw.slice(0, 300)}`);
  return { status: res.status, msg, sessionId: res.headers.get('mcp-session-id') };
}
const INIT = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'live-readers', version: '1' } };
async function open(token: string, clientId?: string): Promise<{ sid: string; capabilities: Record<string, unknown> }> {
  const r = await rpc(token, 'initialize', INIT, undefined, clientId);
  expect(r.status).toBe(200);
  return { sid: r.sessionId!, capabilities: r.msg.result?.capabilities ?? {} };
}
async function call(token: string, sid: string, name: string, args: Record<string, unknown>, clientId?: string): Promise<string> {
  const { msg } = await rpc(token, 'tools/call', { name, arguments: args }, sid, clientId);
  return msg.result?.content?.map((c) => c.text ?? '').join('\n') ?? `ERROR ${msg.error?.message}`;
}
const activeOrgLine = async (token: string, sid: string, clientId?: string) =>
  (await call(token, sid, 'amalit_server_info', {}, clientId)).split('\n').find((l) => l.startsWith('active organization:'));

/**
 * A person in one App of organization A, and a READER of A, B and C. The App rung of the active-organization ladder
 * counts only for a member of the App's organization; READER there does not make them take part in the App, so
 * leaving it drops the focus. With no App in focus and no selection their active organization is unresolved: a line
 * that names B can then only come from their choice.
 */
async function rig() {
  const s = generateId().slice(-8);
  const mkOrg = (t: string) => db.organization.create({ data: { id: generateId(), name: `${t}-${s}`, urn: `${t}-${s}.example` } });
  const [orgA, orgB, orgC] = [await mkOrg('lra'), await mkOrg('lrb'), await mkOrg('lrc')];
  const person = await db.user.create({ data: { id: generateId(), githubId: 29_500_000 + Math.floor(Math.random() * 1e6), githubUsername: `lr-${s}`, roles: ['READER'] } });
  for (const o of [orgA, orgB, orgC]) await db.orgMember.create({ data: { organizationId: o.id, userId: person.id, role: 'READER' } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: orgA.id, name: 'LR', urn: `${orgA.urn}:lr` } });
  await db.appMember.create({ data: { appId: app.id, userId: person.id, role: 'member' } });
  const token = await signJwt({ sub: person.id, githubId: person.githubId!, githubUsername: person.githubUsername!, roles: ['READER'] });
  const leave = () => (resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<unknown>>).removeAppMember!(
    {}, { appRef: app.id, userRef: person.id }, { db, userId: person.id, roles: ['READER'] } as Context);
  return { orgA, orgB, person, app, token, leave };
}

describe('a dropped App focus leaves the organization the person chose (F1)', () => {
  it('the App outranks the choice while held; once dropped, the choice decides, in the open session and in the store', async () => {
    const r = await rig();
    const clientId = `live-readers-${generateId().slice(-6)}`;
    const { sid } = await open(r.token, clientId);
    expect(await call(r.token, sid, 'amalit_set_active_org', { org: `ama:org:${r.orgB.urn}` }, clientId)).toMatch(/^Active organization set to .* and stored for this client\./);
    // The one App they take part in is in focus by default, and its organization outranks the choice.
    expect(await activeOrgLine(r.token, sid, clientId)).toBe(`active organization: ama:org:${r.orgA.urn} (via app)`);

    await r.leave();

    // The next call drops the focus and resets auth.organizationId to the credential's (none, on a JWT): the choice stays.
    expect(await activeOrgLine(r.token, sid, clientId)).toBe(`active organization: ama:org:${r.orgB.urn} (via selection)`);
    const stored = await db.mcpSessionState.findUnique({ where: { userId_clientKey: { userId: r.person.id, clientKey: clientId } } });
    expect(stored?.organizationId).toBe(r.orgB.id);
    // The same client reconnecting restores it.
    const again = await open(r.token, clientId);
    expect(await activeOrgLine(r.token, again.sid, clientId)).toBe(`active organization: ama:org:${r.orgB.urn} (via selection)`);
  });

  it('control: with no choice made, the same drop leaves the organization unresolved (the line above came from the choice)', async () => {
    const r = await rig();
    const { sid } = await open(r.token);
    expect(await activeOrgLine(r.token, sid)).toBe(`active organization: ama:org:${r.orgA.urn} (via app)`);
    await r.leave();
    expect(await activeOrgLine(r.token, sid)).toMatch(/^active organization: unresolved — 3 memberships and none selected/);
  });
});

/** Every resource and prompt method of the MCP protocol, and completion, with the arguments a caller would send. */
const RESOURCE_AND_PROMPT_METHODS: Array<[string, Record<string, unknown>]> = [
  ['resources/list', {}],
  ['resources/templates/list', {}],
  ['resources/read', { uri: 'amalit://anything' }],
  ['resources/subscribe', { uri: 'amalit://anything' }],
  ['resources/unsubscribe', { uri: 'amalit://anything' }],
  ['prompts/list', {}],
  ['prompts/get', { name: 'anything', arguments: {} }],
  // Completion serves prompt and resource arguments.
  ['completion/complete', { ref: { type: 'ref/prompt', name: 'anything' }, argument: { name: 'a', value: '' } }],
];
const METHOD_NOT_FOUND = -32601;

describe('the MCP surface has no resource and no prompt readers (F2)', () => {
  it('a connection is offered tools only', async () => {
    const r = await rig();
    const { capabilities } = await open(r.token);
    expect(Object.keys(capabilities).sort()).toEqual(['tools']);
  });

  for (const [method, params] of RESOURCE_AND_PROMPT_METHODS) {
    it(`${method} answers method-not-found, before and after the member is removed`, async () => {
      const r = await rig();
      const { sid } = await open(r.token);
      const before = await rpc(r.token, method, params, sid);
      expect(before.msg.result, method).toBeUndefined();
      expect(before.msg.error?.code, method).toBe(METHOD_NOT_FOUND);
      await r.leave();
      expect(await db.appMember.count({ where: { appId: r.app.id, userId: r.person.id } })).toBe(0);
      // The removal took effect on this session: the same session still answers, and (below) the App's organization
      // no longer leads its ladder, so the focus was dropped.
      const after = await rpc(r.token, method, params, sid);
      expect(after.msg.result, method).toBeUndefined();
      expect(after.msg.error?.code, method).toBe(METHOD_NOT_FOUND);
      expect(await activeOrgLine(r.token, sid)).toMatch(/^active organization: unresolved/);
    });
  }
});

/**
 * The SSE events of a GET stream's text that carry a payload: a `data:` line with something after it. A keep-alive is a comment
 * line (`: ...`), and a priming event may carry an empty `data:` line; neither is content.
 */
function contentEvents(text: string): string[] {
  return text.split(/\r?\n\r?\n/).flatMap((event) => {
    const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
    return data === '' ? [] : [data];
  });
}

/**
 * Open the session's GET stream and collect what it delivers until `stop()`; the first read waits for the headers.
 * `endedEarly()` says the stream closed or broke before `stop()` (an ended stream delivers nothing, which would pass a
 * "delivers no payload" pin for the wrong reason, #8975 F1).
 */
async function openGetStream(token: string, sid: string) {
  const abort = new AbortController();
  const res = await fetch(`${baseUrl}/mcp`, { method: 'GET', headers: { accept: 'text/event-stream', authorization: `Bearer ${token}`, 'mcp-session-id': sid }, signal: abort.signal });
  let text = '';
  let stopping = false;
  let endedEarly = false;
  const reading = (async () => {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          endedEarly = !stopping;
          return;
        }
        text += decoder.decode(value, { stream: true });
      }
    } catch {
      endedEarly = !stopping; // an abort by stop() is the only expected end
    }
  })();
  return {
    status: res.status,
    contentType: res.headers.get('content-type') ?? '',
    received: () => text,
    endedEarly: () => endedEarly,
    stop: async () => {
      stopping = true;
      abort.abort();
      await reading;
    },
  };
}

describe('the long-lived GET stream carries no content (the one route the per-call judgment skips)', () => {
  it('the reader recognises content and not a keep-alive (control for the pin below)', () => {
    expect(contentEvents(': keep-alive\n\n')).toEqual([]);
    expect(contentEvents('id: 1\ndata:\n\n')).toEqual([]);
    expect(contentEvents('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/x"}\n\n')).toEqual(['{"jsonrpc":"2.0","method":"notifications/x"}']);
  });

  it('opened on a session whose member has just been removed, and through calls on it, it delivers no event with a payload', async () => {
    const r = await rig();
    const { sid } = await open(r.token);
    const stream = await openGetStream(r.token, sid);
    expect(stream.status).toBe(200);
    expect(stream.contentType).toContain('text/event-stream');
    await r.leave();
    // The calls that follow drop the focus and read through the tools; whatever the server pushes meanwhile would land here.
    expect(await activeOrgLine(r.token, sid)).toMatch(/^active organization: unresolved/);
    expect(await call(r.token, sid, 'amalit_server_info', {})).not.toMatch(/^ERROR/);
    await new Promise((resolve) => setTimeout(resolve, 750));
    const seen = stream.received();
    const endedEarly = stream.endedEarly(); // read BEFORE stop(): the pin below means nothing on a stream that has already ended
    await stream.stop();
    expect(endedEarly, 'the GET stream was still open when the wait ended (an ended stream delivers nothing)').toBe(false);
    expect(contentEvents(seen), `the GET stream delivered: ${seen.slice(0, 300)}`).toEqual([]);
  }, 30_000);
});
