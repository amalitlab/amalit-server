/**
 * hadron-server#7149 — the mailbox log lines name the connection, the provider and the event, never the mailbox
 * address or an e-mail's subject. Three lines, each written through the pino logger (src/shared/lib/log/):
 *
 *   - email-events: `email_event.dispatched`, written for each event a provider tool posts (emailEvents.ts);
 *   - mailbox connect: `mailbox_connect.connected`, written when the OAuth callback stores the connection, and
 *     `mailbox_connect.inbox_subscription_failed`, written when the best-effort inbox subscription fails
 *     (mailboxConnect.ts). The failure carries the error's name and code only: its message comes from the tool and
 *     may hold the address.
 *
 * Each pin fails when the address or the subject reaches a logger line or a `console.log` call.
 *
 * Real Express app over HTTP and a real database; the provider tool (emailClient) is mocked, as in
 * 5580-callback-initiator-liveness.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer as createHttpServer, type Server } from 'node:http';

vi.mock('../../lib/emailClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/emailClient.js')>()),
  createToolConnection: vi.fn(),
  deleteToolConnection: vi.fn(async () => {}),
  subscribeToolFolder: vi.fn(async () => ({})),
}));

import { createServer } from '../../../../composition/server.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { confirmConnect } from '../../../../shared/test/connectInterstitial.js';
import { redirectLogOutput } from '../../../../shared/lib/log/index.js';
import { signJwt } from '../../../auth/auth/index.js';
import { createToolConnection, subscribeToolFolder } from '../../lib/emailClient.js';
import { dispatchEmailEvent } from '../../api/emailEvents.js';

const ADDRESS = 'owner.7149@private-mailbox.example';
const SUBJECT = 'Confidential 7149 subject line';

const PROVIDERS = [
  { enum: 'MS_EXCHANGE', provider: 'ms-exchange', route: 'microsoft', env: 'MICROSOFT_CLIENT_ID' },
  { enum: 'GMAIL', provider: 'gmail', route: 'gmail', env: 'GMAIL_CLIENT_ID' },
] as const;

let server: Server | undefined;
let baseUrl: string;
let adminId: string;
let orgId: string;
const savedEnv: Record<string, string | undefined> = {};

type Line = Record<string, unknown>;
let lines: Line[];
let undoLog: (() => void) | null = null;
let consoleLog: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  for (const name of [...PROVIDERS.map((p) => p.env), 'BASE_URL']) savedEnv[name] = process.env[name];
  await cleanDb(db);
  const app = await createServer();
  const listening = createHttpServer(app);
  server = listening;
  await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
  process.env.BASE_URL = baseUrl;
});

afterAll(async () => {
  try {
    const listening = server;
    if (listening) await new Promise<void>((resolve, reject) => listening.close((err) => (err ? reject(err) : resolve())));
  } finally {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await cleanDb(db);
  }
});

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(createToolConnection).mockReset();
  vi.mocked(subscribeToolFolder).mockReset();
  vi.mocked(subscribeToolFolder).mockResolvedValue({} as Awaited<ReturnType<typeof subscribeToolFolder>>);
  await cleanDb(db);
  for (const p of PROVIDERS) process.env[p.env] = `${p.env.toLowerCase()}-test-client`;
  const admin = await db.user.create({ data: { githubId: 714901, githubUsername: 'log-lines-admin', roles: ['ADMIN'] } });
  adminId = admin.id;
  const org = await db.organization.create({ data: { name: 'Log Lines Org', urn: 'log-lines-org' } });
  orgId = org.id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  lines = [];
  undoLog = redirectLogOutput((line) => { lines.push(JSON.parse(line) as Line); }, 'info');
  consoleLog = vi.spyOn(console, 'log');
});

afterEach(() => {
  undoLog?.();
  undoLog = null;
  consoleLog.mockRestore();
});

/** Neither a logger line nor a console.log call carries the address or the subject. */
function expectNothingPersonal(): void {
  const written = JSON.stringify(lines) + JSON.stringify(consoleLog.mock.calls);
  expect(written).not.toContain(ADDRESS);
  expect(written).not.toContain('private-mailbox.example');
  expect(written).not.toContain(SUBJECT);
}

const linesOf = (event: string) => lines.filter((line) => line.event === event);

async function waitForLine(event: string): Promise<Line> {
  const until = Date.now() + 3_000;
  while (Date.now() < until) {
    const [line] = linesOf(event);
    if (line) return line;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`no ${event} line within 3 s; events seen: ${lines.map((l) => String(l.event)).join(', ')}`);
}

async function connect(p: (typeof PROVIDERS)[number], toolConnectionId: string): Promise<string> {
  const jwt = await signJwt({ sub: adminId, roles: ['ADMIN'] });
  const res = await fetch(`${baseUrl}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${jwt}` },
    body: JSON.stringify({ query: `mutation { startConnection(provider: ${p.enum}, orgRef: "log-lines-org") { flowId authorizeUrl } }` }),
  });
  const body = (await res.json()) as { data?: { startConnection: { authorizeUrl: string } }; errors?: unknown };
  expect(body.errors).toBeUndefined();
  vi.mocked(createToolConnection).mockResolvedValueOnce({
    id: toolConnectionId, provider: p.provider, mailboxEmail: ADDRESS, displayName: ADDRESS,
  } as Awaited<ReturnType<typeof createToolConnection>>);
  const confirmed = await confirmConnect(body.data!.startConnection.authorizeUrl);
  expect(confirmed.status).toBe(302);
  const state = new URL(confirmed.headers.get('location')!).searchParams.get('state')!;
  const cb = await fetch(`${baseUrl}/auth/${p.route}/callback?code=c1&state=${state}`, { redirect: 'manual' });
  expect(cb.status).toBeLessThan(500);
  const row = await db.exchangeConnection.findFirstOrThrow({ where: { toolConnectionId }, select: { id: true } });
  return row.id;
}

describe.each(PROVIDERS)('#7149 mailbox connect lines ($provider)', { timeout: 20_000 }, (p) => {
  it('the connected line names provider, connection and org, never the mailbox address', async () => {
    const connectionId = await connect(p, `tool-7149-${p.route}`);

    const line = await waitForLine('mailbox_connect.connected');
    expect(line).toMatchObject({
      level: 'info', provider: p.provider, connection_id: connectionId, tool_connection_id: `tool-7149-${p.route}`, org_id: orgId,
    });
    expectNothingPersonal();
  });

  it('the inbox-subscription failure names provider and connection, and the error by name and code only', async () => {
    vi.mocked(subscribeToolFolder).mockRejectedValueOnce(
      Object.assign(new Error(`no subscription for ${ADDRESS}: "${SUBJECT}"`), { code: 'TOOL_REFUSED' }),
    );
    const connectionId = await connect(p, `tool-7149-sub-${p.route}`);

    const line = await waitForLine('mailbox_connect.inbox_subscription_failed');
    expect(line).toMatchObject({
      level: 'warn', provider: p.provider, connection_id: connectionId, tool_connection_id: `tool-7149-sub-${p.route}`,
      err: { name: 'Error', code: 'TOOL_REFUSED' },
    });
    expectNothingPersonal();
  });

  // Riana's P3-2 on #7185 (comment 7847769704): a rejection that is not an Error is named by its type only.
  it('the inbox-subscription failure names a non-Error rejection by its type only', async () => {
    vi.mocked(subscribeToolFolder).mockRejectedValueOnce(`no subscription for ${ADDRESS}: "${SUBJECT}"`);
    await connect(p, `tool-7149-str-${p.route}`);

    const line = await waitForLine('mailbox_connect.inbox_subscription_failed');
    expect(line.err).toEqual({ thrown: 'string' });
    expectNothingPersonal();
  });
});

describe('#7149 the email-events dispatch line', () => {
  it('names the event, the provider and the connection, never the mailbox address or the subject', async () => {
    const row = await db.exchangeConnection.create({
      data: { organizationId: orgId, userId: adminId, mailboxEmail: ADDRESS, provider: 'gmail', toolConnectionId: 'tool-7149-events' },
    });
    await dispatchEmailEvent({
      event: 'email.received',
      connectionId: 'tool-7149-events',
      folder: 'inbox',
      message: {
        id: 'm-7149', conversationId: 'c-7149', subject: SUBJECT,
        from: { name: 'Sender', address: ADDRESS }, receivedAt: '2026-12-18T00:00:00Z', snippet: SUBJECT,
      },
    });

    expect(linesOf('email_event.dispatched')).toEqual([expect.objectContaining({
      level: 'info', email_event: 'email.received', provider: 'gmail', connection_id: row.id, tool_connection_id: 'tool-7149-events',
    })]);
    expectNothingPersonal();
  });
});
