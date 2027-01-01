import * as sentry from '@sentry/node';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('Sentry production instrumentation', () => {
  const previousDsn = process.env.SENTRY_DSN;
  const previousNodeEnv = process.env.NODE_ENV;
  const previousRate = process.env.SENTRY_TRACES_SAMPLE_RATE;

  afterEach(async () => {
    await sentry.close(0);
    if (previousRate === undefined) delete process.env.SENTRY_TRACES_SAMPLE_RATE;
    else process.env.SENTRY_TRACES_SAMPLE_RATE = previousRate;
    if (previousDsn === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = previousDsn;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    // No vi.doUnmock('@sentry/node') here: every test registers its own mock before it imports. Vitest resolves the queued
    // mock actions concurrently (Promise.all in resolveMocks), so an unmock queued here could land after the next test's
    // doMock and delete it; instrument.ts would then get the real SDK back after resetModules, without its exports
    // ("init is not a function" under load).
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('installs every scrubber with the static trace lifecycle', async () => {
    const init = vi.fn();
    vi.doMock('@sentry/node', () => ({ init }));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    process.env.NODE_ENV = 'test';
    process.env.SENTRY_DSN = 'https://public@sentry.example/1';

    await import('./instrument.js');

    expect(init).toHaveBeenCalledOnce();
    const options = init.mock.calls[0]![0];
    expect(options).toMatchObject({
      dsn: process.env.SENTRY_DSN,
      traceLifecycle: 'static',
      beforeSend: expect.any(Function),
      beforeSendTransaction: expect.any(Function),
      beforeSendSpan: expect.any(Function),
    });

    const event = options.beforeSend({
      type: undefined,
      request: {
        method: 'POST',
        url: 'https://srv.example/hooks/wiring-secret/name',
      },
      exception: {
        values: [{ type: 'URIError', value: 'wiring-exception-secret' }],
      },
    });
    expect(event.request).toEqual({ method: 'POST' });
    expect(JSON.stringify(event)).not.toMatch(
      /wiring-secret|wiring-exception-secret/,
    );
  });

  // Epic #7095: the SDK takes ANY rate, 0 included, as "tracing is on" and then instruments every Prisma query, Express
  // layer and GraphQL operation. When our option is left out it also reads SENTRY_TRACES_SAMPLE_RATE itself, which brings
  // back request spans and sampled sentry-trace headers, though not those integrations. So these run the real init and read
  // what the client resolved, never the options we handed over.
  async function realInit(rate: string | undefined) {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    process.env.NODE_ENV = 'test';
    process.env.SENTRY_DSN = 'http://public@127.0.0.1:9/1';
    if (rate === undefined) delete process.env.SENTRY_TRACES_SAMPLE_RATE;
    else process.env.SENTRY_TRACES_SAMPLE_RATE = rate;

    // The real SDK, not a stub: after vi.resetModules() a second plain import of it comes back without its exports.
    vi.doMock('@sentry/node', () => ({ ...sentry }));
    await import('./instrument.js');

    const client = sentry.getClient<sentry.NodeClient>()!;
    expect(client.getOptions().dsn).toBe(process.env.SENTRY_DSN);
    const bootLine = log.mock.calls.map(([line]) => String(line)).find((line) => line.startsWith('[sentry] initialized'))!;
    return { rate: client.getOptions().tracesSampleRate, names: client.getOptions().integrations.map((integration) => integration.name), bootLine };
  }

  it.each([
    ['unset', undefined, false],
    ['empty', '', false],
    ['blank', '  ', false],
    ['zero', '0', false],
    ['zero with a fraction', '0.0', false],
    ['negative', '-1', true],
    ['above one', '10', true],
    ['not a number', 'off', true],
    ['a number with a tail', '0.5x', true],
  ])('traces nothing when the trace rate is %s', async (_label, rate, ignored) => {
    const { rate: resolved, names, bootLine } = await realInit(rate);
    expect(resolved ?? null, 'the SDK counts any other value, 0 included, as tracing being on').toBeNull();
    expect(names).not.toContain('Prisma');
    expect(names).not.toContain('Express');
    expect(names).not.toContain('Graphql');
    // Error reporting keeps its own integrations.
    expect(names).toEqual(expect.arrayContaining(['Http', 'OnUncaughtException', 'OnUnhandledRejection']));
    expect(bootLine).toContain('traces=off');
    expect(bootLine.includes('SENTRY_TRACES_SAMPLE_RATE ignored')).toBe(ignored);
  });

  it.each([['0.25', '0.25'], [' 0.5 ', '0.5'], ['1', '1']])('traces queries when the trace rate is %j', async (rate, shown) => {
    const { rate: resolved, names, bootLine } = await realInit(rate);
    expect(resolved).toBe(Number(shown));
    expect(names).toContain('Prisma');
    expect(bootLine).toContain(`traces=${shown})`);
  });
});
