// #6221 (F12 of #5985): every HTTP step of the synthetic provider walk has a deadline, and a step that times out fails the walk
// with a step-specific diagnostic that names no URL, credential, code or OAuth state. A responsive stub is the control: the walk
// still passes all four providers, success and failure.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SECRET = 'hdr_user_SECRET-6221';
const dir = mkdtempSync(join(tmpdir(), 'walk6221-'));
const creds = join(dir, 'credentials.json');
writeFileSync(creds, JSON.stringify({ 'alpha-admin': SECRET }));
const servers = [];
after(() => { for (const s of servers) { s.closeAllConnections?.(); s.close(); } rmSync(dir, { recursive: true, force: true }); });

const listen = async (handler) => {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
};
const readBody = (req) => new Promise((resolve) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => resolve(b)); });

/** Run the walk as a child process; resolves with its exit code, output and elapsed milliseconds. */
function walk(env) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [fileURLToPath(new URL('./provider-walk.mjs', import.meta.url))], {
      env: { PATH: process.env.PATH, PROVIDER_WALK_CREDENTIALS: creds, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    const guard = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.on('close', (code, signal) => { clearTimeout(guard); resolve({ code, signal, out, err, ms: Date.now() - started }); });
  });
}

// Distinctive values, so a message that carried any of them would show.
const STATE = 'STATE-SECRET-6221';
const CODE = 'CODE-SECRET-6221';
const NONCE = 'NONCE-SECRET-6221';
const FORM_TOKEN = 'FORMTOKEN-SECRET-6221';
const COOKIE = 'COOKIE-SECRET-6221';
const SECRETS = [SECRET, STATE, CODE, NONCE, FORM_TOKEN, COOKIE];

/** The deadline the stalled cases give every step, the ones meant to succeed included, so it must outlast a slow runner (#7722). */
const DEADLINE_MS = 1500;

/**
 * A stub that answers every step of the first walk pass (GMAIL, failure pass first) except `stall`, which it handles by `mode`:
 * 'silent' accepts the request and never answers; 'body' sends the headers and never ends the body.
 * Every request, a healthy one too, is first held for `delayMs`.
 */
async function stubStalling(stall, mode, delayMs = 0) {
  return listen(async (req, res) => {
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const url = new URL(req.url, 'http://x');
    const host = `http://${req.headers.host}`;
    const json = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
    const hang = () => { if (mode === 'body') { res.writeHead(200); res.flushHeaders(); } /* else: never answer */ };
    if (url.pathname === '/graphql') {
      const q = JSON.parse(await readBody(req)).query;
      if (q.includes('startConnection')) return stall === 'start-connection' ? hang() : json({ data: { startConnection: { flowId: 'flow', authorizeUrl: `${host}/auth/gmail?s=${STATE}` } } });
      if (q.includes('connectionFlow')) return stall === 'connection-flow' ? hang() : json({ data: { connectionFlow: { status: 'FAILED', connectionId: null, failureCode: 'DENIED' } } });
      // the list query: 'connections-before' is the first, 'connections-after' the second of a pass
      listed += 1;
      const name = listed % 2 === 1 ? 'connections-before' : 'connections-after';
      return stall === name ? hang() : json({ data: { exchangeConnections: [] } });
    }
    if (url.pathname === '/__test/issue') { await readBody(req); return stall === 'mock-issue' ? hang() : json({ code: CODE }); }
    if (req.method === 'GET' && url.pathname.endsWith('/callback')) return stall === 'callback' ? hang() : res.end('ok');
    if (req.method === 'GET') {
      if (stall === 'consent-page') return hang();
      res.setHeader('set-cookie', `sid=${COOKIE}; Path=/`);
      return res.end(`<input name="nonce" value="${NONCE}"><input name="token" value="${FORM_TOKEN}">`);
    }
    if (req.method === 'POST') {
      await readBody(req);
      if (stall === 'consent-post') return hang();
      res.statusCode = 302; res.setHeader('location', `${host}/cb?state=${STATE}`); return res.end();
    }
    res.statusCode = 404; res.end();
  });
}
let listed = 0;

const STEPS = ['connections-before', 'start-connection', 'consent-page', 'consent-post', 'mock-issue', 'callback', 'connection-flow', 'connections-after'];
for (const mode of ['silent', 'body']) {
  for (const stall of STEPS) {
    test(`a stub that ${mode === 'silent' ? 'never answers' : 'sends headers and never ends the body'} at "${stall}" fails the walk within the deadline, naming that step and nothing secret`, async () => {
      listed = 0;
      const { base } = await stubStalling(stall, mode);
      const r = await walk({ PROVIDER_WALK_BASE: base, PROVIDER_WALK_MOCK: base, PROVIDER_WALK_TIMEOUT_MS: String(DEADLINE_MS) });
      const text = r.out + r.err;
      assert.notEqual(r.code, 0, 'the walk exits unsuccessfully');
      assert.equal(r.signal, null, 'it exits by itself, not by the test guard');
      assert.ok(r.ms < 8000, `it exits within a short deadline (took ${r.ms} ms)`);
      assert.match(text, new RegExp(`provider walk step "GMAIL failure ${stall}" timed out after ${DEADLINE_MS} ms`), text);
      for (const secret of SECRETS) assert.ok(!text.includes(secret), `a secret value is printed: ${secret.slice(0, 6)}`);
      assert.doesNotMatch(text, new RegExp(base.replace(/[.]/g, '\\.')), 'no URL (it can carry state and code) is printed');
      assert.doesNotMatch(text, /127\.0\.0\.1/);
    });
  }
}

test('a healthy step that is slow to answer does not use up the deadline: the walk still fails at the step that stalls', async () => {
  listed = 0;
  const { base } = await stubStalling('consent-page', 'silent', 600);
  const r = await walk({ PROVIDER_WALK_BASE: base, PROVIDER_WALK_MOCK: base, PROVIDER_WALK_TIMEOUT_MS: String(DEADLINE_MS) });
  assert.match(r.out + r.err, new RegExp(`provider walk step "GMAIL failure consent-page" timed out after ${DEADLINE_MS} ms`), r.out + r.err);
});

test('every README command that runs in the app container goes through incus exec (the Incus backend is the default)', () => {
  const readme = readFileSync(new URL('./README.md', import.meta.url), 'utf8');
  const commands = readme.match(/(?:incus exec \S+ -- )?docker exec [^`\n]*hadron-e2e-NAME-app-1[^`\n]*provider-walk\.mjs/g) ?? [];
  assert.ok(commands.length >= 2, `found ${commands.length}`);
  for (const command of commands) assert.match(command, /^incus exec hadron-e2e-NAME -- /);
});

test('a malformed location from the consent POST fails with a fixed message that does not echo it', async () => {
  const { base } = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const host = `http://${req.headers.host}`;
    const json = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
    if (url.pathname === '/graphql') {
      const q = JSON.parse(await readBody(req)).query;
      return json({ data: q.includes('startConnection') ? { startConnection: { flowId: 'f', authorizeUrl: `${host}/auth/gmail?s=1` } } : { exchangeConnections: [] } });
    }
    if (req.method === 'GET') { res.setHeader('set-cookie', 'sid=1; Path=/'); return res.end(`<input name="nonce" value="n"><input name="token" value="t">`); }
    await readBody(req); res.statusCode = 302; res.setHeader('location', `not a url ${STATE}`); res.end();
  });
  const r = await walk({ PROVIDER_WALK_BASE: base, PROVIDER_WALK_MOCK: base, PROVIDER_WALK_TIMEOUT_MS: '5000' });
  assert.notEqual(r.code, 0);
  assert.match(r.out + r.err, /provider walk step "GMAIL failure consent-post" answered a malformed URL/);
  assert.ok(!(r.out + r.err).includes(STATE));
});

test('a timeout value that is not a whole number of milliseconds stops the walk, and a base that is not this machine is refused', async () => {
  for (const bad of ['5s', '0', '-1', '1.5', '']) {
    const r = await walk({ PROVIDER_WALK_BASE: 'http://127.0.0.1:1', PROVIDER_WALK_MOCK: 'http://127.0.0.1:1', PROVIDER_WALK_TIMEOUT_MS: bad });
    assert.notEqual(r.code, 0, `value "${bad}"`);
    assert.match(r.err, /PROVIDER_WALK_TIMEOUT_MS must be a whole number of milliseconds/);
    assert.ok(!r.err.includes(`"${bad}"`) || bad === '');
  }
  const elsewhere = await walk({ PROVIDER_WALK_BASE: 'http://example.test:80', PROVIDER_WALK_MOCK: 'http://127.0.0.1:1' });
  assert.notEqual(elsewhere.code, 0);
  assert.match(elsewhere.err, /PROVIDER_WALK_BASE must be http:\/\/127\.0\.0\.1/);
});

test('control: a responsive stub passes all four providers, success and failure', async () => {
  let lastFail = false;
  let currentTool = '';
  const rows = [];
  const { base } = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const host = `http://${req.headers.host}`;
    const json = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
    if (url.pathname === '/graphql') {
      const q = JSON.parse(await readBody(req)).query;
      if (q.includes('startConnection')) return json({ data: { startConnection: { flowId: 'flow', authorizeUrl: `${host}/auth/x?s=1` } } });
      if (q.includes('connectionFlow')) {
        return json({ data: { connectionFlow: lastFail ? { status: 'FAILED', connectionId: null, failureCode: 'DENIED' } : { status: 'CONNECTED', connectionId: rows.at(-1).id, failureCode: null } } });
      }
      return json({ data: { exchangeConnections: rows } });
    }
    if (url.pathname === '/__test/issue') { const b = JSON.parse(await readBody(req)); lastFail = b.fail; currentTool = b.provider; return json({ code: 'code' }); }
    if (req.method === 'GET' && url.pathname.endsWith('/callback')) {
      if (!lastFail) rows.push({ id: `c${rows.length + 1}`, provider: 'X', mailboxEmail: `${currentTool}@e2e.test` });
      return res.end('ok');
    }
    if (req.method === 'GET') { res.setHeader('set-cookie', 'sid=1; Path=/'); return res.end('<input name="nonce" value="n"><input name="token" value="t">'); }
    if (req.method === 'POST') { await readBody(req); res.statusCode = 302; res.setHeader('location', `${host}/cb?state=st`); return res.end(); }
    res.statusCode = 404; res.end();
  });
  const r = await walk({ PROVIDER_WALK_BASE: base, PROVIDER_WALK_MOCK: base, PROVIDER_WALK_TIMEOUT_MS: '5000' });
  assert.equal(r.code, 0, r.out + r.err);
  for (const p of ['GMAIL', 'GOOGLE_CAL', 'GOOGLE_DRIVE', 'MS_EXCHANGE']) {
    assert.match(r.out, new RegExp(`${p}: failure PASS`));
    assert.match(r.out, new RegExp(`${p}: connection PASS`));
  }
});
