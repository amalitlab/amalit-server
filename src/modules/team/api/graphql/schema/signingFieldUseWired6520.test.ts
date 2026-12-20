/**
 * #6520 (from #6454's QA, F1): `signingFieldUsePlugin` is wired into the GraphQL servers `createServer` builds. The #5815
 * suites build their own ApolloServer WITH the plugin, so removing it from the list in `mountGraphqlEndpoint`
 * (src/composition/server.ts) failed no test, and a host key's field-only signing read (`node{signatureStatus{state}}`,
 * no door) left no HostKeyUse row (cor:agt:070:07: "every call counts as a use: reads included").
 *
 * This goes through the real app over HTTP, with the host key as the bearer, and reads the row after the response.
 * Red check: remove `signingFieldUsePlugin` from the plugins array of `mountGraphqlEndpoint` and the /graphql test fails
 * on the missing row.
 *
 * Only /graphql is tested. The one module endpoint today (/auth/v1/graphql) has no `node` field (Node and the signing
 * fields are core's, which auth's endpoint does not serve: `Cannot query field "node" on type "Query"`, probed on
 * 2026-12-15), so a field-only signing read cannot be sent to it. Both endpoints take the plugins from the one array in
 * `mountGraphqlEndpoint`; when a module endpoint serves a signing field, add its path to the test below.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { dropTestActions, seedWorld, type World } from '../../../../platform/lib/grants/grantFixtures3668.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const FIELD_ONLY = 'query($n:ID!){node(ref:$n){signatureStatus{state}}}';

let server: Server;
let base: string;
let w: World;
let rawHostKey: string;
let hostKeyId: string;
let nodeId: string;

beforeAll(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await closeServerIfStarted(server);
  vi.unstubAllEnvs();
  await cleanDb(db);
  await dropTestActions();
});

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  const manager = { id: w.userId };
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: manager.id, role: 'ADMIN' } });
  rawHostKey = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  hostKeyId = (await db.appKey.create({ data: { id: generateId(), appId: w.appId, keyHash: hashAppKey(rawHostKey), keyPreview: rawHostKey.slice(-4), label: 'orca1' }, select: { id: true } })).id;
  await joinHostForKey(db, hostKeyId, 'orca1');
  await M.grantAppKeyScope({}, { id: hostKeyId, scope: 'host:operate', hostId: 'orca1' }, { db, userId: manager.id, roles: ['READER'] } as Context);
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: w.orgId, urn: `${w.orgUrn}:wired-mem`, name: 'wiredmem', class: 'app', appId: w.appId } });
  nodeId = (await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'policy', name: 'Policy', content: 'Body' } })).id;
});

const post = (path: string, query: string, variables: Record<string, unknown>) =>
  fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${rawHostKey}` }, body: JSON.stringify({ query, variables }) });
const rows = async () => (await db.hostKeyUse.findMany({ where: { appKeyId: hostKeyId }, orderBy: { usedAt: 'asc' } })).map((r) => [r.action, r.count, r.refusedCode, r.hostId]);

describe('#6520 signingFieldUsePlugin is wired into the real server', () => {
  it('a host key\'s field-only signing read over /graphql leaves one read row', async () => {
    const res = await post('/graphql', FIELD_ONLY, { n: nodeId });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data?: { node?: { signatureStatus?: unknown } }; errors?: unknown };
    expect(body.errors).toBeUndefined();
    expect(body.data?.node?.signatureStatus).toBeTruthy(); // the field really ran: a refusal or a null node would leave no row for another reason
    expect(await rows()).toEqual([['read', null, null, 'orca1']]);
  });

  it('#5989: the door mark is per request: a task door in one request does not hide the next request\'s field-only signing read', async () => {
    const door = await post('/graphql', 'query($a:ID!){agentTasks(appRef:$a){id}}', { a: w.appId });
    expect(((await door.json()) as { errors?: unknown }).errors).toBeUndefined();
    const field = await post('/graphql', FIELD_ONLY, { n: nodeId });
    expect(((await field.json()) as { errors?: unknown }).errors).toBeUndefined();
    // The door's own row (count 0: no tasks), then the field-only read's one operation row. A mark shared across requests (one
    // store object for the whole server) would drop the second.
    expect(await rows()).toEqual([['read', 0, null, 'orca1'], ['read', null, null, 'orca1']]);
  });

  it('a key that never held host:operate leaves no row', async () => {
    const plain = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
    await db.appKey.create({ data: { id: generateId(), appId: w.appId, keyHash: hashAppKey(plain), keyPreview: plain.slice(-4), label: 'plain' } });
    const res = await fetch(`${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${plain}` }, body: JSON.stringify({ query: FIELD_ONLY, variables: { n: nodeId } }) });
    expect(res.status).toBe(200);
    expect(await db.hostKeyUse.count()).toBe(0);
  });
});
