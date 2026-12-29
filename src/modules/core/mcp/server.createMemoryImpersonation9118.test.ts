/**
 * #9118 item 1 (follow-up to #9071 item 4, #9093): `amalit_create_memory` builds its GraphQL context by hand and takes the caller's
 * `impersonation` from ONE place, the `...mcpDelegatedPrincipal(auth)` spread (unlike `mcpRecoveryCtx`, it has no `impersonation:`
 * line of its own). Remove the spread and an impersonated call runs as the person it impersonates: it creates a memory in an
 * organization the impersonation does not reach. Pinned on the answer and on the database.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';

let orgA: { id: string; urn: string };
let orgB: { id: string };
let adminId: string;

const impersonationOf = (orgId: string): NonNullable<AuthContext['impersonation']> =>
  ({ sessionId: 'imp-9118', actorUserId: 'support-9118', orgId, expiresAt: new Date(Date.now() + 3_600_000) });
const authFor = (extra: Partial<AuthContext> = {}): AuthContext =>
  ({ workerCredential: null, userId: adminId, roles: [], clientId: `user:${adminId}`, ...extra });
const create = (auth: AuthContext) =>
  createTestableMcpServer(auth).callToolText('amalit_create_memory', { name: 'made-9118', memoryClass: 'knowledge', org: orgA.urn });

beforeEach(async () => {
  await cleanDb(db);
  orgA = await db.organization.create({ data: { id: generateId(), name: 'org-a-9118', urn: 'org-a-9118.example' } });
  orgB = await db.organization.create({ data: { id: generateId(), name: 'org-b-9118', urn: 'org-b-9118.example' } });
  adminId = (await db.user.create({ data: { githubId: 911801, githubUsername: 'admin-9118' } })).id;
  await db.orgMember.create({ data: { organizationId: orgA.id, userId: adminId, role: 'ADMIN' } });
});

describe('#9118: amalit_create_memory carries the impersonation into the resolver', () => {
  it('the control: the same person, not impersonated, creates the memory', async () => {
    expect(await create(authFor())).not.toMatch(/Error/i);
    expect(await db.memory.count({ where: { name: 'made-9118' } })).toBe(1);
  });

  it('an impersonation scoped to another organization creates nothing in this one', async () => {
    const answer = await create(authFor({ impersonation: impersonationOf(orgB.id) }));
    expect(answer).toMatch(/Error|Forbidden|not authorized/i);
    expect(await db.memory.count({ where: { name: 'made-9118' } })).toBe(0);
  });

  it('an impersonation scoped to this organization is judged by the shared org, as the resolver does', async () => {
    // The impersonated person is an ADMIN of the shared org: the resolver's own gate lets the call through. This row
    // is the other side of the one above, so a refusal there is the impersonation's scope and not a blanket refusal.
    expect(await create(authFor({ impersonation: impersonationOf(orgA.id) }))).not.toMatch(/Error/i);
    expect(await db.memory.count({ where: { name: 'made-9118' } })).toBe(1);
  });
});
