/**
 * hadron-server#8229 (cor:urn:030:01): once the organization's stored URNs carry the current root, a ref a client sends
 * under the former root still names the same entity, through every door: the shared ref resolvers (organization,
 * memory, node), MCP `amalit_get_node`, the `memory` hint of `amalit_run_task` (bare form included) and the App
 * identifier of `amalit_set_active_app`. A ref under an unrelated root still names nothing.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { resolveOrgRef } from '../../modules/auth/lib/entityRef/orgRef.js';
import { resolveAppIdentifier } from '../../modules/auth/auth/user-app-resolution.js';
import { resolveMemoryRef } from '../../modules/core/lib/entityRef/memoryRef.js';
import { resolveNodeRef } from '../../modules/core/lib/entityRef/nodeRef.js';

/** Spelled out, not imported: the pins must fail on a server without the rule for the reason they name. */
const OLD = 'hadronmemory.com';
const NEW = 'us.amalit.ai';

let admin: { id: string };
let org: { id: string };
let memory: { id: string; urn: string };
let node: { id: string };
let app: { id: string };
const asAdmin = (): AuthContext => ({ userId: admin.id, roles: ['ADMIN'], clientId: `user:${admin.id}`, workerCredential: null });

beforeEach(async () => {
  await cleanDb(db);
  admin = await db.user.create({ data: { githubId: 8229, githubUsername: 'root-move-admin', roles: ['ADMIN'] } });
  org = await db.organization.create({ data: { id: generateId(), name: NEW, urn: NEW } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const ctx: Context = { db, roles: ['ADMIN'], userId: admin.id, workerCredential: null };
  const created = (await resolvers.Mutation.createMemory({}, { orgRef: org.id, name: 'Dev' }, ctx)) as { id: string };
  memory = await db.memory.findUniqueOrThrow({ where: { id: created.id }, select: { id: true, urn: true } });
  node = await db.node.create({
    data: { id: generateId(), memoryId: memory.id, loc: 'tasks:go', name: 'Go', nodeType: 'task', content: 'Body of Go', isRunnable: true, tags: [] },
    select: { id: true },
  });
  app = await db.app.create({ data: { id: generateId(), name: 'Desk', urn: `${NEW}:desk`, organizationId: org.id }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: admin.id, role: 'ADMIN' } });
});

const slug = () => memory.urn.split(/::?/).pop()!;

describe('#8229 a former-root ref names the same entity', () => {
  it('the stored URNs carry the current root (the scenario after the move)', () => {
    expect(memory.urn.startsWith(`${NEW}:`)).toBe(true);
  });

  it('organization: the bare root and the org URN', async () => {
    await expect(resolveOrgRef(db, OLD)).resolves.toEqual({ id: org.id });
    await expect(resolveOrgRef(db, `hrn:org:${OLD}`)).resolves.toEqual({ id: org.id });
  });

  it('memory: prefixed, flat, double-colon and bare', async () => {
    for (const ref of [`hrn:mem:${OLD}:${slug()}`, `urn:memory:${OLD}::${slug()}`, `${OLD}:${slug()}`, `ama:mem:${OLD}:${slug()}`]) {
      await expect(resolveMemoryRef(db, ref), ref).resolves.toEqual({ id: memory.id });
    }
  });

  it('node: the v2 URN and the legacy form', async () => {
    for (const ref of [`hrn:node:${OLD}:${slug()}:tasks:go`, `${OLD}:${slug()}:tasks:go`]) {
      await expect(resolveNodeRef(db, ref), ref).resolves.toEqual({ id: node.id });
    }
  });

  it('MCP amalit_get_node reads the node by its former-root URN', async () => {
    const text = await createTestableMcpServer(asAdmin()).callToolText('amalit_get_node', { urn: `hrn:node:${OLD}:${slug()}:tasks:go` });
    expect(text).toContain('Body of Go');
  });

  it('amalit_run_task: a prefixed and a bare former-root memory hint', async () => {
    for (const hint of [`hrn:mem:${OLD}:${slug()}`, `${OLD}:${slug()}`]) {
      const text = await createTestableMcpServer(asAdmin()).callToolText('amalit_run_task', { task: 'Go', memory: hint });
      expect(text, hint).toContain('Body of Go');
    }
  });

  it('amalit_set_active_app: the App identifier, bare and prefixed', async () => {
    for (const ref of [`${OLD}:desk`, `hrn:app:${OLD}:desk`]) {
      const r = await resolveAppIdentifier(ref, admin.id, db);
      expect(r, ref).toMatchObject({ kind: 'resolved', app: { id: app.id } });
    }
  });

  it('an unrelated root still names nothing', async () => {
    await expect(resolveOrgRef(db, 'hadronmemory.community')).rejects.toThrow();
    await expect(resolveMemoryRef(db, `other.example:${slug()}`)).rejects.toThrow();
    expect(await resolveAppIdentifier(`other.example:desk`, admin.id, db)).toEqual({ kind: 'not-found' });
  });
});
