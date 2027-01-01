import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// Loads the composition first: catalog.ts reaches a reader of a module's register (scripts/modules/README.md).
import '../../src/composition/hooks.js';
const base = process.env.E2E_VERIFY_URL || 'http://127.0.0.1:4100';
const keys = JSON.parse(readFileSync('/fixtures/credentials.json', 'utf8'));
const principals = JSON.parse(readFileSync('/fixtures/principals.json', 'utf8'));
/** #4534: a URN without its scheme. The server under test writes `ama:` from the switch on, an older one `hrn:`. */
const bare = (urn) => urn.replace(/^(?:ama|hrn):/, '');
const { users } = await import('./catalog.ts');
async function graphql(token, query) {
  const res = await fetch(`${base}/graphql`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ query }) });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.errors, undefined, JSON.stringify(body.errors));
  return body.data;
}
for (const [handle, fixture] of Object.entries(users)) {
  const expected = fixture.memberships.map(m => m.split(':')[0]).sort();
  const data = await graphql(keys[handle], '{ me { id handle email identityProvider roles appMemberships { app { urn } } } organizations(filter: {memberOnly: true}) { items { urn } } memories { items { urn } } }');
  assert.equal(data.me.id, principals[handle].id);
  assert.equal(data.me.handle, principals[handle].handle);
  assert.equal(data.me.email, `${handle}@e2e.test`);
  assert.equal(data.me.identityProvider, fixture.provider ?? 'EMAIL');
  assert.deepEqual([...data.me.roles].sort(), [...fixture.roles ?? ['READER']].sort());
  assert.deepEqual(data.me.appMemberships.map(row => row.app.urn.replace(/^(?:ama|hrn):app:/, '')).sort(), [...fixture.apps ?? []].sort());
  assert.deepEqual(data.organizations.items.map(o => o.urn.replace(/^(?:ama|hrn):org:/, '')).sort(), expected);
  const memories = data.memories.items.map(m => m.urn.replace(/^(?:ama|hrn):mem:/, '')).sort();
  assert.deepEqual(memories, [...fixture.memories].sort(), `${handle}: unexpected or missing memory records`);
  // Exercise the same handoff used by a local portal callback, with no IdP/mail.
  const login = await fetch(`${base}/auth/dev/login?email=${handle}@e2e.test`, { redirect: 'manual' });
  assert.equal(login.status, 302, `${handle} dev-login`);
  const code = new URL(login.headers.get('location')).searchParams.get('code');
  assert(code);
  const session = await fetch(`${base}/auth/session`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
  assert.equal(session.status, 200);
  const { token, isNew } = await session.json();
  // README: later dev-login sessions use the existing-user handoff. fresh-user's
  // isNew=true is proven once, at provisioning; every login here is a returning one.
  assert.equal(isNew, false, `${handle} dev-login must report an existing user`);
  assert.equal((await graphql(token, '{ me { handle } }')).me.handle, principals[handle].handle);
  console.log(`${handle}: token identity, org/App membership, memory record inventory and portal login handoff PASS`);
}
// Free-standing strict-owner fixtures stay private even from platform admins.
for (const cls of ['personal', 'private']) {
  const urn = `hrn:mem:personal-owner:${cls}`;
  const query = `{ memory(ref: "${urn}") { urn } }`;
  // The server writes `ama:` from #4534 (an older one `hrn:`): `bare` drops only that scheme, so the memory identity (`mem:<org>:<class>`) is still compared exactly,
  // and a null (the owner refused) still fails on the `.urn` read.
  assert.equal(bare((await graphql(keys['personal-owner'], query)).memory.urn), bare(urn));
  for (const principal of ['platform-admin', 'alpha-admin', 'outsider', 'e2e-alpha:team']) {
    assert.equal((await graphql(keys[principal], query)).memory, null, `${principal} must not read ${urn}`);
  }
}
// #9705: a Worker's working memory is the org OWNER's (cor:acl:010:01 R6); an org ADMIN does not list it (the inventory above)
// but still reads its record on a point read (hadron-internal#130, QAFH), and a member reads neither.
for (const org of ['e2e-alpha', 'e2e-beta']) {
  for (const role of ['coordinator', 'qa-engineer']) {
    const urn = `hrn:mem:${org}:${role}-working`;
    const read = async handle => (await graphql(keys[handle], `{ memory(ref: "${urn}") { urn } }`)).memory;
    // A null read is a refusal: fail with a message naming who and what, not a TypeError on `.urn`.
    const readUrn = async (handle, why) => {
      const memory = await read(handle);
      assert(memory, `${handle} ${why} ${urn}`);
      return bare(memory.urn);
    };
    const prefix = org.replace('e2e-', '');
    // The LIST side is pinned above, per user, by the exact inventory `deepEqual` against catalog.ts (owner lists both working
    // memories, admin and member list none); this loop adds the POINT read the list cannot show.
    assert.equal(await readUrn(`${prefix}-owner`, 'must read'), bare(urn));
    assert.equal(await readUrn(`${prefix}-admin`, 'must read the record of'), bare(urn));
    assert.equal(await read(`${prefix}-member`), null, `${prefix}-member must not read ${urn}`);
  }
}
console.log('Working-memory record: owner and admin read it, member does not PASS');
assert.equal(bare((await graphql(keys['platform-admin'], '{ memory(ref: "hrn:mem:e2e-alpha:knowledge") { urn } }')).memory.urn),
  'mem:e2e-alpha:knowledge', 'Platform admin direct-read reach is distinct from its empty default list');
console.log('Free-standing strict-owner memory controls and org-less platform admin PASS');
// The App credential resolves its own seeded memory and installed role agents.
for (const root of ['e2e-alpha', 'e2e-beta']) {
  const data = await graphql(keys[`${root}:team`], `{ me { id } authContext { principalType user { id } } memory(ref: "hrn:mem:${root}:app") { urn } }`);
  assert.equal(data.me, null, 'App key must not acquire a User identity');
  assert.equal(data.authContext.principalType, 'APP');
  assert.equal(data.authContext.user, null);
  assert.equal(bare(data.memory.urn), `mem:${root}:app`);
}
console.log('Authenticated fixture journeys PASS (browser rendering checked independently by QA)');

const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
for (const principal of ['alpha-admin', 'multi-app', 'e2e-alpha:team']) {
  const client = new Client({ name: 'e2e-fixture-check', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${keys[principal]}` } },
  });
  try {
    await client.connect(transport);
    assert((await client.listTools()).tools.length > 0);
    if (principal === 'multi-app') {
      const listed = await client.callTool({ name: 'amalit_list_apps', arguments: {} });
      const text = listed.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
      assert(!listed.isError);
      // Match the App URNs, not the tool's prose, so a copy edit is not a failure.
      assert.deepEqual([...new Set(text.match(/\b(?:ama|hrn):app:[\w.-]+:[\w.-]+/g)?.map(bare))].sort(), ['app:e2e-alpha:team', 'app:e2e-beta:team']);
      for (const root of ['e2e-alpha', 'e2e-beta']) {
        const selected = await client.callTool({ name: 'amalit_set_active_app', arguments: { app: `hrn:app:${root}:team` } });
        assert(!selected.isError);
        const after = await client.callTool({ name: 'amalit_list_memories', arguments: {} });
        assert(!after.isError);
        const scopeLine = after.content.filter(item => item.type === 'text').map(item => item.text).join('\n').split('\n')[0];
        assert(new RegExp(`active App (?:ama|hrn):app:${root}:team\\b`).test(scopeLine), scopeLine);
      }
      console.log('multi-app: MCP App enumeration and switching between both Apps PASS');
    }
    console.log(`${principal}: MCP initialize and tools discovery PASS`);
  } finally { await client.close(); }
}
