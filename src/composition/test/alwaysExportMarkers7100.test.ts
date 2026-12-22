/**
 * hadron-server#7100 (Scope 1) — the planted-marker test on the always-export path, the security evidence for it.
 *
 * Telemetry runs at ratio 0, so a request root leaves only because it failed (or was slow): exactly the path #7100 adds.
 * Each value the specs name is sent in a request that is REFUSED, on the real server over HTTP:
 * - a refused regex pattern (a backreference) in a findNodes regex call, over MCP and GraphQL (cor:api:090:01);
 * - a task-finder phrase, against an Agent the caller cannot see, over MCP and GraphQL (cor:dmo:050:24);
 * - a secret value, sent to createSecret for an owner the caller cannot reach, and held by a real secret whose reveal is
 *   refused (cor:sec:060:02);
 * - a fetch credential, sent to createSecret for an owner the caller cannot reach, and held by a real webfetch-auth secret
 *   whose use is refused inside a job pass (cor:sec:060:02 use, cor:web:010:02).
 * Each refusal leaves as a root span with status ERROR, and no value reaches a span name, attribute, status description,
 * event, link, resource or scope. The roots carry no database spans (kept only because they failed).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace-base';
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
  regex: 'mk7100regex(a)\\1', // a backreference: refused before any search runs
  phrase: 'mk7100phrase deploy failed',
  secret: 'mk7100secretvalue',
  credential: 'mk7100credential',
};
const URL_PREFIX = 'https://api.example.test/v1';
const URL_OUTSIDE = 'https://elsewhere.example.test/mk7100path';

let server: Server;
let baseUrl: string;
let sidecar: Server;
const sidecarBodies: string[] = [];
const savedEnv = { ...process.env };

beforeAll(async () => {
  process.env.PASSKEY_SIGNING_ENABLED = 'true';
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // A stand-in for the webfetch capability tool: a refused use must never reach it.
  sidecar = createHttpServer((req: IncomingMessage, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/ops/contract') return res.end(JSON.stringify({ contract: 'webfetch@2', capabilities: ['redirects-none'] }));
      sidecarBodies.push(body);
      res.end(JSON.stringify({ method: 'GET', finalUrl: URL_OUTSIDE, status: 200, headers: {}, contentType: 'text/plain', body: 'ok', truncated: false }));
    });
  });
  await new Promise<void>((resolve) => sidecar.listen(0, '127.0.0.1', resolve));
});
afterAll(async () => {
  for (const k of ['PASSKEY_SIGNING_ENABLED', 'MCP_SERVING_MODE', 'WEBFETCH_TOOL_URL', 'AMALIT_ENCRYPTION_KEY', 'SECRET_ROOT_KEY']) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await closeServerIfStarted(server);
  await closeServerIfStarted(sidecar);
});

class TestReader extends MetricReader {
  protected onForceFlush(): Promise<void> { return Promise.resolve(); }
  protected onShutdown(): Promise<void> { return Promise.resolve(); }
}

let key: string;
let userId: string;
let restoreLog: () => void;
let exporter: InMemorySpanExporter;
const providers: Array<{ shutdown(): Promise<void> }> = [];

beforeEach(async () => {
  restoreLog = redirectLogOutput(() => undefined, 'info');
  await cleanDb(db);
  const suffix = generateId().slice(-8).toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: 'ae-org', urn: `ae-${suffix}.com` } });
  const user = await db.user.create({ data: { id: generateId(), githubUsername: `ae-${suffix}`, email: `ae-${suffix}@example.com`, roles: [] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' } });
  userId = user.id;
  key = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { userId: user.id, oauthScopes: [], keyHash: hashUserApiKey(key), keyPreview: key.slice(-4) } });
  exporter = new InMemorySpanExporter();
  // Ratio 0: no request root leaves by the ratio; every one exported below left because it failed.
  const made = createTelemetry({ ratio: 0, exporter, processor: 'simple', dbSpans: { minMs: 0, max: 1000 }, metricReader: new TestReader() });
  providers.push(made.provider, made.metrics);
  setSpanSink(made.sink);
});

afterEach(async () => {
  restoreLog();
  await shutdownSpanSink();
  await Promise.all(providers.splice(0).map((p) => p.shutdown().catch(() => undefined)));
  vi.restoreAllMocks();
});

async function graphql(body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'apollo-require-preflight': 'true', authorization: `Bearer ${key}`, ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}
async function mcp(name: string, args: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return { status: res.status, text: await res.text() };
}
/** A GraphQL answer that carries an error, or an MCP tool result that is an error: the request was refused. */
const refused = (text: string) => /"errors"\s*:\s*\[|"isError"\s*:\s*true/.test(text);

const isDb = (s: ReadableSpan) => s.name.startsWith('db ');
const turnEventLoop = async () => { for (let i = 0; i < 2; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };

describe('#7100 planted markers on refused requests reach no always-exported span', () => {
  it('a regex pattern, a task phrase, a secret value through create and reveal, a credential through create and use', async () => {
    process.env.AMALIT_ENCRYPTION_KEY = '11'.repeat(32);
    process.env.SECRET_ROOT_KEY = '22'.repeat(32);
    process.env.WEBFETCH_TOOL_URL = `http://127.0.0.1:${(sidecar.address() as AddressInfo).port}`;
    process.env.MCP_SERVING_MODE = 'sessionless';
    await upsertPlatformActions(db);
    const nowhere = generateId();
    // A memory the caller reads, so the regex search reaches its pattern guard (with none it returns before it).
    const orgId = (await db.orgMember.findFirstOrThrow({ where: { userId } })).organizationId;
    await db.memory.create({ data: { id: generateId(), name: 'ae-kb', urn: `ae-${generateId().toLowerCase()}.test:kb`, class: 'knowledge', organizationId: orgId, visibility: 'ORGANIZATION' } as never });

    // cor:api:090:01 — a refused pattern, over MCP and GraphQL.
    const regexMcp = await mcp('hadron_find_nodes', { query: MARK.regex, mode: 'regex', allMemories: true });
    expect(refused(regexMcp.text), regexMcp.text).toBe(true);
    const regexGql = await graphql({ query: 'query($q: String) { findNodes(query: $q, mode: regex) { __typename } }', variables: { q: MARK.regex } });
    expect(refused(regexGql.text), regexGql.text).toBe(true);

    // cor:dmo:050:24 — the task finder against an Agent that does not exist for the caller, over MCP and GraphQL.
    const finderMcp = await mcp('hadron_get_instructions', { agentRef: nowhere, phrase: MARK.phrase });
    expect(refused(finderMcp.text), finderMcp.text).toBe(true);
    const finderGql = await graphql({ query: 'query($a: ID, $p: String) { agentInstructions(agentRef: $a, phrase: $p) { state } }', variables: { a: nowhere, p: MARK.phrase } });
    expect(refused(finderGql.text), finderGql.text).toBe(true);

    // cor:sec:060:02 and cor:web:010:02 — the values sent to createSecret for an owner the caller cannot reach.
    const createRefused = await graphql({
      query: 'mutation($o: ID, $v: JSON!) { createSecret(ownerType: "app", ownerRef: $o, name: "tok", kind: "generic", value: $v) { id } }',
      variables: { o: nowhere, v: MARK.secret },
    });
    expect(refused(createRefused.text), createRefused.text).toBe(true);
    const credentialRefused = await graphql({
      query: 'mutation($o: ID, $v: JSON!, $m: JSON) { createSecret(ownerType: "app", ownerRef: $o, name: "tok", kind: "webfetch-auth", metadata: $m, value: $v) { id } }',
      variables: { o: nowhere, m: { type: 'bearer', urlPrefix: URL_PREFIX }, v: { type: 'bearer', token: MARK.credential } },
    });
    expect(refused(credentialRefused.text), credentialRefused.text).toBe(true);

    // cor:sec:060:02 — a real secret holding the value; its reveal is refused (the read grant was never activated).
    const revealApp = await db.app.create({ data: { name: 'ae-reveal', ownerUserId: userId, urn: `${generateId().toLowerCase()}:rv` } });
    const roleAgent = await db.agent.create({ data: { ownerUserId: userId, name: 'ae-role', urn: `${generateId().toLowerCase()}:ag` } as never });
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: revealApp.id, agentId: roleAgent.id, name: 'w1', slug: 'w1', heldByUserId: userId } });
    const session = await db.session.create({ data: { id: generateId(), appId: revealApp.id, userId, workerId: worker.id, agentId: roleAgent.id } });
    const ctx: Context = { db, userId, roles: [] } as unknown as Context;
    const secret = await resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: revealApp.id, name: 'tok', kind: 'generic', value: MARK.secret }, ctx) as { id: string };
    const issued = await resolvers.Mutation.issueSecretReadClient({}, { input: { secretRef: secret.id, holderKind: 'WORKER', holderRef: worker.id, autoDelete: false, maxReads: 2, reason: 'ae' } }, ctx) as { clientId: string };
    const reveal = await graphql({ query: 'mutation($c: ID!) { revealSecret(clientId: $c) { value } }', variables: { c: issued.clientId } }, { 'x-hadron-session': session.id });
    expect(refused(reveal.text), reveal.text).toBe(true);
    expect(reveal.text).not.toContain(MARK.secret);

    // cor:sec:060:02 use and cor:web:010:02 — a live use client whose fetch is refused (outside the bound prefix).
    await expect(refusedUse()).rejects.toBeDefined();
    expect(sidecarBodies.join('\n')).not.toContain(MARK.credential);

    await vi.waitFor(() => expect(exporter.getFinishedSpans().filter((s) => !isDb(s)).length).toBeGreaterThanOrEqual(9));
    await turnEventLoop();
    const spans = exporter.getFinishedSpans();
    const work = spans.filter((s) => !isDb(s));
    // Seven refused requests, each its own root, plus the job pass and its step (a pass is always kept).
    const requestRoots = work.filter((s) => !s.parentSpanContext && !s.name.startsWith('ae-'));
    expect(requestRoots.map((s) => s.name).sort()).toEqual([
      'hadron_find_nodes', 'hadron_get_instructions', 'mutation createSecret', 'mutation createSecret', 'mutation revealSecret',
      'query agentInstructions', 'query findNodes',
    ]);
    for (const root of requestRoots) {
      expect(root.status.code, root.name).toBe(SpanStatusCode.ERROR);
      if (root.status.message !== undefined) expect(root.status.message).toMatch(/^[A-Za-z][A-Za-z0-9_]*$/);
      expect(root.events).toEqual([]);
      // Kept only because it failed: the root alone.
      expect(spans.filter((s) => s.parentSpanContext?.spanId === root.spanContext().spanId), root.name).toEqual([]);
    }
    expect(work.map((s) => s.name)).toEqual(expect.arrayContaining(['ae-secret-use', 'use']));

    const seen = JSON.stringify(spans.map((s) => ({
      name: s.name, attributes: s.attributes, status: s.status, events: s.events, links: s.links,
      resource: s.resource.attributes, scope: s.instrumentationScope,
    })));
    for (const value of [...Object.values(MARK), URL_OUTSIDE, key, session.id, nowhere, issued.clientId]) {
      expect(seen.toLowerCase(), value).not.toContain(value.toLowerCase());
    }
    expect(seen).not.toContain('mk7100');
  });
});

/** The #4775 use path, as #7099's marker test builds it, with a fetch outside the bound prefix: refused before it leaves. */
async function refusedUse() {
  const org = await db.organization.create({ data: { name: 'ae-use', urn: `ae-use-${generateId().toLowerCase()}.test` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  const app = await db.app.create({ data: { name: 'ae-use', urn: `ae-use-${generateId().toLowerCase()}.test:app`, organizationId: org.id } });
  const agent = await db.agent.create({ data: { name: 'ae-use', urn: `ae-use-${generateId().toLowerCase()}.test:agent`, organizationId: org.id } });
  const secret = await resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: app.id, name: 'token', kind: 'webfetch-auth',
    metadata: { type: 'bearer', urlPrefix: URL_PREFIX }, value: { type: 'bearer', token: MARK.credential } }, { db, userId, roles: [] } as Context) as { id: string };
  const grantId = generateId();
  const clientId = generateId();
  await db.$executeRaw`INSERT INTO grants (id, app_id, grantee_app_id, action, action_values, reason, max_uses, created_at, updated_at)
    VALUES (${grantId}, ${app.id}, ${app.id}, 'secret.use', ${JSON.stringify({ secret: secret.id, 'auto-delete': 'keep', 'binding-prefix': URL_PREFIX, 'binding-header': 'Authorization' })}::jsonb, 'ae', 50, now(), now())`;
  await db.secretReadClient.create({ data: { id: clientId, grantId, appId: app.id, secretId: secret.id, secretName: 'token', issuerUserId: userId, selfIssued: false } });
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('ALTER TABLE grants DISABLE TRIGGER grants_guard');
    await tx.$executeRawUnsafe(`UPDATE grants SET activated_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 minute', verification_kind = 'passkey', verified_by = $2, issuer_user_id = $2 WHERE id = $1`, grantId, userId);
    await tx.$executeRawUnsafe('ALTER TABLE grants ENABLE TRIGGER grants_guard');
  });
  await db.actionTicket.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, action: 'secret.use', mintedBy: 'test' } });
  const run = await db.appRun.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', status: 'RUNNING', budgetActions: 20, entryNodeUrn: 'hrn:node:example.test:flows:start' } });
  const toolCtx = { db, run, log: () => undefined, principal: { db, appId: app.id, organizationId: org.id, clientId: `run:${run.id}`, roles: [] } };
  return runJobPass('ae-secret-use', () => jobStep('use', () => webRequest.execute(toolCtx as never, { method: 'GET', url: URL_OUTSIDE, secretClientId: clientId })));
}
