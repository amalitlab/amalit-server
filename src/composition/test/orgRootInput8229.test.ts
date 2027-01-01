/**
 * hadron-server#8229, amalit-server#9653 (cor:urn:030:01): the organization's stored URNs carry `hadronmemory.com`, as on
 * every server. A ref a client sends under it names the entity, and so does one under the former root `us.amalit.ai`
 * (released command-line clients v2.1.0 to v2.3.0 send it), through every door: the shared ref resolvers (organization,
 * memory, node, Agent), MCP `amalit_get_node`, the `memory` hint of `amalit_run_task` (bare form included) and the App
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
import { resolveAgentRef } from '../../modules/platform/lib/entityRef/agentRef.js';

/** Spelled out, not imported: the pins must fail on a server without the rule for the reason they name. */
const OLD = 'us.amalit.ai';
const NEW = 'hadronmemory.com';

let admin: { id: string };
let org: { id: string };
let memory: { id: string; urn: string };
let node: { id: string };
let app: { id: string };
let agent: { id: string };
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
  agent = await db.agent.create({ data: { organizationId: org.id, urn: `${NEW}:coder`, name: 'coder' }, select: { id: true } });
});

const slug = () => memory.urn.split(/::?/).pop()!;

describe('#8229, #9653 a ref under the root or the former root names the same entity', () => {
  it('the stored URNs carry the root, as every server\'s data does', () => {
    expect(memory.urn.startsWith(`${NEW}:`)).toBe(true);
  });

  // #9653: the root is read as itself. Red while the server read it as another root (#8274).
  it('the root itself names each entity, every shape, bare and prefixed', async () => {
    await expect(resolveOrgRef(db, NEW)).resolves.toEqual({ id: org.id });
    await expect(resolveOrgRef(db, `hrn:org:${NEW}`)).resolves.toEqual({ id: org.id });
    for (const ref of [`hrn:mem:${NEW}:${slug()}`, `${NEW}:${slug()}`]) await expect(resolveMemoryRef(db, ref), ref).resolves.toEqual({ id: memory.id });
    for (const ref of [`hrn:node:${NEW}:${slug()}:tasks:go`, `${NEW}:${slug()}:tasks:go`]) await expect(resolveNodeRef(db, ref), ref).resolves.toEqual({ id: node.id });
    for (const ref of [`hrn:agent:${NEW}:coder`, `${NEW}:coder`]) await expect(resolveAgentRef(db, ref), ref).resolves.toEqual({ id: agent.id });
  });

  it('agent: prefixed, bare and in any letter case', async () => {
    for (const ref of [`hrn:agent:${OLD}:coder`, `ama:agent:${OLD}:coder`, `${OLD}:coder`, `${OLD.toUpperCase()}:coder`]) {
      await expect(resolveAgentRef(db, ref), ref).resolves.toEqual({ id: agent.id });
    }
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

  // #9926 (security read of #9893): the refusal an outsider (no membership, no role) gets does not depend on the root the ref is spelled with.
  it('an outsider gets the same refusal under the former root as under the root', async () => {
    const outsider = await db.user.create({ data: { githubId: 9926, githubUsername: 'root-outsider' } });
    const asOutsider = (): AuthContext => ({ userId: outsider.id, roles: [], clientId: `user:${outsider.id}`, workerCredential: null });
    const refused = async (root: string) => {
      const text = await createTestableMcpServer(asOutsider()).callToolText('amalit_get_node', { urn: `hrn:node:${root}:${slug()}:tasks:go` });
      return text.split(root).join('<root>');
    };
    const underRoot = await refused(NEW);
    expect(underRoot).not.toContain('Body of Go');
    expect(await refused(OLD)).toBe(underRoot);
  });

  it('an unrelated root still names nothing', async () => {
    await expect(resolveOrgRef(db, 'hadronmemory.community')).rejects.toThrow();
    await expect(resolveMemoryRef(db, `other.example:${slug()}`)).rejects.toThrow();
    expect(await resolveAppIdentifier(`other.example:desk`, admin.id, db)).toEqual({ kind: 'not-found' });
  });
});
