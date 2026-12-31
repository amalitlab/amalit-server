/**
 * amalit-server#9623 — a mailbox connection its person started before a suspension completes nothing during it. The callback
 * re-judges its initiator twice (#5580): before the code exchange, and under the authority anchors inside the write. A
 * suspension is refused at both, with the callback's existing refusal (`not_authorized`): the browser redirect has no
 * status that could carry ACCOUNT_SUSPENDED. The real app over HTTP; the provider tool is a fake answered at the network,
 * and the suspension arrives through `applyChanges`, as in service.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const { db } = await import('../../shared/integrations/db/client.js');
const { confirmConnect } = await import('../../shared/test/connectInterstitial.js');
const { signJwt } = await import('../../modules/auth/auth/jwt.js');
const { applyChanges } = await import('../../modules/fed/lib/applyChange.js');
const { identityOf, joinFake, leaveFake } = await import('../../modules/fed/test/registryFixture.js');
const { closeServerIfStarted, createServerOnCleanDb } = await import('./startServerFixture.js');

const TOOL = 'http://gmail-tool.test';
const ID = identityOf(0x9626);

let server: Server;
let base: string;
let adminId: string;
let orgId: string;
let toolCalls: string[];
/** Runs inside the tool's POST /connections, before it answers: the exchange's window. */
let duringExchange: () => Promise<void>;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); vi.unstubAllEnvs(); });

beforeEach(async () => {
  await joinFake(); // empties the database first
  vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'block');
  vi.stubEnv('BASE_URL', base);
  vi.stubEnv('GMAIL_CLIENT_ID', 'gmail-client-9623');
  vi.stubEnv('GMAIL_TOOL_URL', TOOL);
  toolCalls = [];
  duringExchange = async () => {};
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(TOOL)) return inner(input, init);
    const path = new URL(url).pathname;
    toolCalls.push(`${init?.method ?? 'GET'} ${path}`);
    if (path === '/connections' && init?.method === 'POST') {
      await duringExchange();
      return Response.json({ id: 'tool-9623', provider: 'gmail', mailboxEmail: 'sue@gmail.example', displayName: 'Sue' });
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  const admin = await db.user.create({ data: { handle: 'sue9623', email: 'sue9623@example.test', roles: ['ADMIN'], identityId: ID } });
  adminId = admin.id;
  orgId = (await db.organization.create({ data: { name: 'Mail Org', urn: 'mail-org-9623' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
});
afterEach(() => { leaveFake(); });

const suspend = () => applyChanges(db, [{ seq: 1, id: ID, change: 'suspended' }]);

async function startAndOpen(): Promise<{ flowId: string; state: string }> {
  const res = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${await signJwt({ sub: adminId, roles: ['ADMIN'] })}` },
    body: JSON.stringify({ query: 'mutation { startConnection(provider: GMAIL, orgRef: "mail-org-9623") { flowId authorizeUrl } }' }),
  });
  const body = (await res.json()) as { data?: { startConnection: { flowId: string; authorizeUrl: string } }; errors?: unknown };
  expect(body.errors).toBeUndefined();
  const opened = await confirmConnect(body.data!.startConnection.authorizeUrl);
  expect(opened.status).toBe(302);
  return { flowId: body.data!.startConnection.flowId, state: new URL(opened.headers.get('location')!).searchParams.get('state')! };
}
const callback = (state: string) => fetch(`${base}/auth/gmail/callback?code=c1&state=${state}`, { redirect: 'manual' });

describe('#9623: a mailbox connection started before a suspension', () => {
  it('control: a person who is not suspended connects', async () => {
    const { state } = await startAndOpen();
    const cb = await callback(state);
    expect(await cb.text()).not.toContain('not_authorized');
    expect(await db.exchangeConnection.count({ where: { organizationId: orgId } })).toBe(1);
  });

  it('suspended in the round trip: refused before the exchange, no tool call, no row', async () => {
    const { flowId, state } = await startAndOpen();
    await suspend();
    const cb = await callback(state);
    expect(await cb.text()).toContain('not_authorized');
    expect(toolCalls).toEqual([]);
    expect(await db.exchangeConnection.count({ where: { organizationId: orgId } })).toBe(0);
    expect((await db.connectionFlow.findUniqueOrThrow({ where: { id: flowId } })).failureCode).toBe('not_authorized');
  });

  it('suspended during the exchange: refused at the write, the minted connection is torn down, no row', async () => {
    const { state } = await startAndOpen();
    duringExchange = async () => { await suspend(); };
    const cb = await callback(state);
    expect(await cb.text()).toContain('not_authorized');
    expect(toolCalls).toContain('POST /connections');
    await vi.waitFor(() => expect(toolCalls.some((c) => c.startsWith('DELETE '))).toBe(true));
    expect(await db.exchangeConnection.count({ where: { organizationId: orgId } })).toBe(0);
  });
});
