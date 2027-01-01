// Run inside the disposable app container; never logs fixture credentials or OAuth state.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The defaults are the disposable stack's; the overrides exist so a test can point the walk at a local stub (#6221).
const base = process.env.PROVIDER_WALK_BASE ?? 'http://127.0.0.1:4100';
const mockBase = process.env.PROVIDER_WALK_MOCK ?? 'http://provider-mock:8080';
// The admin bearer goes to `base`, so an override may only name this machine.
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:[0-9]{1,5})?$/.test(base)) throw new Error('provider walk: PROVIDER_WALK_BASE must be http://127.0.0.1[:port] or http://localhost[:port]');
const token = JSON.parse(readFileSync(process.env.PROVIDER_WALK_CREDENTIALS ?? '/fixtures/credentials.json', 'utf8'))['alpha-admin'];
// #6221: every HTTP step has a deadline, so an unresponsive app or mock fails the walk instead of hanging it. Unset is 30 s;
// a set value must be a whole number of milliseconds from 1 to 999999999, and anything else stops the walk (the value is not echoed).
const rawTimeout = process.env.PROVIDER_WALK_TIMEOUT_MS;
if (rawTimeout !== undefined && !/^[1-9][0-9]{0,8}$/.test(rawTimeout)) throw new Error('provider walk: PROVIDER_WALK_TIMEOUT_MS must be a whole number of milliseconds, 1 to 999999999');
const timeoutMs = rawTimeout === undefined ? 30_000 : Number(rawTimeout);
// Where the walk is: provider and pass, prefixed to every step name, so a failure says which of the 8 passes and which step.
let at = '';
/**
 * One bounded HTTP step, headers AND body (a server that sends headers and stalls is also a timeout). A failure carries the step's
 * label and the deadline only: the URL (it can carry an OAuth state or a code), the headers and the body are never part of the
 * message. Any other transport failure is reported the same way.
 */
async function step(name, url, init = {}) {
  const label = `${at}${name}`;
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: () => { try { return JSON.parse(text); } catch { throw new Error(`provider walk step "${label}" answered a body that is not JSON`); } } };
  } catch (err) {
    if (String(err?.message).startsWith('provider walk step ')) throw err;
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    throw new Error(timedOut ? `provider walk step "${label}" timed out after ${timeoutMs} ms` : `provider walk step "${label}" failed: ${err?.cause?.code ?? err?.name ?? 'error'}`);
  }
}
/** A URL the app or the mock sent back, parsed without letting a malformed value (it can hold the OAuth state) reach an error. */
function parseUrl(value, label) {
  try { return new URL(value); } catch { throw new Error(`provider walk step "${at}${label}" answered a malformed URL`); }
}
const orgRef = 'hrn:org:e2e-alpha';
async function graphql(name, query, variables = {}) {
  const res = await step(name, `${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ query, variables }) });
  assert.equal(res.status, 200);
  const body = res.json();
  assert.equal(body.errors, undefined, JSON.stringify(body.errors));
  return body.data;
}
for (const [provider, route, tool] of [['GMAIL','gmail','gmail'], ['GOOGLE_CAL','google-cal','google-cal'], ['GOOGLE_DRIVE','google-drive','google-drive'], ['MS_EXCHANGE','microsoft','ms-exchange']]) {
 for (const fail of [true, false]) {
  at = `${provider} ${fail ? 'failure' : 'success'} `;
  const { exchangeConnections: before } = await graphql('connections-before', 'query($org: ID!) { exchangeConnections(orgRef: $org) { id provider mailboxEmail } }', { org: orgRef });
  const { startConnection: start } = await graphql('start-connection', 'mutation($provider: ConnectionProvider!, $org: ID!) { startConnection(provider: $provider, orgRef: $org) { flowId authorizeUrl } }', { provider, org: orgRef });
  const link = parseUrl(start.authorizeUrl, 'start-connection');
  const page = await step('consent-page', base + link.pathname + link.search, { redirect: 'manual' });
  assert.equal(page.status, 200);
  const cookie = page.headers.get('set-cookie')?.split(';')[0];
  const html = page.text;
  const nonce = html.match(/name="nonce" value="([^"]+)"/)?.[1];
  const formToken = html.match(/name="token" value="([^"]+)"/)?.[1];
  assert(cookie && nonce && formToken);
  const consent = await step('consent-post', `${base}/auth/${route}`, { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ nonce, token: formToken }) });
  assert.equal(consent.status, 302);
  const state = parseUrl(consent.headers.get('location'), 'consent-post').searchParams.get('state');
  assert(state);
  const issued = await step('mock-issue', `${mockBase}/__test/issue`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: tool, fail }) });
  assert.equal(issued.status, 200);
  const { code } = issued.json();
  const callback = await step('callback', `${base}/auth/${route}/callback?${new URLSearchParams({ state, code })}`);
  assert.equal(callback.status, 200);
  const { connectionFlow: flow } = await graphql('connection-flow', 'query($id: ID!) { connectionFlow(flowId: $id) { status connectionId failureCode } }', { id: start.flowId });
  const { exchangeConnections } = await graphql('connections-after', 'query($org: ID!) { exchangeConnections(orgRef: $org) { id provider mailboxEmail } }', { org: orgRef });
  if (fail) {
    assert.equal(flow.status, 'FAILED');
    assert(flow.failureCode);
    assert.equal(flow.connectionId, null);
    assert.deepEqual(exchangeConnections.map(row => row.id).sort(), before.map(row => row.id).sort());
  } else {
    assert.equal(flow.status, 'CONNECTED');
    assert(flow.connectionId);
    assert(exchangeConnections.some(row => row.id === flow.connectionId && row.mailboxEmail === `${tool}@e2e.test`));
  }
  console.log(`${provider}: ${fail ? 'failure' : 'connection'} PASS`);
 }
}
