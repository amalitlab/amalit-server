// #5845: the active workload driven against sessionless /mcp, and the figures the L report reads. Injected clock, sleep and
// fetchImpl; no server, stack or private anything is touched (run.sh is only run to its argument refusals).
import { test, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IN_FLIGHT_LIMIT_CODE, loadRecordOk, parseServingMode, run, shedOf, workloadValid } from './load.mjs';
import { loadWindowLine } from './persession.mjs';
import { reduceSessionlessInFlight } from './sampler.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const memory = 'e2e-alpha:perf-2899-1000';
const okBody = (id) => JSON.stringify({ jsonrpc: '2.0', id, result: { content: [] } });
const T3 = (id) => JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Too many requests in flight. Retry later.', data: { code: IN_FLIGHT_LIMIT_CODE } }, id });
const reply = (status, body = '{}', hdr = {}) => ({ status, headers: { get: (h) => hdr[h] ?? null }, text: async () => body });
const INIT_OK = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'x', version: '1' } } });

// A fake sessionless server: no session id unless `sid` says so; every request is recorded with its headers.
function fakeSessionless({ onCall = (b) => reply(200, okBody(b.id)), onInit = () => reply(200, INIT_OK), onNotify = () => reply(202, '') } = {}) {
  const reqs = [];
  const fetchImpl = async (_u, init) => {
    const b = JSON.parse(init.body);
    reqs.push({ method: b.method, headers: init.headers, name: b.params?.name });
    if (b.method === 'initialize') return onInit(b, reqs.filter((r) => r.method === 'initialize').length);
    if (b.method === 'notifications/initialized') return onNotify(b);
    if (b.method === 'tools/call') return onCall(b, reqs.filter((r) => r.method === 'tools/call').length);
    return reply(200, '{}');
  };
  return { fetchImpl, reqs };
}
function clock() {
  const c = { t: 0, q: [], now: () => c.t, sleep: (ms) => new Promise((res) => { c.q.push({ at: c.t + ms, res }); }) };
  c.drive = async (p) => {
    let done = false; p.then(() => { done = true; }, () => { done = true; });
    while (!done) {
      for (let i = 0; i < 50; i++) await Promise.resolve();
      if (done) break;
      if (!c.q.length) { await new Promise((r) => setTimeout(r, 0)); continue; }
      c.q.sort((a, b) => a.at - b.at);
      const w = c.q.shift(); c.t = Math.max(c.t, w.at); w.res();
    }
    return p;
  };
  return c;
}
const go = (c, srv, over = {}) => c.drive(run({ base: 'http://x', key: 'synthetic-key', workload: 'active', durationMs: 300_000, cap: 100, clients: 2,
  ratePerMin: 6, memory, fetchImpl: srv.fetchImpl, now: c.now, sleep: c.sleep, servingMode: 'sessionless', ...over }));

test('the serving mode defaults to sessionful and refuses anything but the two modes', () => {
  expect(parseServingMode(undefined)).toBe('sessionful');
  expect(parseServingMode('')).toBe('sessionful');
  expect(parseServingMode('sessionless')).toBe('sessionless');
  for (const bad of ['Sessionless', 'stateless', ' sessionless', 'true']) expect(() => parseServingMode(bad)).toThrow(/serving mode/);
});

test('a shed is typed only with 429, a Retry-After and the MCP_IN_FLIGHT_LIMIT envelope', () => {
  const env = JSON.parse(T3(5));
  expect(shedOf(429, '5', env)).toEqual({ typed: true, key: 'http_429|retry-after=5|MCP_IN_FLIGHT_LIMIT' });
  expect(shedOf(429, null, env)).toEqual({ typed: false, key: 'http_429|retry-after=none|MCP_IN_FLIGHT_LIMIT' });
  expect(shedOf(429, '5', { error: { code: -32000, data: { code: 'RATE_LIMITED' } } })).toEqual({ typed: false, key: 'http_429|retry-after=5|untyped' });
  expect(shedOf(429, '5', { error: { code: -32603, data: { code: IN_FLIGHT_LIMIT_CODE } } }).typed).toBe(false);
  expect(shedOf(429, 'soon', env).typed).toBe(false);
  expect(shedOf(429, '5', null).typed).toBe(false);
  expect(shedOf(200, '5', env)).toBeNull();
  expect(shedOf(503, '5', env)).toBeNull();
});

test('sessionless sends no Mcp-Session-Id on any request, introduces each client once, and serves the full mix', async () => {
  const c = clock(); const srv = fakeSessionless();
  const r = await go(c, srv, { clients: 3, durationMs: 600_000 });
  expect(srv.reqs.every((q) => !('mcp-session-id' in q.headers))).toBe(true);
  expect(srv.reqs.filter((q) => q.method === 'initialize')).toHaveLength(3);
  expect(srv.reqs.filter((q) => q.method === 'notifications/initialized')).toHaveLength(3);
  expect(r.active).toMatchObject({ servingMode: 'sessionless', clients: 3, total: 180, ok: 180, errors: 0, shed: 0, missed: 0, sessionIssued: 0, startupShed: 0 });
  expect(r.counts.ok).toBe(3);
  expect(workloadValid('active', r.counts, r.active)).toBe(true);
});

test('sessionless clients arrive staggered at their own first deadline, not all at t=0', async () => {
  const c = clock(); const at = [];
  const srv = fakeSessionless({ onInit: () => { at.push(c.now()); return reply(200, INIT_OK); } });
  await go(c, srv, { clients: 4, durationMs: 60_000 });
  expect(at).toEqual([0, 2500, 5000, 7500]);   // interval 10 s / 4 clients
});

test('a typed 429 on a call is a shed, not an error, and is not retried', async () => {
  const c = clock();
  const srv = fakeSessionless({ onCall: (b, n) => (n % 3 === 0 ? reply(429, T3(b.id), { 'retry-after': '5' }) : reply(200, okBody(b.id))) });
  const r = await go(c, srv, { clients: 1, durationMs: 300_000 });
  expect(r.active.total).toBe(30);
  expect(r.active.shed).toBe(10);
  expect(r.active.errors).toBe(0);
  expect(r.active.ok).toBe(20);
  expect(r.active.shedCodes).toEqual({ 'http_429|retry-after=5|MCP_IN_FLIGHT_LIMIT': 10 });
  expect(r.active.shedLatency.requests).toBe(10);
  expect(srv.reqs.filter((q) => q.method === 'tools/call')).toHaveLength(30);   // no extra request: a shed is not retried
  expect(workloadValid('active', r.counts, r.active)).toBe(true);
});

test('a 429 that is not T3\'s typed refusal is an error, labelled by what it lacked', async () => {
  const c = clock();
  const srv = fakeSessionless({ onCall: (b, n) => (n === 1 ? reply(429, T3(b.id)) : n === 2 ? reply(429, '{"error":"slow down"}', { 'retry-after': '5' }) : reply(200, okBody(b.id))) });
  const r = await go(c, srv, { clients: 1, durationMs: 300_000 });
  expect(r.active.shed).toBe(0);
  expect(r.active.errors).toBe(2);
  expect(r.active.errorCodes).toEqual({ 'amalit_get_node:http_429|retry-after=none|MCP_IN_FLIGHT_LIMIT': 1, 'amalit_get_node:http_429|retry-after=5|untyped': 1 });
});

test('a sessionless error is labelled by its envelope data.code; a 404 is an error, never an eviction', async () => {
  const c = clock();
  const deadline = (id) => JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: 'x', data: { code: 'MCP_CALL_DEADLINE' } } });
  const srv = fakeSessionless({ onCall: (b, n) => (n === 1 ? reply(200, deadline(b.id)) : n === 2 ? reply(404, '{}') : reply(200, okBody(b.id))) });
  const r = await go(c, srv, { clients: 1, durationMs: 300_000 });
  expect(r.active.evicted).toBe(0);
  expect(r.active.errorCodes).toEqual({ 'amalit_get_node:MCP_CALL_DEADLINE': 1, 'amalit_get_node:http_404': 1 });
  expect(r.active.total).toBe(30);   // the client kept calling after the 404
});

test('an initialize that returns a session id means the server is not sessionless: the run is invalid', async () => {
  const c = clock();
  const srv = fakeSessionless({ onInit: () => reply(200, INIT_OK, { 'mcp-session-id': 's1' }) });
  const r = await go(c, srv, { clients: 2 });
  expect(r.active.sessionIssued).toBe(2);
  expect(r.active.total).toBe(0);
  expect(workloadValid('active', r.counts, r.active)).toBe(false);
});

test('a typed 429 at startup waits its Retry-After and tries again; any other refusal fails the client', async () => {
  const c = clock(); const at = [];
  const srv = fakeSessionless({ onInit: (_b, n) => { at.push(c.now()); return n === 1 ? reply(429, T3(1), { 'retry-after': '5' }) : reply(200, INIT_OK); } });
  const r = await go(c, srv, { clients: 1, durationMs: 60_000 });
  expect(at).toEqual([0, 5000]);
  expect(r.active.startupShed).toBe(1);
  expect(r.active.startupShedCodes).toEqual({ 'initialize:http_429|retry-after=5|MCP_IN_FLIGHT_LIMIT': 1 });
  expect(r.counts.ok).toBe(1);
  expect(r.active.total).toBe(6);    // slot 0 is sent late, inside its own interval (the M schedule rule), so nothing is missed
  expect(r.active.missed).toBe(0);

  const c2 = clock();
  const srv2 = fakeSessionless({ onInit: () => reply(503, '{}') });
  const r2 = await go(c2, srv2, { clients: 1, durationMs: 60_000 });
  expect(r2.active).toMatchObject({ startupFailed: 1, startupShed: 0, total: 0, missed: 6, startupErrorCodes: { 'initialize:http_503': 1 } });
  expect(workloadValid('active', r2.counts, r2.active)).toBe(false);
});

test('the session workloads stay sessionful only', async () => {
  await expect(run({ base: 'http://x', key: 'k', workload: 'held', durationMs: 1, servingMode: 'sessionless' })).rejects.toThrow(/sessionful only/);
});

test('the sessionful active path is unchanged: no servingMode block, a 429 call is still an error', async () => {
  const c = clock(); let sid = 0;
  const fetchImpl = async (_u, init) => {
    const b = JSON.parse(init.body);
    if (b.method === 'initialize') return reply(200, '{}', { 'mcp-session-id': `s${++sid}` });
    if (b.method === 'tools/call') return reply(429, T3(b.id), { 'retry-after': '5' });
    return reply(200, '{}');
  };
  const r = await c.drive(run({ base: 'http://x', key: 'k', workload: 'active', durationMs: 60_000, cap: 10, clients: 1, ratePerMin: 6, memory, fetchImpl, now: c.now, sleep: c.sleep }));
  expect(r.active.servingMode).toBeUndefined();
  expect(r.active.shed).toBeUndefined();
  expect(r.active.errorCodes).toEqual({ 'amalit_get_node:http_429': 6 });
});

test('a sessionless load record is accepted only with its shed counters and no session issued', async () => {
  const c = clock(); const srv = fakeSessionless();
  const r = await go(c, srv, { clients: 2, durationMs: 300_000 });
  const line = { kind: 'load', workload: 'active', cap: 100, startAt: r.startAt, endAt: r.endAt, probe: r.probe, active: r.active, ...r.counts };
  expect(loadRecordOk(JSON.stringify(line), 'active')).toBe(true);
  expect(loadRecordOk(JSON.stringify({ ...line, active: { ...r.active, shed: undefined } }), 'active')).toBe(false);
  expect(loadRecordOk(JSON.stringify({ ...line, active: { ...r.active, servingMode: 'stateless' } }), 'active')).toBe(false);
  expect(loadRecordOk(JSON.stringify({ ...line, active: { ...r.active, sessionIssued: 1 } }), 'active')).toBe(false);
});

test('the sampler reduces the sessionless in-flight counters to counts, never principal keys', () => {
  const out = reduceSessionlessInFlight({ process: 61, principals: { 'user:abc-secret-id': 50, 'app:def': 11 } });
  expect(out).toEqual({ inFlight: 61, principals: 2, maxPerPrincipal: 50 });
  expect(JSON.stringify(out)).not.toMatch(/abc|def/);
  expect(reduceSessionlessInFlight({ process: 0, principals: {} })).toEqual({ inFlight: 0, principals: 0, maxPerPrincipal: 0 });
});

test('the load-window line reduces only the samples inside the load window', () => {
  const s = (at, o) => ({ kind: 'sample', at, rss: 100 + at, heapUsed: 10, eventLoop: { p50Ms: 1, p99Ms: at }, timeouts: { P2024: 0, P2028: at >= 20 ? 3 : 1 },
    mcp: { inFlight: 0 }, sessionless: { inFlight: at, principals: 1, maxPerPrincipal: Math.min(at, 50) }, ...o });
  const samples = [s(0), s(10), s(20), s(30), s(40), s(90)];
  const out = loadWindowLine({ samples, load: { workload: 'active', startAt: 10, endAt: 40, active: { servingMode: 'sessionless' } } });
  expect(out).toMatchObject({ kind: 'loadWindow', servingMode: 'sessionless', samples: 4,
    rssBytes: { median: 130, max: 140 }, eventLoopP99Ms: { median: 30, max: 40 },
    inFlightSessionless: { median: 30, max: 40 }, inFlightSessionful: { median: 0, max: 0 }, poolTimeouts: { P2024: 0, P2028: 2 } });
  expect(loadWindowLine({ samples: [s(10, { sessionless: 'not sampled' })], load: { startAt: 0, endAt: 20 } }).inFlightSessionless).toBe('not sampled');
});

test('run.sh refuses a bad serving mode or bound before it reserves or stages anything', () => {
  const sh = (env, workload = 'active') => spawnSync('bash', [join(here, 'run.sh'), 'diagtest', '1', '2', workload, '1'], { encoding: 'utf8', env: { ...process.env, ...env } });
  for (const [env, wl, msg] of [
    [{ DIAG_SERVING_MODE: 'stateless' }, 'active', /must be sessionful or sessionless/],
    [{ DIAG_SERVING_MODE: 'sessionless' }, 'held', /active workload only/],
    [{ DIAG_INFLIGHT_PER_PRINCIPAL: '0' }, 'active', /DIAG_INFLIGHT_PER_PRINCIPAL must be/],
    [{ DIAG_INFLIGHT_PER_PROCESS: '1e3' }, 'active', /DIAG_INFLIGHT_PER_PROCESS must be/],
  ]) {
    const r = sh(env, wl);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(msg);
  }
});

// #6726 LOCAL F1: an initialize answered 200 counts only with a JSON-RPC result and no error.
test.each([
  ['a JSON-RPC error', JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'x' } }), 'initialize:rpc_error'],
  ['an empty body', '{}', 'initialize:no_result'],
  ['a null result', JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }), 'initialize:no_result'],
  ['non-JSON', 'not json', 'initialize:no_result'],
])('an initialize answered 200 with %s fails the client and is labelled', async (_what, body, label) => {
  const c = clock();
  const srv = fakeSessionless({ onInit: () => reply(200, body) });
  const r = await go(c, srv, { clients: 1, durationMs: 300_000 });
  expect(r.active).toMatchObject({ startupFailed: 1, total: 0, missed: 30, errors: 0, startupErrorCodes: { [label]: 1 } });
  expect(srv.reqs.filter((q) => q.method === 'tools/call')).toHaveLength(0);
  expect(workloadValid('active', r.counts, r.active)).toBe(false);
});

// #6726 LOCAL delta P2: a 2xx initialize counts only when the answer carries the request's own id (1); a result under
// id null or another id is not this request's answer. A refusal envelope may still carry id null (T3 answers before it parses).
test.each([
  ['id null', JSON.stringify({ jsonrpc: '2.0', id: null, result: { protocolVersion: '2025-03-26' } })],
  ['another id', JSON.stringify({ jsonrpc: '2.0', id: 2, result: { protocolVersion: '2025-03-26' } })],
  ['no id', JSON.stringify({ jsonrpc: '2.0', result: { protocolVersion: '2025-03-26' } })],
])('an initialize answered 200 with a result under %s fails the client as id_mismatch', async (_what, body) => {
  const c = clock();
  const srv = fakeSessionless({ onInit: () => reply(200, body) });
  const r = await go(c, srv, { clients: 1, durationMs: 300_000 });
  expect(r.active).toMatchObject({ startupFailed: 1, total: 0, missed: 30, errors: 0, startupErrorCodes: { 'initialize:id_mismatch': 1 } });
  expect(srv.reqs.filter((q) => q.method === 'tools/call')).toHaveLength(0);
  expect(workloadValid('active', r.counts, r.active)).toBe(false);
});

test('an initialize refusal whose envelope carries id null is still T3\'s typed shed, then the matching answer opens', async () => {
  const c = clock();
  const srv = fakeSessionless({ onInit: (_b, n) => (n === 1 ? reply(429, T3(null), { 'retry-after': '5' }) : reply(200, INIT_OK)) });
  const r = await go(c, srv, { clients: 1, durationMs: 120_000 });
  expect(r.active).toMatchObject({ startupShed: 1, startupFailed: 0, startupShedCodes: { 'initialize:http_429|retry-after=5|MCP_IN_FLIGHT_LIMIT': 1 } });
  expect(r.active.startupErrorCodes).toEqual({});
  expect(r.counts.ok).toBe(1);
});

// #6726 LOCAL F3: each handshake refusal is recorded with its own status, Retry-After and code; the wait follows the header.
test('handshake refusals are labelled with the Retry-After each carried, and an untyped one is a labelled failure', async () => {
  const c = clock(); const at = [];
  const srv = fakeSessionless({
    onInit: (_b, n) => { at.push(c.now()); return n === 1 ? reply(429, T3(1), { 'retry-after': '5' }) : n === 2 ? reply(429, T3(1), { 'retry-after': '7' }) : reply(200, INIT_OK); },
    onNotify: (() => { let k = 0; return () => (++k === 1 ? reply(429, T3(null), { 'retry-after': '3' }) : reply(202, '')); })(),
  });
  const r = await go(c, srv, { clients: 1, durationMs: 120_000 });
  expect(at).toEqual([0, 5000, 12000]);
  expect(r.active.startupShed).toBe(3);
  expect(r.active.startupShedCodes).toEqual({
    'initialize:http_429|retry-after=5|MCP_IN_FLIGHT_LIMIT': 1,
    'initialize:http_429|retry-after=7|MCP_IN_FLIGHT_LIMIT': 1,
    'initialized:http_429|retry-after=3|MCP_IN_FLIGHT_LIMIT': 1,
  });
  expect(r.counts.ok).toBe(1);

  const c2 = clock();
  const srv2 = fakeSessionless({ onInit: () => reply(429, T3(1)) });   // no Retry-After: not T3's typed refusal
  const r2 = await go(c2, srv2, { clients: 1, durationMs: 60_000 });
  expect(r2.active).toMatchObject({ startupShed: 0, startupFailed: 1, startupErrorCodes: { 'initialize:http_429|retry-after=none|MCP_IN_FLIGHT_LIMIT': 1 } });
});
