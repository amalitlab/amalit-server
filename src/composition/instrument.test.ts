import { getDefaultIntegrations } from '@sentry/node';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('Sentry production instrumentation', () => {
  const previousDsn = process.env.SENTRY_DSN;
  const previousNodeEnv = process.env.NODE_ENV;
  const previousRate = process.env.SENTRY_TRACES_SAMPLE_RATE;

  afterEach(() => {
    if (previousRate === undefined) delete process.env.SENTRY_TRACES_SAMPLE_RATE;
    else process.env.SENTRY_TRACES_SAMPLE_RATE = previousRate;
    if (previousDsn === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = previousDsn;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    vi.doUnmock('@sentry/node');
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

  // Epic #7095: the SDK reads ANY rate, 0 included, as "tracing is on" and then instruments every Prisma query, Express
  // layer and GraphQL operation, although it samples none of them. So the question goes to the real SDK, not to our options.
  async function integrationsWithRate(rate: string | undefined): Promise<string[]> {
    const init = vi.fn();
    vi.doMock('@sentry/node', () => ({ init }));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    process.env.NODE_ENV = 'test';
    process.env.SENTRY_DSN = 'https://public@sentry.example/1';
    if (rate === undefined) delete process.env.SENTRY_TRACES_SAMPLE_RATE;
    else process.env.SENTRY_TRACES_SAMPLE_RATE = rate;

    await import('./instrument.js');

    const options = init.mock.calls[0]![0];
    // Either of these would bring an integration in without passing through the defaults asked for below.
    expect(options.integrations).toBeUndefined();
    expect(options.defaultIntegrations).toBeUndefined();
    return getDefaultIntegrations(options).map((integration) => integration.name);
  }

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['zero', '0'],
    ['not a number', 'off'],
    ['above one', '10'],
  ])('traces no database query when the trace rate is %s', async (_label, rate) => {
    const names = await integrationsWithRate(rate);
    expect(names).not.toContain('Prisma');
    expect(names).not.toContain('Express');
    expect(names).not.toContain('Graphql');
    // Error reporting keeps its own integrations.
    expect(names).toEqual(expect.arrayContaining(['Http', 'OnUncaughtException', 'OnUnhandledRejection']));
  });

  it('traces database queries when a trace rate is configured', async () => {
    expect(await integrationsWithRate('0.25')).toContain('Prisma');
  });
});
