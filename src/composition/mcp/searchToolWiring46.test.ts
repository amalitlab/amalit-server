/**
 * #46 slice 3: `amalit_search`, moved to searchAndAppMemoryTools.ts, reads the connection's scope ladder (`mcpSearchScope`, a
 * closure of `createMcpServerInstance`) through its deps. These pins go through `createTestableMcpServer` on ONE connection,
 * so a ladder that is not passed, or is replaced by one that answers nothing, fails here: the scope the tool resolves is the
 * one the connection's own selection and active organization give.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from './server.js';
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

describe('#46 slice 3: amalit_search reads the connection\'s scope ladder', () => {
  it('scope "global" with two organizations and none active is refused by the ladder, not answered', async () => {
    const out = await unscoped().callToolText('amalit_search', { query: 'alpha', entityTypes: ['node'], scope: 'global' });
    expect(out).toContain('[org_required]');
    expect(out).not.toContain('alpha content');
  });

  it('the organization selected on the connection is the scope the next search names and uses', async () => {
    const srv = unscoped();
    expect(await srv.callToolText('amalit_search', { query: 'alpha', entityTypes: ['node'] })).not.toContain('scope: ');
    expect(await srv.callToolText('amalit_set_active_org', { org: orgA.urn })).toContain('Active organization set to');
    const out = await srv.callToolText('amalit_search', { query: 'alpha', entityTypes: ['node'], scope: 'global' });
    expect(out).toContain(`scope: global — organization ama:org:${orgA.urn} (via call)`); // the argument, not the ambient selection
    expect(out).toContain(mem.urn);
  });
});
