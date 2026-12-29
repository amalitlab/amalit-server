/**
 * #46 slice 1: the selection tools moved to selectionTools.ts reach the per-connection state in `createMcpServerInstance`
 * through accessors (set/get active memory, set active org, set active scope, mark engaged). These pins go through
 * `createTestableMcpServer` on ONE connection, so a setter that is a no-op, routed to another variable, or a getter that
 * answers undefined fails here: the selection made by one tool must be what the next tool on the same connection sees.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from './server.js';
import { activeAppByMcpSession } from './transportRegistry.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

let user: { id: string };
let orgA: { id: string; urn: string };
let orgB: { id: string; urn: string };
let app: { id: string; urn: string };
let mem: { id: string; urn: string };

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  user = await db.user.create({ data: { id: generateId(), githubId: 48402, githubUsername: `sw-u-${t}`, roles: ['READER'] }, select: { id: true } });
  const mk = (name: string) => db.organization.create({ data: { id: generateId(), name, urn: `${name}-${t}.com` }, select: { id: true, urn: true } });
  orgA = await mk('sw-a');
  orgB = await mk('sw-b');
  for (const o of [orgA, orgB]) await db.orgMember.create({ data: { id: generateId(), organizationId: o.id, userId: user.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: orgA.id, name: 'App', urn: `${orgA.urn}:app` }, select: { id: true, urn: true } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'owner' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: orgA.id, name: 'ag', urn: `${orgA.urn}:ag`, visibility: 'ORGANIZATION' } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  mem = await db.memory.create({ data: { id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:m`, name: 'm', class: 'knowledge', visibility: 'ORGANIZATION' }, select: { id: true, urn: true } });
  await db.agentMemoryItem.create({ data: { id: generateId(), agentId: agent.id, memoryId: mem.id, role: 'read' } });
  await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'alpha', name: 'alpha', nodeType: 'info', content: 'alpha content' } });
});

const base = (extra: Partial<AuthContext> = {}) => ({ userId: user.id, roles: ['READER'], clientId: `user:${user.id}`, ...extra }) as AuthContext;
const MULTI = { kind: 'multi-app' as const };
const unscoped = () => createTestableMcpServer(base(), { sessionId: `sw-${generateId()}`, cachedAppResolution: MULTI });
const appScoped = () => createTestableMcpServer(base({ appId: app.id, organizationId: orgA.id }), { sessionId: `sw-${generateId()}`, cachedAppResolution: MULTI });

describe('#46 slice 1: the accessors reach the connection state', () => {
  it('amalit_set_active_org is what amalit_server_info reads next on the same connection, and clear drops it', async () => {
    const srv = unscoped();
    expect(await srv.callToolText('amalit_server_info')).not.toContain('(via selection)');
    expect(await srv.callToolText('amalit_set_active_org', { org: orgB.urn })).toContain('Active organization set to');
    expect(await srv.callToolText('amalit_server_info')).toContain(`active organization: ama:org:${orgB.urn} (via selection)`);
    expect(await srv.callToolText('amalit_set_active_org', { clear: true })).toContain('selection cleared');
    expect(await srv.callToolText('amalit_server_info')).not.toContain('(via selection)');
  });

  it('selecting an organization leaves the active scope alone', async () => {
    const srv = appScoped();
    const before = await srv.callToolText('amalit_find_nodes', { query: '*' });
    expect(before).toContain('(via active-app)');
    await srv.callToolText('amalit_set_active_org', { org: orgA.urn });
    const after = await srv.callToolText('amalit_find_nodes', { query: '*' });
    expect(after).toContain('(via active-app)');
    expect(after).not.toContain('(via session)');
    expect(after).toContain(`ama:node:${mem.urn}:alpha`);
  });

  it('amalit_set_active_scope is what amalit_find_nodes reads next on the same connection, and clear drops it alone', async () => {
    const other = await db.memory.create({ data: { id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:o`, name: 'o', class: 'knowledge', visibility: 'ORGANIZATION' }, select: { id: true, urn: true } });
    await db.node.create({ data: { id: generateId(), memoryId: other.id, loc: 'alpha', name: 'alpha', nodeType: 'info', content: 'alpha content' } });
    await appScoped().callToolText('amalit_create_scope', { name: 'lens', memoryUrns: [`ama:mem:${other.urn}`] });
    const lens = await db.scope.findFirstOrThrow({ where: { name: 'lens' }, select: { id: true } });
    // No App: an org-owned active App outranks the organization selection, so `(via selection)` could never show (#9070).
    const srv = unscoped();
    await srv.callToolText('amalit_set_active_memory', { memoryUrn: `ama:mem:${mem.urn}` });
    expect(await srv.callToolText('amalit_set_active_scope', { scope: lens.id })).toContain('Active scope set');
    const set = await srv.callToolText('amalit_find_nodes', { query: '*' });
    expect(set).toContain('(via session)');
    expect(set).toContain(`ama:node:${other.urn}:alpha`);
    expect(set).not.toContain(`ama:node:${mem.urn}:alpha`);
    // The scope setter did not write the organization selection; the control shows the label can appear here.
    expect(await srv.callToolText('amalit_server_info')).not.toContain('(via selection)');
    await srv.callToolText('amalit_set_active_org', { org: orgA.urn });
    expect(await srv.callToolText('amalit_server_info')).toContain('(via selection)');
    expect(await srv.callToolText('amalit_set_active_scope', { clear: true })).toContain('Active scope cleared');
    expect(await srv.callToolText('amalit_find_nodes', { query: '*' })).not.toContain('(via session)');
    expect(await srv.callToolText('amalit_server_info')).toContain(`ama:org:${orgA.urn} (via selection)`);
    expect(await srv.callToolText('amalit_whoami')).toContain(`active memory: ama:mem:${mem.urn}`);
  });

  it('clearing the organization leaves the active memory and scope alone', async () => {
    await appScoped().callToolText('amalit_create_scope', { name: 'lens', memoryUrns: [`ama:mem:${mem.urn}`] });
    const lens = await db.scope.findFirstOrThrow({ where: { name: 'lens' }, select: { id: true } });
    const srv = unscoped();
    await srv.callToolText('amalit_set_active_memory', { memoryUrn: `ama:mem:${mem.urn}` });
    await srv.callToolText('amalit_set_active_scope', { scope: lens.id });
    await srv.callToolText('amalit_set_active_org', { org: orgA.urn });
    expect(await srv.callToolText('amalit_set_active_org', { clear: true })).toContain('selection cleared');
    expect(await srv.callToolText('amalit_find_nodes', { query: '*' })).toContain('(via session)');
    expect(await srv.callToolText('amalit_whoami')).toContain(`active memory: ama:mem:${mem.urn}`);
  });

  it('a selection made on one connection does not reach another', async () => {
    await appScoped().callToolText('amalit_create_scope', { name: 'lens', memoryUrns: [`ama:mem:${mem.urn}`] });
    const lens = await db.scope.findFirstOrThrow({ where: { name: 'lens' }, select: { id: true } });
    const one = unscoped();
    const two = unscoped();
    await one.callToolText('amalit_set_active_org', { org: orgB.urn });
    await one.callToolText('amalit_set_active_memory', { memoryUrn: `ama:mem:${mem.urn}` });
    await one.callToolText('amalit_set_active_scope', { scope: lens.id });
    expect(await two.callToolText('amalit_server_info')).not.toContain('(via selection)');
    expect(await two.callToolText('amalit_whoami')).toContain('active memory: none');
    expect(await two.callToolText('amalit_find_nodes', { query: '*' })).not.toContain('(via session)');
    expect(await one.callToolText('amalit_server_info')).toContain('(via selection)');
    expect(await one.callToolText('amalit_whoami')).toContain(`active memory: ama:mem:${mem.urn}`);
    expect(await one.callToolText('amalit_find_nodes', { query: '*' })).toContain('(via session)');
  });

  it('amalit_set_active_memory is what amalit_whoami reads next on the same connection', async () => {
    const srv = unscoped();
    expect(await srv.callToolText('amalit_whoami')).toContain('active memory: none');
    expect(await srv.callToolText('amalit_set_active_memory', { memoryUrn: `ama:mem:${mem.urn}` })).toContain('Active memory set to');
    expect(await srv.callToolText('amalit_whoami')).toContain(`active memory: ama:mem:${mem.urn}`);
  });

  it('listing the Apps marks the connection engaged: an unresolved multi-App call then asks for a selection, not a legacy fallback', async () => {
    const second = await db.app.create({ data: { id: generateId(), organizationId: orgB.id, name: 'App2', urn: `${orgB.urn}:app` }, select: { id: true } });
    await db.appMember.create({ data: { appId: second.id, userId: user.id, role: 'owner' } });
    const fresh = unscoped();
    expect(await fresh.callToolText('amalit_start_session', { description: 'x' })).toContain('multiple_apps_resolved');
    for (const tool of [['amalit_list_apps', {}], ['amalit_set_active_app', { app: 'no-such-app' }]] as const) {
      const srv = unscoped();
      await srv.callToolText(tool[0], tool[1] as Record<string, unknown>);
      const out = await srv.callToolText('amalit_start_session', { description: 'x' });
      expect(out, tool[0]).toContain('no_active_app');
      expect(out, tool[0]).not.toContain('multiple_apps_resolved');
    }
  });

  /** Two Apps, so that a plain start on an unselected connection tells an engaged connection from a legacy one. */
  const secondApp = async () => {
    const second = await db.app.create({ data: { id: generateId(), organizationId: orgB.id, name: 'App2', urn: `${orgB.urn}:app` }, select: { id: true } });
    await db.appMember.create({ data: { appId: second.id, userId: user.id, role: 'owner' } });
  };
  const connection = () => {
    const auth = base();
    const sessionId = `sw-${generateId()}`;
    const open = (as: AuthContext = auth) => createTestableMcpServer(as, { sessionId, cachedAppResolution: MULTI });
    return { auth, sessionId, open, srv: open() };
  };

  it('a successful amalit_set_active_app marks the connection engaged', async () => {
    await secondApp();
    const { auth, sessionId, srv } = connection();
    expect(await srv.callToolText('amalit_set_active_app', { app: app.urn })).toContain('Active App set to');
    // Drop the selection again, so the next start has to say what kind of connection this is.
    activeAppByMcpSession.delete(sessionId);
    delete auth.appId;
    delete auth.organizationId;
    expect(await srv.callToolText('amalit_start_session', { description: 'x' })).toContain('no_active_app');
  });

  it.each([
    ['amalit_set_active_org', () => ({ org: orgA.urn }), 'Active organization set'],
    ['amalit_set_active_memory', () => ({ memoryUrn: `ama:mem:${mem.urn}` }), 'Active memory set'],
    ['amalit_whoami', () => ({}), 'active memory:'],
  ] as const)('%s does not mark the connection engaged: only the App tools do', async (tool, args, answer) => {
    await secondApp();
    const { srv } = connection();
    expect(await srv.callToolText(tool, args())).toContain(answer);
    expect(await srv.callToolText('amalit_start_session', { description: 'x' })).toContain('multiple_apps_resolved');
  });

  // #9082: `agent` and `workerRef` skip the App-scope check, so only the restore at the start of the tool brings the
  // selection back onto a later request of the same connection.
  it.each([
    ['an Agent that does not exist', { agent: 'no-such-agent' }, 'AGENT_NOT_FOUND'],
    ['a worker that does not exist', { workerRef: 'no-such-worker' }, 'Error'],
  ])('a start refused for %s leaves the selected App as it was', async (_label, args, refusal) => {
    await secondApp();
    const { open, srv } = connection();
    await srv.callToolText('amalit_set_active_app', { app: app.urn });
    const later = base();
    const next = open(later);
    expect(await next.callToolText('amalit_start_session', { description: 'x', ...args })).toContain(refusal);
    expect(later.appId).toBe(app.id);
    expect(await next.callToolText('amalit_server_info')).toContain(`active organization: ama:org:${orgA.urn} (via `);
    expect(await db.session.count()).toBe(0);
  });
});
