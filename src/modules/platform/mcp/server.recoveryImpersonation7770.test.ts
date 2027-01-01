/**
 * #7770: the recovery writer refuses an impersonating administrator over MCP. `mcpRecoveryCtx` (core/mcp/callContext.ts) hands the
 * resolver `ctx.impersonation`, and `recoveryPrincipal` (resolvers.recovery.ts) refuses a caller that carries it. The context values
 * are pinned in core (`callContext7770.test.ts`); this is the end-to-end pin through the real tools, with a plain writer as control.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';

const impersonation = { sessionId: 'imp-session', actorUserId: 'admin-user', orgId: 'imp-org', expiresAt: new Date('2099-01-01') };

describe('an impersonating administrator over MCP is refused recovery, and a plain writer is not (#7770)', () => {
  let memoryId: string, writerId: string, adminId: string, nodeId: string;
  beforeEach(async () => {
    await cleanDb(db);
    const org = await db.organization.create({ data: { name: 'Imp', urn: 'imp7770.example' } });
    writerId = (await db.user.create({ data: { handle: 'imp7770-writer' } })).id;
    adminId = (await db.user.create({ data: { handle: 'imp7770-admin' } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: writerId, role: 'CONTRIBUTOR' } });
    memoryId = (await db.memory.create({ data: { organizationId: org.id, class: 'knowledge', name: 'Imp', urn: 'imp7770.example:corpus' } })).id;
    nodeId = (await db.node.create({ data: { id: generateId(), memoryId, loc: 'a', name: 'a', content: 'retained', deletedAt: new Date('2026-01-01') } })).id;
  });
  const stillDeleted = async () => (await db.node.findUniqueOrThrow({ where: { id: nodeId } })).deletedAt !== null;

  it('amalit_restore_node under impersonation is refused, changes nothing, and the same caller without it restores', async () => {
    const imp = createTestableMcpServer({ workerCredential: null, userId: writerId, roles: [], clientId: `user:${writerId}`, impersonation: { ...impersonation, actorUserId: adminId, orgId: 'imp-org' } });
    expect(await imp.callTool('amalit_restore_node', { nodeRef: nodeId })).toMatchObject({ isError: true });
    expect(await stillDeleted()).toBe(true);
    const plain = createTestableMcpServer({ workerCredential: null, userId: writerId, roles: [], clientId: `user:${writerId}` });
    expect(JSON.parse(await plain.callToolText('amalit_restore_node', { nodeRef: nodeId }))).toMatchObject({ id: nodeId, deletedAt: null });
  });
  it('the recovery reads are refused under impersonation too', async () => {
    const imp = createTestableMcpServer({ workerCredential: null, userId: writerId, roles: [], clientId: `user:${writerId}`, impersonation: { ...impersonation, actorUserId: adminId, orgId: 'imp-org' } });
    expect(await imp.callTool('amalit_get_recovery_node', { nodeRef: nodeId })).toMatchObject({ isError: true });
    const plain = createTestableMcpServer({ workerCredential: null, userId: writerId, roles: [], clientId: `user:${writerId}` });
    expect(JSON.parse(await plain.callToolText('amalit_get_recovery_node', { nodeRef: nodeId }))).toMatchObject({ id: nodeId });
  });
});
