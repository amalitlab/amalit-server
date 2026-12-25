/**
 * amalit-server#8378 (#2213 S5, cor:api:120:04, :02): `exchangeFoldersPage`, `calendarsPage` and `mcpServerToolsPage`,
 * additive siblings of three lists that come back from a live provider tool.
 *
 * What this file pins, per field:
 *   - a set larger than the page returns `limit` items, the exact `total` and `hasMore: true`; the next `offset`
 *     returns the rest with `hasMore: false`; a page past the end is an empty page;
 *   - the default size is PAGE_ARGS_DEFAULT and a `limit` over PAGE_ARGS_MAX is served as PAGE_ARGS_MAX;
 *   - the order is decided, not the tool's: the same set in two orders gives the same pages (folders and calendars by
 *     `id`, tools by `name` after the admissibility filter);
 *   - the tool is called ONCE per page request, never per row and never cached across requests;
 *   - gate parity: every refusal of the old field is the same refusal, in the same order, before the tool is called;
 *   - `mcpServerToolsPage`: a missing server and a non-member both answer null, a disabled server throws
 *     MCP_SERVER_DISABLED only after the member check, `total` counts only the tools a run could call, and a
 *     duplicate upstream name keeps the first.
 *
 * The provider tool is stubbed at the `emailClient` / `mcpToolClient` seams: these tests cover the server's gate,
 * order and paging, not the tools.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { PAGE_ARGS_DEFAULT, PAGE_ARGS_MAX } from '../../../../../shared/api/graphql/pageBounds.js';

vi.mock('../../../lib/emailClient.js', () => ({
  runEmailOperation: vi.fn(async () => ({})),
  deleteToolConnection: vi.fn(async () => {}),
  createToolConnection: vi.fn(async () => ({})),
  subscribeToolFolder: vi.fn(async () => ({})),
}));
vi.mock('../../../lib/mcpToolClient.js', () => ({
  listMcpTools: vi.fn(),
  callMcpTool: vi.fn(),
}));

import { runEmailOperation } from '../../../lib/emailClient.js';
import { listMcpTools } from '../../../lib/mcpToolClient.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Q = resolvers.Query as any;

let owner: { id: string };
let other: { id: string };
let orgId: string;
let mailId: string;
let calId: string;
let appId: string;

const ctxFor = (userId: string, extra: Partial<Context> = {}) => ({ db, roles: ['READER'], userId, ...extra }) as Context;

beforeEach(async () => {
  vi.mocked(runEmailOperation).mockReset();
  vi.mocked(runEmailOperation).mockResolvedValue({});
  vi.mocked(listMcpTools).mockReset();
  await cleanDb(db);
  owner = await db.user.create({ data: { id: generateId(), handle: 'pg5own', githubId: 9801, githubUsername: 'pg5own', name: 'Owner' } });
  other = await db.user.create({ data: { id: generateId(), handle: 'pg5oth', githubId: 9802, githubUsername: 'pg5oth', name: 'Other' } });
  const org = await db.organization.create({ data: { id: generateId(), name: 'Pg5 Org', urn: 'pg5org.test', createdBy: owner.id } });
  orgId = org.id;
  await db.orgMember.createMany({
    data: [
      { organizationId: orgId, userId: owner.id, role: 'CONTRIBUTOR' },
      { organizationId: orgId, userId: other.id, role: 'ADMIN' },
    ],
  });
  const mk = (provider: string, tool: string, email: string) => db.exchangeConnection.create({
    data: { organizationId: orgId, userId: owner.id, mailboxEmail: email, provider, toolConnectionId: tool, createdBy: owner.id },
  });
  mailId = (await mk('ms-exchange', 'tool-mail-1', 'o@mail.example')).id;
  calId = (await mk('google-cal', 'tool-cal-1', 'o@gcal.example')).id;
  appId = (await db.app.create({ data: { id: generateId(), name: 'Pg5App', urn: 'pg5org.test:app', organizationId: orgId } })).id;
});

const folder = (n: number) => ({ id: `f-${String(n).padStart(3, '0')}`, name: `Folder ${n}`, totalCount: n, unreadCount: 0 });
const calendar = (n: number) => ({ id: `c-${String(n).padStart(3, '0')}`, name: `Cal ${n}`, description: null, timeZone: 'UTC', isPrimary: n === 0, canEdit: true });
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const ids = (page: { items: { id: string }[] }) => page.items.map((i) => i.id);

describe('exchangeFoldersPage', () => {
  it('pages a set larger than the page: limit items, exact total, hasMore, then the rest', async () => {
    vi.mocked(runEmailOperation).mockResolvedValue({ folders: range(25).map(folder) });
    const first = await Q.exchangeFoldersPage({}, { connectionId: mailId, limit: 10, offset: 0 }, ctxFor(owner.id));
    expect(first.items).toHaveLength(10);
    expect(first.total).toBe(25);
    expect(first.hasMore).toBe(true);
    expect(first.items[0]).toEqual({ id: 'f-000', displayName: 'Folder 0', totalItemCount: 0, unreadItemCount: 0 });
    const last = await Q.exchangeFoldersPage({}, { connectionId: mailId, limit: 10, offset: 20 }, ctxFor(owner.id));
    expect(last.items).toHaveLength(5);
    expect(last.hasMore).toBe(false);
    const past = await Q.exchangeFoldersPage({}, { connectionId: mailId, limit: 10, offset: 40 }, ctxFor(owner.id));
    expect(past).toEqual({ items: [], total: 25, hasMore: false });
  });

  it('defaults to PAGE_ARGS_DEFAULT and serves a limit over PAGE_ARGS_MAX as PAGE_ARGS_MAX', async () => {
    vi.mocked(runEmailOperation).mockResolvedValue({ folders: range(PAGE_ARGS_MAX + 30).map(folder) });
    const d = await Q.exchangeFoldersPage({}, { connectionId: mailId }, ctxFor(owner.id));
    expect(d.items).toHaveLength(PAGE_ARGS_DEFAULT);
    const big = await Q.exchangeFoldersPage({}, { connectionId: mailId, limit: 9999 }, ctxFor(owner.id));
    expect(big.items).toHaveLength(PAGE_ARGS_MAX);
    expect(big.hasMore).toBe(true);
  });

  it('orders by id whatever order the tool replies in, and the old field keeps the tool order', async () => {
    const set = range(6).map(folder);
    vi.mocked(runEmailOperation).mockResolvedValueOnce({ folders: [...set] });
    const a = await Q.exchangeFoldersPage({}, { connectionId: mailId, limit: 3, offset: 0 }, ctxFor(owner.id));
    vi.mocked(runEmailOperation).mockResolvedValueOnce({ folders: [...set].reverse() });
    const b = await Q.exchangeFoldersPage({}, { connectionId: mailId, limit: 3, offset: 0 }, ctxFor(owner.id));
    expect(ids(a)).toEqual(['f-000', 'f-001', 'f-002']);
    expect(ids(b)).toEqual(ids(a));
    vi.mocked(runEmailOperation).mockResolvedValueOnce({ folders: [...set].reverse() });
    const old = await Q.exchangeFolders({}, { connectionId: mailId }, ctxFor(owner.id));
    expect(old.map((f: { id: string }) => f.id)).toEqual(['f-005', 'f-004', 'f-003', 'f-002', 'f-001', 'f-000']);
  });

  it('calls the tool once per page request, never per row, and caches nothing', async () => {
    vi.mocked(runEmailOperation).mockResolvedValue({ folders: range(30).map(folder) });
    await Q.exchangeFoldersPage({}, { connectionId: mailId, limit: 10, offset: 0 }, ctxFor(owner.id));
    expect(vi.mocked(runEmailOperation)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runEmailOperation)).toHaveBeenCalledWith('ms-exchange', 'list-folders', expect.objectContaining({ connectionId: 'tool-mail-1' }));
    await Q.exchangeFoldersPage({}, { connectionId: mailId, limit: 10, offset: 10 }, ctxFor(owner.id));
    expect(vi.mocked(runEmailOperation)).toHaveBeenCalledTimes(2);
  });

  describe('gate parity with exchangeFolders: same refusal, before the tool is called', () => {
    async function refusal(call: () => Promise<unknown>) {
      try { await call(); } catch (e) { return (e as Error).message; }
      return null;
    }
    const cases: [string, () => { connectionId: string; ctx: Context }][] = [
      ['an org admin who is not the owner', () => ({ connectionId: mailId, ctx: ctxFor(other.id) })],
      ['a platform admin who is not the owner', () => ({ connectionId: mailId, ctx: ctxFor(other.id, { roles: ['ADMIN'] }) })],
      ['an App with no grant', () => ({ connectionId: mailId, ctx: ctxFor(owner.id, { appId, userId: undefined }) })],
      ['an unknown connection', () => ({ connectionId: generateId(), ctx: ctxFor(owner.id) })],
    ];
    for (const [name, mk] of cases) {
      it(`${name}`, async () => {
        const { connectionId, ctx } = mk();
        const old = await refusal(() => Q.exchangeFolders({}, { connectionId }, ctx));
        expect(old).not.toBeNull();
        vi.mocked(runEmailOperation).mockClear();
        const paged = await refusal(() => Q.exchangeFoldersPage({}, { connectionId }, ctx));
        expect(paged).toBe(old);
        expect(vi.mocked(runEmailOperation)).not.toHaveBeenCalled();
      });
    }

    it('an App whose grant lacks the mail scope', async () => {
      await db.connectionGrant.create({ data: { id: generateId(), connectionId: mailId, granteeAppId: appId, grantedByUserId: owner.id, scopes: ['calendar.read'] } });
      const ctx = ctxFor(owner.id, { appId, userId: undefined });
      const old = await refusal(() => Q.exchangeFolders({}, { connectionId: mailId }, ctx));
      expect(old).not.toBeNull();
      vi.mocked(runEmailOperation).mockClear();
      const paged = await refusal(() => Q.exchangeFoldersPage({}, { connectionId: mailId }, ctx));
      expect(paged).toBe(old);
      expect(vi.mocked(runEmailOperation)).not.toHaveBeenCalled();
    });
  });
});

describe('calendarsPage', () => {
  it('pages a set larger than the page: limit items, exact total, hasMore, then the rest', async () => {
    vi.mocked(runEmailOperation).mockResolvedValue({ calendars: range(25).map(calendar) });
    const first = await Q.calendarsPage({}, { connectionRef: calId, limit: 10, offset: 0 }, ctxFor(owner.id));
    expect(first.items).toHaveLength(10);
    expect(first.total).toBe(25);
    expect(first.hasMore).toBe(true);
    expect(first.items[0]).toMatchObject({ id: 'c-000', name: 'Cal 0', isPrimary: true, canEdit: true });
    const last = await Q.calendarsPage({}, { connectionRef: calId, limit: 10, offset: 20 }, ctxFor(owner.id));
    expect(last.items).toHaveLength(5);
    expect(last.hasMore).toBe(false);
    expect(await Q.calendarsPage({}, { connectionRef: calId, offset: 99 }, ctxFor(owner.id))).toEqual({ items: [], total: 25, hasMore: false });
  });

  it('defaults to PAGE_ARGS_DEFAULT and serves a limit over PAGE_ARGS_MAX as PAGE_ARGS_MAX', async () => {
    vi.mocked(runEmailOperation).mockResolvedValue({ calendars: range(PAGE_ARGS_MAX + 30).map(calendar) });
    expect((await Q.calendarsPage({}, { connectionRef: calId }, ctxFor(owner.id))).items).toHaveLength(PAGE_ARGS_DEFAULT);
    expect((await Q.calendarsPage({}, { connectionRef: calId, limit: 9999 }, ctxFor(owner.id))).items).toHaveLength(PAGE_ARGS_MAX);
  });

  it('orders by id whatever order the tool replies in, and the old field keeps the tool order', async () => {
    const set = range(6).map(calendar);
    vi.mocked(runEmailOperation).mockResolvedValueOnce({ calendars: [...set] });
    const a = await Q.calendarsPage({}, { connectionRef: calId, limit: 3 }, ctxFor(owner.id));
    vi.mocked(runEmailOperation).mockResolvedValueOnce({ calendars: [...set].reverse() });
    const b = await Q.calendarsPage({}, { connectionRef: calId, limit: 3 }, ctxFor(owner.id));
    expect(ids(a)).toEqual(['c-000', 'c-001', 'c-002']);
    expect(ids(b)).toEqual(ids(a));
    vi.mocked(runEmailOperation).mockResolvedValueOnce({ calendars: [...set].reverse() });
    const old = await Q.calendars({}, { connectionRef: calId }, ctxFor(owner.id));
    expect(old[0].id).toBe('c-005');
  });

  it('calls the tool once per page request and routes with the tool connection id', async () => {
    vi.mocked(runEmailOperation).mockResolvedValue({ calendars: range(30).map(calendar) });
    await Q.calendarsPage({}, { connectionRef: calId, limit: 10 }, ctxFor(owner.id));
    expect(vi.mocked(runEmailOperation)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runEmailOperation)).toHaveBeenCalledWith('google-cal', 'list-calendars', expect.objectContaining({ connectionId: 'tool-cal-1' }));
  });

  describe('gate parity with calendars: same refusal, before the tool is called', () => {
    async function refusal(call: () => Promise<unknown>) {
      try { await call(); } catch (e) { return (e as Error).message; }
      return null;
    }
    it('an org admin who is not the owner, an unknown connection, an App with no grant', async () => {
      const ctxs: [string, Context][] = [
        [calId, ctxFor(other.id)],
        [generateId(), ctxFor(owner.id)],
        [calId, ctxFor(owner.id, { appId, userId: undefined })],
      ];
      for (const [connectionRef, ctx] of ctxs) {
        const old = await refusal(() => Q.calendars({}, { connectionRef }, ctx));
        expect(old).not.toBeNull();
        vi.mocked(runEmailOperation).mockClear();
        expect(await refusal(() => Q.calendarsPage({}, { connectionRef }, ctx))).toBe(old);
        expect(vi.mocked(runEmailOperation)).not.toHaveBeenCalled();
      }
    });

    it('an App whose grant lacks calendar.read', async () => {
      await db.connectionGrant.create({ data: { id: generateId(), connectionId: calId, granteeAppId: appId, grantedByUserId: owner.id, scopes: ['calendar.freebusy'] } });
      const ctx = ctxFor(owner.id, { appId, userId: undefined });
      const old = await refusal(() => Q.calendars({}, { connectionRef: calId }, ctx));
      expect(old).not.toBeNull();
      vi.mocked(runEmailOperation).mockClear();
      expect(await refusal(() => Q.calendarsPage({}, { connectionRef: calId }, ctx))).toBe(old);
      expect(vi.mocked(runEmailOperation)).not.toHaveBeenCalled();
    });
  });
});

describe('mcpServerToolsPage', () => {
  let server: { id: string };
  let member: { id: string };
  let outsider: { id: string };
  const tool = (name: string, description = `d ${name}`) => ({ name, description, inputSchema: { type: 'object' } });

  beforeEach(async () => {
    member = await db.user.create({ data: { id: generateId(), handle: 'pg5mem', githubId: 9803, githubUsername: 'pg5mem', name: 'Member' } });
    outsider = await db.user.create({ data: { id: generateId(), handle: 'pg5out', githubId: 9804, githubUsername: 'pg5out', name: 'Outsider' } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: member.id, role: 'READER' } });
    server = await db.mcpServer.create({
      data: { id: generateId(), organizationId: orgId, slug: 'pgsrv', name: 'Pg Srv', url: 'https://mcp.pg5.example/mcp', enabled: true },
    });
  });

  const names = (page: { items: { name: string }[] }) => page.items.map((i) => i.name);

  it('pages a set larger than the page: limit items, exact total, hasMore, then the rest', async () => {
    vi.mocked(listMcpTools).mockResolvedValue(range(25).map((n) => tool(`t_${String(n).padStart(3, '0')}`)));
    const first = await Q.mcpServerToolsPage({}, { ref: server.id, limit: 10, offset: 0 }, ctxFor(member.id));
    expect(first.items).toHaveLength(10);
    expect(first.total).toBe(25);
    expect(first.hasMore).toBe(true);
    expect(first.items[0]).toMatchObject({ name: 't_000', runToolName: 'mcp__pgsrv__t_000' });
    const last = await Q.mcpServerToolsPage({}, { ref: server.id, limit: 10, offset: 20 }, ctxFor(member.id));
    expect(last.items).toHaveLength(5);
    expect(last.hasMore).toBe(false);
    expect(await Q.mcpServerToolsPage({}, { ref: server.id, offset: 99 }, ctxFor(member.id))).toEqual({ items: [], total: 25, hasMore: false });
  });

  it('defaults to PAGE_ARGS_DEFAULT and serves a limit over PAGE_ARGS_MAX as PAGE_ARGS_MAX', async () => {
    vi.mocked(listMcpTools).mockResolvedValue(range(PAGE_ARGS_MAX + 30).map((n) => tool(`t_${String(n).padStart(3, '0')}`)));
    expect((await Q.mcpServerToolsPage({}, { ref: server.id }, ctxFor(member.id))).items).toHaveLength(PAGE_ARGS_DEFAULT);
    expect((await Q.mcpServerToolsPage({}, { ref: server.id, limit: 9999 }, ctxFor(member.id))).items).toHaveLength(PAGE_ARGS_MAX);
  });

  it('orders by name whatever order the tool replies in, and the old field keeps the tool order', async () => {
    const set = ['delta', 'alpha', 'charlie', 'bravo'].map((n) => tool(n));
    vi.mocked(listMcpTools).mockResolvedValueOnce([...set]);
    const a = await Q.mcpServerToolsPage({}, { ref: server.id, limit: 2 }, ctxFor(member.id));
    vi.mocked(listMcpTools).mockResolvedValueOnce([...set].reverse());
    const b = await Q.mcpServerToolsPage({}, { ref: server.id, limit: 2 }, ctxFor(member.id));
    expect(names(a)).toEqual(['alpha', 'bravo']);
    expect(names(b)).toEqual(names(a));
    vi.mocked(listMcpTools).mockResolvedValueOnce([...set]);
    const old = await Q.mcpServerTools({}, { ref: server.id }, ctxFor(member.id));
    expect(old.map((t: { name: string }) => t.name)).toEqual(['delta', 'alpha', 'charlie', 'bravo']);
  });

  it('counts only the tools a run could call, and keeps the first of a duplicate upstream name', async () => {
    await db.mcpServer.update({ where: { id: server.id }, data: { toolAllowlist: ['keep_a', 'keep_b', 'bad name'] } });
    vi.mocked(listMcpTools).mockResolvedValue([
      tool('keep_b', 'first b'),
      tool('keep_a'),
      tool('keep_b', 'second b'), // duplicate: the first is kept
      tool('bad name'), // fails the name grammar
      tool('hidden_tool'), // not on the allowlist
    ]);
    const page = await Q.mcpServerToolsPage({}, { ref: server.id }, ctxFor(member.id));
    expect(page.total).toBe(2);
    expect(page.hasMore).toBe(false);
    expect(names(page)).toEqual(['keep_a', 'keep_b']);
    expect(page.items[1].description).toBe('first b');
  });

  it('calls the tool once per page request and caches nothing', async () => {
    vi.mocked(listMcpTools).mockResolvedValue(range(30).map((n) => tool(`t_${String(n).padStart(3, '0')}`)));
    await Q.mcpServerToolsPage({}, { ref: server.id, limit: 10, offset: 0 }, ctxFor(member.id));
    expect(listMcpTools).toHaveBeenCalledTimes(1);
    await Q.mcpServerToolsPage({}, { ref: server.id, limit: 10, offset: 10 }, ctxFor(member.id));
    expect(listMcpTools).toHaveBeenCalledTimes(2);
  });

  it('a missing server answers null, without calling the tool', async () => {
    expect(await Q.mcpServerToolsPage({}, { ref: generateId() }, ctxFor(member.id))).toBeNull();
    expect(listMcpTools).not.toHaveBeenCalled();
  });

  it('a non-member answers null (not a refusal), and learns nothing about enabled', async () => {
    expect(await Q.mcpServerToolsPage({}, { ref: server.id }, ctxFor(outsider.id))).toBeNull();
    await db.mcpServer.update({ where: { id: server.id }, data: { enabled: false } });
    expect(await Q.mcpServerToolsPage({}, { ref: server.id }, ctxFor(outsider.id))).toBeNull();
    expect(listMcpTools).not.toHaveBeenCalled();
  });

  it('a disabled server throws MCP_SERVER_DISABLED for a member, before the tool is called', async () => {
    await db.mcpServer.update({ where: { id: server.id }, data: { enabled: false } });
    await expect(Q.mcpServerToolsPage({}, { ref: server.id }, ctxFor(member.id))).rejects.toMatchObject({
      extensions: { code: 'MCP_SERVER_DISABLED' },
    });
    expect(listMcpTools).not.toHaveBeenCalled();
  });
});
