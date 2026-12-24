/**
 * #8380 (cor:acl:140:05, :06; cor:api:140:02): the manager arm of `createGrant` anchors (locks) an agent only after it is judged one
 * the App may name as holder. A foreign, deleted, unknown or unlicensed agent id gets the one GRANT_HOLDER_NOT_ALLOWED answer with
 * NO lock taken: each pin holds the agent's advisory anchor exclusive and its row FOR UPDATE on a second connection, so a call that
 * asks for either one cannot answer until they are released.
 */
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { USER_API_KEY_PREFIX, hashUserApiKey, type AuthContext } from '../../../../auth/middleware/auth.js';
import { authorityAnchorDomain } from '../../../../auth/lib/auth/authorityAnchors.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { dropTestActions, seedReadableNodes, seedWorld, type World } from '../../../lib/grants/grantFixtures3668.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let http: Server;
let base: string;
beforeAll(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  http = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(http); await cleanDb(db); await dropTestActions(); vi.unstubAllEnvs(); });

let w: World;
let pubNode: string;
let managerId: string;
let managerKey: string;
/** Agents the App may not name: another tenant's, a soft-deleted one installed here, an id no row has. */
let foreignId: string; let deletedId: string; let unknownId: string;

const CREATE = 'mutation($i:CreateGrantInput!){createGrant(input:$i){id holderKind holderId}}';
const input = (holderRef: string) => ({
  appRef: w.appId, action: 'schedule.create', values: { entryNode: pubNode }, holderKind: 'AGENT', holderRef, reason: 'nightly digest',
});
async function create(holderRef: string): Promise<any> {
  const res = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${managerKey}` },
    body: JSON.stringify({ query: CREATE, variables: { i: input(holderRef) } }),
  });
  return res.json();
}
async function createOverMcp(holderRef: string): Promise<string> {
  const auth = { userId: managerId, roles: ['READER'], clientId: `user:${managerId}`, appId: w.appId, organizationId: w.orgId } as AuthContext;
  const { appRef, ...rest } = input(holderRef);
  return createTestableMcpServer(auth, { sessionId: `g-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } })
    .callToolText('amalit_create_grant', { app: appRef, ...rest });
}
const grantCount = async () => (await db.$queryRawUnsafe<unknown[]>('SELECT id FROM grants')).length;

async function newAgent(organizationId: string): Promise<string> {
  const tag = randomBytes(6).toString('hex');
  return (await db.agent.create({ data: { organizationId, name: `a-${tag}`, urn: `a-${tag}.test:agent` } })).id;
}

/**
 * Run `call` while a second connection holds the agent's anchor exclusive and its row FOR UPDATE. `blocked` is true when the call
 * could not answer while they were held; its answer is returned either way, after the release.
 */
async function whileAgentLocked<T>(agentId: string, call: () => Promise<T>): Promise<{ blocked: boolean; result: T }> {
  let release!: () => void;
  let locked!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  const isLocked = new Promise<void>((r) => { locked = r; });
  const holder = db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${authorityAnchorDomain('agent')}), hashtext(${agentId}))`;
    await tx.$queryRaw`SELECT id FROM agents WHERE id = ${agentId} FOR UPDATE`;
    locked();
    await released;
  }, { timeout: 30_000 });
  await isLocked;
  let pending: Promise<T>;
  let blocked: boolean;
  try {
    pending = call();
    blocked = await Promise.race([
      pending.then(() => false, () => false),
      new Promise<boolean>((r) => setTimeout(() => r(true), 4_000)),
    ]);
  } finally {
    // A call that throws must not leave the holder's transaction open into the next test's cleanup.
    release();
    await holder;
  }
  return { blocked, result: await pending };
}

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  [pubNode] = await seedReadableNodes(w.orgId);
  await upsertPlatformActions(db);
  managerId = w.user2Id;
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: managerId, role: 'ADMIN' } });
  await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
  managerKey = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { userId: managerId, oauthScopes: [], keyHash: hashUserApiKey(managerKey), keyPreview: managerKey.slice(-4) } });

  const tag = randomBytes(6).toString('hex');
  const other = await db.organization.create({ data: { name: `f-${tag}`, urn: `f-${tag}.test` } });
  foreignId = await newAgent(other.id);
  deletedId = await newAgent(w.orgId);
  await db.appAgent.create({ data: { appId: w.appId, agentId: deletedId } });
  await db.agent.update({ where: { id: deletedId }, data: { deletedAt: new Date() } });
  unknownId = generateId();
});

describe('#8380: the manager arm takes no lock on an agent the App may not name', () => {
  it.each(['foreign', 'deleted', 'unknown'] as const)('a %s agent id answers the holder refusal while that agent is locked', async (which) => {
    const id = { foreign: foreignId, deleted: deletedId, unknown: unknownId }[which];
    const { blocked, result } = await whileAgentLocked(id, () => create(id));
    expect(blocked, `createGrant waited for a lock on the ${which} agent`).toBe(false);
    expect(result.errors?.[0]?.extensions?.code).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await grantCount()).toBe(0);
  });

  // The licence alone decides here: one agent, one install row, refused without the organization's grant and anchored with it. An
  // agent of the App's own organization has no unlicensed direct install (its installation is implicit, appAgent.ts), so only a
  // foreign one can be installed and unlicensed.
  it('an installed agent with no licence is not locked, and the same install is anchored once it is licensed', async () => {
    await db.appAgent.create({ data: { appId: w.appId, agentId: foreignId } });
    const without = await whileAgentLocked(foreignId, () => create(foreignId));
    expect(without.blocked, 'createGrant waited for a lock on the unlicensed agent').toBe(false);
    expect(without.result.errors?.[0]?.extensions?.code).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await grantCount()).toBe(0);

    await db.agentOrgGrant.create({ data: { orgId: w.orgId, agentId: foreignId, activatedAt: new Date(Date.now() - 60_000) } });
    const licensed = await whileAgentLocked(foreignId, () => create(foreignId));
    expect(licensed.blocked, "createGrant did not take the licensed agent's anchor").toBe(true);
    expect(licensed.result.errors).toBeUndefined();
    expect(licensed.result.data.createGrant).toMatchObject({ holderKind: 'AGENT', holderId: foreignId });
  });

  it('an agent of the organization whose licence was revoked is not locked, though its import edge remains', async () => {
    const importedId = await newAgent(w.orgId);
    await db.agentOrgGrant.create({ data: { orgId: w.orgId, agentId: importedId, activatedAt: new Date(Date.now() - 120_000), revokedAt: new Date(Date.now() - 60_000) } });
    await db.agentImport.create({
      data: { parentAgentId: w.agentId, importedAgentId: importedId, position: 100, required: true, agentOrgGrantOrgId: w.orgId, agentOrgGrantAgentId: importedId },
    });
    const { blocked, result } = await whileAgentLocked(importedId, () => create(importedId));
    expect(blocked, 'createGrant waited for a lock on the revoked-licence agent').toBe(false);
    expect(result.errors?.[0]?.extensions?.code).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await grantCount()).toBe(0);
  });

  it('foreign, deleted and unknown ids answer the identical error, on GraphQL and over MCP', async () => {
    const [foreign, deleted, unknown] = [await create(foreignId), await create(deletedId), await create(unknownId)];
    expect(unknown.errors[0].extensions.code).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(foreign).toEqual(unknown);
    expect(deleted).toEqual(unknown);

    const [f, d, u] = [await createOverMcp(foreignId), await createOverMcp(deletedId), await createOverMcp(unknownId)];
    expect(u).toMatch(/^\[grant_holder_not_allowed\]/);
    expect(f).toBe(u);
    expect(d).toBe(u);
    for (const id of [foreignId, deletedId, unknownId]) expect(u).not.toContain(id);
    expect(await grantCount()).toBe(0);
  });

  it('an installed agent is still anchored: the create waits for its lock, then writes the grant', async () => {
    const { blocked, result } = await whileAgentLocked(w.agentId, () => create(w.agentId));
    expect(blocked, 'createGrant did not take the installed agent\'s anchor').toBe(true);
    expect(result.errors).toBeUndefined();
    expect(result.data.createGrant).toMatchObject({ holderKind: 'AGENT', holderId: w.agentId });
  });

  it('an agent installed through an import of an installed one is anchored and granted too', async () => {
    const importedId = await newAgent(w.orgId);
    // An import edge names the organization's licence to the imported agent (composite FK), so the licence row comes first.
    await db.agentOrgGrant.create({ data: { orgId: w.orgId, agentId: importedId, activatedAt: new Date() } });
    await db.agentImport.create({
      data: { parentAgentId: w.agentId, importedAgentId: importedId, position: 100, required: true, agentOrgGrantOrgId: w.orgId, agentOrgGrantAgentId: importedId },
    });
    const { blocked, result } = await whileAgentLocked(importedId, () => create(importedId));
    expect(blocked, 'createGrant did not take the imported agent\'s anchor').toBe(true);
    expect(result.errors).toBeUndefined();
    expect(result.data.createGrant).toMatchObject({ holderKind: 'AGENT', holderId: importedId });
  });
});
