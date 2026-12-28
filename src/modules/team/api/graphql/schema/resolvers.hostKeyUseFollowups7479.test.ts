/**
 * #7479 (the review follow-ups of #7468 / #6234, cor:agt:070:07: one GraphQL request is one host-key use). One test per item
 * that changes or pins behaviour, named by its item. The ordering, rollback and operation pins of #6234 itself are in
 * `resolvers.hostKeyUseSettle6234.test.ts`; the HTTP pins in `resolvers.hostKeyUsePerRequest6234.test.ts`.
 *
 * Items with no behaviour of their own (10, 11, 12, 13) are checked where they live: 10 is a comment on `hostUsesScope`,
 * 11 is the migration pair (`invariants.test.ts`), 12 is `invariants.test.ts`, 13 is a rename the compiler holds.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { GraphQLNonNull, GraphQLObjectType, GraphQLSchema, GraphQLString, execute, parse } from 'graphql';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { dropTestActions, seedWorld, type World } from '../../../../platform/test/grantFixtures3668.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import {
  holdsHostKeyUses, holdHostKeyUse, hostKeyDoorRecorded, markHostKeyUsesHeld, requestHostKeyUseStorage, rootFieldsFinished, withRootFieldOrdinals,
} from '../../../../../shared/lib/requestHostKeyUse.js';
import { makeHostKeyUsePlugin } from '../hostKeyUsePlugin.js';
import { hostOfKeyForRecord, recordHostKeyUse, recordHostKeyUseApart, settleRequestHostKeyUses } from '../../../lib/hostOperations/hostKey.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const R = resolvers as any;
let server: Server;
let base: string;
let w: World;
let hostKeyId: string;
let rawHostKey: string;
let otherAppId: string;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await closeServerIfStarted(server);
  await cleanDb(db);
  await dropTestActions();
});

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: w.userId, role: 'ADMIN' } });
  rawHostKey = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  hostKeyId = (await db.appKey.create({ data: { id: generateId(), appId: w.appId, keyHash: hashAppKey(rawHostKey), keyPreview: rawHostKey.slice(-4), label: 'orca1' }, select: { id: true } })).id;
  await joinHostForKey(db, hostKeyId, 'orca1');
  await R.Mutation.grantAppKeyScope({}, { id: hostKeyId, scope: 'host:operate', hostId: 'orca1' }, { db, userId: w.userId, roles: ['READER'] } as Context);
  otherAppId = (await db.app.create({ data: { organizationId: w.orgId, name: 'Other', urn: `${w.orgUrn}:other7479` }, select: { id: true } })).id;
});

type Row = { action: string; actions: string[] | null; count: number | null; refusedCode: string | null; operationId: string | null; operationIds: string[] | null };
const rows = async (): Promise<Row[]> =>
  (await db.hostKeyUse.findMany({ where: { appKeyId: hostKeyId }, orderBy: [{ usedAt: 'asc' }, { id: 'asc' }] }))
    .map((r) => ({ action: r.action, actions: r.actions, count: r.count, refusedCode: r.refusedCode, operationId: r.operationId, operationIds: r.operationIds }));
const shape = (r: Row) => [r.action, r.actions, r.count, r.refusedCode];
const key = () => ({ appKeyId: hostKeyId, appId: w.appId });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const inHoldingRequest = <T>(fn: () => Promise<T>) =>
  requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [], settles: true }, async () => {
    markHostKeyUsesHeld();
    const out = await fn();
    await settleRequestHostKeyUses(db);
    return out;
  });

describe('#7479 item 1: a row of several actions keeps the per-action rules', () => {
  const mk = async (data: Record<string, unknown>) => {
    const hostId = (await hostOfKeyForRecord(db, key()))!;
    return db.hostKeyUse.create({ data: { id: generateId(), appKeyId: hostKeyId, appId: w.appId, hostId, ...data } as never });
  };
  const op = () => generateId();

  it('refuses an accepted row of several that names a task write or an App write, with no refusal code', async () => {
    await expect(mk({ action: 'read', actions: ['read', 'task_write'] })).rejects.toThrow(/chk_host_key_uses_actions/);
    await expect(mk({ action: 'task_write', actions: ['task_write', 'read'], count: 2 })).rejects.toThrow(/chk_host_key_uses_actions/);
    await expect(mk({ action: 'read', actions: ['read', 'app_write'] })).rejects.toThrow(/chk_host_key_uses_actions/);
    // with a refusal code it is the ruled shape (QEH, QEI)
    await expect(mk({ action: 'read', actions: ['read', 'task_write'], refusedCode: 'FORBIDDEN', count: 1 })).resolves.toBeTruthy();
    await expect(mk({ action: 'read', actions: ['read', 'app_write'], refusedCode: 'FORBIDDEN' })).resolves.toBeTruthy();
  });

  it('refuses an accepted row of several that names a report, reset or checkpoint and no operation', async () => {
    for (const a of ['report', 'reset', 'checkpoint']) {
      await expect(mk({ action: 'read', actions: ['read', a] })).rejects.toThrow(/chk_host_key_uses_actions/);
      const o = op();
      await expect(mk({ action: 'read', actions: ['read', a], operationId: o, operationIds: [o] })).resolves.toBeTruthy();
    }
    // refused, a report may name no operation (it could not see one)
    await expect(mk({ action: 'read', actions: ['read', 'report'], refusedCode: 'HOST_OPERATION_NOT_FOUND' })).resolves.toBeTruthy();
  });

  it('keeps the multi branch\'s own pins: a negative count, a refusal code off the grammar and a host id off the grammar are refused', async () => {
    await expect(mk({ action: 'read', actions: ['read', 'signing'], count: -1 })).rejects.toThrow(/chk_host_key_uses_actions/);
    await expect(mk({ action: 'read', actions: ['read', 'signing'], refusedCode: 'not-a-code' })).rejects.toThrow(/chk_host_key_uses_actions/);
    await expect(mk({ action: 'read', actions: ['read', 'signing'], refusedCode: 'X'.repeat(65) })).rejects.toThrow(/chk_host_key_uses_actions/);
    await expect(mk({ action: 'read', actions: ['read', 'signing'], hostId: '-bad host' })).rejects.toThrow(/chk_host_key_uses_actions/);
    await expect(mk({ action: 'read', actions: ['read', 'signing'], count: 0 })).resolves.toBeTruthy();
  });
});

describe('#7479 items 2, 4, 5: what the settlement keeps', () => {
  it('2: a commit check that cannot be read keeps every use held in a transaction', async () => {
    const hostId = (await hostOfKeyForRecord(db, key()))!;
    const broken = new Proxy(db, { get: (t, p, r) => (p === '$queryRaw' ? () => Promise.reject(new Error('connection lost')) : Reflect.get(t, p, r)) });
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [], settles: true }, async () => {
        markHostKeyUsesHeld();
        holdHostKeyUse({ appKeyId: hostKeyId, appId: w.appId, hostId, action: 'collect', operationId: null, count: 4, refusedCode: null, xid: '123456' }, async () => 1);
        await recordHostKeyUseApart(db, key(), 'read', { count: 1 });
        await settleRequestHostKeyUses(broken as typeof db);
      });
    } finally {
      err.mockRestore();
    }
    expect((await rows()).map(shape)).toEqual([['collect', ['collect', 'read'], 5, null]]);
  });

  it('4: a transaction the database cannot place (pg_xact_status NULL) keeps its use, like an unreadable check; an aborted one drops it', async () => {
    const hostId = (await hostOfKeyForRecord(db, key()))!;
    const held = (xid: string, count: number) => ({ appKeyId: hostKeyId, appId: w.appId, hostId, action: 'collect', operationId: null, count, refusedCode: null, xid });
    const [{ xid: aborted }] = await db.$transaction(async (tx) => {
      const r = await tx.$queryRaw<[{ xid: string }]>`SELECT pg_current_xact_id()::text AS xid`;
      throw Object.assign(new Error('rollback'), { xid: r[0].xid });
    }).catch((e: { xid: string }) => [{ xid: e.xid }]);
    const [{ status }] = await db.$queryRaw<[{ status: string | null }]>`SELECT pg_xact_status(${aborted}::xid8) AS status`;
    const [{ unplaced }] = await db.$queryRaw<[{ unplaced: boolean }]>`SELECT pg_xact_status('100'::xid8) IS NULL AS unplaced`;
    expect([status, unplaced]).toEqual(['aborted', true]); // the two answers this pin relies on
    await inHoldingRequest(async () => {
      holdHostKeyUse(held(aborted, 7), async () => 0);
      holdHostKeyUse(held('100', 3), async () => 0);
      await recordHostKeyUseApart(db, key(), 'read', { count: 1 });
    });
    expect((await rows()).map(shape)).toEqual([['collect', ['collect', 'read'], 4, null]]);
  });

  it('4c: the settlement keeps the use of a transaction still in progress; the door\'s own check counts only a COMMITTED one (BLIND F1)', async () => {
    const hostId = (await hostOfKeyForRecord(db, key()))!;
    await inHoldingRequest(async () => {
      await db.$transaction(async (tx) => {
        await recordHostKeyUse(tx, { ...key(), hostId }, 'collect', { count: 8 }); // held under this open transaction's id
        expect(await hostKeyDoorRecorded(db)).toBe(false); // open: not recorded, so a door may still write its own row
        await settleRequestHostKeyUses(db); // the settlement runs while it is open: the use is kept
      });
    });
    expect((await rows()).map(shape)).toEqual([['collect', ['collect'], 8, null]]);
  });

  it('4b: a use held inside a rolled-back SAVEPOINT of a transaction that committed still counts (the held use has no row to roll back)', async () => {
    const hostId = (await hostOfKeyForRecord(db, key()))!;
    await inHoldingRequest(async () => {
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SAVEPOINT s7479`;
        await recordHostKeyUse(tx, { ...key(), hostId }, 'collect', { count: 6 });
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT s7479`;
      });
    });
    expect((await rows()).map(shape)).toEqual([['collect', ['collect'], 6, null]]);
  });

  it('5: one use the table refuses does not drop the others: when the row of the request is refused, each use is written as its own row', async () => {
    const hostId = (await hostOfKeyForRecord(db, key()))!;
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await inHoldingRequest(async () => {
        await recordHostKeyUseApart(db, key(), 'read', { count: 2 });
        // a refusal code off the grammar: the row of several (which takes the first code) is refused, and so is this use alone
        holdHostKeyUse({ appKeyId: hostKeyId, appId: w.appId, hostId, action: 'signing', operationId: null, count: null, refusedCode: 'not a code', xid: null });
        await recordHostKeyUseApart(db, key(), 'collect', { count: 5 });
      });
      expect(err.mock.calls.length).toBeGreaterThanOrEqual(2); // the request's row failed, then the one use that cannot be stored on its own
    } finally {
      err.mockRestore();
    }
    expect((await rows()).map(shape)).toEqual([['read', ['read'], 2, null], ['collect', ['collect'], 5, null]]);
  });
});

describe('#7479 item 3: the wait for sibling root fields is bounded', () => {
  it('rootFieldsFinished gives up at its bound and says so; a root that finishes in time is waited for', async () => {
    const wrapped = withRootFieldOrdinals({ Query: { quick: async () => sleep(20), hung: async () => sleep(400) } }) as { Query: { quick: () => Promise<void>; hung: () => Promise<void> } };
    await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [] }, async () => {
      void wrapped.Query.quick();
      expect(await rootFieldsFinished(200)).toBe(true);
      void wrapped.Query.hung();
      const started = Date.now();
      expect(await rootFieldsFinished(60)).toBe(false);
      expect(Date.now() - started).toBeLessThan(1500);
    });
  });

  it('a hung sibling of a refused root delays the answer by at most the bound; the use it records later is written on its own (the backstop)', async () => {
    let finishHung!: () => void;
    const hungBy = new Promise<void>((r) => { finishHung = r; });
    const wrapped = withRootFieldOrdinals({
      Query: {
        refused: async () => { await recordHostKeyUseApart(db, key(), 'read', { refusedCode: 'APP_NOT_FOUND' }); },
        hung: async () => { await hungBy; await recordHostKeyUseApart(db, key(), 'read', { count: 3 }); },
      },
    }) as { Query: { refused: () => Promise<void>; hung: () => Promise<void> } };
    const plugin = makeHostKeyUsePlugin(80);
    await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [] }, async () => {
      const listener = await plugin.requestDidStart!({} as never);
      expect(holdsHostKeyUses()).toBe(true);
      const late = wrapped.Query.hung();
      await wrapped.Query.refused();
      const started = Date.now();
      await listener!.willSendResponse!({ contextValue: { db } } as never);
      expect(Date.now() - started).toBeLessThan(2000);
      expect((await rows()).map(shape)).toEqual([['read', ['read'], null, 'APP_NOT_FOUND']]); // what was held at the bound
      finishHung();
      await late;
    });
    expect((await rows()).map(shape)).toEqual([['read', ['read'], null, 'APP_NOT_FOUND'], ['read', [], 3, null]]); // the late use, on its own
  });
});

describe('#7479 item 6: a nested field that records after its root resolved', () => {
  it('a slow nested field after an early non-null refusal writes a second row; the first row does not wait for it', async () => {
    const Child = new GraphQLObjectType({
      name: 'Child',
      fields: { slow: { type: GraphQLString, resolve: async () => { await sleep(120); await recordHostKeyUseApart(db, key(), 'signing', { refusedCode: 'NESTED' }); return 'x'; } } },
    });
    const fields = withRootFieldOrdinals({
      Query: {
        refused: { resolve: async () => { await recordHostKeyUseApart(db, key(), 'read', { refusedCode: 'EARLY' }); throw new Error('refused'); } },
        child: { resolve: async () => ({}) },
      },
    }) as { Query: Record<string, { resolve: () => Promise<unknown> }> };
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { refused: { type: new GraphQLNonNull(GraphQLString), resolve: fields.Query.refused!.resolve }, child: { type: Child, resolve: fields.Query.child!.resolve } },
      }),
    });
    const plugin = makeHostKeyUsePlugin(1000);
    let late: Promise<unknown> = Promise.resolve();
    await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [] }, async () => {
      const listener = await plugin.requestDidStart!({} as never);
      const done = await execute({ schema, document: parse('{ refused child { slow } }') });
      expect(done.data).toBeNull(); // the refused non-null root nulled the whole answer while `child` ran on
      late = sleep(250); // let the nested field finish after the answer
      await listener!.willSendResponse!({ contextValue: { db } } as never);
      expect((await rows()).map(shape)).toEqual([['read', ['read'], null, 'EARLY']]);
      await late;
    });
    expect((await rows()).map(shape)).toEqual([['read', ['read'], null, 'EARLY'], ['signing', [], null, 'NESTED']]);
  });
});

describe('#7479 item 7: a root field\'s position is its place among the fields that run', () => {
  const post = async (query: string, variables: Record<string, unknown> = {}) => {
    const res = await fetch(`${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${rawHostKey}` }, body: JSON.stringify({ query, variables }) });
    return (await res.json()) as { errors?: Array<{ path?: string[]; extensions?: { code?: string } }> };
  };
  // two refusals with different codes: agentTasks of another App, and a host's desired state under a name the key does not hold
  const A = 'p:agentTasks(appRef:$o){id}';
  const B = 'q:hostDesiredState(appRef:$s,hostId:"orca2"){hostId}';
  const vars = () => ({ o: otherAppId, s: w.appId });
  const refusalOf = async (query: string) => {
    const before = (await rows()).length;
    const body = await post(query, vars());
    const wrote = (await rows()).slice(before);
    expect(wrote).toHaveLength(1);
    return { code: wrote[0]!.refusedCode, errors: body.errors };
  };

  it('the two refusals have different codes, so the order can show', async () => {
    const a = await refusalOf(`query($o:ID!){${A}}`);
    const b = await refusalOf(`query($s:String!){${B}}`);
    expect(a.code).toBeTruthy();
    expect(b.code).toBeTruthy();
    expect(a.code).not.toBe(b.code);
  });

  it('an introspection root before them takes no position', async () => {
    const a = await refusalOf(`query($o:ID!,$s:String!){__schema{queryType{name}} ${A} ${B}}`);
    const b = await refusalOf(`query($o:ID!,$s:String!){__schema{queryType{name}} ${B} ${A}}`);
    const plainA = await refusalOf(`query($o:ID!,$s:String!){${A} ${B}}`);
    const plainB = await refusalOf(`query($o:ID!,$s:String!){${B} ${A}}`);
    expect([a.code, b.code]).toEqual([plainA.code, plainB.code]);
  });

  it('a root skipped by @skip or left out by @include never starts: the next one is first', async () => {
    const plainB = await refusalOf(`query($s:String!){${B}}`); // (a declared variable nothing uses is a validation error, so no $o here)
    const skipped = await refusalOf(`query($o:ID!,$s:String!){p:agentTasks(appRef:$o) @skip(if:true){id} ${B}}`);
    const notIncluded = await refusalOf(`query($o:ID!,$s:String!){p:agentTasks(appRef:$o) @include(if:false){id} ${B}}`);
    expect([skipped.code, notIncluded.code]).toEqual([plainB.code, plainB.code]);
  });

  it('roots inside a fragment spread or an inline fragment count in the order the document lists them', async () => {
    const plainA = await refusalOf(`query($o:ID!,$s:String!){${A} ${B}}`);
    const plainB = await refusalOf(`query($o:ID!,$s:String!){${B} ${A}}`);
    const spreadFirst = await refusalOf(`query($o:ID!,$s:String!){...F ${B}} fragment F on Query {${A}}`);
    const spreadLast = await refusalOf(`query($o:ID!,$s:String!){${B} ...F} fragment F on Query {${A}}`);
    const inline = await refusalOf(`query($o:ID!,$s:String!){... on Query {${A}} ${B}}`);
    expect([spreadFirst.code, spreadLast.code, inline.code]).toEqual([plainA.code, plainB.code, plainA.code]);
  });
});

describe('#7479 item 8: one request is one operation', () => {
  it('a batched HTTP request is refused before any root runs, and writes no use', async () => {
    const res = await fetch(`${base}/graphql`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${rawHostKey}` },
      body: JSON.stringify([{ query: '{ agentTasks(appRef:"' + w.appId + '"){id} }' }, { query: '{ agentTasks(appRef:"' + w.appId + '"){id} }' }]),
    });
    expect(res.status).toBe(400);
    expect(await rows()).toEqual([]);
  });
});

describe('#7479 item 9: HostKeyUse.actions and operationIds are field resolvers', () => {
  it('a reader that returns the raw row still reads actions as [action] and operationIds as [operationId]', () => {
    const op = generateId();
    const field = (name: string, row: object) => R.HostKeyUse[name](row);
    expect(field('actions', { action: 'report', actions: null, operationId: op, operationIds: null })).toEqual(['report']);
    expect(field('operationIds', { action: 'report', actions: null, operationId: op, operationIds: null })).toEqual([op]);
    expect(field('actions', { action: 'read', actions: ['read', 'signing'], operationId: null, operationIds: null })).toEqual(['read', 'signing']);
    expect(field('operationIds', { action: 'read', actions: null, operationId: null, operationIds: null })).toEqual([]);
    expect(field('operationIds', { action: 'report', actions: ['report', 'reset'], operationId: op, operationIds: [op, 'b'] })).toEqual([op, 'b']);
  });
});

describe('#7479 item 14: an MCP call never shares a GraphQL request\'s store', () => {
  it('the store is opened by the /graphql route only, so a tool call collects nothing and writes its own use', async () => {
    const { readFileSync } = await import('node:fs');
    // #6899 PR 2 (#7992): the GraphQL route moved, unchanged, from the composition's server.ts to frame/graphqlEndpoint.ts;
    // server.ts opens no store; the /mcp routes moved, unchanged, to mcp/mcpRoutes.ts (#6899 PR 5), which opens none either
    const serverSource = readFileSync(new URL('../../../../../composition/server.ts', import.meta.url), 'utf8');
    const endpointSource = readFileSync(new URL('../../../../../composition/frame/graphqlEndpoint.ts', import.meta.url), 'utf8');
    expect([...serverSource.matchAll(/requestHostKeyUseStorage\.run\(/g)]).toHaveLength(0);
    const opens = [...endpointSource.matchAll(/requestHostKeyUseStorage\.run\(/g)];
    expect(opens).toHaveLength(1);
    const at = endpointSource.indexOf('requestHostKeyUseStorage.run(');
    // the one opening sits in the middleware list of the GraphQL route (`app.use(path, ...)`), after that route starts and
    // before any other route registration, and the /mcp handler never names the store
    const routeAt = endpointSource.lastIndexOf('app.use(\n    path,', at);
    expect(routeAt).toBeGreaterThan(0);
    expect(endpointSource.slice(routeAt, at)).not.toContain("'/mcp'");
    expect(endpointSource).not.toContain("'/mcp'");
    const routesSource = readFileSync(new URL('../../../../../composition/mcp/mcpRoutes.ts', import.meta.url), 'utf8');
    const mcpAt = routesSource.indexOf("app.post('/mcp'");
    expect(mcpAt).toBeGreaterThan(0);
    expect(routesSource.slice(mcpAt, mcpAt + 3000)).not.toContain('requestHostKeyUseStorage');
    expect(serverSource).toContain('mountMcpRoutes(app');
    // outside a store a tool call is not holding
    expect(holdsHostKeyUses()).toBe(false);
    await recordHostKeyUseApart(db, key(), 'mcp', { refusedCode: 'FORBIDDEN' });
    expect((await rows()).map(shape)).toEqual([['mcp', [], null, 'FORBIDDEN']]);
  });
});
