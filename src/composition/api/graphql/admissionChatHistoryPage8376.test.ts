/**
 * #8376 (#2212 A4, cor:api:120:04 S2): complexity admission sizes `Query.chatHistoryPage` by what its resolver reads
 * (`pageTake`: default 20, max 200), as #3223 did for `myChatsPage`. Over the REAL GraphQL HTTP boundary with a chat of
 * 241 messages: a limit far over the cap answers HTTP 200 with a page of 200, never a refusal. Control: the old
 * `chatHistory` keeps raw-size costing. Drift guard: the charged cost equals the cost of the resolver's own take.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildSchema, parse } from 'graphql';
import { getComplexity, simpleEstimator } from 'graphql-query-complexity';
import { mintUserApiKey } from '../../../modules/auth/middleware/auth.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { pageTake } from '../../../shared/api/graphql/pageBounds.js';
import { typeDefs } from './schema/typeDefs.js';
import { amalitListEstimator } from './admissionComplexity.js';
import { GRAPHQL_ADMISSION_DEFAULTS } from './admission.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../test/startServerFixture.js';
import { FULL_ADMISSION_TABLES } from './fullAdmissionTables.js';

const CHAT = 'chats:202612240004-adm1ss10-adm';
let key: string;
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });

beforeEach(async () => {
  await cleanDb(db);
  const sfx = generateId().slice(-8);
  const org = await db.organization.create({ data: { name: 'adm', urn: `adm-${sfx}.example` } });
  const user = await db.user.create({ data: { handle: `adm-${sfx}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'READER' } });
  const memory = await db.memory.create({
    data: { organizationId: org.id, class: 'knowledge', name: 'K', urn: `${org.urn}:k`, visibility: 'ORGANIZATION' },
  });
  await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: CHAT, name: 'adm', nodeType: 'chat', createdBy: user.id } });
  await db.node.createMany({ data: Array.from({ length: 241 }, (_, i) => ({
    id: generateId(), memoryId: memory.id, loc: `${CHAT}:messages:${String(i).padStart(3, '0')}-user`, name: `${i}-user`,
    nodeType: 'message', content: `m${i}`, seq: i + 1,
  })) });
  key = (await mintUserApiKey(db, { userId: user.id, label: null, createdBy: user.id, issuedVia: 'test' })).rawKey;
});

const post = async (query: string, variables: Record<string, unknown> = {}) => {
  const response = await fetch(`${baseUrl}/graphql`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  return { status: response.status, body: await response.json() as { data?: any; errors?: Array<{ extensions?: { code?: string } }> } };
};
const PAGE_VAR = 'query($c: String!, $l: Int) { chatHistoryPage(chatId: $c, limit: $l) { total hasMore items { seq } } }';

describe('chatHistoryPage serves the cap over real HTTP (cor:api:120:04 S2)', () => {
  it.each([201, 1000000, 2147483647])('limit %i answers a page of 200', async (limit) => {
    const r = await post(PAGE_VAR, { c: CHAT, l: limit });
    expect(r.status).toBe(200);
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.chatHistoryPage).toMatchObject({ total: 241, hasMore: true });
    expect(r.body.data.chatHistoryPage.items).toHaveLength(200);
  });

  it('omitted pages at 20 and 0 is count-only', async () => {
    expect((await post(PAGE_VAR, { c: CHAT })).body.data.chatHistoryPage.items).toHaveLength(20);
    expect((await post(PAGE_VAR, { c: CHAT, l: 0 })).body.data.chatHistoryPage).toEqual({ total: 241, hasMore: true, items: [] });
  });

  it('control: the old chatHistory keeps raw-size costing', async () => {
    const old = await post('query($c: String!) { chatHistory(chatId: $c, limit: 1000000) { seq } }', { c: CHAT });
    expect(old.status).toBe(400);
    expect(old.body.errors?.[0]?.extensions?.code).toBe('QUERY_TOO_COMPLEX');
  });
});

describe('drift guard: admission sizes chatHistoryPage by the resolver\'s pageTake', () => {
  const schema = buildSchema(typeDefs);
  // #8409 item 4: the production defaults, not literals, so a retuned listFactor or maxCost moves this guard with it.
  const { maxCost, listFactor } = GRAPHQL_ADMISSION_DEFAULTS;
  const est = amalitListEstimator({ maxCost, listFactor }, FULL_ADMISSION_TABLES);
  const cost = (limit: string) => getComplexity({
    schema, query: parse(`{ chatHistoryPage(chatId: "c"${limit}) { items { seq } } }`), variables: {},
    estimators: [est, simpleEstimator({ defaultComplexity: 1 })],
  });
  // wrapper = 1 + max(1, size / listFactor) x items; items = 1 + listFactor x seq
  const expected = (take: number) => 1 + Math.max(1, Math.max(1, take) / listFactor) * (1 + listFactor);

  it.each([undefined, null, 0, -5, 1, 20, 200, 201, 1000000])('stated %s costs what its pageTake costs', (v) => {
    expect(cost(v === undefined ? '' : `, limit: ${v}`)).toBe(expected(pageTake(v as number | null | undefined)));
  });
});
