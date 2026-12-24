/**
 * Spec 049 Phase 2 — the scope tools on the MCP surface.
 *
 * The rules are pinned in resolvers.scope.test.ts; this covers the SURFACE:
 * the tools go through the same resolvers (create → list → explain round-trip
 * under the active App), a refusal comes back as a `[code] message` text
 * envelope rather than a thrown error, and the hidden-memory count is a count.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { registerScopeTools, renderFailureFields } from './scopeTools.js';
import { redirectLogOutput } from '../../../shared/lib/log/index.js';
import { scopeMutations, scopeQueries } from '../api/graphql/schema/resolvers.scope.js';

let org: { id: string; urn: string };
let admin: { id: string };
let member: { id: string };
let app: { id: string; urn: string };
let mem1: { id: string; urn: string };
let mem2: { id: string; urn: string };
let personal: { id: string; urn: string };

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'scm', urn: `scm-${t}.com` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 48201, githubUsername: `scm-admin-${t}` } });
  member = await db.user.create({ data: { id: generateId(), githubId: 48202, githubUsername: `scm-member-${t}` } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: member.id, role: 'READER' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app` } });
  await db.appMember.create({ data: { appId: app.id, userId: admin.id, role: 'owner' } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'ag', urn: `${org.urn}:ag`, visibility: 'ORGANIZATION' } });
  const mem = (slug: string) =>
    db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${slug}`, name: slug, class: 'knowledge', visibility: 'ORGANIZATION' } });
  mem1 = await mem('one');
  mem2 = await mem('two');
  personal = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:admin-personal`, name: 'p', class: 'personal', userId: admin.id, appId: app.id, userMemoryOfAgentId: agent.id },
  });
});

function server(userId: string) {
  const auth = { userId, roles: ['READER'], clientId: `user:${userId}`, appId: app.id, organizationId: org.id } as AuthContext;
  return createTestableMcpServer(auth, { sessionId: `scm-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
}

describe('scope tools', () => {
  it('create under the active App → list → explain, with the hidden count for another member', async () => {
    const asAdmin = server(admin.id);
    const created = await asAdmin.callToolText('amalit_create_scope', {
      name: 'research',
      memoryUrns: [`hrn:mem:${personal.urn}`, `hrn:mem:${mem1.urn}`, mem2.id],
      description: 'what I read first',
    });
    expect(created).toContain('Created.');
    expect(created).toContain('**research** — app-owned by');
    expect(created).toContain(`1. hrn:mem:${personal.urn}`);
    expect(created).toContain(`3. hrn:mem:${mem2.urn}`);

    const listed = await asAdmin.callToolText('amalit_list_scopes', {});
    expect(listed).toContain("1 scope(s) in this App's context");
    expect(listed).toContain('what I read first');

    // The reader-role member cannot read the admin's personal memory: it is
    // dropped and COUNTED, never named.
    const asMember = server(member.id);
    const memberList = await asMember.callToolText('amalit_list_scopes', {});
    expect(memberList).toContain('(+1 memory you cannot read)');
    expect(memberList).not.toContain(personal.urn);
    expect(memberList).toContain(`hrn:mem:${mem1.urn}`);
    const explained = await asMember.callToolText('amalit_scope_explain', { name: 'research' });
    expect(explained).toContain('resolved via app owner');
    expect(explained).toContain(`1. hrn:mem:${mem1.urn}`);
    expect(explained).toContain('(1 memory dropped — not readable by you)');
    expect(explained).not.toContain(personal.urn);
  });

  // #7499: the App's and the Agent's URN come through the owner kinds platform registers, no longer by a read of their tables.
  it('names each owner by kind and URN: an App, an Agent, an organization, and two scopes of one owner', async () => {
    const asAdmin = server(admin.id);
    const agent = await db.agent.findFirstOrThrow({ where: { organizationId: org.id } });
    for (const [name, owner] of [['by-app', {}], ['by-app-2', {}], ['by-agent', { agentRef: agent.id }], ['by-org', { organizationRef: org.id }]] as const) {
      const created = await asAdmin.callToolText('amalit_create_scope', { name, memoryUrns: [mem1.id], ...owner });
      const label = name === 'by-agent' ? `agent-owned by hrn:agent:${agent.urn}` : name === 'by-org' ? `organization-owned by hrn:org:${org.urn}` : `app-owned by hrn:app:${app.urn}`;
      expect(created).toContain(`**${name}** — ${label} · id `);
    }
    const page = await asAdmin.callToolText('amalit_list_scopes', {});
    expect(page.match(/app-owned by hrn:app:\S+/g)).toEqual([`app-owned by hrn:app:${app.urn}`, `app-owned by hrn:app:${app.urn}`]);
    expect(page).toContain(`**by-org** — organization-owned by hrn:org:${org.urn} · id `);
  });

  it('names a removed owner by its URN too: an App and an Agent', async () => {
    const asAdmin = server(admin.id);
    const agent = await db.agent.findFirstOrThrow({ where: { organizationId: org.id } });
    const gone = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Gone', urn: `${org.urn}:gone` } });
    for (const [name, owner] of [['of-app', { appId: gone.id }], ['of-agent', { agentId: agent.id }]] as const) {
      await db.scope.create({ data: { id: generateId(), name, ...owner, memories: { create: [{ memoryId: mem1.id, position: 0 }] } } });
    }
    await db.app.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    await db.agent.update({ where: { id: agent.id }, data: { deletedAt: new Date() } });
    const rows = await db.scope.findMany({ orderBy: { name: 'desc' } });
    const list = vi.spyOn(scopeQueries, 'scopes').mockResolvedValue({ items: rows, total: rows.length } as never);
    try {
      const page = await asAdmin.callToolText('amalit_list_scopes', {});
      expect(page).toContain(`**of-app** — app-owned by hrn:app:${gone.urn} · id `);
      expect(page).toContain(`**of-agent** — agent-owned by hrn:agent:${agent.urn} · id `);
    } finally { list.mockRestore(); }
  });

  // #7499: core's tools are handed the connection's own `auth`, never a copy: another tool may select an App on it.
  it("follows an App selected on the same connection after the tools were registered", async () => {
    const second = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Second', urn: `${org.urn}:second` } });
    await db.appMember.create({ data: { appId: second.id, userId: admin.id, role: 'owner' } });
    const conn = server(admin.id);
    expect(await conn.callToolText('amalit_create_scope', { name: 'first', memoryUrns: [mem1.id] })).toContain(`app-owned by hrn:app:${app.urn} `);
    await conn.callToolText('amalit_set_active_app', { app: `hrn:app:${second.urn}` });
    expect(await conn.callToolText('amalit_list_scopes', {})).toContain("No scopes in this App's context");
    expect(await conn.callToolText('amalit_create_scope', { name: 'second', memoryUrns: [mem1.id] })).toContain(`app-owned by hrn:app:${second.urn} `);
  });

  it('returns success with only scope identity if rendering a committed create fails', async () => {
    const asAdmin = server(admin.id);
    const renderFailure = vi.spyOn(db.scopeMemory, 'findMany').mockRejectedValueOnce(new Error('synthetic render failure'));
    try {
      const out = await asAdmin.callTool('amalit_create_scope', { name: 'render-failure', memoryUrns: [mem1.id] });
      const saved = await db.scope.findFirstOrThrow({ where: { name: 'render-failure' } });
      expect(out).not.toHaveProperty('isError', true);
      expect(out.content[0]?.text).toBe(`Created. Scope id ${saved.id}.`);
      expect(out.content[0]?.text).not.toContain(mem1.id);
      expect(out.content[0]?.text).not.toContain(mem1.urn);
    } finally { renderFailure.mockRestore(); }
  });

  it('returns success with only scope identity if rendering a committed update fails', async () => {
    const asAdmin = server(admin.id);
    await asAdmin.callTool('amalit_create_scope', { name: 'before', memoryUrns: [mem1.id] });
    const saved = await db.scope.findFirstOrThrow({ where: { name: 'before' } });
    const renderFailure = vi.spyOn(db.scopeMemory, 'findMany').mockRejectedValueOnce(new Error('synthetic render failure'));
    try {
      const out = await asAdmin.callTool('amalit_update_scope', { scope: saved.id, name: 'after', memoryUrns: [mem2.id] });
      expect((await db.scope.findUniqueOrThrow({ where: { id: saved.id } })).name).toBe('after');
      expect(out).not.toHaveProperty('isError', true);
      expect(out.content[0]?.text).toBe(`Updated. Scope id ${saved.id}.`);
      expect(out.content[0]?.text).not.toContain(mem2.id);
      expect(out.content[0]?.text).not.toContain(mem2.urn);
    } finally { renderFailure.mockRestore(); }
  });

  it('a refusal is a [code] text envelope, not a thrown error', async () => {
    const asMember = server(member.id);
    const out = await asMember.callTool('amalit_create_scope', { name: 'nope', memoryUrns: [mem1.id] });
    // #1493: the gate's denial is a typed FORBIDDEN, so it takes the typed-error
    // envelope. The [code] clients classify on is unchanged; the prose has no
    // trailing period there.
    expect(out.content[0]?.text).toBe('[forbidden] Forbidden');
    const reserved = await server(admin.id).callTool('amalit_create_scope', { name: 'global', memoryUrns: [mem1.id] });
    expect(reserved.content[0]?.text.startsWith('[bad_user_input]')).toBe(true);
    const none = await asMember.callToolText('amalit_scope_explain', { name: 'missing' });
    expect(none).toContain('No readable scope matches "missing"');
  });

  it('update replaces the order and delete frees the name', async () => {
    const asAdmin = server(admin.id);
    await asAdmin.callToolText('amalit_create_scope', { name: 'r', memoryUrns: [mem1.id, mem2.id] });
    const id = (await db.scope.findFirstOrThrow({ where: { name: 'r' } })).id;
    const updated = await asAdmin.callToolText('amalit_update_scope', { scope: id, memoryUrns: [mem2.id, mem1.id] });
    expect(updated).toContain(`1. hrn:mem:${mem2.urn}`);
    expect(await asAdmin.callToolText('amalit_delete_scope', { scope: id })).toContain('deleted');
    expect(await asAdmin.callToolText('amalit_create_scope', { name: 'r', memoryUrns: [mem1.id] })).toContain('Created.');
  });
});

it('routes context construction failures through the scope error boundary on every tool', async () => {
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  const fake = { tool: (name: string, _description: string, _shape: unknown, handler: (args: Record<string, unknown>) => Promise<unknown>) => handlers.set(name, handler) };
  const failure = new Error('context failed');
  const scopeErrorResult = vi.fn(() => ({ isError: true as const, content: [{ type: 'text' as const, text: 'handled' }] }));
  registerScopeTools(fake as never, { db, auth: { userId: 'user', appId: 'app' } as AuthContext, scopeCtx: () => { throw failure; }, scopeErrorResult });
  for (const name of ['amalit_list_scopes', 'amalit_create_scope', 'amalit_update_scope', 'amalit_delete_scope', 'amalit_scope_explain']) {
    expect(await handlers.get(name)!({})).toEqual({ isError: true, content: [{ type: 'text', text: 'handled' }] });
  }
  expect(scopeErrorResult).toHaveBeenCalledTimes(5);
  expect(scopeErrorResult).toHaveBeenCalledWith(failure);
});

// #6462: a render failure after a committed create or update returns the scope id (#6129), and now leaves one bounded line.
describe('#6462 the diagnostic of a render failure after a commit', () => {
  type Line = Record<string, unknown>;
  let lines: Line[];
  let undoLog: (() => void) | null = null;
  beforeEach(() => { lines = []; undoLog = redirectLogOutput((l) => { lines.push(JSON.parse(l) as Line); }, 'info'); });
  afterEach(() => { undoLog?.(); undoLog = null; });

  /** An error that carries everything a line must not: a message with the names and ids, a message-like `name`, a code of its own. */
  const leaky = (scopeName: string, mem: { id: string; urn: string }) =>
    Object.assign(new Error(`render of ${scopeName} in ${mem.id} ${mem.urn} failed`), { name: `Leak ${scopeName}`, code: `SECRET-${mem.id}` });
  const ALLOWED = new Set(['time', 'level', 'service', 'release', 'event', 'msg', 'requestId', 'tool', 'errorClass', 'code']);
  const diagnostics = () => lines.filter((l) => l.event === 'scope.render_failed');

  it('a create writes one line: the tool and the class of the error, none of the names, ids or text', async () => {
    const asAdmin = server(admin.id);
    const spy = vi.spyOn(db.scopeMemory, 'findMany').mockRejectedValueOnce(leaky('render-failure', mem1));
    try {
      const out = await asAdmin.callTool('amalit_create_scope', { name: 'render-failure', memoryUrns: [mem1.id], description: 'a private description' });
      const saved = await db.scope.findFirstOrThrow({ where: { name: 'render-failure' } });
      expect(out).not.toHaveProperty('isError', true);
      expect(out.content[0]?.text).toBe(`Created. Scope id ${saved.id}.`);
      const [line, ...rest] = diagnostics();
      expect(rest).toEqual([]);
      expect(line).toMatchObject({ level: 'warn', event: 'scope.render_failed', tool: 'amalit_create_scope', errorClass: 'Error' });
      expect(Object.keys(line!).filter((k) => !ALLOWED.has(k))).toEqual([]);
      const written = JSON.stringify(lines);
      for (const secret of ['render-failure', 'a private description', mem1.id, mem1.urn, saved.id, 'render of', 'SECRET', 'Leak', admin.id, org.id, app.id, ' at ']) {
        expect(written, secret).not.toContain(secret);
      }
    } finally { spy.mockRestore(); }
  });

  it('an update writes one line, the same way', async () => {
    const asAdmin = server(admin.id);
    await asAdmin.callTool('amalit_create_scope', { name: 'before', memoryUrns: [mem1.id] });
    const saved = await db.scope.findFirstOrThrow({ where: { name: 'before' } });
    lines.length = 0;
    const spy = vi.spyOn(db.scopeMemory, 'findMany').mockRejectedValueOnce(leaky('after', mem2));
    try {
      const out = await asAdmin.callTool('amalit_update_scope', { scope: saved.id, name: 'after', memoryUrns: [mem2.id] });
      expect(out.content[0]?.text).toBe(`Updated. Scope id ${saved.id}.`);
      const [line, ...rest] = diagnostics();
      expect(rest).toEqual([]);
      expect(line).toMatchObject({ level: 'warn', event: 'scope.render_failed', tool: 'amalit_update_scope', errorClass: 'Error' });
      expect(Object.keys(line!).filter((k) => !ALLOWED.has(k))).toEqual([]);
      const written = JSON.stringify(lines);
      for (const secret of ['after', 'before', mem2.id, mem2.urn, mem1.id, saved.id, 'SECRET', 'Leak']) expect(written, secret).not.toContain(secret);
    } finally { spy.mockRestore(); }
  });

  it('writes nothing when the render works, on a refusal (create or update), or when the write itself fails, and says so in the response', async () => {
    const asAdmin = server(admin.id);
    await asAdmin.callToolText('amalit_create_scope', { name: 'fine', memoryUrns: [mem1.id] });
    const saved = await db.scope.findFirstOrThrow({ where: { name: 'fine' } });
    expect(await asAdmin.callToolText('amalit_update_scope', { scope: saved.id, name: 'fine2', memoryUrns: [mem2.id] })).toContain('Updated.');
    expect((await asAdmin.callTool('amalit_create_scope', { name: 'global', memoryUrns: [mem1.id] })).content[0]?.text).toMatch(/^\[bad_user_input\]/); // reserved name
    expect((await server(member.id).callTool('amalit_create_scope', { name: 'nope', memoryUrns: [mem1.id] })).content[0]?.text).toBe('[forbidden] Forbidden');
    expect((await server(member.id).callTool('amalit_update_scope', { scope: saved.id, name: 'nope' })).content[0]?.text).toMatch(/^\[/);
    const failing = vi.spyOn(scopeMutations, 'createScope').mockRejectedValueOnce(new Error('the write failed'));
    try {
      const out = await asAdmin.callTool('amalit_create_scope', { name: 'write-fails', memoryUrns: [mem1.id] });
      expect(out.content[0]?.text).not.toMatch(/^Created/);
    } finally { failing.mockRestore(); }
    expect(diagnostics()).toEqual([]);
  });

  it('a name or a code that looks like an identifier is not written: only a listed class and a Prisma code are', async () => {
    const asAdmin = server(admin.id);
    // The name is the scope's own name, identifier-shaped (BLIND F1); the code holds a memory id.
    const spy = vi.spyOn(db.scopeMemory, 'findMany').mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'renderfailure', code: mem1.id }));
    try {
      const out = await asAdmin.callTool('amalit_create_scope', { name: 'renderfailure', memoryUrns: [mem1.id] });
      expect(out.content[0]?.text).toMatch(/^Created\. Scope id /);
      const [line] = diagnostics();
      expect(line).toMatchObject({ errorClass: 'Error' });
      expect(line).not.toHaveProperty('code');
      expect(JSON.stringify(lines)).not.toContain('renderfailure');
      expect(JSON.stringify(lines)).not.toContain(mem1.id);
    } finally { spy.mockRestore(); }
  });

  it.each([
    ['a Symbol name', () => Object.assign(new Error('x'), { name: Symbol('secret') })],
    ['a non-string name and code', () => Object.assign(new Error('x'), { name: { toString: () => 'secret' }, code: 12345 })],
    ['a getter that throws', () => Object.defineProperty(new Error('x'), 'name', { get() { throw new Error('getter secret'); } })],
    ['a code getter that throws', () => Object.defineProperty(new Error('x'), 'code', { get() { throw new Error('getter secret'); } })],
  ])('%s: the committed write still answers with its scope id, and the line holds nothing of it', async (_what, make) => {
    const asAdmin = server(admin.id);
    const spy = vi.spyOn(db.scopeMemory, 'findMany').mockRejectedValueOnce(make());
    try {
      const out = await asAdmin.callTool('amalit_create_scope', { name: 'hostile', memoryUrns: [mem1.id] });
      const saved = await db.scope.findFirstOrThrow({ where: { name: 'hostile' } });
      expect(out).not.toHaveProperty('isError', true);
      expect(out.content[0]?.text).toBe(`Created. Scope id ${saved.id}.`);
      expect(diagnostics()).toHaveLength(1);
      expect(JSON.stringify(lines)).not.toContain('secret');
    } finally { spy.mockRestore(); }
  });

  it('a logger that throws does not turn the committed write into an error', async () => {
    const asAdmin = server(admin.id);
    undoLog?.();
    undoLog = redirectLogOutput(() => { throw new Error('sink down'); }, 'info');
    const spy = vi.spyOn(db.scopeMemory, 'findMany').mockRejectedValueOnce(new Error('x'));
    try {
      const out = await asAdmin.callTool('amalit_create_scope', { name: 'sink-down', memoryUrns: [mem1.id] });
      const saved = await db.scope.findFirstOrThrow({ where: { name: 'sink-down' } });
      expect(out.content[0]?.text).toBe(`Created. Scope id ${saved.id}.`);
    } finally { spy.mockRestore(); }
  });

  it('what the fields keep: a listed class and a Prisma code, nothing else', () => {
    expect(renderFailureFields(new TypeError('x'))).toEqual({ errorClass: 'TypeError' });
    expect(renderFailureFields(Object.assign(new Error('x'), { name: 'PrismaClientKnownRequestError', code: 'P2025' }))).toEqual({ errorClass: 'PrismaClientKnownRequestError', code: 'P2025' });
    expect(renderFailureFields(Object.assign(new Error('x'), { name: 'PrismaClientInitializationError', errorCode: 'P1001' }))).toEqual({ errorClass: 'PrismaClientInitializationError', code: 'P1001' });
    expect(renderFailureFields(Object.assign(new Error('x'), { code: 'P2025 secret' }))).toEqual({ errorClass: 'Error' });
    expect(renderFailureFields(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toEqual({ errorClass: 'Error' });
    expect(renderFailureFields(Object.assign(new Error('x'), { name: 'ScopeResearchSecret' }))).toEqual({ errorClass: 'Error' });
    expect(renderFailureFields('a scope name')).toEqual({ errorClass: 'non_error' });
    expect(renderFailureFields(null)).toEqual({ errorClass: 'non_error' });
  });
});
