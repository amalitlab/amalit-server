/**
 * #6256 (cor:agt:070:04 "It asks for no signature", cor:dmo:130:03; Holger, QCN A, 2026-12-08): a HOST KEY may not open a
 * node signing request, nor withdraw one; both calls are refused and change nothing. Build contract (issue body):
 * 1. a host key is an App key that holds or ever held `host:operate` (the key's host registration); a person, a worker
 *    session and a key that never held the scope are unchanged;
 * 2. the refusal is `FORBIDDEN` (MCP `[forbidden]`), Proposed for Holger (QEU), and its message names no key, host or node;
 * 3. it comes BEFORE the node or request is looked up, so a nonexistent id and a readable one answer the same;
 * 4. both transports: GraphQL `requestNodeSignature` / `withdrawSigningRequest` and MCP `hadron_request_signature` /
 *    `hadron_withdraw_signing_request` share `signingMutations`, so one guard covers both. Sign, decline and the ceremony
 *    are out of scope.
 * The refused call is still a use of the key (cor:agt:070:07): one `signing` row carrying `FORBIDDEN`.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { dropTestActions, seedWorld, type World } from '../../../../platform/lib/grants/grantFixtures3668.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;

let w: World;
let manager: string;
let hostKey: string;
let plainKey: string;
let nodeId: string;
let personReqId: string;

async function mkKey(appId: string, label: string): Promise<string> {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return (await db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } })).id;
}
const keyCtx = (keyId: string): Context => ({ db, appId: w.appId, appKeyId: keyId, organizationId: w.orgId, roles: [] }) as Context;
const userCtx = (userId: string): Context => ({ db, userId, roles: [] }) as Context;
const keyMcp = (keyId: string) => createTestableMcpServer({ appId: w.appId, appKeyId: keyId, roles: [], clientId: `app:${w.appId}` });
const userMcp = (userId: string) => createTestableMcpServer({ userId, roles: [], clientId: `user:${userId}` });

async function outcome(p: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await p;
    return { code: 'ADMITTED', message: '' };
  } catch (e) {
    return { code: String((e as { extensions?: { code?: string } }).extensions?.code ?? 'NO_CODE'), message: (e as Error).message };
  }
}
const requestRows = () => db.signingRequest.findMany({ select: { id: true, state: true, requesterAppId: true, requesterUserId: true }, orderBy: { createdAt: 'asc' } });
const uses = (keyId: string) => db.hostKeyUse.findMany({ where: { appKeyId: keyId }, orderBy: { usedAt: 'asc' } });

beforeEach(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  await cleanDb(db);
  w = await seedWorld();
  manager = w.userId;
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: manager, role: 'ADMIN' } });
  hostKey = await mkKey(w.appId, 'orca1');
  plainKey = await mkKey(w.appId, 'plain');
  await joinHostForKey(db, hostKey, 'orca1');
  await M.grantAppKeyScope({}, { id: hostKey, scope: 'host:operate', hostId: 'orca1' }, { db, userId: manager, roles: ['READER'] } as Context);
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: w.orgId, urn: `${w.orgUrn}:sig6256`, name: 'sig6256', class: 'app', appId: w.appId } });
  nodeId = (await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'policy', name: 'Policy', content: 'Body' } })).id;
  personReqId = (await M.requestNodeSignature(null, { nodeRef: nodeId }, userCtx(manager))).id;
});
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => {
  await cleanDb(db);
  await dropTestActions();
});

describe('#6256 GraphQL: a host key may not open a signing request (cor:agt:070:04 S7, cor:dmo:130:03 S20)', () => {
  it('a readable node is refused FORBIDDEN and no request is created', async () => {
    const before = await requestRows();
    const r = await outcome(M.requestNodeSignature(null, { nodeRef: nodeId }, keyCtx(hostKey)));
    expect(r.code).toBe('FORBIDDEN');
    expect(await requestRows()).toEqual(before);
  });

  it('the refusal comes before the node lookup: a nonexistent node answers exactly as a readable one', async () => {
    const readable = await outcome(M.requestNodeSignature(null, { nodeRef: nodeId }, keyCtx(hostKey)));
    const missing = await outcome(M.requestNodeSignature(null, { nodeRef: generateId() }, keyCtx(hostKey)));
    const stale = await outcome(M.requestNodeSignature(null, { nodeRef: nodeId, expectedRevision: 99 }, keyCtx(hostKey)));
    expect(missing).toEqual(readable);
    expect(stale).toEqual(readable);
    expect(readable.code).toBe('FORBIDDEN');
  });

  it('the message names no key, host or node', async () => {
    const r = await outcome(M.requestNodeSignature(null, { nodeRef: nodeId }, keyCtx(hostKey)));
    for (const s of [hostKey, 'orca1', nodeId, w.appId]) expect(r.message).not.toContain(s);
  });

  it('a key whose host grant was revoked is still a host key here: refused (ever held host:operate)', async () => {
    await M.revokeAppKeyScope({}, { id: hostKey, scope: 'host:operate' }, { db, userId: manager, roles: ['READER'] } as Context);
    const r = await outcome(M.requestNodeSignature(null, { nodeRef: nodeId }, keyCtx(hostKey)));
    expect(r.code).toBe('FORBIDDEN');
  });

  it('the refused call is one use of the key: action signing, code FORBIDDEN (cor:agt:070:07)', async () => {
    await outcome(M.requestNodeSignature(null, { nodeRef: nodeId }, keyCtx(hostKey)));
    expect((await uses(hostKey)).map((u) => [u.action, u.count, u.refusedCode])).toEqual([['signing', null, 'FORBIDDEN']]);
  });
});

describe('#6256 GraphQL: a host key may not withdraw a signing request', () => {
  it('a request its own App opened is refused FORBIDDEN and stays open', async () => {
    const own = (await M.requestNodeSignature(null, { nodeRef: nodeId }, keyCtx(plainKey))).id;
    const r = await outcome(M.withdrawSigningRequest(null, { id: own }, keyCtx(hostKey)));
    expect(r.code).toBe('FORBIDDEN');
    expect((await db.signingRequest.findUniqueOrThrow({ where: { id: own } })).state).toBe('open');
  });

  it('the refusal comes before the request lookup: unknown, a person\'s and the App\'s own request answer alike', async () => {
    const own = (await M.requestNodeSignature(null, { nodeRef: nodeId }, keyCtx(plainKey))).id;
    const ownR = await outcome(M.withdrawSigningRequest(null, { id: own }, keyCtx(hostKey)));
    const personR = await outcome(M.withdrawSigningRequest(null, { id: personReqId }, keyCtx(hostKey)));
    const missingR = await outcome(M.withdrawSigningRequest(null, { id: generateId() }, keyCtx(hostKey)));
    expect(personR).toEqual(ownR);
    expect(missingR).toEqual(ownR);
    expect(ownR.code).toBe('FORBIDDEN');
    for (const s of [hostKey, 'orca1', own, nodeId]) expect(ownR.message).not.toContain(s);
  });
});

describe('#6256 GraphQL: other callers are unchanged', () => {
  it('a key that never held host:operate opens and withdraws its App\'s request', async () => {
    const req = await M.requestNodeSignature(null, { nodeRef: nodeId }, keyCtx(plainKey));
    expect(req.requesterAppId).toBe(w.appId);
    expect((await M.withdrawSigningRequest(null, { id: req.id }, keyCtx(plainKey))).state).toBe('withdrawn');
  });

  it('a person opens and withdraws their own request', async () => {
    const req = await M.requestNodeSignature(null, { nodeRef: nodeId }, userCtx(manager));
    expect(req.requesterUserId).toBe(manager);
    expect((await M.withdrawSigningRequest(null, { id: req.id }, userCtx(manager))).state).toBe('withdrawn');
  });
});

describe('#6256 MCP: the shared tools refuse a host key the same way', () => {
  it('hadron_request_signature: [forbidden], no request, and a nonexistent node answers the same', async () => {
    const before = await requestRows();
    const mcp = keyMcp(hostKey);
    const readable = await mcp.callToolText('hadron_request_signature', { nodeRef: nodeId });
    const missing = await mcp.callToolText('hadron_request_signature', { nodeRef: generateId() });
    expect(readable).toMatch(/^\[forbidden\]/);
    expect(missing).toBe(readable);
    for (const s of [hostKey, 'orca1', nodeId]) expect(readable).not.toContain(s);
    expect(await requestRows()).toEqual(before);
  });

  it('hadron_withdraw_signing_request: [forbidden], the request stays open, and an unknown id answers the same', async () => {
    const own = (await M.requestNodeSignature(null, { nodeRef: nodeId }, keyCtx(plainKey))).id;
    const mcp = keyMcp(hostKey);
    const ownT = await mcp.callToolText('hadron_withdraw_signing_request', { id: own });
    const missingT = await mcp.callToolText('hadron_withdraw_signing_request', { id: generateId() });
    expect(ownT).toMatch(/^\[forbidden\]/);
    expect(missingT).toBe(ownT);
    expect((await db.signingRequest.findUniqueOrThrow({ where: { id: own } })).state).toBe('open');
  });

  it('a person through MCP is unchanged: requests and withdraws', async () => {
    const mcp = userMcp(manager);
    const created = await mcp.callToolText('hadron_request_signature', { nodeRef: nodeId });
    expect(created).toMatch(/State: open/);
    const id = /Signing request (\S+)/.exec(created)![1]!;
    expect(await mcp.callToolText('hadron_withdraw_signing_request', { id })).toMatch(/State: withdrawn/);
  });

  it('a key that never held host:operate through MCP is unchanged: requests', async () => {
    expect(await keyMcp(plainKey).callToolText('hadron_request_signature', { nodeRef: nodeId })).toMatch(/State: open/);
  });
});
