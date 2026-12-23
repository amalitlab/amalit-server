/**
 * hadron-server#7099 (slice 3a) — the Sentry isolation test: with OpenTelemetry on, Sentry is never weakened.
 *
 * The process boots as production does: instrument.ts starts our telemetry (its real OTLP proto exporter, pointed at a
 * loopback collector, with the backend key in OTEL_EXPORTER_OTLP_HEADERS) and then initialises Sentry with its own
 * options; only Sentry's transport is replaced, to capture its envelopes. Then, on the real server:
 *
 * (a) an unexpected GraphQL fault is still captured and sent, with its request-scoped data intact: two concurrent
 *     requests each set a tag and a breadcrumb on their isolation scope, and each event carries its own only;
 * (b) the collector receives only our spans (scope `hadron-server`, the request lines' names), none of Sentry's or a
 *     library's; since slice 3c also our metrics (at /v1/metrics, same key), which carry nothing of the library's;
 * (c) Sentry's envelopes hold no span or transaction at all (its tracing is null) and none of our trace ids.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as sentry from '@sentry/node';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const OTLP_KEY = 'mk7099otlpkey';
const originalNodeEnv = process.env.NODE_ENV;
// Vitest already runs with NODE_ENV=test, which beforeAll sets, so a missing restore would leave the value unchanged and
// unseen. A marker in its place gives the restore something to put back.
// #6899: set as beforeAll's first step, not at load: the setup file's own beforeAll runs before this file's and loads the
// composition, whose auth manifest refuses vitest's BASE_URL=/ unless NODE_ENV is 'test' (oauth.ts).
let savedNodeEnv: string | undefined;
const savedConsoleLog = console.log;
const envelopes: string[] = [];
type ScopedEvent = { tags?: Record<string, string>; breadcrumbs?: Array<{ category?: string; message?: string }> };
const scoped: ScopedEvent[] = [];
const exports: Array<{ path: string; key: string | undefined; body: Buffer }> = [];
let collector: Server;
let server: Server | undefined;
let baseUrl: string;
let closeServer: (s: Server | undefined) => Promise<void>;
let shutdownSpanSink: () => Promise<void>;

/** Sentry's transport, replaced: every envelope it would send is kept as text. */
const captureTransport = (options: Parameters<typeof sentry.makeNodeTransport>[0]) => sentry.createTransport(options, async (request) => {
  envelopes.push(typeof request.body === 'string' ? request.body : Buffer.from(request.body).toString('utf8'));
  return { statusCode: 200 };
});

beforeAll(async () => {
  process.env.NODE_ENV = 'mk7490marker';
  savedNodeEnv = process.env.NODE_ENV;
  collector = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      exports.push({ path: req.url ?? '', key: req.headers['x-otlp-key'] as string | undefined, body: req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw });
      res.setHeader('content-type', 'application/x-protobuf');
      res.end();
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));

  process.env.NODE_ENV = 'test';
  process.env.SENTRY_DSN = 'http://public@127.0.0.1:9/1';
  delete process.env.SENTRY_TRACES_SAMPLE_RATE;
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
  process.env.OTEL_EXPORTER_OTLP_HEADERS = `x-otlp-key=${OTLP_KEY}`;
  process.env.OTEL_TRACES_SAMPLER_ARG = '1';
  process.env.AMALIT_TRACE_DB_SPAN_MIN_MS = '0'; // every database operation is a span, however fast the machine
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  // The real SDK with Sentry's own options from instrument.ts; only the transport is ours.
  // The event each request's scope produced is also kept as instrument.ts's scrubber receives it, before it drops tags
  // and breadcrumbs: that is where a scope that mixed two requests would show.
  vi.doMock('@sentry/node', () => ({
    ...sentry,
    init: (options: sentry.NodeOptions) => sentry.init({
      ...options,
      transport: captureTransport,
      beforeSend: (event, hint) => {
        scoped.push(structuredClone(event) as ScopedEvent);
        return options.beforeSend!(event, hint);
      },
    }),
  }));
  await import('../instrument.js');

  ({ shutdownSpanSink } = await import('../../shared/lib/telemetry/spans.js'));
  const fixture = await import('./startServerFixture.js');
  closeServer = fixture.closeServerIfStarted;
  server = createHttpServer(await fixture.createServerOnCleanDb());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000); // the hook itself imports the whole server, which can pass the default 10 s on a busy host

afterAll(async () => {
  await closeServer?.(server);
  await closeServer?.(collector);
  await sentry.close(0);
  for (const k of ['SENTRY_DSN', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_TRACES_SAMPLER_ARG', 'AMALIT_TRACE_DB_SPAN_MIN_MS']) delete process.env[k];
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
});

// --- a minimal OTLP protobuf reader: ExportTraceServiceRequest → spans (name, scope, trace id, parent, attributes, status).
type Field = { no: number; wire: number; bytes?: Buffer; num?: bigint };
function fieldsOf(buf: Buffer): Field[] {
  const out: Field[] = [];
  let i = 0;
  const varint = (): bigint => {
    let shift = 0n; let result = 0n;
    for (;;) {
      const b = buf[i++];
      result |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return result;
      shift += 7n;
    }
  };
  while (i < buf.length) {
    const tag = Number(varint());
    const no = tag >> 3; const wire = tag & 7;
    if (wire === 0) out.push({ no, wire, num: varint() });
    else if (wire === 1) { out.push({ no, wire, bytes: buf.subarray(i, i + 8) }); i += 8; }
    else if (wire === 2) { const len = Number(varint()); out.push({ no, wire, bytes: buf.subarray(i, i + len) }); i += len; }
    else if (wire === 5) { out.push({ no, wire, bytes: buf.subarray(i, i + 4) }); i += 4; }
    else throw new Error(`wire type ${wire}`);
  }
  return out;
}
const sub = (fs: Field[], no: number) => fs.filter((f) => f.no === no).map((f) => f.bytes!);
const str = (fs: Field[], no: number) => sub(fs, no)[0]?.toString('utf8');
function keyValues(fs: Field[], no: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const kv of sub(fs, no).map(fieldsOf)) {
    const value = fieldsOf(sub(kv, 2)[0] ?? Buffer.alloc(0))[0];
    out[str(kv, 1)!] = value?.wire === 2 ? value.bytes!.toString('utf8') : value?.wire === 1 ? value.bytes!.readDoubleLE(0) : Number(value?.num ?? 0);
  }
  return out;
}
interface OtlpSpan { scope: string; resource: Record<string, unknown>; traceId: string; parent: string; name: string; attributes: Record<string, unknown>; statusCode: number; statusMessage: string | undefined }
function spansOf(body: Buffer): OtlpSpan[] {
  const spans: OtlpSpan[] = [];
  for (const rs of sub(fieldsOf(body), 1).map(fieldsOf)) {
    const resource = keyValues(fieldsOf(sub(rs, 1)[0] ?? Buffer.alloc(0)), 1);
    for (const ss of sub(rs, 2).map(fieldsOf)) {
      const scope = str(fieldsOf(sub(ss, 1)[0] ?? Buffer.alloc(0)), 1) ?? '';
      for (const s of sub(ss, 2).map(fieldsOf)) {
        const status = fieldsOf(sub(s, 15)[0] ?? Buffer.alloc(0));
        spans.push({
          scope, resource, traceId: sub(s, 1)[0].toString('hex'), parent: (sub(s, 4)[0] ?? Buffer.alloc(0)).toString('hex'), name: str(s, 5) ?? '',
          attributes: keyValues(s, 9), statusCode: Number(status.find((f) => f.no === 3)?.num ?? 0), statusMessage: str(status, 2),
        });
      }
    }
  }
  return spans;
}

/** Sentry envelope items as [header, payload] pairs. */
function itemsOf(envelope: string): Array<[{ type?: string }, unknown]> {
  const lines = envelope.split('\n').filter(Boolean);
  const items: Array<[{ type?: string }, unknown]> = [];
  for (let i = 1; i + 1 < lines.length; i += 2) items.push([JSON.parse(lines[i]), JSON.parse(lines[i + 1])]);
  return items;
}

describe('#7099 Sentry with OpenTelemetry on', () => {
  // Restored in the describe's own hook, so the test after it can see the result (a top-level afterAll runs after every test).
  afterAll(() => {
    vi.restoreAllMocks(); // the console.log spy
    vi.doUnmock('@sentry/node');
    process.env.NODE_ENV = savedNodeEnv;
  });

  it('still reports a request\'s error with its own scope, and no span crosses between the two', async () => {
    const { db } = await import('../../shared/integrations/db/client.js');
    const { USER_API_KEY_PREFIX, hashUserApiKey } = await import('../../modules/auth/middleware/auth.js');
    const { currentRequestId } = await import('../../shared/lib/requestContext.js');
    const { trace } = await import('@opentelemetry/api');
    const user = await db.user.create({ data: { handle: `si-${randomBytes(4).toString('hex')}`, roles: [] } });
    const key = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
    await db.userApiKey.create({ data: { userId: user.id, oauthScopes: [], keyHash: hashUserApiKey(key), keyPreview: key.slice(-4) } });

    // An unexpected fault inside the request, after it set request-scoped data on its isolation scope.
    const realFindUnique = db.user.findUnique.bind(db.user) as (args: unknown) => Promise<unknown>;
    // The first request to arrive waits longest, so the second sets its own data in between: on a shared scope the first
    // event would carry the second's tag.
    let arrived = 0;
    vi.spyOn(db.user, 'findUnique').mockImplementation((async (args: { select?: unknown; where?: { id?: string } } | undefined) => {
      const rid = currentRequestId();
      if (args?.select || args?.where?.id !== user.id || !rid) return realFindUnique(args);
      const wait = arrived++ === 0 ? 200 : 20;
      sentry.getIsolationScope().setTag('probe_request', rid);
      sentry.addBreadcrumb({ category: 'probe', message: rid });
      await new Promise((resolve) => setTimeout(resolve, wait));
      throw new Error('probe fault');
    }) as never);

    const ask = () => fetch(`${baseUrl}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'apollo-require-preflight': 'true', authorization: `Bearer ${key}` },
      body: JSON.stringify({ query: '{ me { id } }' }),
    }).then(async (res) => ({ rid: res.headers.get('x-request-id')!, body: await res.json() as { errors?: unknown[] } }));
    const [a, b] = await Promise.all([ask(), ask()]);
    expect(arrived).toBe(2);
    expect(a.body.errors).toBeDefined();
    expect(b.body.errors).toBeDefined();
    // A library's span goes to the global provider (Sentry's), never ours.
    trace.getTracer('some-library').startSpan('library span').end();

    await sentry.flush(5000);
    await shutdownSpanSink();
    await vi.waitFor(() => expect(exports.length).toBeGreaterThan(0));

    // (a) each request's event carried its own scope only, and was sent (scrubbed as always).
    const items = envelopes.flatMap(itemsOf);
    const probed = scoped.filter((e) => e.tags?.probe_request);
    expect(probed.map((e) => e.tags!.probe_request).sort()).toEqual([a.rid, b.rid].sort());
    for (const event of probed) {
      expect(event.tags!.service).toBe('amalit-server');
      const crumbs = (event.breadcrumbs ?? []).filter((c) => c.category === 'probe').map((c) => c.message);
      expect(crumbs).toEqual([event.tags!.probe_request]);
    }
    const sentEvents = items.filter(([h]) => h.type === 'event').map(([, e]) => e as { tags?: Record<string, string>; request?: unknown; exception?: unknown });
    expect(sentEvents).toHaveLength(2);
    for (const event of sentEvents) {
      expect(event.tags).toEqual({ service: 'amalit-server' });
      expect(event.request).toEqual({ method: 'POST' });
      expect(event.exception).toEqual({ values: [{ type: 'Error' }] });
    }

    // (b) the collector holds only our spans, sent with the key from the environment.
    // Since slice 3c the shutdown also flushes the metrics, to /v1/metrics with the same key; nothing goes anywhere else.
    expect(exports.every((e) => (e.path === '/v1/traces' || e.path === '/v1/metrics') && e.key === OTLP_KEY)).toBe(true);
    const metricExports = exports.filter((e) => e.path === '/v1/metrics');
    expect(metricExports.length).toBeGreaterThan(0);
    // The library's span went to Sentry's provider: neither its tracer nor its span reaches our metrics.
    for (const e of metricExports) expect(e.body.toString('latin1')).not.toMatch(/some-library|library span/);
    const ours = exports.filter((e) => e.path === '/v1/traces').flatMap((e) => spansOf(e.body));
    const dbSpans = ours.filter((s) => s.name.startsWith('db '));
    const roots = ours.filter((s) => !s.name.startsWith('db '));
    expect(roots.map((s) => s.name)).toEqual(['query me', 'query me']);
    for (const s of roots) {
      expect(s.parent).toBe('');
      expect(s.statusCode).toBe(2); // ERROR
    }
    // 3b: each request's database spans are in its own trace, all of them (AMALIT_TRACE_DB_SPAN_MIN_MS=0, read at boot).
    for (const root of roots) {
      const own = dbSpans.filter((s) => s.traceId === root.traceId);
      expect(own.length).toBeGreaterThan(0);
      expect(own).toHaveLength(root.attributes['hadron.db_ops'] as number);
    }
    expect(dbSpans.every((s) => s.parent !== '' && roots.some((root) => root.traceId === s.traceId))).toBe(true);
    for (const s of ours) {
      expect(s.scope).toBe('amalit-server');
      expect(s.resource['service.name']).toBe('amalit-server');
      expect(Object.keys(s.attributes).every((k) => k.startsWith('hadron.'))).toBe(true);
    }

    // (c) Sentry sent no span and no transaction, and none of our trace ids.
    expect(items.map(([h]) => h.type).filter((t) => t === 'transaction' || t === 'span')).toEqual([]);
    const sent = envelopes.join('\n');
    for (const s of ours) expect(sent).not.toContain(s.traceId);
    expect(sent).not.toContain(OTLP_KEY);
  });
});

describe('#7490 the Sentry isolation test leaves the process as it found it', () => {
  it('console.log is not a spy and NODE_ENV is what it was', () => {
    expect(console.log).toBe(savedConsoleLog);
    expect(process.env.NODE_ENV).toBe(savedNodeEnv);
  });
});
