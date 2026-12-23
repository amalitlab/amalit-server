/**
 * hadron-server#7099 (slice 3a) — the root spans of real requests, on the real server over HTTP, read from an in-memory
 * exporter on the private provider at ratio 1.
 *
 * - A GraphQL operation is one root span named and attributed as its line; an MCP request with two tool calls is two;
 *   an unknown tool is `tools/call (unknown tool)`; an error carries only its stable code.
 * - Responses and access decisions are the same with telemetry off, on, and with an exporter that throws.
 * - Planted markers (the security evidence): the values the specs name — a findNodes regex pattern (cor:api:090:01), a
 *   task-finder phrase (cor:dmo:050:24), a secret value through reveal and through use (cor:sec:060:02), a credential
 *   through a credentialed fetch (cor:web:010:02) — and an inbound `traceparent` and a client operation name reach the
 *   server and appear in no exported span name, attribute, status description, resource or scope.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter, type ReadableSpan, type SpanExporter } from '@opentelemetry/sdk-trace-base';
import { MetricReader } from '@opentelemetry/sdk-metrics';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { redirectLogOutput } from '../../shared/lib/log/index.js';
import { createTelemetry } from '../../shared/lib/telemetry/otel.js';
import { setSpanSink, shutdownSpanSink } from '../../shared/lib/telemetry/spans.js';
import { jobStep, runJobPass } from '../../shared/lib/telemetry/jobLine.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../modules/auth/middleware/auth.js';
import { upsertPlatformActions } from '../../modules/platform/lib/grants/actions.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { webRequest } from '../../modules/platform/lib/runner/tools/webTools.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const MARK = {
  regex: 'mk7099regex(abc)+',
  phrase: 'mk7099phrase deploy failed',
  secret: 'mk7099secretvalue',
  credential: 'mk7099credential',
  operationName: 'mk7099opname',
  variable: 'mk7099variable',
  tool: 'mk7099tool',
};
/** A planted inbound trace: no span may continue it. */
const INBOUND_TRACE_ID = 'a7099a7099a7099a7099a7099a7099aa';
const TRACEPARENT = `00-${INBOUND_TRACE_ID}-b7099b7099b7099b-01`;
const URL_OK = 'https://api.example.test/v1/orders';

let server: Server;
let baseUrl: string;
let sidecar: Server;
const sidecarBodies: string[] = [];
const savedEnv = { ...process.env };

beforeAll(async () => {
  // revealSecret is in the schema only where passkey signing is switched on (deploymentSchema.ts).
  process.env.PASSKEY_SIGNING_ENABLED = 'true';
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // A stand-in for the webfetch capability tool on loopback: the credentialed fetch goes through the real client.
  sidecar = createHttpServer((req: IncomingMessage, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/ops/contract') return res.end(JSON.stringify({ contract: 'webfetch@2', capabilities: ['redirects-none'] }));
      sidecarBodies.push(body);
      res.end(JSON.stringify({ method: 'GET', finalUrl: URL_OK, status: 200, headers: {}, contentType: 'text/plain', body: 'ok', truncated: false }));
    });
  });
  await new Promise<void>((resolve) => sidecar.listen(0, '127.0.0.1', resolve));
});
afterAll(async () => {
  if (savedEnv.PASSKEY_SIGNING_ENABLED === undefined) delete process.env.PASSKEY_SIGNING_ENABLED;
  else process.env.PASSKEY_SIGNING_ENABLED = savedEnv.PASSKEY_SIGNING_ENABLED;
  await closeServerIfStarted(server);
  await closeServerIfStarted(sidecar);
});

let key: string;
let userId: string;
let restoreLog: () => void;
let exporter: InMemorySpanExporter;

/** Every database operation is a span (minimum 0), so the markers are looked for in all of them. */
const EVERY_DB_SPAN = { minMs: 0, max: 1000 };
const isDb = (s: ReadableSpan) => s.name.startsWith('db ');
const workSpans = () => exporter.getFinishedSpans().filter((s) => !isDb(s));

/** A metric reader the test collects by hand, so no test reaches the default OTLP metric exporter (#7099 slice 3c). */
class TestReader extends MetricReader {
  protected onForceFlush(): Promise<void> { return Promise.resolve(); }
  protected onShutdown(): Promise<void> { return Promise.resolve(); }
}
let metricReader: TestReader;

/** Every provider a test made: swapping the sink shuts none down, so afterEach does. */
const providers: Array<{ shutdown(): Promise<void> }> = [];
/** Every provider made in this file, with a spy on its shutdown, for the last test to read (a hook is seen only by a later test). */
const madeProviders: Array<{ shutdown: ReturnType<typeof vi.fn> }> = [];
function telemetry(target: SpanExporter | null, dbSpans = EVERY_DB_SPAN) {
  if (!target) return setSpanSink(null);
  metricReader = new TestReader();
  const made = createTelemetry({ ratio: 1, exporter: target, processor: 'simple', dbSpans, metricReader });
  madeProviders.push({ shutdown: vi.spyOn(made.provider, 'shutdown') as unknown as ReturnType<typeof vi.fn> });
  providers.push(made.provider, made.metrics);
  setSpanSink(made.sink);
}

beforeEach(async () => {
  restoreLog = redirectLogOutput(() => undefined, 'info');
  await cleanDb(db);
  const suffix = generateId().slice(-8).toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: 'ot-org', urn: `ot-${suffix}.com` } });
  const user = await db.user.create({ data: { id: generateId(), githubUsername: `ot-${suffix}`, email: `ot-${suffix}@example.com`, roles: [] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' } });
  userId = user.id;
  key = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { userId: user.id, oauthScopes: [], keyHash: hashUserApiKey(key), keyPreview: key.slice(-4) } });
  exporter = new InMemorySpanExporter();
  telemetry(exporter);
});

afterEach(async () => {
  restoreLog();
  await shutdownSpanSink();
  await Promise.all(providers.splice(0).map((p) => p.shutdown().catch(() => undefined)));
  vi.restoreAllMocks();
  for (const k of ['MCP_SERVING_MODE', 'WEBFETCH_TOOL_URL', 'AMALIT_ENCRYPTION_KEY', 'SECRET_ROOT_KEY']) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

async function graphql(body: unknown, credential?: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}/graphql`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', 'apollo-require-preflight': 'true', traceparent: TRACEPARENT,
      ...(credential ? { authorization: `Bearer ${credential}` } : {}), ...headers,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

async function mcp(body: unknown, credential: string) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${credential}`, traceparent: TRACEPARENT },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}
const toolCall = (name: string, args: Record<string, unknown>, id = 7) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

/**
 * The request, pass and step spans (database spans left out) are made when the response closes, just after the client has
 * read it: wait for the count to be reached, then for the event loop to turn twice, instead of a fixed sleep. Two turns
 * cover the close handlers a response runs once it has been read; they are a bound on those handlers, not a guarantee for a
 * close still waiting on socket I/O. A test that needs one of those waits for its own signal (#7857).
 */
async function spansSettled(count: number): Promise<ReadableSpan[]> {
  await vi.waitFor(() => expect(workSpans().length).toBeGreaterThanOrEqual(count));
  await turnEventLoop();
  return workSpans();
}
const turnEventLoop = async () => { for (let i = 0; i < 2; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };

describe('#7099 root spans on the real server', () => {
  it('a GraphQL operation is one root span with the line\'s name and fields only; an inbound traceparent is not continued', async () => {
    const r = await graphql({ query: `query ${MARK.operationName}($v: String!) { me { id } __type(name: $v) { name } }`, operationName: MARK.operationName, variables: { v: MARK.variable } }, key);
    expect(r.status).toBe(200);
    const [span, ...rest] = await spansSettled(1);
    expect(rest).toEqual([]);
    expect(span.name).toBe('query me,__type');
    expect(span.parentSpanContext).toBeUndefined();
    expect(span.spanContext().traceId).not.toBe(INBOUND_TRACE_ID);
    expect(span.status).toEqual({ code: SpanStatusCode.OK });
    expect(span.events).toEqual([]);
    expect(Object.keys(span.attributes).sort()).toEqual(['hadron.caller', 'hadron.db_ms', 'hadron.db_ops', 'hadron.db_rows', 'hadron.db_spans_dropped', 'hadron.duration_ms', 'hadron.name', 'hadron.op_type', 'hadron.outcome', 'hadron.session', 'hadron.status', 'hadron.surface'].sort());
    expect(span.attributes).toMatchObject({ 'hadron.surface': 'graphql', 'hadron.caller': 'user_key', 'hadron.status': 200, 'hadron.outcome': 'ok' });
    expect(span.attributes['hadron.db_ops']).toBeGreaterThan(0);
    // 3b: every operation the real client counted is a child of the request, named and attributed by model and operation only.
    const dbSpans = exporter.getFinishedSpans().filter(isDb);
    expect(dbSpans).toHaveLength(span.attributes['hadron.db_ops'] as number);
    expect(span.attributes['hadron.db_spans_dropped']).toBe(0);
    for (const s of dbSpans) {
      expect(s.name).toMatch(/^db ([A-Z][A-Za-z]*\.[a-zA-Z]+|\$[a-zA-Z]+)$/);
      expect(s.parentSpanContext?.spanId).toBe(span.spanContext().spanId);
      expect(Object.keys(s.attributes).filter((k) => k !== 'hadron.model')).toEqual(['hadron.operation']);
    }
    expect(dbSpans.some((s) => s.name.startsWith('db UserApiKey.'))).toBe(true);
    expect(JSON.stringify([span.name, span.attributes, span.status])).not.toMatch(/mk7099/);
  });

  it('an MCP request with two tool calls is two root spans; an unknown tool is not named; a refusal carries its code', async () => {
    process.env.MCP_SERVING_MODE = 'sessionless';
    const r = await mcp([toolCall('amalit_whoami', {}, 1), toolCall(MARK.tool, { a: MARK.variable }, 2)], key);
    expect(r.status).toBe(200);
    const spans = await spansSettled(2);
    expect(spans.map((s) => s.name).sort()).toEqual(['amalit_whoami', 'tools/call (unknown tool)']);
    for (const s of spans) expect(s.parentSpanContext).toBeUndefined();
    expect(spans.find((s) => s.name === 'amalit_whoami')!.status).toEqual({ code: SpanStatusCode.OK });
    expect(spans.find((s) => s.name === 'tools/call (unknown tool)')!.status).toEqual({ code: SpanStatusCode.ERROR, message: 'INVALID_PARAMS' });
    expect(JSON.stringify(spans.map((s) => [s.name, s.attributes, s.status]))).not.toMatch(/mk7099/);

    const refused = await graphql({ query: '{ nope }' }, key);
    expect(refused.status).toBe(400);
    await vi.waitFor(() => expect(workSpans()).toHaveLength(3));
    const last = workSpans()[2];
    expect(last.status.code).toBe(SpanStatusCode.ERROR);
    expect(last.status.message).toMatch(/^[A-Za-z][A-Za-z0-9_]*$/);
  });
});

describe('#7490 the database spans of one MCP batch are bounded in total', () => {
  it('a batch of tool calls holds and makes no more than the cap between them, and counts the rest as dropped', async () => {
    process.env.MCP_SERVING_MODE = 'sessionless';
    const cap = 2;
    telemetry(exporter, { minMs: 0, max: cap });
    const r = await mcp([1, 2, 3, 4].map((id) => toolCall('amalit_whoami', {}, id)), key);
    expect(r.status).toBe(200);
    const roots = await spansSettled(4);
    const made = exporter.getFinishedSpans().filter(isDb);
    // Each root counts its own call's operations; its dropped count is those minus the database spans made under it.
    const madeUnder = (root: ReadableSpan) => made.filter((s) => s.parentSpanContext?.spanId === root.spanContext().spanId).length;
    for (const root of roots) expect(root.attributes['hadron.db_spans_dropped']).toBe((root.attributes['hadron.db_ops'] as number) - madeUnder(root));
    const counted = roots.reduce((sum, s) => sum + (s.attributes['hadron.db_ops'] as number), 0);
    // Four calls each ran at least one operation: more than the cap were counted, and the cap bounds what the batch made.
    expect(counted).toBeGreaterThan(cap);
    expect(made).toHaveLength(cap);
  });
});

describe('#7099 telemetry changes no response', () => {
  const normalize = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>');

  it('answers and refuses exactly alike with telemetry off, on, and with an exporter that throws', async () => {
    const run = async () => {
      const out: Array<{ status: number; text: string }> = [];
      for (const [body, credential] of [
        [{ query: '{ me { githubUsername } }' }, key],
        [{ query: '{ me { githubUsername } }' }, undefined],
        [{ query: '{ me { githubUsername } }' }, 'hdr_user_notakey'],
        [{ query: '{ nope }' }, key],
      ] as const) {
        const r = await graphql(body, credential);
        out.push({ status: r.status, text: normalize(r.text) });
      }
      process.env.MCP_SERVING_MODE = 'sessionless';
      for (const call of [toolCall('amalit_whoami', {}), toolCall(MARK.tool, {})]) {
        const m = await mcp(call, key);
        out.push({ status: m.status, text: normalize(m.text) });
      }
      delete process.env.MCP_SERVING_MODE;
      return out;
    };
    telemetry(null);
    const off = await run();
    telemetry(exporter);
    const on = await run();
    await vi.waitFor(() => expect(workSpans()).toHaveLength(6));
    let thrown = 0;
    telemetry({ export: () => { thrown += 1; throw new Error('exporter down'); }, shutdown: async () => undefined }, { minMs: 0, max: 0 });
    const failing = await run();
    await vi.waitFor(() => expect(thrown).toBe(6));
    // 3b: and alike when it throws with database spans in the trace.
    thrown = 0;
    telemetry({ export: () => { thrown += 1; throw new Error('exporter down'); }, shutdown: async () => undefined });
    const failingDb = await run();
    await vi.waitFor(() => expect(thrown).toBeGreaterThan(6));
    expect(failingDb).toEqual(off);
    expect(on).toEqual(off);
    expect(failing).toEqual(off);
  });
});

describe('#7099 planted markers reach no span and no metric', () => {
  it('a regex pattern, a task phrase, a secret value through reveal and use, a credential, a traceparent and an operation name', async () => {
    process.env.AMALIT_ENCRYPTION_KEY = '11'.repeat(32);
    process.env.SECRET_ROOT_KEY = '22'.repeat(32);
    process.env.WEBFETCH_TOOL_URL = `http://127.0.0.1:${(sidecar.address() as AddressInfo).port}`;
    await upsertPlatformActions(db);

    // cor:api:090:01 — a findNodes regex call, over MCP and GraphQL.
    process.env.MCP_SERVING_MODE = 'sessionless';
    const regexMcp = await mcp(toolCall('amalit_find_nodes', { query: MARK.regex, mode: 'regex', allMemories: true }), key);
    expect(regexMcp.status).toBe(200);
    const regexGql = await graphql({ query: `query ${MARK.operationName}($q: String) { findNodes(query: $q, mode: regex) { __typename } }`, operationName: MARK.operationName, variables: { q: MARK.regex } }, key);
    expect(regexGql.status).toBe(200);

    // cor:dmo:050:24 — the task finder, over MCP and GraphQL, against an Agent of the caller's organization.
    const org = (await db.orgMember.findFirstOrThrow({ where: { userId } })).organizationId;
    const agent = await db.agent.create({ data: { organizationId: org, name: 'ot-agent', urn: `${generateId().toLowerCase()}:ot-agent` } });
    const finderMcp = await mcp(toolCall('amalit_get_instructions', { agentRef: agent.id, phrase: MARK.phrase }), key);
    expect(finderMcp.status).toBe(200);
    const finderGql = await graphql({ query: 'query($a: ID, $p: String) { agentInstructions(agentRef: $a, phrase: $p) { state } }', variables: { a: agent.id, p: MARK.phrase } }, key);
    expect(finderGql.status).toBe(200);
    delete process.env.MCP_SERVING_MODE;

    // cor:sec:060:02 — a secret value planted through createSecret and read back through revealSecret, by a bound worker.
    const revealApp = await db.app.create({ data: { name: 'ot-reveal', ownerUserId: userId, urn: `${generateId().toLowerCase()}:rv` } });
    const roleAgent = await db.agent.create({ data: { ownerUserId: userId, name: 'ot-role', urn: `${generateId().toLowerCase()}:ag` } as never });
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: revealApp.id, agentId: roleAgent.id, name: 'w1', slug: 'w1', heldByUserId: userId } });
    const session = await db.session.create({ data: { id: generateId(), appId: revealApp.id, userId, workerId: worker.id, agentId: roleAgent.id } });
    const created = await graphql({
      query: 'mutation($o: ID, $v: JSON!) { createSecret(ownerType: "app", ownerRef: $o, name: "tok", kind: "generic", value: $v) { id } }',
      variables: { o: revealApp.id, v: MARK.secret },
    }, key);
    expect(created.status, created.text).toBe(200);
    const secretId = JSON.parse(created.text).data.createSecret.id as string;
    const ctx: Context = { db, userId, roles: [] } as unknown as Context;
    const issued = await resolvers.Mutation.issueSecretReadClient({}, { input: { secretRef: secretId, holderKind: 'WORKER', holderRef: worker.id, autoDelete: false, maxReads: 2, reason: 'ot' } }, ctx) as { clientId: string; grantId: string };
    await activateGrant(issued.grantId, userId);
    const revealed = await graphql({ query: 'mutation($c: ID!) { revealSecret(clientId: $c) { value } }', variables: { c: issued.clientId } }, key, { 'x-hadron-session': session.id });
    expect(revealed.status, revealed.text).toBe(200);
    expect(revealed.text).toContain(MARK.secret); // it was revealed

    // cor:sec:060:02 use and cor:web:010:02 — a credential injected into a credentialed fetch by the web_request run tool,
    // through the real webfetch client to a loopback stand-in, inside a job pass (the run path has no request scope).
    await expect(secretUse()).resolves.toMatchObject({ status: 200 });
    expect(sidecarBodies.join('\n')).toContain(MARK.credential); // the credential was sent

    const spans = await spansSettled(8);
    // The eight the requests and the pass made; a ninth would be a span nobody planned for, and the names below pin each.
    expect(spans).toHaveLength(8);
    expect(exporter.getFinishedSpans().some((s) => s.name.startsWith('db Secret'))).toBe(true); // the secret's own reads and writes are among them
    const names = spans.map((s) => s.name);
    for (const expected of ['amalit_find_nodes', 'query findNodes', 'amalit_get_instructions', 'query agentInstructions', 'mutation createSecret', 'mutation revealSecret', 'ot-secret-use', 'use']) {
      expect(names, expected).toContain(expected);
    }

    const seen = JSON.stringify(spans.map((s) => ({
      name: s.name, attributes: s.attributes, status: s.status, events: s.events, links: s.links,
      resource: s.resource.attributes, scope: s.instrumentationScope, trace: s.spanContext().traceId, parent: s.parentSpanContext?.spanId ?? null,
    })));
    for (const value of [...Object.values(MARK), INBOUND_TRACE_ID, 'b7099b7099b7099b', key, session.id]) {
      expect(seen.toLowerCase(), value).not.toContain(value.toLowerCase());
    }
    expect(seen).not.toContain('mk7099');
    for (const s of spans) expect(s.events).toEqual([]);

    // Slice 3c: the metrics made from the same requests and pass carry no marker either, in any name, label or value.
    const { resourceMetrics, errors } = await metricReader.collect();
    expect(errors).toEqual([]);
    const metrics = resourceMetrics.scopeMetrics.flatMap((m) => m.metrics);
    const requestNames = metrics.find((m) => m.descriptor.name === 'hadron.request.duration')!.dataPoints.map((p) => p.attributes['hadron.name']);
    for (const expected of ['amalit_find_nodes', 'query findNodes', 'amalit_get_instructions', 'query agentInstructions', 'mutation createSecret', 'mutation revealSecret']) {
      expect(requestNames, expected).toContain(expected);
    }
    expect(metrics.find((m) => m.descriptor.name === 'hadron.job.pass.duration')!.dataPoints.map((p) => p.attributes['hadron.job'])).toEqual(['ot-secret-use']);
    // The resource is exactly the two fixed keys: nothing from the environment rides along (Riana, SECURITY P3 at a520bcec).
    expect(Object.keys(resourceMetrics.resource.attributes).sort()).toEqual(['service.name', 'service.version']);
    const metricsSeen = JSON.stringify({ resource: resourceMetrics.resource.attributes, metrics });
    for (const value of [...Object.values(MARK), INBOUND_TRACE_ID, 'b7099b7099b7099b', key, session.id]) {
      expect(metricsSeen.toLowerCase(), value).not.toContain(value.toLowerCase());
    }
    expect(metricsSeen).not.toContain('mk7099');
  });
});

describe('#7490 test hygiene, read by the last test of the file', () => {
  it('every provider an earlier test made was shut down by the afterEach hook', () => {
    // Order dependence: this reads the providers made by the tests above it and by beforeEach, so it must stay the last test of the file.
    expect(madeProviders.length).toBeGreaterThan(0);
    // The last one is this test's own, made by beforeEach and shut down by the afterEach still to come.
    for (const made of madeProviders.slice(0, -1)) expect(made.shutdown).toHaveBeenCalled();
  });
});

async function activateGrant(grantId: string, issuer: string) {
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('ALTER TABLE grants DISABLE TRIGGER grants_guard');
    await tx.$executeRawUnsafe(`UPDATE grants SET activated_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 minute', verification_kind = 'passkey', verified_by = $2, issuer_user_id = $2 WHERE id = $1`, grantId, issuer);
    await tx.$executeRawUnsafe('ALTER TABLE grants ENABLE TRIGGER grants_guard');
  });
}

/** The #4775 use path: an App secret of kind webfetch-auth behind a live `secret.use` client, used by a run's web_request. */
async function secretUse() {
  const org = await db.organization.create({ data: { name: 'ot-use', urn: `ot-use-${generateId().toLowerCase()}.test` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  const app = await db.app.create({ data: { name: 'ot-use', urn: `ot-use-${generateId().toLowerCase()}.test:app`, organizationId: org.id } });
  const agent = await db.agent.create({ data: { name: 'ot-use', urn: `ot-use-${generateId().toLowerCase()}.test:agent`, organizationId: org.id } });
  const secret = await resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: app.id, name: 'token', kind: 'webfetch-auth',
    metadata: { type: 'bearer', urlPrefix: 'https://api.example.test/v1' }, value: { type: 'bearer', token: MARK.credential } }, { workerCredential: null, db, userId, roles: [] } as Context) as { id: string };
  const grantId = generateId();
  const clientId = generateId();
  await db.$executeRaw`INSERT INTO grants (id, app_id, grantee_app_id, action, action_values, reason, max_uses, created_at, updated_at)
    VALUES (${grantId}, ${app.id}, ${app.id}, 'secret.use', ${JSON.stringify({ secret: secret.id, 'auto-delete': 'keep', 'binding-prefix': 'https://api.example.test/v1', 'binding-header': 'Authorization' })}::jsonb, 'ot', 50, now(), now())`;
  await db.secretReadClient.create({ data: { id: clientId, grantId, appId: app.id, secretId: secret.id, secretName: 'token', issuerUserId: userId, selfIssued: false } });
  await activateGrant(grantId, userId);
  await db.actionTicket.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, action: 'secret.use', mintedBy: 'test' } });
  const run = await db.appRun.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', status: 'RUNNING', budgetActions: 20, entryNodeUrn: 'hrn:node:example.test:flows:start' } });
  const toolCtx = { db, run, log: () => undefined, principal: { db, appId: app.id, organizationId: org.id, clientId: `run:${run.id}`, roles: [] } };
  return runJobPass('ot-secret-use', () => jobStep('use', () => webRequest.execute(toolCtx as never, { method: 'GET', url: URL_OK, secretClientId: clientId }))) as Promise<{ status: number }>;
}
