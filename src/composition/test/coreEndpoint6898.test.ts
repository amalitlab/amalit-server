/**
 * amalit-server#6898, pull request 3: core's own endpoint, /core/v1/graphql, on the real server (decision
 * D-2026-12-05-006: an endpoint per module, versioned, beside /graphql, which keeps serving everything; #6898:
 * core's address also has auth's types with their field resolvers, not auth's queries or mutations).
 *
 * The endpoint serves core's part through the same mount as /graphql. So for an operation both can answer, the two
 * answers are the same bytes, gates included (a memory the caller cannot read, a co-member's address); the refusals
 * before any resolver are the same bytes; an unexpected error is concealed the same way (cor:api:260:01); and a field
 * of auth's root or of a module above core is unknown at core's endpoint.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildSchema, isObjectType } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { createSignIn } from '../../modules/auth/auth/signIn.js';
import { mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { MODULE_ENDPOINTS_PATH } from '../api/moduleEndpoints.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

const WHOLE = '/graphql';
const OWN = '/core/v1/graphql';

let http: Server;
let base: string;

beforeAll(async () => {
  http = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(http); });
afterEach(() => vi.restoreAllMocks());

interface Answer { status: number; text: string; json: any }

async function ask(path: string, query: string, authorization?: string): Promise<Answer> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(authorization === undefined ? {} : { authorization }) },
    body: JSON.stringify({ query }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* a body that is not JSON fails the assertions with its text */ }
  return { status: res.status, text, json };
}

async function both(query: string, authorization?: string): Promise<{ whole: Answer; own: Answer }> {
  return { whole: await ask(WHOLE, query, authorization), own: await ask(OWN, query, authorization) };
}

let tokens: { mcpOnly: string; member: string; owner: string; admin: string; billing: string; impersonation: string; outsider: string };
let ids: { org: string; knowledge: string; group: string; ownerPrivate: string };

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Core Endpoint 6898', urn: 'core6898.example' } });
  const member = await db.user.create({ data: { handle: 'ce6898-member', name: 'Mem Ber', email: 'member@core6898.example', roles: ['READER'] } });
  const owner = await db.user.create({ data: { handle: 'ce6898-owner', name: 'Own Er', email: 'owner@core6898.example', roles: ['READER'] } });
  const admin = await db.user.create({ data: { handle: 'ce6898-admin', roles: ['ADMIN'] } });
  const billing = await db.user.create({ data: { handle: 'ce6898-billing', roles: ['BILLING'] } });
  const outsider = await db.user.create({ data: { handle: 'ce6898-outsider', roles: ['READER'] } });
  await db.orgMember.createMany({
    data: [
      { organizationId: org.id, userId: member.id, role: 'READER' },
      { organizationId: org.id, userId: owner.id, role: 'OWNER' },
    ],
  });
  const knowledge = await db.memory.create({ data: { class: 'knowledge', organizationId: org.id, name: 'Handbook', urn: `${org.urn}:handbook` } });
  const group = await db.memory.create({ data: { class: 'group', organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.memoryMember.createMany({
    data: [
      { memoryId: group.id, userId: member.id, role: 'writer' },
      { memoryId: group.id, userId: owner.id, role: 'owner' },
    ],
  });
  const ownerPrivate = await db.memory.create({ data: { class: 'private', organizationId: org.id, userId: owner.id, name: 'Diary', urn: `${org.urn}:diary` } });
  ids = { org: org.id, knowledge: knowledge.id, group: group.id, ownerPrivate: ownerPrivate.id };
  const tokenOf = async (userId: string): Promise<string> => {
    const signIn = await db.$transaction((tx) => createSignIn(tx, { userId, method: 'email', passkeyId: null }));
    return `Bearer ${await signJwt({ sub: userId, roles: [], sid: signIn.id })}`;
  };
  const imp = await db.impersonationSession.create({
    data: { adminUserId: admin.id, targetUserId: member.id, organizationId: org.id, expiresAt: new Date(Date.now() + 60_000) },
  });
  tokens = {
    mcpOnly: `Bearer ${(await mintUserApiKey(db, { userId: member.id, label: 'mcp only', createdBy: member.id, issuedVia: 'test', oauthScopes: ['mcp'] })).rawKey}`,
    member: await tokenOf(member.id),
    owner: await tokenOf(owner.id),
    admin: await tokenOf(admin.id),
    billing: await tokenOf(billing.id),
    outsider: await tokenOf(outsider.id),
    impersonation: `Bearer ${await signJwt({ sub: member.id, roles: [], imp: { sid: imp.id, act: admin.id, org: org.id } })}`,
  };
});

/** core's reads, through auth's types and their gates (a co-member's name and address) and core's two Organization fields. */
const READS = `{
  memories(limit: 50) { total items { id name class organization { id name urn memories { id name } subscriptions { id } } } }
  team: memory(ref: "TEAM") { id name members { role user { id handle name email } } }
}`;
const reads = () => READS.replace('TEAM', ids.group);

describe('an operation both endpoints can answer', () => {
  it.each(['member', 'owner', 'admin', 'impersonation', 'outsider'] as const)('reads the same bytes for the %s credential', async (who) => {
    const { whole, own } = await both(reads(), tokens[who]);
    expect(whole.status).toBe(200);
    expect(own.status).toBe(whole.status);
    expect(own.text).toBe(whole.text);
  });

  it('the gates answer at core\'s endpoint as at /graphql: the member reads the team and the handbook, not the diary', async () => {
    const { whole, own } = await both(reads(), tokens.member);
    expect(whole.json.errors).toBeUndefined();
    const names = (answer: Answer): string[] => answer.json.data.memories.items.map((m: { name: string }) => m.name).sort();
    expect(names(whole)).not.toContain('Diary');
    expect(names(whole)).toContain('Handbook');
    expect(names(whole)).toContain('Team');
    expect(names(own)).toEqual(names(whole));
    expect(own.json.data.team.members).toHaveLength(2);
    expect(own.json.data.team).toEqual(whole.json.data.team);
  });

  it('reads the same bytes with no credential, and with a credential that does not authenticate', async () => {
    for (const authorization of [undefined, 'Bearer not.a.token']) {
      const { whole, own } = await both('{ memories { total } }', authorization);
      expect(whole.json?.errors ?? whole.json?.data, String(authorization)).toBeDefined();
      expect(own.status, String(authorization)).toBe(whole.status);
      expect(own.text, String(authorization)).toBe(whole.text);
    }
  });

  it("a memory the caller cannot read is refused the same way at both", async () => {
    const { whole, own } = await both(`{ memory(ref: "${ids.ownerPrivate}") { id name } }`, tokens.member);
    expect(whole.json.data?.memory ?? null).toBeNull();
    expect(whole.text).not.toContain('Diary');
    expect(own.status).toBe(whole.status);
    expect(own.text).toBe(whole.text);
  });

  it("a write at core's endpoint is the write /graphql reads back", async () => {
    const made = await ask(OWN, `mutation { createMemory(name: "Made At Core", orgRef: "${ids.org}") { id name } }`, tokens.owner);
    expect(made.json.errors, made.text).toBeUndefined();
    const id = made.json.data.createMemory.id as string;
    const read = await both(`{ memory(ref: "${id}") { id name } }`, tokens.owner);
    expect(read.whole.json.data.memory).toEqual({ id, name: 'Made At Core' });
    expect(read.own.text).toBe(read.whole.text);
  });
});

describe("what is not core's is unknown at core's endpoint", () => {
  it.each([
    ["a query of auth's", '{ me { id } }', 'Cannot query field "me" on type "Query"'],
    ["a query of platform's", '{ apps { total } }', 'Cannot query field "apps" on type "Query"'],
    ["a query of platform's (agents)", '{ agents { total } }', 'Cannot query field "agents" on type "Query"'],
    ['Memory.app', '{ memories { items { id app { id } } } }', 'Cannot query field "app" on type "Memory"'],
    ['Memory.agent', '{ memories { items { id agent { id } } } }', 'Cannot query field "agent" on type "Memory"'],
    ['Memory.appLinksPage', '{ memories { items { id appLinksPage { total } } } }', 'Cannot query field "appLinksPage" on type "Memory"'],
    ['Node.lintWarnings', '{ node(ref: "x") { id lintWarnings { total } } }', 'Cannot query field "lintWarnings" on type "Node"'],
    ['Node.eventCodeUrn', '{ node(ref: "x") { id eventCodeUrn } }', 'Cannot query field "eventCodeUrn" on type "Node"'],
    ['Node.actionUrn', '{ node(ref: "x") { id actionUrn } }', 'Cannot query field "actionUrn" on type "Node"'],
    ['Node.specLint', '{ node(ref: "x") { id specLint { ok } } }', 'Cannot query field "specLint" on type "Node"'],
    ['Organization.apps', '{ memories { items { organization { id apps { id } } } } }', 'Cannot query field "apps" on type "Organization"'],
    ['User.appMemberships', '{ memories { items { members { user { id appMemberships { role } } } } } }', 'Cannot query field "appMemberships" on type "User"'],
  ])('%s', async (_what, query, message) => {
    const own = await ask(OWN, query, tokens.member);
    expect(own.status, own.text).toBe(400);
    expect(own.json.data).toBeUndefined();
    expect(own.json.errors[0].extensions.code).toBe('GRAPHQL_VALIDATION_FAILED');
    expect(own.json.errors[0].message).toContain(message);
  });

  it("a mutation of auth's, and approveNode (it stayed in the composition with NodeApprovalReceipt)", async () => {
    const own = await ask(OWN, 'mutation { createOrganization(name: "x", urn: "x.example") { id } }', tokens.admin);
    expect(own.status).toBe(400);
    expect(own.json.errors[0].message).toContain('Cannot query field "createOrganization" on type "Mutation"');
    expect(await db.organization.count()).toBe(1);
    const receipt = await ask(OWN, 'mutation { approveNode(nodeRef: "x") { approved } }', tokens.admin);
    expect(receipt.status).toBe(400);
    expect(receipt.json.errors[0].message).toContain('Cannot query field "approveNode" on type "Mutation"');
  });
});

describe('the refusals before any resolver are the same at both endpoints', () => {
  const same = async (query: string, authorization: string | undefined, code: string): Promise<void> => {
    const { whole, own } = await both(query, authorization);
    expect(whole.json?.errors?.[0]?.extensions?.code, whole.text).toBe(code);
    expect(own.status).toBe(whole.status);
    expect(own.text).toBe(whole.text);
  };

  it('a write under impersonation (the read-only plugin), and nothing is written', async () => {
    await same(`mutation { createMemory(name: "Under Impersonation", orgRef: "${ids.org}") { id } }`, tokens.impersonation, 'IMPERSONATION_READ_ONLY');
    expect(await db.memory.count({ where: { name: 'Under Impersonation' } })).toBe(0);
  });

  it('a mutation with an organization reference and no credential (the signed-out reference door), and nothing is written', async () => {
    await same(`mutation { createMemory(name: "Signed Out", orgRef: "${ids.org}") { id } }`, undefined, 'UNAUTHENTICATED');
    expect(await db.memory.count({ where: { name: 'Signed Out' } })).toBe(0);
  });

  it('a credential an OAuth grant limited to MCP (the surface refusal), for a read and for a write', async () => {
    const refusal = async (query: string): Promise<void> => {
      const { whole, own } = await both(query, tokens.mcpOnly);
      expect(whole.status, whole.text).toBeGreaterThanOrEqual(400);
      expect(whole.text).toContain('limited to the MCP surface');
      expect(own.status).toBe(whole.status);
      expect(own.text).toBe(whole.text);
    };
    await refusal('{ memories { total } }');
    await refusal(`mutation { createMemory(name: "Mcp Only", orgRef: "${ids.org}") { id } }`);
    expect(await db.memory.count({ where: { name: 'Mcp Only' } })).toBe(0);
  });

  it('a billing-only principal (the billing-only plugin)', async () => {
    await same('{ memories { total } }', tokens.billing, 'FORBIDDEN');
  });

  it('a document over the cost bound (complexity admission)', async () => {
    await same(
      '{ memories(limit: 200) { items { organization { memories { organization { memories { organization { memories { id name } } } } } } } } }',
      tokens.member,
      'QUERY_TOO_COMPLEX',
    );
  });

  it('a query source over the byte bound', async () => {
    const { whole, own } = await both(`{ memories { total } ${'#'.repeat(40_000)}\n}`, tokens.member);
    expect(whole.status).toBe(413);
    expect(whole.json?.errors?.[0]?.extensions?.code, whole.text).toBe('QUERY_TOO_LARGE');
    expect(own.status).toBe(whole.status);
    expect(own.text).toBe(whole.text);
  });
});

describe('an unexpected error is concealed the same way at both (cor:api:260:01)', () => {
  it('INTERNAL_SERVER_ERROR with a request id, and nothing of the error', async () => {
    vi.spyOn(db.memory, 'findMany').mockRejectedValue(new Error('core6898 private detail: relation "memories" exploded'));
    const { whole, own } = await both('{ memories { total items { id } } }', tokens.member);
    for (const [where, answer] of [['whole', whole], ['own', own]] as const) {
      expect(answer.text, where).not.toContain('core6898 private detail');
      expect(answer.text, where).not.toContain('exploded');
      const [error] = answer.json.errors;
      expect(error.extensions, where).toEqual({ code: 'INTERNAL_SERVER_ERROR', requestId: expect.any(String) });
    }
    const shape = (answer: Answer) => ({ status: answer.status, data: answer.json.data, errors: answer.json.errors.map((e: any) => ({ ...e, extensions: { ...e.extensions, requestId: '<id>' } })) });
    expect(shape(own)).toEqual(shape(whole));
    expect(own.json.errors[0].extensions.requestId).not.toBe(whole.json.errors[0].extensions.requestId);
  });
});

describe('the schema read', () => {
  const read = async (path: string, authorization?: string): Promise<{ status: number; text: string }> => {
    const res = await fetch(`${base}${path}/schema`, { headers: authorization ? { authorization } : {} });
    return { status: res.status, text: await res.text() };
  };

  it('needs a credential and refuses a billing-only principal, as /graphql/schema does', async () => {
    expect(await read(OWN)).toEqual(await read(WHOLE));
    const billing = await read(WHOLE, tokens.billing);
    expect(billing.status).toBe(403);
    expect(await read(OWN, tokens.billing)).toEqual(billing);
  });

  it("answers core's part: its queries, auth's types without auth's queries, nothing of a module above", async () => {
    const own = await read(OWN, tokens.member);
    expect(own.status).toBe(200);
    const schema = buildSchema(own.text);
    const queries = Object.keys(schema.getQueryType()!.getFields());
    expect(queries).toContain('memories');
    expect(queries).not.toContain('me');
    expect(queries).not.toContain('organizations');
    const organization = schema.getType('Organization');
    if (!isObjectType(organization)) throw new Error('Organization is not an object type');
    expect(Object.keys(organization.getFields())).toEqual(expect.arrayContaining(['name', 'urn', 'memories', 'subscriptions']));
    expect(Object.keys(organization.getFields())).not.toContain('apps');
    expect(schema.getType('App')).toBeUndefined();
    expect(schema.getType('User')).toBeDefined();
  });
});

describe('paths beside it', () => {
  it.each(['/core/v2/graphql', '/core/graphql'])('%s is not served', async (path) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: '{ __typename }' }),
    });
    expect(res.status).toBe(404);
  });
});

describe(`GET ${MODULE_ENDPOINTS_PATH}`, () => {
  it('lists core after auth, and its address answers GraphQL', async () => {
    const listAt = `${base}${MODULE_ENDPOINTS_PATH}`;
    const res = await fetch(listAt);
    expect(await res.text()).toBe('{"modules":{"auth":{"version":"v1","url":"/auth/v1/graphql"},"core":{"version":"v1","url":"/core/v1/graphql"},"fed":{"version":"v1","url":"/fed/v1/graphql"}}}');
    const address = new URL('/core/v1/graphql', listAt);
    const answer = await fetch(address, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: '{ __typename }' }) });
    expect(await answer.text()).toBe('{"data":{"__typename":"Query"}}\n');
  });
});
