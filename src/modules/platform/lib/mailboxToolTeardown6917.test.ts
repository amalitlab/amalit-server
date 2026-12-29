/**
 * amalit-server#6917 (hrn:node:hadronmemory.com:specs:cor:int:030:03, clauses 2-4): a mail, calendar or Drive tool teardown is an
 * intent in `chat_tool_teardown_intents`, attempted through the same claim, cap and alarm as the Telegram and Slack ones (#4847).
 *
 * What the tool's answer means (clause 3 for these tools, read on each tool's main: amatool-ms-exchange, amatool-gmail,
 * amatool-google-cal and amatool-google-drive, `src/routes/connections.ts`): a DELETE of a connection the tool already deleted
 * answers 404 `{ "error": "connection_not_found" }`, the same as an id it never held. So exactly that answer confirms (the tool
 * holds no live connection under the id); a 2xx confirms; anything else, a 500, a 404 without that code, a network failure, is
 * NOT a confirmation and leaves the intent PENDING for the sweep.
 *
 * Real database and the real tool client against a stub HTTP tool; only the Sentry capture is replaced.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspect } from 'node:util';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as Sentry from '@sentry/node';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import {
  CHAT_TOOL_TEARDOWN_MAX_ATTEMPTS,
  attemptChatToolTeardown,
  chatToolTeardownSweepTick,
  CHAT_TOOL_TEARDOWN_UNRECORDED_TAG,
  recordMailboxTeardown,
} from './chatToolTeardown.js';
import { deleteToolConnection } from './emailClient.js';
import { backgroundWorkSettled, trackBackgroundWork } from '../../../shared/lib/backgroundWork.js';

vi.mock('@sentry/node', async (original) => ({ ...(await original<typeof import('@sentry/node')>()), captureMessage: vi.fn() }));

const alarm = vi.mocked(Sentry.captureMessage);
/** Later than any clock the test's own writes use, so every intent is due (as in chatToolTeardown4847.test.ts, #5718). */
const T0 = new Date(Date.now() + 24 * 3_600_000);
const hours = (n: number) => new Date(T0.getTime() + n * 3_600_000);

type Answer = { status: number; body?: unknown } | 'hang-up';
let answer: Answer = { status: 200, body: { deleted: true } };
const calls: Array<{ method: string; url: string }> = [];
let tool: Server;
const saved: Record<string, string | undefined> = {};
const ENV = ['GMAIL_TOOL_URL', 'GMAIL_TOOL_TOKEN', 'GOOGLE_CAL_TOOL_URL', 'GOOGLE_DRIVE_TOOL_URL', 'MS_EXCHANGE_TOOL_URL'];

beforeAll(async () => {
  for (const k of ENV) saved[k] = process.env[k];
  tool = createServer((req: IncomingMessage, res: ServerResponse) => {
    calls.push({ method: req.method ?? '', url: req.url ?? '' });
    if (answer === 'hang-up') { req.socket.destroy(); return; }
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(answer.body === undefined ? '' : JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => tool.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(tool.address() as AddressInfo).port}`;
  for (const k of ['GMAIL_TOOL_URL', 'GOOGLE_CAL_TOOL_URL', 'GOOGLE_DRIVE_TOOL_URL', 'MS_EXCHANGE_TOOL_URL']) process.env[k] = url;
  delete process.env.GMAIL_TOOL_TOKEN;
});
afterAll(async () => {
  await new Promise<void>((resolve) => tool.close(() => resolve()));
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v;
});
beforeEach(async () => {
  await cleanDb(db);
  calls.length = 0;
  alarm.mockClear();
  answer = { status: 200, body: { deleted: true } };
});

const intent = (kind: string, toolConnectionId: string, extra: Record<string, unknown> = {}) => db.chatToolTeardownIntent.create({
  data: { id: generateId(), kind, provider: kind, toolConnectionId, state: 'PENDING', attempts: 0, ...extra },
});
const stateOf = async (id: string) => db.chatToolTeardownIntent.findUniqueOrThrow({ where: { id } });

describe('#6917: what a mailbox tool\'s answer to the DELETE means', () => {
  it.each(['ms-exchange', 'gmail', 'google-cal', 'google-drive'])('%s: a 2xx confirms, through DELETE /connections/<id>', async (kind) => {
    const { id } = await intent(kind, `tool-${kind}`);
    expect(await attemptChatToolTeardown(db, id, T0)).toBe('confirmed');
    expect(await stateOf(id)).toMatchObject({ state: 'CONFIRMED', attempts: 1 });
    expect(calls).toEqual([{ method: 'DELETE', url: `/connections/tool-${kind}` }]);
  });

  it('the tool\'s typed not-found (404 connection_not_found: it holds no live connection under the id) confirms', async () => {
    answer = { status: 404, body: { error: 'connection_not_found', message: 'This email connection no longer exists.' } };
    const { id } = await intent('gmail', 'gone-tool');
    expect(await attemptChatToolTeardown(db, id, T0)).toBe('confirmed');
    expect((await stateOf(id)).state).toBe('CONFIRMED');
  });

  it.each<[string, Answer]>([
    ['a 500', { status: 500, body: { error: 'internal', message: 'boom' } }],
    ['a 404 without the tool\'s code (a proxy, a wrong route)', { status: 404, body: { error: 'not_found' } }],
    ['a 404 with no body', { status: 404 }],
    ['a 401', { status: 401, body: { error: 'unauthorized' } }],
    ['a dropped connection', 'hang-up'],
  ])('%s is not a confirmation: the intent stays PENDING with the attempt counted', async (_label, a) => {
    answer = a;
    const { id } = await intent('gmail', 'kept-tool');
    expect(await attemptChatToolTeardown(db, id, T0)).toBe('failed');
    expect(await stateOf(id)).toMatchObject({ state: 'PENDING', attempts: 1 });
    expect(calls).toHaveLength(1);
  });

  it('a tool that is not configured is a failed attempt, never a confirmation', async () => {
    delete process.env.GOOGLE_DRIVE_TOOL_URL;
    try {
      const { id } = await intent('google-drive', 'unconfigured-tool');
      expect(await attemptChatToolTeardown(db, id, T0)).toBe('failed');
      expect((await stateOf(id)).state).toBe('PENDING');
    } finally { process.env.GOOGLE_DRIVE_TOOL_URL = process.env.GMAIL_TOOL_URL; }
  });
});

describe('#6917: the sweep retries a mailbox teardown to the cap', () => {
  it('a 500 stays PENDING; the sweep retries it once due, and a later success confirms it', async () => {
    answer = { status: 500, body: { error: 'internal' } };
    const { id } = await intent('ms-exchange', 'retry-tool');
    expect(await chatToolTeardownSweepTick(db, T0)).toMatchObject({ attempted: 1, confirmed: 0 });
    expect(await stateOf(id)).toMatchObject({ state: 'PENDING', attempts: 1 });
    answer = { status: 200, body: { deleted: true } };
    expect(await chatToolTeardownSweepTick(db, hours(1))).toMatchObject({ attempted: 1, confirmed: 1 });
    expect((await stateOf(id)).state).toBe('CONFIRMED');
  });

  it('after 10 failed attempts the intent is CAPPED with one alarm (ids only), and the tool is asked nothing more', async () => {
    answer = { status: 503, body: { error: 'unavailable' } };
    const { id } = await intent('google-cal', 'capped-tool');
    for (let i = 0; i < CHAT_TOOL_TEARDOWN_MAX_ATTEMPTS; i++) await attemptChatToolTeardown(db, id, hours(i * 7));
    expect(await stateOf(id)).toMatchObject({ state: 'CAPPED', attempts: CHAT_TOOL_TEARDOWN_MAX_ATTEMPTS });
    expect(alarm).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(alarm.mock.calls[0])).toContain('capped-tool');
    expect(alarm.mock.calls[0]![1]).toMatchObject({ tags: { kind: 'google-cal' } });
    const before = calls.length;
    expect(await attemptChatToolTeardown(db, id, hours(500))).toBe('skipped');
    expect(calls.length).toBe(before);
  });
});

describe('#6917 (clause 2): a recorded teardown never removes a connection a live row holds', () => {
  let seq = 0;
  async function liveRow(provider: string, toolConnectionId: string) {
    seq++;
    const user = await db.user.create({ data: { githubId: 6917100 + seq, githubUsername: `live6917-${seq}` } });
    const org = await db.organization.create({ data: { name: `Live 6917 ${seq}`, urn: `live6917-${seq}` } });
    return db.exchangeConnection.create({ data: { organizationId: org.id, userId: user.id, provider, mailboxEmail: 'live@example.test', toolConnectionId, syncStatus: 'OK' } });
  }

  it('an intent whose tool connection a live row of that provider holds is withdrawn, and the tool is asked nothing', async () => {
    await liveRow('gmail', 'held-tool');
    const { id } = await intent('gmail', 'held-tool');
    expect(await attemptChatToolTeardown(db, id, T0)).toBe('skipped');
    expect(await db.chatToolTeardownIntent.findUnique({ where: { id } })).toBeNull();
    expect(calls).toEqual([]);
  });

  it('the record itself refuses an id a live row of that provider holds, and records one a soft-deleted row held', async () => {
    const live = await liveRow('ms-exchange', 'live-held');
    expect(await db.$transaction((tx) => recordMailboxTeardown(tx, { connectionId: live.id, provider: 'ms-exchange', toolConnectionId: 'live-held' }))).toBeNull();
    expect(await db.chatToolTeardownIntent.count()).toBe(0);
    await db.exchangeConnection.update({ where: { id: live.id }, data: { deletedAt: new Date() } });
    expect(await db.$transaction((tx) => recordMailboxTeardown(tx, { connectionId: live.id, provider: 'ms-exchange', toolConnectionId: 'live-held' })))
      .toMatchObject({ kind: 'ms-exchange', toolConnectionId: 'live-held' });
    // A provider no tool serves records nothing (no tool could confirm it); a row with no tool connection records nothing.
    expect(await db.$transaction((tx) => recordMailboxTeardown(tx, { connectionId: live.id, provider: 'unknown-tool', toolConnectionId: 'x' }))).toBeNull();
    expect(await db.$transaction((tx) => recordMailboxTeardown(tx, { connectionId: live.id, provider: 'gmail', toolConnectionId: null }))).toBeNull();
    expect(await db.chatToolTeardownIntent.count()).toBe(1);
  });

  it('a soft-deleted row holding the id does not protect it; a live row of ANOTHER provider with the same id does not either', async () => {
    const dead = await liveRow('gmail', 'shared-id');
    await db.exchangeConnection.update({ where: { id: dead.id }, data: { deletedAt: new Date() } });
    await liveRow('google-drive', 'shared-id');
    const { id } = await intent('gmail', 'shared-id');
    expect(await attemptChatToolTeardown(db, id, T0)).toBe('confirmed');
    expect(calls).toEqual([{ method: 'DELETE', url: '/connections/shared-id' }]);
  });
});

describe('#9351: the record, the sweep and the tool client at their edges', () => {
  const record = (provider: string, toolConnectionId: string | null) =>
    db.$transaction((tx) => recordMailboxTeardown(tx, { connectionId: 'row-1', provider, toolConnectionId }));

  it('a second record for an id that already has a PENDING intent records nothing, and a terminal one does not block it', async () => {
    expect(await record('gmail', 'twice-tool')).toMatchObject({ kind: 'gmail', toolConnectionId: 'twice-tool' });
    expect(await record('gmail', 'twice-tool')).toBeNull();
    expect(await db.chatToolTeardownIntent.count()).toBe(1);
    await db.chatToolTeardownIntent.updateMany({ data: { state: 'CONFIRMED' } });
    expect(await record('gmail', 'twice-tool')).not.toBeNull();
    expect(await db.chatToolTeardownIntent.count()).toBe(2);
  });

  it('a provider no tool serves records nothing and raises the unrecorded alarm, with the ids and never a token', async () => {
    expect(await record('fifth-provider', 'orphan-tool')).toBeNull();
    expect(await db.chatToolTeardownIntent.count()).toBe(0);
    expect(alarm).toHaveBeenCalledTimes(1);
    expect(alarm.mock.calls[0]![1]).toMatchObject({
      level: 'error',
      tags: { [CHAT_TOOL_TEARDOWN_UNRECORDED_TAG]: 'true' },
      extra: { provider: 'fifth-provider', toolConnectionId: 'orphan-tool' },
    });
  });

  it('an intent of a kind no tool serves is a failed attempt: the tool is asked nothing, and it reaches the cap and its alarm', async () => {
    const { id } = await intent('no-such-kind', 'odd-tool');
    expect(await attemptChatToolTeardown(db, id, T0)).toBe('failed');
    expect(await stateOf(id)).toMatchObject({ state: 'PENDING', attempts: 1 });
    for (let i = 1; i < CHAT_TOOL_TEARDOWN_MAX_ATTEMPTS; i++) await attemptChatToolTeardown(db, id, hours(i * 7));
    expect(await stateOf(id)).toMatchObject({ state: 'CAPPED', attempts: CHAT_TOOL_TEARDOWN_MAX_ATTEMPTS });
    expect(alarm).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
  });

  it('a delete that fails on the network logs the error code, never the tool\'s host and port', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      answer = 'hang-up';
      expect(await deleteToolConnection('gmail', 'net-tool')).toBe(false);
      const line = logged.mock.calls.map((c) => inspect(c, { depth: 6 })).join('\n'); // everything logged, an error's cause included
      expect(line).toContain('tool disconnect failed for gmail/net-tool');
      expect(line).not.toContain('127.0.0.1');
      expect(line).not.toContain(String((tool.address() as AddressInfo).port));
    } finally { logged.mockRestore(); }
  });

  it('a refused connection logs no address: the cause of a real refusal names 127.0.0.1:<port>, and none of it is logged', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = String((closed.address() as AddressInfo).port);
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const saved = process.env.GMAIL_TOOL_URL;
    process.env.GMAIL_TOOL_URL = `http://127.0.0.1:${port}`;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await deleteToolConnection('gmail', 'refused-tool')).toBe(false);
      const line = logged.mock.calls.map((c) => inspect(c, { depth: 6 })).join('\n');
      expect(line).toContain('tool disconnect failed for gmail/refused-tool: ECONNREFUSED');
      expect(line).not.toContain('127.0.0.1');
      expect(line).not.toContain(port);
    } finally { logged.mockRestore(); process.env.GMAIL_TOOL_URL = saved; }
  });

  it('an error with no code is logged by its name, never its message (which can hold the URL)', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const real = globalThis.fetch;
    globalThis.fetch = (async () => { throw new TypeError('Failed to parse URL from http://10.9.8.7:4321/connections/x'); }) as typeof fetch;
    try {
      expect(await deleteToolConnection('gmail', 'nocode-tool')).toBe(false);
      const line = logged.mock.calls.map((c) => inspect(c, { depth: 6 })).join('\n');
      expect(line).toContain('tool disconnect failed for gmail/nocode-tool: TypeError');
      expect(line).not.toContain('10.9.8.7');
      expect(line).not.toContain('4321');
    } finally { globalThis.fetch = real; logged.mockRestore(); }
  });

  it('the typed not-found is logged at info, a 500 at error, and each non-confirming answer releases its body', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const real = globalThis.fetch;
    const cancelled: string[] = [];
    const answerWith = (status: number, body: string, label: string) => {
      globalThis.fetch = (async () => {
        const res = new Response(body, { status, headers: { 'content-type': 'application/json' } });
        const cancel = res.body!.cancel.bind(res.body);
        res.body!.cancel = (reason?: unknown) => { cancelled.push(label); return cancel(reason); };
        return res;
      }) as typeof fetch;
    };
    try {
      answerWith(404, JSON.stringify({ error: 'connection_not_found' }), 'not-found');
      expect(await deleteToolConnection('gmail', 'gone')).toBe(true);
      expect(info.mock.calls.map((c) => String(c[0])).join('\n')).toContain('tool disconnect confirmed for gmail/gone');
      expect(error).not.toHaveBeenCalled();
      answerWith(500, 'boom', 'five-hundred');
      expect(await deleteToolConnection('gmail', 'broken')).toBe(false);
      expect(cancelled).toEqual(['five-hundred']);
      answerWith(200, '{"deleted":true}', 'ok');
      cancelled.length = 0;
      expect(await deleteToolConnection('gmail', 'fine')).toBe(true);
      expect(cancelled).toEqual(['ok']);
      expect(info).toHaveBeenCalledTimes(1);
    } finally { globalThis.fetch = real; info.mockRestore(); error.mockRestore(); }
  });
});

describe('#9351: the background work set (src/shared/lib/backgroundWork.ts)', () => {
  it('waits for registered work, including work registered while waiting, and returns the same promise', async () => {
    const order: string[] = [];
    const later = () => trackBackgroundWork(new Promise<void>((r) => setTimeout(() => { order.push('later'); r(); }, 20)));
    const first = trackBackgroundWork(new Promise<void>((r) => setTimeout(() => { order.push('first'); later(); r(); }, 10)));
    expect(first).toBeInstanceOf(Promise);
    await backgroundWorkSettled();
    expect(order).toEqual(['first', 'later']);
  });

  it('never rejects, even when the work does, and leaves nothing registered', async () => {
    const failing = trackBackgroundWork(Promise.reject(new Error('work failed')));
    await expect(failing).rejects.toThrow('work failed');
    await expect(backgroundWorkSettled()).resolves.toBeUndefined();
    const t0 = Date.now();
    await backgroundWorkSettled();
    expect(Date.now() - t0).toBeLessThan(50);
  });
});
