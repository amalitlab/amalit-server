/**
 * amalit-server#8411 (follow-ups of #8378 / #8386, #2213 S5, cor:api:120:04): the gaps the S5 seats found in the pages of a
 * provider tool's rows (`exchangeFoldersPage`, `calendarsPage`, `mcpServerToolsPage`).
 *
 * `limit: 0`, a negative limit or offset and the exact-multiple boundary are pinned AS BUILT: they are what the code does,
 * not a rule the corpus states (cor:api:120:04 names none of them). A repeated key keeps the first and is dropped before
 * `total` counts, so `total` and the pages agree. The run-tool-name length arm decides `total`, so it is pinned at its edge.
 * An impersonated caller is refused on the connection surface. A provider that fails, or answers in a shape the tool does
 * not have, is an error, never an empty page.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { MAX_RUN_TOOL_NAME_LENGTH, mcpRunToolName } from '../../../lib/mcpServers.js';
import { PAGE_ROW_KEY_INVALID } from '../../../../../shared/api/graphql/pageBounds.js';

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
let member: { id: string };
let orgId: string;
let mailId: string;
let calId: string;
let server: { id: string };

const ctxFor = (userId: string, extra: Partial<Context> = {}) => ({ db, roles: ['READER'], userId, ...extra }) as Context;
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const folder = (id: string, name = `Folder ${id}`) => ({ id, name, totalCount: 1, unreadCount: 0 });
const calendar = (id: string, name = `Cal ${id}`) => ({ id, name, description: null, timeZone: 'UTC', isPrimary: false, canEdit: true });
const tool = (name: string, description = `d ${name}`) => ({ name, description, inputSchema: { type: 'object' } });
const idOf = (n: number) => `r-${String(n).padStart(3, '0')}`;
const ids = (page: { items: { id: string }[] }) => page.items.map((i) => i.id);

beforeEach(async () => {
  vi.mocked(runEmailOperation).mockReset();
  vi.mocked(runEmailOperation).mockResolvedValue({});
  vi.mocked(listMcpTools).mockReset();
  await cleanDb(db);
  owner = await db.user.create({ data: { id: generateId(), handle: 'pg8own', githubId: 9811, githubUsername: 'pg8own', name: 'Owner' } });
  member = await db.user.create({ data: { id: generateId(), handle: 'pg8mem', githubId: 9812, githubUsername: 'pg8mem', name: 'Member' } });
  const org = await db.organization.create({ data: { id: generateId(), name: 'Pg8 Org', urn: 'pg8org.test', createdBy: owner.id } });
  orgId = org.id;
  await db.orgMember.createMany({
    data: [
      { organizationId: orgId, userId: owner.id, role: 'CONTRIBUTOR' },
      { organizationId: orgId, userId: member.id, role: 'READER' },
    ],
  });
  const mk = (provider: string, toolId: string, email: string) => db.exchangeConnection.create({
    data: { organizationId: orgId, userId: owner.id, mailboxEmail: email, provider, toolConnectionId: toolId, createdBy: owner.id },
  });
  mailId = (await mk('ms-exchange', 'tool-mail-8', 'o@mail8.example')).id;
  calId = (await mk('google-cal', 'tool-cal-8', 'o@gcal8.example')).id;
  server = await db.mcpServer.create({
    data: { id: generateId(), organizationId: orgId, slug: 'pgsrv', name: 'Pg Srv', url: 'https://mcp.pg8.example/mcp', enabled: true },
  });
});

/** The three pages, each set to answer `n` distinct rows in a fixed order. */
const pages = {
  folders: {
    arm: (n: number) => vi.mocked(runEmailOperation).mockResolvedValue({ folders: range(n).map((i) => folder(idOf(i))) }),
    call: (args: object, ctx = ctxFor(owner.id)) => Q.exchangeFoldersPage({}, { connectionId: mailId, ...args }, ctx),
  },
  calendars: {
    arm: (n: number) => vi.mocked(runEmailOperation).mockResolvedValue({ calendars: range(n).map((i) => calendar(idOf(i))) }),
    call: (args: object, ctx = ctxFor(owner.id)) => Q.calendarsPage({}, { connectionRef: calId, ...args }, ctx),
  },
  tools: {
    arm: (n: number) => vi.mocked(listMcpTools).mockResolvedValue(range(n).map((i) => tool(`t_${String(i).padStart(3, '0')}`))),
    call: (args: object, ctx = ctxFor(member.id)) => Q.mcpServerToolsPage({}, { ref: server.id, ...args }, ctx),
  },
};

describe.each(Object.entries(pages))('%s page: the size arguments, as built', (_name, p) => {
  it('limit 0 counts only: no items, the total, hasMore true while rows exist', async () => {
    p.arm(25);
    expect(await p.call({ limit: 0 })).toEqual({ items: [], total: 25, hasMore: true });
  });

  it('a negative limit is 0 and a negative offset is 0', async () => {
    p.arm(25);
    expect(await p.call({ limit: -5 })).toEqual({ items: [], total: 25, hasMore: true });
    const first = await p.call({ limit: 5, offset: -3 });
    expect(first.items).toHaveLength(5);
    expect(first.hasMore).toBe(true);
  });

  it('the exact multiple: total 20, limit 10, offset 10 is the last page and hasMore is false', async () => {
    p.arm(20);
    const second = await p.call({ limit: 10, offset: 10 });
    expect(second.items).toHaveLength(10);
    expect(second.total).toBe(20);
    expect(second.hasMore).toBe(false);
    expect((await p.call({ limit: 10, offset: 0 })).hasMore).toBe(true);
  });
});

describe.each([
  {
    page: 'exchangeFoldersPage',
    arm: (rows: unknown[]) => vi.mocked(runEmailOperation).mockResolvedValue({ folders: rows }),
    call: (a: object) => pages.folders.call(a),
    row: folder,
    nameField: 'displayName',
  },
  {
    page: 'calendarsPage',
    arm: (rows: unknown[]) => vi.mocked(runEmailOperation).mockResolvedValue({ calendars: rows }),
    call: (a: object) => pages.calendars.call(a),
    row: calendar,
    nameField: 'name',
  },
])('$page: a repeated id', ({ arm, call, row, nameField }) => {
  it('keeps the first and is dropped before total counts, so the pages and the total agree', async () => {
    arm([row('b', 'first b'), row('a', 'only a'), row('b', 'second b'), row('c', 'only c'), row('c', 'second c')]);
    const all = await call({ limit: 10 });
    expect(all.total).toBe(3);
    expect(ids(all)).toEqual(['a', 'b', 'c']);
    expect(all.hasMore).toBe(false);
    expect(all.items[1][nameField]).toBe('first b');
    const tail = await call({ limit: 2, offset: 2 });
    expect(ids(tail)).toEqual(['c']);
    expect(tail.hasMore).toBe(false);
  });
});

describe('the order is code-unit order, not a locale collation', () => {
  it('folders by id and tools by name: an upper-case key sorts before a lower-case one', async () => {
    vi.mocked(runEmailOperation).mockResolvedValue({ folders: [folder('a'), folder('B'), folder('b'), folder('A')] });
    expect(ids(await pages.folders.call({}))).toEqual(['A', 'B', 'a', 'b']);
    vi.mocked(listMcpTools).mockResolvedValue([tool('a_x'), tool('B_x'), tool('A_x'), tool('b_x')]);
    const got = await pages.tools.call({});
    expect(got.items.map((i: { name: string }) => i.name)).toEqual(['A_x', 'B_x', 'a_x', 'b_x']);
  });
});

describe('mcpServerToolsPage: the run-tool-name length arm decides what total counts', () => {
  it('a name whose slugged run-tool name is exactly the maximum is listed, one more is absent from items and total', async () => {
    const prefix = mcpRunToolName('pgsrv', '');
    const fits = 'x'.repeat(MAX_RUN_TOOL_NAME_LENGTH - prefix.length);
    const over = `${fits}y`;
    expect(`${prefix}${fits}`).toHaveLength(MAX_RUN_TOOL_NAME_LENGTH);
    vi.mocked(listMcpTools).mockResolvedValue([tool(over), tool('short'), tool(fits)]);
    const page = await pages.tools.call({});
    expect(page.total).toBe(2);
    expect(page.items.map((i: { name: string }) => i.name)).toEqual(['short', fits]);
    expect(page.items.every((i: { name: string }) => i.name !== over)).toBe(true);
  });
});

describe('a provider that fails or answers in a shape the tool does not have is an error, never an empty page', () => {
  it('folders and calendars: the provider rejects', async () => {
    vi.mocked(runEmailOperation).mockRejectedValue(new Error('provider down'));
    await expect(pages.folders.call({})).rejects.toThrow('provider down');
    await expect(pages.calendars.call({})).rejects.toThrow('provider down');
  });

  it('folders and calendars: a reply without the list', async () => {
    vi.mocked(runEmailOperation).mockResolvedValue({});
    await expect(pages.folders.call({})).rejects.toThrow();
    await expect(pages.calendars.call({})).rejects.toThrow();
  });

  it('tools: the upstream list call rejects', async () => {
    vi.mocked(listMcpTools).mockRejectedValue(new Error('upstream down'));
    await expect(pages.tools.call({})).rejects.toThrow('upstream down');
  });
});

describe('an impersonated caller is refused on the connection surface, as on the old fields', () => {
  const impersonating = () => ctxFor(owner.id, { impersonation: { sessionId: 's', actorUserId: 'a', orgId, expiresAt: new Date(Date.now() + 3_600_000) } } as Partial<Context>);
  async function refusal(call: () => Promise<unknown>) {
    try { await call(); } catch (e) { return (e as Error).message; }
    return null;
  }

  it('exchangeFoldersPage answers as exchangeFolders and never reaches the tool', async () => {
    const old = await refusal(() => Q.exchangeFolders({}, { connectionId: mailId }, impersonating()));
    expect(old).not.toBeNull();
    expect(await refusal(() => pages.folders.call({}, impersonating()))).toBe(old);
    expect(runEmailOperation).not.toHaveBeenCalled();
  });

  it('calendarsPage answers as calendars and never reaches the tool', async () => {
    const old = await refusal(() => Q.calendars({}, { connectionRef: calId }, impersonating()));
    expect(old).not.toBeNull();
    expect(await refusal(() => pages.calendars.call({}, impersonating()))).toBe(old);
    expect(runEmailOperation).not.toHaveBeenCalled();
  });
});

describe('a row without a usable id refuses the whole reply, on every page of it (#8567)', () => {
  const bad = (page: Promise<unknown>) => expect(page).rejects.toMatchObject({ extensions: { code: PAGE_ROW_KEY_INVALID } });
  // a folder or a calendar by the shape each read maps to; the id is the only field that matters here
  const kinds = [
    { page: 'folders' as const, arm: (rows: unknown[]) => vi.mocked(runEmailOperation).mockResolvedValue({ folders: rows }), make: folder, noId: { name: 'no id', totalCount: 1, unreadCount: 0 }, old: () => Q.exchangeFolders({}, { connectionId: mailId }, ctxFor(owner.id)) },
    { page: 'calendars' as const, arm: (rows: unknown[]) => vi.mocked(runEmailOperation).mockResolvedValue({ calendars: rows }), make: calendar, noId: { name: 'no id', description: null, timeZone: 'UTC', isPrimary: false, canEdit: true }, old: () => Q.calendars({}, { connectionRef: calId }, ctxFor(owner.id)) },
  ];

  describe.each(kinds)('$page', ({ page, arm, make, noId, old }) => {
    const call = (a: object) => pages[page].call(a);
    const row = (id: unknown) => ({ ...make('x'), id });

    it.each([
      ['one row without an id', () => [make('a'), noId]],
      ['two rows without an id', () => [noId, { ...noId, name: 'also no id' }, make('a')]],
      ['a null id', () => [row(null), row('a')]],
      ['an empty id', () => [row(''), row('a')]],
      ['a float id', () => [row(1.5), row('a')]],
      ['an unsafe integer id', () => [row(2 ** 60), row('a')]],
      ['an object id', () => [row({ id: 'a' }), row('a')]],
    ])('is refused: %s', async (_label, rows) => {
      arm(rows());
      await bad(call({}));
    });

    it('every page of the same reply answers alike, limit 0 and a page past the end included', async () => {
      arm([row('a'), row(undefined)]);
      await bad(call({ limit: 0 }));
      await bad(call({ limit: 1, offset: 0 }));
      await bad(call({ limit: 1, offset: 1 }));
      await bad(call({ offset: 99 }));
    });

    it('an integer id is its digits: it keeps its row and counts once beside the equal string', async () => {
      arm([row(7), row('9'), row(10)]);
      const p = await call({});
      expect(p.total).toBe(3);
      expect(p.items.map((i: { id: unknown }) => i.id)).toEqual([10, 7, '9']); // code-unit order of the digits: '10' < '7' < '9'
      arm([row(Number.MAX_SAFE_INTEGER), row('a')]); // the edge of the safe range is still an id; 2 ** 60 is refused above
      expect((await call({})).total).toBe(2);
      arm([row(7), row('7'), row('8')]);
      const dup = await call({});
      expect(dup.total).toBe(2);
      expect(dup.items[0].id).toBe(7); // the first of the pair is kept, with its own type
    });

    it('the error is the typed one and carries no row content', async () => {
      arm([{ ...row(null), name: 'SECRET-PROVIDER-VALUE' }]);
      const err = await call({}).catch((e: Error) => e);
      expect((err as Error).message).not.toContain('SECRET-PROVIDER-VALUE');
      expect(err).toMatchObject({ extensions: { code: PAGE_ROW_KEY_INVALID } });
    });

    it('the error does not echo the offending id either', async () => {
      arm([row(['SECRET-BAD-ID'])]); // String(['SECRET-BAD-ID']) is the secret: an error built from the key would show it
      const err = await call({}).catch((e: Error) => e);
      expect((err as Error).message).not.toContain('SECRET-BAD-ID');
      expect(err).toMatchObject({ extensions: { code: PAGE_ROW_KEY_INVALID } });
    });

    it('the unpaged field is as it was: it serves a reply with a row without an id', async () => {
      arm([noId]);
      expect(await old()).toHaveLength(1);
    });
  });

  it('calendars: a null row is refused like a row without an id, not a TypeError', async () => {
    vi.mocked(runEmailOperation).mockResolvedValue({ calendars: [null, calendar('a')] });
    await bad(pages.calendars.call({}));
  });

  it('tools: the upstream client drops a nameless tool, but a page that was handed one refuses the reply', async () => {
    vi.mocked(listMcpTools).mockResolvedValue([tool('ok_one'), { ...tool('x'), name: undefined as unknown as string }]);
    await bad(pages.tools.call({}));
    await bad(pages.tools.call({ limit: 0 }));
  });
});
