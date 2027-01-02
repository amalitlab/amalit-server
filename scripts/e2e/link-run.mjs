// amalit-server#10168 (part 4): the end-to-end account-link run of amalit-server#8933 (S8b), over HTTP, inside a registry-mode stack
// (`scripts/e2e/stack.sh link-run NAME`). No dependency, no browser: the person's browser is this script, which follows every redirect itself.
// For each sign-in provider (Google, GitHub, Apple, each served by the stack's stand-in): the person signs in at server A through the provider,
// A issues a link to server B, B creates the account after the person proves the same provider account, and the person then signs in at B with it.
// Then the refusals: a second complete of a used link, a wrong provider account, and a rename at A arriving through a later link.
// It prints what it OBSERVED, step by step (status and code, never a token, a link or a key), and exits 1 when any step differs from what is expected.
import assert from 'node:assert/strict';

const A = process.env.E2E_RUN_A ?? 'http://127.0.0.1:4100'; // A as this script reaches it
const A_PUBLIC = process.env.E2E_RUN_A_PUBLIC ?? 'http://localhost:4000'; // the address A puts in its own redirects (its BASE_URL)
const B = process.env.E2E_RUN_B ?? 'http://app-b:4100';
const STUB = process.env.E2E_RUN_STUB ?? 'http://identity-stub:8090';
// The run drives only the stack's own servers: loopback or a single-label service name, plain http.
for (const origin of [A, B, STUB]) {
  const url = new URL(origin);
  assert.ok(url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || /^[a-z][a-z0-9-]*$/.test(url.hostname)), `refusing to drive ${origin}`);
}
const toInternal = (url) => (url.startsWith(A_PUBLIC) ? A + url.slice(A_PUBLIC.length) : url);

let failures = 0;
const say = (line) => console.log(line);
function check(label, ok, observed) {
  say(`${ok ? 'PASS' : 'FAIL'}  ${label}: ${observed}`);
  if (!ok) failures += 1;
}
const send = (url, init = {}) => fetch(toInternal(url), { redirect: 'manual', ...init });
const json = async (res) => res.json().catch(() => ({}));

async function stub(path, body) {
  const res = await fetch(`${STUB}${path}`, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
  return res.json();
}

/**
 * The person's browser follows a provider leg to the end: the authorize visit, the provider's redirect to the server's callback, and (Apple) the
 * form it auto-submits. Stops at the answer that leaves the callback: the handoff to the portal (`/auth/callback?code=`) or the link page (`/auth/link`).
 */
async function followProvider(start) {
  let res = await send(start);
  for (let hops = 0; hops < 8; hops += 1) {
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      const next = new URL(location, 'http://placeholder.invalid').toString();
      const path = new URL(next).pathname;
      if (path === '/auth/callback' || path === '/auth/link') return res;
      res = await send(location.startsWith('/') ? `${A}${location}` : location);
      continue;
    }
    if (res.status === 200 && (res.headers.get('content-type') ?? '').includes('text/html')) {
      const html = await res.text();
      const action = /<form method="post" action="([^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&');
      const fields = Object.fromEntries([...html.matchAll(/name="([a-z_]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
      assert.ok(action, 'the stand-in answered a page with no form');
      res = await send(action, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
      continue;
    }
    return res;
  }
  throw new Error('too many redirects at the provider');
}

/** Sign in at server A through the stand-in (the real sign-in routes); returns the session token. */
async function signInAtA(provider) {
  const clientState = `run-${provider}-${Math.random().toString(36).slice(2)}`;
  const start = await send(`${A}/auth/${provider}?client_state=${clientState}`);
  assert.equal(start.status, 302, `A's ${provider} sign-in start answered ${start.status}`);
  const res = await followProvider(start.headers.get('location'));
  const back = res.headers.get('location') ?? '';
  const code = new URL(back, A).searchParams.get('code');
  assert.ok(code, `A's ${provider} callback answered ${res.status} with no handoff code`);
  const session = await send(`${A}/auth/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, clientState }) });
  const { token } = await json(session);
  assert.ok(token, `A's session exchange answered ${session.status}`);
  return token;
}

async function graphql(origin, token, query, variables) {
  const res = await send(`${origin}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ query, variables }) });
  return json(res);
}

const OPTIONS = '{ accountLinkOptions { available reason proofs servers { items { id url } } } }';
const ISSUE = 'mutation ($proof: LinkProof!) { issueAccountLink(targetServer: "stack-b", proof: $proof) { url } }';

/** A link to B from the signed-in person at A, for a proof. Returns the token (from the fragment) and the page's address. */
async function issueLink(token, proof) {
  const out = await graphql(A, token, ISSUE, { proof });
  const url = out.data?.issueAccountLink?.url;
  assert.ok(url, `A refused to issue a link: ${JSON.stringify(out.errors?.map((e) => e.extensions?.code ?? e.message))}`);
  const parsed = new URL(url);
  return { link: parsed.hash.slice(1), page: `${parsed.origin}${parsed.pathname}` };
}

const post = (path, body) => send(`${B}/auth/link/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** B's side of a link up to the provider's proof: start, confirm, the proof leg. Returns what the page holds and the callback to visit. */
async function proveAtB(link, provider) {
  const started = await post('start', { link });
  const start = await json(started);
  assert.equal(started.status, 200, `B refused the link at start: ${JSON.stringify(start)}`);
  const proof = await post('proof', { link, ceremony: start.ceremony });
  const { redirect } = await json(proof);
  assert.ok(redirect, `B refused the proof leg (${proof.status})`);
  assert.ok(new URL(redirect).pathname.startsWith(`/${provider}/`), `the proof leg's address is not the ${provider} stand-in: ${new URL(redirect).pathname}`);
  const leg = await followProvider(redirect);
  return { ceremony: start.ceremony, handle: start.handle, resumed: leg.headers.get('location') ?? '', status: leg.status };
}

const complete = (link, ceremony) => post('complete', { link, ceremony });
const codeOf = (out) => out?.error?.code ?? out?.result ?? 'none';

async function signInAtB(provider) {
  const clientState = `run-b-${provider}-${Math.random().toString(36).slice(2)}`;
  const start = await send(`${B}/auth/${provider}?client_state=${clientState}`);
  if (start.status !== 302) return null;
  const res = await followProvider(start.headers.get('location'));
  const code = new URL(res.headers.get('location') ?? '', B).searchParams.get('code');
  if (!code) return null;
  const { token } = await json(await send(`${B}/auth/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, clientState }) }));
  return token ?? null;
}

const PEOPLE = {
  google: { sub: 'synthetic-google-subject', email: 'google-user@e2e.test', name: 'google-user', proof: 'GOOGLE' },
  apple: { sub: 'synthetic-apple-subject', email: 'apple-user@e2e.test', name: 'apple-user', proof: 'APPLE' },
  github: { sub: '424201', email: 'link-run-github@e2e.test', name: 'link-run-github', proof: 'GITHUB' },
};

async function main() {
  say(`servers: A=${A} (public ${A_PUBLIC}), B=${B}, stand-in=${STUB}`);
  await stub('/__stub/reset', {});
  const made = {};
  for (const [provider, person] of Object.entries(PEOPLE)) {
    say(`\n== ${provider}: the person signs in at A through the ${provider} stand-in, and takes the account to B`);
    await stub('/__stub/identity', { provider, sub: person.sub, email: person.email, name: person.name });
    const tokenA = await signInAtA(provider);
    check(`${provider}: sign-in at A through the stand-in`, true, 'a session at A');
    const options = (await graphql(A, tokenA, OPTIONS)).data?.accountLinkOptions;
    check(`${provider}: A offers a link to B with the ${person.proof} proof`,
      options?.available === true && options.servers.items.some((s) => s.id === 'stack-b') && options.proofs.includes(person.proof),
      `available=${options?.available} reason=${options?.reason ?? 'none'} servers=[${options?.servers?.items?.map((s) => s.id)}] proofs=[${options?.proofs}]`);
    const { link, page } = await issueLink(tokenA, person.proof);
    check(`${provider}: A issues a link whose page is B's`, page === `${B}/auth/link`, `page ${page}`);
    const proved = await proveAtB(link, provider);
    check(`${provider}: B's proof leg returns to the link page`, proved.resumed.includes('/auth/link?resume=1'), `callback answered ${proved.status}, location ${proved.resumed.split('?')[0]}?${proved.resumed.split('?')[1] ?? ''}`);
    const done = await complete(link, proved.ceremony);
    const out = await json(done);
    check(`${provider}: B completes the link`, done.status === 200 && out.result === 'created', `HTTP ${done.status} result=${out.result}`);
    made[provider] = { link, ceremony: proved.ceremony, handle: proved.handle };
    const tokenB = await signInAtB(provider);
    const me = tokenB ? (await graphql(B, tokenB, '{ me { handle } }')).data?.me : null;
    check(`${provider}: the person signs in at B with the same ${provider} account`, me?.handle === proved.handle, `B knows them as ${me?.handle} (the link named ${proved.handle})`);
    if (provider === 'google') made.google.tokenA = tokenA;
  }

  say('\n== refusals (Google)');
  const again = await complete(made.google.link, made.google.ceremony);
  check('a second complete of the same link is refused', again.status === 400, `HTTP ${again.status} code=${codeOf(await json(again))}`);

  await stub('/__stub/identity', { provider: 'google', sub: PEOPLE.google.sub, email: PEOPLE.google.email, name: PEOPLE.google.name });
  const second = await issueLink(made.google.tokenA, 'GOOGLE');
  await stub('/__stub/identity', { provider: 'google', sub: 'synthetic-google-someone-else', email: 'someone-else@e2e.test', name: 'someone else' });
  const wrong = await proveAtB(second.link, 'google');
  const refused = await complete(second.link, wrong.ceremony);
  check('a proof by another provider account is refused', refused.status === 400, `HTTP ${refused.status} code=${codeOf(await json(refused))}`);

  say('\n== a rename at A, arriving through a link');
  await stub('/__stub/identity', { provider: 'google', sub: PEOPLE.google.sub, email: PEOPLE.google.email, name: PEOPLE.google.name });
  const renamed = `${made.google.handle}-renamed`.slice(0, 30);
  const rename = await graphql(A, made.google.tokenA, 'mutation ($h: String!) { updateMyProfile(handle: $h) { handle } }', { h: renamed });
  check('the person renames their handle at A', rename.data?.updateMyProfile?.handle === renamed, `A answers ${rename.data?.updateMyProfile?.handle ?? JSON.stringify(rename.errors?.map((e) => e.extensions?.code ?? e.message))}`);
  const third = await issueLink(made.google.tokenA, 'GOOGLE');
  const proved = await proveAtB(third.link, 'google');
  const renamedOut = await json(await complete(third.link, proved.ceremony));
  check('the link after the rename is accepted by B as an update', renamedOut.result === 'updated', `result=${codeOf(renamedOut)}`);
  const tokenB = await signInAtB('google');
  const me = tokenB ? (await graphql(B, tokenB, '{ me { handle } }')).data?.me : null;
  check('the rename arrived at B, from a link straight from A', me?.handle === renamed, `B knows them as ${me?.handle} (A renamed them to ${renamed})`);

  say('\n== what the stand-in answered');
  const log = await stub('/__stub/log');
  const named = Object.fromEntries(['google', 'github', 'apple'].map((p) => [p, [...new Set(log.filter((e) => e.provider === p).map((e) => e.call))]]));
  for (const [provider, calls] of Object.entries(named)) check(`the ${provider} stand-in answered`, calls.length > 0, calls.join(', ') || 'nothing');
  say(failures === 0 ? '\nRESULT: every step matched' : `\nRESULT: ${failures} step(s) did not match`);
}

main().then(() => process.exit(failures === 0 ? 0 : 1), (error) => { console.error(`FAIL  the run stopped: ${error.message}`); process.exit(1); });
