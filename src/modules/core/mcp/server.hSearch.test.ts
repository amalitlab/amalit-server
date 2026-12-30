/**
 * amalit_search (global cross-entity search) MCP tool coverage. Drives the real
 * production tool closure via createTestableMcpServer (which bypasses zod, so
 * this also exercises the handler's defensive arg normalization).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { generateId } from '../../../shared/lib/id.js';

let admin: { id: string };

function adminAuth(): AuthContext {
  return { workerCredential: null, userId: admin.id, roles: ['ADMIN'], clientId: `user:${admin.id}` };
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'hs-org', urn: 'hs-org' } });
  admin = await db.user.create({ data: { githubId: 8801, githubUsername: 'hs-admin', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: 'hs-org:alpha', name: 'Alpha Memory', class: 'knowledge' },
  });
  await db.agent.create({
    data: { id: generateId(), organizationId: org.id, urn: 'hs-org:juno', name: 'Juno Agent', visibility: 'ORGANIZATION' },
  });
});

describe('amalit_search', () => {
  it('returns a ranked cross-entity list', async () => {
    const srv = createTestableMcpServer(adminAuth());
    const text = await srv.callToolText('amalit_search', { query: 'Alpha' });
    expect(text).toContain('[memory]');
    expect(text).toContain('Alpha Memory');
  });

  it('rejects unauthenticated callers', async () => {
    const srv = createTestableMcpServer({} as AuthContext);
    const text = await srv.callToolText('amalit_search', { query: 'Alpha' });
    expect(text).toBe('Not authenticated.');
  });

  it('normalizes junk entityTypes defensively (zod is bypassed in tests)', async () => {
    const srv = createTestableMcpServer(adminAuth());
    const text = await srv.callToolText('amalit_search', {
      query: 'Juno',
      entityTypes: ['agent', 'bogus', 123],
    });
    expect(text).toContain('Juno Agent');
  });

  it('honors a valid entityTypes filter', async () => {
    const srv = createTestableMcpServer(adminAuth());
    const text = await srv.callToolText('amalit_search', { query: 'Juno', entityTypes: ['memory'] });
    expect(text).toContain('No results');
  });
});
