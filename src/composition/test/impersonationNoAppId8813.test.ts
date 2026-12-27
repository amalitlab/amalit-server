/**
 * #8813 (N1 of the #8774 review): an impersonation context never carries `appId`.
 *
 * `getOrgReadableMemoryIds` trusts a selected App on a scoped session. Today an impersonated request cannot reach it
 * with an `appId`: `/mcp` refuses impersonation when the session starts, and on GraphQL `appId` comes only from an
 * App key or a worker credential. Nothing pinned that, so a change to token resolution could have put one on an
 * impersonated context unseen. Test only; no production change.
 *
 *  - GraphQL: the context the endpoint builds is `{ db, ...auth }` from `resolveCredentialContextWithStatus`, the real
 *    token resolution (`resolveJwt` inside it). An impersonation token, with or without a request that names an App
 *    (by an `x-amalit-app` / `x-hadron-app` header, a query string, or an `appId` variable in the body), resolves to
 *    `impersonation` set and `appId` unset.
 *    The endpoint then runs the session-binding step (`X-Amalit-Session`, a way to name an App's session): a case
 *    through `resolveAuthContextWithStatus` pins that it adds no `appId` either.
 *  - MCP: initialising `/mcp` with an impersonation token is refused (401), and so is a sessionless request (the
 *    second refusal site, `MCP_SERVING_MODE=sessionless`), and so is an impersonation token presented on a connection
 *    the target opened with their own credential (the third site, on an open session).
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Request } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { resolveCredentialContextWithStatus } from '../../modules/auth/middleware/auth.js';
import { resolveAuthContextWithStatus } from '../../modules/platform/lib/requestSessionBinding.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let server: Server;
let base: string;
let token: string;
let appId: string;
let targetToken: string;
let targetId: string;

const fakeReq = (headers: Record<string, string>, extra: Record<string, unknown> = {}) =>
  ({ headers, ip: '127.0.0.1', ...extra }) as unknown as Request;

async function gql(query: string, bearer: string) {
  const response = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ query }),
  });
  return { status: response.status, json: await response.json() as any };
}

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'imp-noapp', urn: `imp-noapp-${generateId()}` } });
  const admin = await db.user.create({ data: { handle: 'imp-noapp-admin', roles: ['ADMIN'] } });
  const target = await db.user.create({ data: { handle: 'imp-noapp-target', roles: ['READER'] } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: target.id, role: 'CONTRIBUTOR' },
  ] });
  appId = (await db.app.create({ data: { id: generateId(), name: 'imp-noapp-app', organizationId: org.id, urn: `${org.id}::imp-noapp-app` } })).id;
  targetId = target.id;
  targetToken = await signJwt({ sub: target.id, roles: ['READER'] });
  const adminToken = await signJwt({ sub: admin.id, roles: ['ADMIN'] });
  const started = await gql(`mutation { startImpersonation(orgRef:"${org.id}", userRef:"${target.id}") { token } }`, adminToken);
  expect(started.json.errors).toBeUndefined();
  token = started.json.data.startImpersonation.token;
});

describe('#8813 GraphQL: the impersonated context has no appId', () => {
  const namesApp = (): Array<[string, () => Request]> => [
    ['no App named', () => fakeReq({ authorization: `Bearer ${token}` })],
    ['x-amalit-app header', () => fakeReq({ authorization: `Bearer ${token}`, 'x-amalit-app': appId })],
    ['x-hadron-app header', () => fakeReq({ authorization: `Bearer ${token}`, 'x-hadron-app': appId })],
    ['x-app-id header', () => fakeReq({ authorization: `Bearer ${token}`, 'x-app-id': appId })],
    ['query string', () => fakeReq({ authorization: `Bearer ${token}` }, { query: { appId, app: appId } })],
    ['body variable', () => fakeReq({ authorization: `Bearer ${token}` }, { body: { query: '{ me { id } }', variables: { appId, app: appId } } })],
  ];

  it.each(namesApp())('%s: impersonation set, appId unset', async (_label, build) => {
    const { auth } = await resolveCredentialContextWithStatus(build(), db);
    expect(auth.impersonation).toBeDefined();
    expect(auth.userId).toBeTruthy();
    expect(auth.appId).toBeUndefined();
    // The endpoint hands resolvers `{ db, ...auth }`: the same absence there.
    expect({ db, ...auth }).not.toHaveProperty('appId', expect.anything());
  });
});

describe('#8813 GraphQL: the session-binding step adds no appId', () => {
  // A REAL open session of the target, in an App: the one a binding that wrongly admitted an impersonated request would
  // copy the App from. The unknown id is the other shape (a name that binds nothing).
  it.each(['x-amalit-session', 'x-hadron-session'])('%s naming a session leaves appId unset', async (header) => {
    const real = await db.session.create({ data: { id: generateId(), appId, userId: targetId } as never });
    for (const named of [real.id, generateId()]) {
      const { auth } = await resolveAuthContextWithStatus(fakeReq({ authorization: `Bearer ${token}`, [header]: named }), db);
      expect(auth.impersonation, named).toBeDefined();
      expect(auth.appId, named).toBeUndefined();
      expect(auth.sessionId, named).toBeUndefined();
    }
  });
});

describe('#8813 MCP: initialising with an impersonation token is refused', () => {
  it('answers 401 and opens no session', async () => {
    const response = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'x-amalit-app': appId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'imp-noapp', version: '1' } } }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('mcp-session-id')).toBeNull();
    expect((await response.json() as { error: string }).error).toMatch(/Impersonation tokens are not accepted/);
  });

  it('a sessionless request with an impersonation token answers 401 too', async () => {
    const before = process.env.MCP_SERVING_MODE;
    process.env.MCP_SERVING_MODE = 'sessionless';
    try {
      const response = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'x-amalit-app': appId },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      expect(response.status).toBe(401);
      expect((await response.json() as { error: string }).error).toMatch(/Impersonation tokens are not accepted/);
    } finally {
      if (before === undefined) delete process.env.MCP_SERVING_MODE; else process.env.MCP_SERVING_MODE = before;
    }
  });

  it('an impersonation token on a connection the target opened is refused and runs nothing', async () => {
    const mcp = (bearer: string, body: unknown, sid?: string) => fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${bearer}`, ...(sid ? { 'mcp-session-id': sid } : {}) },
      body: JSON.stringify(body),
    });
    const opened = await mcp(targetToken, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'imp-noapp-target', version: '1' } } });
    expect(opened.status).toBe(200);
    const sid = opened.headers.get('mcp-session-id');
    expect(sid).toBeTruthy();
    const continued = await mcp(token, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, sid!);
    expect(continued.status).toBeGreaterThanOrEqual(400);
    expect(await continued.text()).not.toMatch(/"tools"/);
  });
});
