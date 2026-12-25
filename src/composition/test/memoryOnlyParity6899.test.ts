/**
 * hadron-server#6899, pull request 4: the memory-only server answers a refused request with the same bytes as the full
 * server (cor:api:260:01: the same refusals, the same concealment), at the endpoint both serve, `/core/v1/graphql`, and at
 * `auth`'s, `/auth/v1/graphql`. The full server runs in this process (`createServerOnCleanDb`), the memory-only server as its
 * real entry point in a child (`memoryOnlyChild.ts`), both on this worker's database.
 *
 * The body's unsafe-omission cases each have their case here or in the smoke test:
 * - **BILLING-only**: refused at both endpoints of the memory-only server, as on the full server (`billingOnlyPlugin`, and the
 *   schema route's own check);
 * - **a named session**: the memory-only server binds none, so it answers as the full server answers a session that is not the
 *   caller's: the same read, the same refused write (`staleSessionHeaderPlugin`, moved to `auth` for this);
 * - the schema route `<path>/schema`, whose session step and refusals are the frame's (deferred from #7992): the same answers
 *   with no credential, with a billing-only one, with a named session, and the same schema;
 * - the refusals before any resolver: impersonation, the query bounds, an unknown field, no credential, a bad one.
 * A database a full server used: `memoryOnlySmoke6899.test.ts` (the start is refused). Erasure: `memoryOnlyErasure6899.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../shared/integrations/db/client.js';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { createSignIn } from '../../modules/auth/auth/signIn.js';
import { mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';
import { startMemoryOnlyChild, type MemoryOnlyChild } from './memoryOnlyChild.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let full: Server;
let fullUrl: string;
let child: MemoryOnlyChild;
let tokens: Record<'key' | 'jwt' | 'billing' | 'billingKey' | 'impersonation' | 'loner', string>;
let org: { id: string };

beforeAll(async () => {
  full = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => full.listen(0, '127.0.0.1', r));
  fullUrl = `http://127.0.0.1:${(full.address() as AddressInfo).port}`;
  // The full server recorded every module; the memory-only server starts only on a record it has every module of. Its own
  // start check is pinned in the smoke test; here both serve the same rows.
  await db.installedModule.deleteMany();

  org = await db.organization.create({ data: { name: 'Parity 6899', urn: 'parity6899.example' } });
  const member = await db.user.create({ data: { handle: 'p6899-member', name: 'Mem Ber', email: 'member@parity6899.example', roles: ['READER'] } });
  const admin = await db.user.create({ data: { handle: 'p6899-admin', roles: ['ADMIN'] } });
  const loner = await db.user.create({ data: { handle: 'p6899-loner', name: 'Lo Ner', email: 'loner@parity6899.example', roles: ['READER'] } });
  const billing = await db.user.create({ data: { handle: 'p6899-billing', roles: ['BILLING'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: member.id, role: 'OWNER' } });
  await db.memory.create({ data: { class: 'knowledge', organizationId: org.id, name: 'Handbook', urn: `${'parity6899.example'}:handbook` } });
  const jwtOf = async (userId: string): Promise<string> => {
    const signIn = await db.$transaction((tx) => createSignIn(tx, { userId, method: 'email', passkeyId: null }));
    return `Bearer ${await signJwt({ sub: userId, roles: [], sid: signIn.id })}`;
  };
  const imp = await db.impersonationSession.create({
    data: { adminUserId: admin.id, targetUserId: member.id, organizationId: org.id, expiresAt: new Date(Date.now() + 10 * 60_000) },
  });
  tokens = {
    key: `Bearer ${(await mintUserApiKey(db, { userId: member.id, label: 'parity', createdBy: member.id, issuedVia: 'test' })).rawKey}`,
    jwt: await jwtOf(member.id),
    billing: await jwtOf(billing.id),
    billingKey: `Bearer ${(await mintUserApiKey(db, { userId: billing.id, label: 'parity billing', createdBy: billing.id, issuedVia: 'test' })).rawKey}`,
    loner: `Bearer ${(await mintUserApiKey(db, { userId: loner.id, label: 'parity loner', createdBy: loner.id, issuedVia: 'test' })).rawKey}`,
    impersonation: `Bearer ${await signJwt({ sub: member.id, roles: [], imp: { sid: imp.id, act: admin.id, org: org.id } })}`,
  };
  child = await startMemoryOnlyChild();
}, 120_000);

afterAll(async () => {
  await child?.stop();
  await closeServerIfStarted(full);
});

interface Answer { status: number; text: string; contentType: string | null }

async function answer(base: string, path: string, init: RequestInit): Promise<Answer> {
  const res = await fetch(`${base}${path}`, init);
  return { status: res.status, text: await res.text(), contentType: res.headers.get('content-type') };
}

/** The same request to both servers. */
async function both(path: string, init: RequestInit): Promise<{ full: Answer; memoryOnly: Answer }> {
  return { full: await answer(fullUrl, path, init), memoryOnly: await answer(child.url, path, init) };
}

const post = (query: string, headers: Record<string, string> = {}, variables: Record<string, unknown> = {}): RequestInit => ({
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ query, variables }),
});
const auth = (token: string | undefined, extra: Record<string, string> = {}) => (token === undefined ? extra : { authorization: token, ...extra });

const SESSION = { 'x-amalit-session': 'not-a-session-of-yours' };
const FORMER_SESSION = { 'x-hadron-session': 'not-a-session-of-yours' };
const WRITE = 'mutation { createMemory(name: "Parity Write", memoryClass: private) { id } }';
const DEEP = `{ memories { items { ${'organization { memories { '.repeat(8)}id${' } }'.repeat(8)} } } }`;

describe('#6899 PR 4: a refused request has the same answer on both servers', () => {
  // Each case names the code it is refused with (null: answered), so two equal answers are the refusal meant, not an
  // error both servers happen to share.
  it.each([
    ['no credential, a read', undefined, '{ memories { total } }', {}, 'UNAUTHENTICATED'],
    ['a credential that does not authenticate', 'Bearer not.a.token', '{ memories { total } }', {}, 'UNAUTHENTICATED'],
    ['BILLING-only, a read (JWT)', 'billing', '{ memories { total } }', {}, 'FORBIDDEN'],
    ['BILLING-only, a read (API key)', 'billingKey', '{ memories { total } }', {}, 'FORBIDDEN'],
    ['BILLING-only, a write', 'billing', WRITE, {}, 'FORBIDDEN'],
    ['a write under impersonation', 'impersonation', WRITE, {}, 'IMPERSONATION_READ_ONLY'],
    ['a write under a session header that names no session of the caller', 'key', WRITE, SESSION, 'SESSION_NOT_BOUND'],
    ['the same under the former header name', 'jwt', WRITE, FORMER_SESSION, 'SESSION_NOT_BOUND'],
    ['a read under a session header (answered, with the session refused)', 'key', '{ memories { total items { name } } }', SESSION, null],
    ['a query past the depth bound', 'key', DEEP, {}, 'QUERY_TOO_COMPLEX'],
    ['a field that is not core\'s', 'key', '{ apps { total } }', {}, 'GRAPHQL_VALIDATION_FAILED'],
  ] as const)('%s', async (_what, who, query, headers, code) => {
    const token = who === undefined ? undefined : who in tokens ? tokens[who as keyof typeof tokens] : who;
    const { full: f, memoryOnly: m } = await both('/core/v1/graphql', post(query, auth(token, headers)));
    const body = JSON.parse(f.text) as { errors?: Array<{ extensions?: { code?: string } }> };
    expect(body.errors?.[0]?.extensions?.code ?? null, f.text).toBe(code);
    expect(m).toEqual(f);
  });

  it('BILLING-only is refused at auth\'s endpoint too, as on the full server', async () => {
    for (const token of [tokens.billing, tokens.billingKey]) {
      const { full: f, memoryOnly: m } = await both('/auth/v1/graphql', post('{ me { id } }', auth(token)));
      expect(f.text).toContain('FORBIDDEN');
      expect(m).toEqual(f);
    }
  });

  it('nothing was written by the refused writes', async () => {
    expect(await db.memory.count({ where: { name: 'Parity Write' } })).toBe(0);
  });
});

describe('#6899 PR 4: an edit names its editor the same way on both servers', () => {
  it('the node and its revision, after an edit by a user API key, by a sign-in, and by a person in no organization', async () => {
    const editors: Record<string, unknown> = {};
    for (const [name, base] of [['full', fullUrl], ['memoryOnly', child.url]] as const) {
      for (const who of ['key', 'jwt', 'loner'] as const) {
        const call = async (query: string, variables: Record<string, unknown>) =>
          JSON.parse((await answer(base, '/core/v1/graphql', post(query, auth(tokens[who]), variables))).text) as { data?: any; errors?: unknown };
        const made = await call('mutation($n: String!) { createMemory(name: $n, memoryClass: private) { id } }', { n: `Editor ${name} ${who}` });
        expect(made.errors).toBeUndefined();
        const node = await call('mutation($i: CreateNodeInput!) { createNode(input: $i) { id } }', { i: { memoryRef: made.data.createMemory.id, loc: 'n', name: 'N', content: 'one' } });
        expect(node.errors).toBeUndefined();
        const id = node.data.createNode.id as string;
        expect((await call('mutation($i: UpdateNodeInput!) { updateNode(input: $i) { id } }', { i: { ref: id, content: 'two' } })).errors).toBeUndefined();
        const read = await call('query($n: ID!) { node(ref: $n) { updatedByUser { handle } } nodeRevisions(nodeRef: $n) { editedByUser { handle } } }', { n: id });
        editors[`${name} ${who}`] = read.data;
      }
    }
    expect(editors['memoryOnly key']).toEqual(editors['full key']);
    expect(editors['memoryOnly jwt']).toEqual(editors['full jwt']);
    expect(editors['memoryOnly loner']).toEqual(editors['full loner']);
    expect(editors).toMatchSnapshot();
  });
});

describe('#6899 PR 4: the schema route answers the same on both servers (its session step and refusals)', () => {
  const schema = (token: string | undefined, headers: Record<string, string> = {}): RequestInit => ({ method: 'GET', headers: auth(token, headers) });

  it.each([
    ['no credential', undefined, {}],
    ['BILLING-only', 'billing', {}],
    ['a session header', 'key', SESSION],
    ['a user API key', 'key', {}],
    ['a sign-in', 'jwt', {}],
  ] as const)('%s', async (_what, who, headers) => {
    const token = who === undefined ? undefined : tokens[who];
    for (const path of ['/core/v1/graphql/schema', '/auth/v1/graphql/schema']) {
      const { full: f, memoryOnly: m } = await both(path, schema(token, headers));
      expect(m, path).toEqual(f);
    }
  });
});
