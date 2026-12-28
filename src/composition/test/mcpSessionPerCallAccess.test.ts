/**
 * An open MCP session judges each read as the caller is now (hadron-internal#275; cor:acl:090:02, cor:acl:010:04 S6b).
 *
 * Crosses the real HTTP + SDK boundary: only a transport that outlives the request can keep anything from one call to the next.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { activeAppByMcpSession } from '../mcp/transportRegistry.js';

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
afterEach(() => { vi.restoreAllMocks(); });

let nextId = 1;
async function mcp(token: string, body: Record<string, unknown>, sessionId?: string, clientId?: string): Promise<{ status: number; text: string; sessionId: string | null }> {
  const headers: Record<string, string> = { accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  if (clientId) headers['x-amalit-client-id'] = clientId;
  const res = await fetch(`${baseUrl}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, ...body }) });
  return { status: res.status, text: await res.text(), sessionId: res.headers.get('mcp-session-id') };
}
async function open(token: string, clientId?: string): Promise<string> {
  const r = await mcp(token, { method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'per-call', version: '1' } } }, undefined, clientId);
  expect(r.status).toBe(200);
  return r.sessionId!;
}
/** The tool result's text, from the SSE or JSON body. */
function resultText(raw: string): string {
  const line = raw.split('\n').find((l) => l.startsWith('data: ')) ?? raw;
  const msg = JSON.parse(line.replace(/^data: /, '')) as { result?: { content?: Array<{ text?: string }> }; error?: { message: string } };
  return msg.result?.content?.map((c) => c.text ?? '').join('\n') ?? `ERROR ${msg.error?.message}`;
}
const call = async (token: string, sessionId: string, name: string, args: Record<string, unknown>, clientId?: string): Promise<string> =>
  resultText((await mcp(token, { method: 'tools/call', params: { name, arguments: args } }, sessionId, clientId)).text);

/** The member leaves the App through the real mutation (self-leave), as the QA probe did. */
const leave = (r: { app: { id: string }; member: { id: string } }) =>
  (resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<unknown>>).removeAppMember!(
    {}, { appRef: r.app.id, userRef: r.member.id }, { db, userId: r.member.id, roles: ['READER'] } as Context);

async function rig() {
  const s = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: `pc-${s}`, urn: `pc-${s}.example` } });
  const owner = await db.user.create({ data: { id: generateId(), githubId: 27_500_000 + Math.floor(Math.random() * 1e6), githubUsername: `pc-owner-${s}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
  const member = await db.user.create({ data: { id: generateId(), githubId: 28_500_000 + Math.floor(Math.random() * 1e6), githubUsername: `pc-member-${s}`, roles: ['READER'] } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'PC', urn: `${org.urn}:pc` } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:pc-shared`, name: 'pc shared', class: 'app', appId: app.id } });
  const node = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'notes:secret', name: 'PerCallSecret', content: 'only a current member reads this' } });
  const token = await signJwt({ sub: member.id, githubId: member.githubId!, githubUsername: member.githubUsername!, roles: ['READER'] });
  return { org, owner, member, app, memory, token, nodeId: node.id, nodeUrn: `hrn:node:${memory.urn}:notes:secret` };
}


type Scenario = { name: string; setup: () => Promise<{ token: string; nodeUrn: string; revoke: () => Promise<unknown>; selectApp?: string }> };
async function base(tag: string) {
  const s = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: `${tag}-${s}`, urn: `${tag}-${s}.example` } });
  const user = await db.user.create({ data: { id: generateId(), githubId: Math.floor(Math.random() * 1e8), githubUsername: `${tag}-u-${s}`, roles: ['READER'] } });
  const token = await signJwt({ sub: user.id, githubId: user.githubId!, githubUsername: user.githubUsername!, roles: ['READER'] });
  const mem = async (o: { id: string; urn: string }, extra: Record<string, unknown>) => {
    const m = await db.memory.create({ data: { id: generateId(), organizationId: o.id, urn: `${o.urn}:m-${generateId().slice(-6)}`, name: 'm', ...extra } as never });
    await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'n', name: 'N', content: 'x' } });
    return { m, nodeUrn: `hrn:node:${m.urn}:n` };
  };
  return { s, org, user, token, mem };
}
const scenarios: Scenario[] = [
  { name: 'an App member, the one App in focus by default', setup: async () => { const r = await rig(); return { token: r.token, nodeUrn: r.nodeUrn, revoke: () => leave(r) }; } },
  { name: 'an App member of two Apps, this one selected in the session', setup: async () => {
    const r = await rig();
    const app2 = await db.app.create({ data: { id: generateId(), organizationId: r.org.id, name: 'PC2', urn: `${r.org.urn}:pc2` } });
    await db.appMember.create({ data: { appId: app2.id, userId: r.member.id, role: 'member' } });
    return { token: r.token, nodeUrn: r.nodeUrn, selectApp: `hrn:app:${r.app.urn}`, revoke: () => leave(r) }; } },
  { name: 'an App member removed by the App\'s manager (not a self-leave)', setup: async () => {
    const r = await rig();
    return { token: r.token, nodeUrn: r.nodeUrn, revoke: () => (resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<unknown>>).removeAppMember!(
      {}, { appRef: r.app.id, userRef: r.member.id }, { db, userId: r.owner.id, roles: ['READER'] } as Context) }; } },
  { name: 'an App member whose App was uninstalled', setup: async () => {
    const r = await rig();
    return { token: r.token, nodeUrn: r.nodeUrn, revoke: () => db.app.update({ where: { id: r.app.id }, data: { uninstalledAt: new Date() } }) }; } },
  { name: 'an organization member (removed), organization knowledge', setup: async () => {
    const b = await base('om'); const om = await db.orgMember.create({ data: { organizationId: b.org.id, userId: b.user.id, role: 'READER' } });
    const { nodeUrn } = await b.mem(b.org, { class: 'knowledge', visibility: 'ORGANIZATION' });
    return { token: b.token, nodeUrn, revoke: () => db.orgMember.update({ where: { id: om.id }, data: { deletedAt: new Date() } }) }; } },
  { name: 'a subscription of their organization (ended)', setup: async () => {
    const b = await base('sub'); await db.orgMember.create({ data: { organizationId: b.org.id, userId: b.user.id, role: 'READER' } });
    const pub = await db.organization.create({ data: { id: generateId(), name: `pub-${b.s}`, urn: `pub-${b.s}.example` } });
    const { m, nodeUrn } = await b.mem(pub, { class: 'knowledge', visibility: 'ORGANIZATION' });
    const sub = await db.memorySubscription.create({ data: { memoryId: m.id, organizationId: b.org.id, activated: true } });
    return { token: b.token, nodeUrn, revoke: () => db.memorySubscription.update({ where: { id: sub.id }, data: { deletedAt: new Date() } }) }; } },
  { name: 'a memory member (removed)', setup: async () => {
    const b = await base('mm');
    const { m, nodeUrn } = await b.mem(b.org, { class: 'group', visibility: 'GROUP' });
    await db.memoryMember.create({ data: { memoryId: m.id, userId: b.user.id, role: 'reader' } });
    return { token: b.token, nodeUrn, revoke: () => db.memoryMember.delete({ where: { memoryId_userId: { memoryId: m.id, userId: b.user.id } } }) }; } },
];

const REFUSED = 'Memory not found.';

describe('an open MCP session judges each read as the caller is now (#275)', () => {
  for (const sc of scenarios) {
    it(`${sc.name}: the same session's next read is refused exactly as a new session's`, async () => {
      const x = await sc.setup();
      const sid = await open(x.token);
      if (x.selectApp) expect(await call(x.token, sid, 'amalit_set_active_app', { app: x.selectApp })).toContain('Active App set to');
      expect(await call(x.token, sid, 'amalit_get_node', { urn: x.nodeUrn })).toContain(x.nodeUrn);
      await x.revoke();
      const fresh = await call(x.token, await open(x.token), 'amalit_get_node', { urn: x.nodeUrn });
      expect(fresh).toBe(REFUSED);
      expect(await call(x.token, sid, 'amalit_get_node', { urn: x.nodeUrn })).toBe(fresh);
    });
  }

  it('every read tool, not one: get_nodes, find_nodes, list_nodes and search answer the open session as a new one', async () => {
    const r = await rig();
    const sid = await open(r.token);
    const memoryUrn = `hrn:mem:${r.memory.urn}`;
    const reads: Array<[string, Record<string, unknown>]> = [
      ['amalit_get_node', { urn: r.nodeUrn }],
      ['amalit_get_nodes', { refs: [r.nodeUrn] }],
      ['amalit_find_nodes', { query: 'PerCallSecret', memoryUrn }],
      ['amalit_list_nodes', { memoryUrn }],
      ['amalit_search', { query: 'PerCallSecret' }],
      ['amalit_list_memories', {}],
    ];
    for (const [tool, args] of reads) expect(await call(r.token, sid, tool, args), `${tool} before`).toContain(`${r.memory.urn}`);
    await leave(r);
    const fresh = await open(r.token);
    for (const [tool, args] of reads) {
      const now = await call(r.token, fresh, tool, args);
      // The query text and a refused ref may be echoed back; the node's id, name as a hit, and content must not be.
      expect(now, `${tool} new session`).not.toMatch(new RegExp(`${r.nodeId}|only a current member|\\*\\*PerCallSecret\\*\\*|— PerCallSecret|— pc shared|notes — `));
      expect(await call(r.token, sid, tool, args), `${tool} open session`).toBe(now);
    }
  });

  it('control: a member who stays keeps the App in focus and keeps reading in the same session', async () => {
    const r = await rig();
    const sid = await open(r.token);
    for (let i = 0; i < 3; i += 1) expect(await call(r.token, sid, 'amalit_get_node', { urn: r.nodeUrn })).toContain('PerCallSecret');
  });

  it('control: once the member is back, the same session reads again (judged as they are now, both ways)', async () => {
    const r = await rig();
    const sid = await open(r.token);
    await leave(r);
    expect(await call(r.token, sid, 'amalit_get_node', { urn: r.nodeUrn })).toBe(REFUSED);
    await db.appMember.create({ data: { appId: r.app.id, userId: r.member.id, role: 'member' } });
    // No App is in focus any more; the Apps they take part in now include this one again.
    expect(await call(r.token, sid, 'amalit_get_node', { urn: r.nodeUrn })).toContain('PerCallSecret');
  });

  it('a write after the membership ends: the App kept for App-scoped calls does not come back (selected, then default)', async () => {
    for (const select of [true, false]) {
      const r = await rig();
      if (select) {
        const app2 = await db.app.create({ data: { id: generateId(), organizationId: r.org.id, name: 'PC2', urn: `${r.org.urn}:pc2` } });
        await db.appMember.create({ data: { appId: app2.id, userId: r.member.id, role: 'member' } });
      }
      const sid = await open(r.token);
      if (select) expect(await call(r.token, sid, 'amalit_set_active_app', { app: `hrn:app:${r.app.urn}` })).toContain('Active App set to');
      const write = (n: string) => ['amalit_create_node', { urn: `hrn:node:${r.memory.urn}:notes:${n}`, name: n, content: 'x' }] as const;
      expect(await call(r.token, sid, ...write('w1'))).toContain(`notes:w1`);
      await leave(r);
      const fresh = await call(r.token, await open(r.token), ...write('w2'));
      expect(await call(r.token, sid, ...write('w2')), `selected=${select}`).toBe(fresh);
      expect(await call(r.token, sid, 'amalit_get_node', { urn: r.nodeUrn })).toBe(REFUSED);
      expect(await db.node.count({ where: { memoryId: r.memory.id, loc: 'notes:w2' } })).toBe(0);
      // An App-scoped tool puts the kept App back into focus (`requireAppScope` → `restoreSelectedApp`). It must find
      // none: with no App in focus the tool asks for one ("Session not found." would mean it ran in the App they left).
      expect(activeAppByMcpSession.has(sid)).toBe(false);
      // With another App to choose (selected) the tool asks for a selection; with none left it answers as a new session.
      const ended = await call(r.token, sid, 'amalit_end_session', { id: 'no-such-session' });
      if (select) expect(ended).toMatch(/^\[no_active_app\]/);
      else expect(ended).toBe(await call(r.token, await open(r.token), 'amalit_end_session', { id: 'no-such-session' }));
    }
  });

  it('a person who is not a member cannot select the App, and a stored selection is not restored after they left', async () => {
    const r = await rig();
    const clientId = `per-call-${generateId().slice(-6)}`;
    const sid = await open(r.token, clientId);
    expect(await call(r.token, sid, 'amalit_set_active_app', { app: `hrn:app:${r.app.urn}` }, clientId)).toContain('Active App set to');
    await leave(r);
    const reopened = await open(r.token, clientId);
    expect(await call(r.token, reopened, 'amalit_get_node', { urn: r.nodeUrn }, clientId)).toBe(REFUSED);
    expect(await call(r.token, reopened, 'amalit_set_active_app', { app: `hrn:app:${r.app.urn}` }, clientId)).not.toContain('Active App set to');
  });

  it('a store that cannot answer the re-judgment fails the call closed: 503, and the tool does not run', async () => {
    const r = await rig();
    const sid = await open(r.token);
    expect(await call(r.token, sid, 'amalit_get_node', { urn: r.nodeUrn })).toContain('PerCallSecret');
    const real = db.app.findUnique.bind(db.app);
    const spy = vi.spyOn(db.app, 'findUnique').mockImplementation(((...a: Parameters<typeof db.app.findUnique>) => {
      if ((a[0] as { where?: { id?: string } }).where?.id === r.app.id) return Promise.reject(new Error('store down')) as never;
      return real(...a);
    }) as never);
    const before = await db.node.count();
    const res = await mcp(r.token, { method: 'tools/call', params: { name: 'amalit_create_node', arguments: { urn: `hrn:node:${r.memory.urn}:notes:down`, name: 'down', content: 'x' } } }, sid);
    expect(res.status).toBe(503);
    expect(res.text).not.toContain('PerCallSecret');
    spy.mockRestore();
    expect(await db.node.count()).toBe(before);
  });
});
