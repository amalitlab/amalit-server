/**
 * amalit-server#7149 — the bus lines name the NATS host at most: never the user, the password, a token or the query
 * that a `NATS_URL` may carry. Both lines go through the pino logger (src/shared/lib/log/), with a raw error reduced
 * to its name and code.
 *
 * No broker: `NatsBusClient.connect` is replaced, so the lines are judged on what `getBusClient()` writes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redirectLogOutput } from '../log/index.js';
import { closeBusClient, getBusClient, natsHostsOf } from './index.js';
import { NatsBusClient } from './natsBusClient.js';

const SECRET_URL = 'nats://alice:pa55word@nats.example.test:4222/?token=t0k3n';
const SECRETS = ['alice', 'pa55word', 't0k3n', 'token=', SECRET_URL];

const undo: Array<() => void> = [];
let savedUrl: string | undefined;
beforeEach(async () => {
  savedUrl = process.env.NATS_URL;
  await closeBusClient();
});
afterEach(async () => {
  while (undo.length) undo.pop()!();
  vi.restoreAllMocks();
  await closeBusClient();
  if (savedUrl === undefined) delete process.env.NATS_URL;
  else process.env.NATS_URL = savedUrl;
});

const capture = () => {
  const lines: Array<Record<string, unknown>> = [];
  undo.push(redirectLogOutput((line) => { lines.push(JSON.parse(line)); }, 'info'));
  return lines;
};

const expectNoSecret = (lines: unknown[]) => {
  const text = JSON.stringify(lines);
  for (const secret of SECRETS) expect(text).not.toContain(secret);
};

describe('#7149 the bus connected line', () => {
  it('is written through the logger with the host and port only', async () => {
    const lines = capture();
    const consoleLog = vi.spyOn(console, 'log');
    vi.spyOn(NatsBusClient, 'connect').mockResolvedValue({ close: async () => {} } as unknown as NatsBusClient);
    process.env.NATS_URL = SECRET_URL;

    expect(await getBusClient()).not.toBeNull();

    expect(lines).toEqual([expect.objectContaining({ level: 'info', event: 'bus.connected', nats_hosts: 'nats.example.test:4222' })]);
    expectNoSecret(lines);
    expect(consoleLog).not.toHaveBeenCalled();
  });
});

describe('#7149 the bus connect-failure line', () => {
  it('names the host and the error by name and code, never the URL or the error message', async () => {
    const lines = capture();
    const consoleError = vi.spyOn(console, 'error');
    const boom = Object.assign(new Error(`could not reach ${SECRET_URL}`), { code: 'CONNECTION_REFUSED' });
    vi.spyOn(NatsBusClient, 'connect').mockRejectedValue(boom);
    process.env.NATS_URL = SECRET_URL;

    expect(await getBusClient()).toBeNull();

    expect(lines).toEqual([expect.objectContaining({
      level: 'error', event: 'bus.connect_failed', nats_hosts: 'nats.example.test:4222',
      err: expect.objectContaining({ name: 'Error', code: 'CONNECTION_REFUSED' }),
    })]);
    expectNoSecret(lines);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('names a rejection that is not an Error by its type only', async () => {
    const lines = capture();
    vi.spyOn(NatsBusClient, 'connect').mockRejectedValue(`refused by ${SECRET_URL}`);
    process.env.NATS_URL = SECRET_URL;

    expect(await getBusClient()).toBeNull();

    expect(lines).toEqual([expect.objectContaining({ event: 'bus.connect_failed', err: { thrown: 'string' } })]);
    expectNoSecret(lines);
  });
});

describe('#7149 natsHostsOf', () => {
  it('keeps host and port of each server and drops user, password, path and query', () => {
    expect(natsHostsOf('nats://u:p@a.example:4222?x=1')).toBe('a.example:4222');
    expect(natsHostsOf('tls://tok@b.example')).toBe('b.example');
    expect(natsHostsOf('u:p@c.example:4223')).toBe('c.example:4223');
    expect(natsHostsOf('nats://u:p@a.example:4222, nats://v:q@[::1]:4222')).toBe('a.example:4222,[::1]:4222');
    expect(natsHostsOf('nats://172.17.0.1:4222')).toBe('172.17.0.1:4222');
  });

  it('writes a fixed word, never the input, for a server it cannot parse', () => {
    expect(natsHostsOf('nats://u:p@exa mple:42')).toBe('unparseable');
    expect(natsHostsOf('')).toBe('unparseable');
  });

  // George's P2 on #7185 (comment 7847300853): new URL() ends the authority at the first '/', so a token or password
  // holding an unencoded '/' was read as host (and port).
  it('writes unparseable, never a credential fragment, when the text before the @ holds a slash', () => {
    expect(natsHostsOf('nats://abc/def+ghi=@nats.example.test:4222')).toBe('unparseable');
    expect(natsHostsOf('nats://alice:12345/x@nats.example.test:4222')).toBe('unparseable');
    // Riana's P3-1 probes on #7185 (comment 7847769704).
    expect(natsHostsOf('nats://user:p@ss/word@nats.example.test:4222')).toBe('unparseable');
    expect(natsHostsOf('nats://ab,cd@nats.example.test:4222')).toBe('unparseable,nats.example.test:4222');
  });

  it('writes unparseable for an @ that sits in a query or a fragment', () => {
    expect(natsHostsOf('nats://nats.example.test:4222?x=sec@ret')).toBe('unparseable');
    expect(natsHostsOf('nats://nats.example.test:4222#sec@ret')).toBe('unparseable');
  });

  // Gaia's F1 on #7185 (comment 7847232544): an unencoded comma in a credential splits the URL into two pieces.
  it('writes unparseable for a piece without @ when another server carries credentials', () => {
    expect(natsHostsOf('nats://user:12,3@nats.example.test:4222')).toBe('unparseable,nats.example.test:4222');
    expect(natsHostsOf('nats://u:p@a.example:4222,nats://b.example:4222')).toBe('a.example:4222,unparseable');
  });
});
