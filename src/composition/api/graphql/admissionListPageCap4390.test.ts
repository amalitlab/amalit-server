/** #4390 / cor:api:120:04 S2: admission charges a listPageArgs list at its OWN cap (100), so a huge `first` is clamped, never refused. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, dirsOf } from '../../../shared/test/layout.js';
import { buildSchema, getNullableType, isListType, parse, type GraphQLObjectType } from 'graphql';
import { getComplexity, simpleEstimator } from 'graphql-query-complexity';
import { createServerOnCleanDb } from '../../test/startServerFixture.js';
import { mintUserApiKey } from '../../../modules/auth/middleware/auth.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { LIST_PAGE_CAP, listPageTake, validateListPageInput } from '../../../shared/lib/listPage.js';
import { typeDefs } from './schema/typeDefs.js';
import { amalitListEstimator, LIST_PAGE_ARGS_FIELDS, PAGE_ARGS_FIELDS } from './admissionComplexity.js';
import { FULL_ADMISSION_TABLES } from './fullAdmissionTables.js';

const schema = buildSchema(typeDefs);
const cost = (query: string) => getComplexity({ schema, query: parse(query), variables: {}, estimators: [amalitListEstimator({ maxCost: 200000, listFactor: 10 }, FULL_ADMISSION_TABLES), simpleEstimator({ defaultComplexity: 1 })] });

const surfaces = [
  ['Query.webPollsPage', (f: string) => `{ webPollsPage(orgRef: "o", ${f}) { items { jobId } } }`],
  ['Query.webPolls', (f: string) => `{ webPolls(orgRef: "o", ${f}) { jobId } }`],
  ['Node.signingRequestsPage', (f: string) => `{ node(ref: "n") { signingRequestsPage(${f}) { items { id } } } }`],
  ['Node.signingRequests', (f: string) => `{ node(ref: "n") { signingRequests(${f}) { id } } }`],
] as const;

it('the shared constant is the resolver clamp', () => {
  expect(validateListPageInput({ first: 2147483647 }).take).toBe(LIST_PAGE_CAP);
  expect(listPageTake(2147483647)).toBe(validateListPageInput({ first: 2147483647 }).take);
  for (const n of [-5, 0, 1, 20, 99, 100, 101, 10000]) expect(listPageTake(n)).toBe(validateListPageInput({ first: n }).take);
  expect(listPageTake(null)).toBe(validateListPageInput({}).take);
});

describe('LIST_PAGE_ARGS_FIELDS cannot drift from the resolvers (#4390 blind P2-1)', () => {
  it('every key is a real list-or-page field with a page argument, and no key is also a pageArgs field', () => {
    expect(LIST_PAGE_ARGS_FIELDS.size).toBe(5);
    for (const key of LIST_PAGE_ARGS_FIELDS) {
      const [type, name] = key.split('.');
      const parent = schema.getType(type) as GraphQLObjectType | undefined;
      expect(parent, key).toBeDefined();
      const field = parent!.getFields()[name];
      expect(field, key).toBeDefined();
      expect(field.args.some(a => a.name === 'first'), key).toBe(true);
      expect(isListType(getNullableType(field.type)) || /Page$/.test(name), key).toBe(true);
      expect(PAGE_ARGS_FIELDS.has(key), key).toBe(false);
    }
  });
  it('every listPageArgs/validateListPageInput call site is audited: a new file OR a new call inside an audited file fails here until its fields are registered', () => {
    // #6160 p05f3: keyed by repo-relative path, so two schema directories holding the same file name are two entries.
    const sites: Record<string, number> = {};
    let scanned = 0;
    for (const dir of dirsOf('api/graphql/schema')) for (const f of readdirSync(pathToFileURL(`${REPO_ROOT}/${dir}/`)).filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts')).sort()) {
      scanned += 1;
      const n = (readFileSync(pathToFileURL(`${REPO_ROOT}/${dir}/${f}`), 'utf8').match(/\b(listPageArgs|validateListPageInput)\(/g) ?? []).length;
      if (n) sites[`${dir}/${f}`] = n;
    }
    expect(scanned).toBeGreaterThan(50);
    // Audited sites and the LIST_PAGE_ARGS_FIELDS key each serves:
    //  resolvers.webPoll.ts 2: loadWebPolls (validate + window), shared by Query.webPollsPage and Query.webPolls.
    //  resolvers.signing.ts 1: signingRequestsWindow, shared by Node.signingRequestsPage and Node.signingRequests.
    //  installConcealment.ts 1 (installMemory.ts's until #6153 moved the concealment to core), resolvers.inheritedNode.ts 1:
    //  the Node.signingRequestsPage twins (same type and field name).
    //  branchNodeFields.ts 1 (#5412): the branch-only twin of Node.signingRequestsPage (an empty page, validated the same way).
    //  resolvers.query.app.ts 1 (#3232): keyPageWindow decodes the cursor only; take is then set by pageTake (cap 200), so
    //  Query.appKeysPage and Query.myUserApiKeysPage stay in PAGE_ARGS_FIELDS, not here.
    //  resolvers.agentTask.ts 1 (#2753): Query.agentTasksPage uses only the cursor part, with its own cap of 200 passed as
    //  `cap`; it is charged by PAGE_ARGS_FIELDS (pageTake, 200), not LIST_PAGE_ARGS_FIELDS, so the two stay equal.
    //  resolvers.query.memory.ts 1 (#471): graphCursorWindow, for Query.memoryNodes and Query.memoryEdges. It passes its own
    //  cap of 2000 as `cap` and sets take itself (clampGraphTake, which keeps `limit: 0`), so it uses the cursor part only.
    //  Both stay charged by their own `limit` entries (OMITTED_PAGE_SIZE), not by LIST_PAGE_ARGS_FIELDS.
    //  resolvers.signInRemovals.ts 1 (#10154): openSignInRemovalsPage, in LIST_PAGE_ARGS_FIELDS (default 20, cap 100, order createdAt-asc-id-asc).
    expect(sites).toEqual({
      'src/modules/auth/api/graphql/schema/resolvers.signInRemovals.ts': 1,
      'src/modules/core/api/graphql/schema/branchNodeFields.ts': 1,
      'src/modules/core/api/graphql/schema/installConcealment.ts': 1,
      'src/modules/core/api/graphql/schema/resolvers.inheritedNode.ts': 1,
      'src/modules/core/api/graphql/schema/resolvers.query.memory.ts': 1,
      'src/modules/core/api/graphql/schema/resolvers.signing.ts': 1,
      'src/modules/platform/api/graphql/schema/resolvers.query.app.ts': 1,
      'src/modules/platform/api/graphql/schema/resolvers.webPoll.ts': 2,
      'src/modules/proj/api/graphql/schema/resolvers.agentTask.ts': 1,
    });
  });
});

describe.each(surfaces)('%s admission cost', (_key, q) => {
  const base = cost(q('first: 100'));
  it.each([101, 10000, 2147483647])('first %i costs exactly the capped page', first => { expect(cost(q(`first: ${first}`))).toBe(base); });
  it('a smaller first is charged as stated, omitted as the default 20, never below 1', () => {
    expect(cost(q('first: 1'))).toBeLessThan(cost(q('first: 20')));
    expect(cost(q('first: 20'))).toBeLessThan(base);
    expect(cost(q('first: 0'))).toBe(cost(q('first: 1')));
    expect(cost(q('first: null'))).toBe(cost(q('first: 20')));
  });
});

describe('over real HTTP at the production ceiling', () => {
  let server: Server, url: string, key: string;
  beforeAll(async () => {
    server = createHttpServer(await createServerOnCleanDb());
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;
    await cleanDb(db);
    const user = await db.user.create({ data: { handle: `adm4390-${generateId()}`, roles: ['READER'] } });
    key = (await mintUserApiKey(db, { userId: user.id, label: null, createdBy: user.id, issuedVia: 'test' })).rawKey;
  });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  const post = async (query: string) => {
    const r = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ query }) });
    return await r.json() as { errors?: Array<{ extensions?: { code?: string } }> };
  };
  it('control: admission is wired into this server (a face-value list over the ceiling IS refused)', async () => {
    const body = await post('{ appNodes(appRef: "a", limit: 1000000) { id } }');
    expect((body.errors ?? []).map(e => e.extensions?.code)).toContain('QUERY_TOO_COMPLEX');
  });
  it.each(surfaces)('%s: first 2147483647 and 10000 are not refused as too complex', async (_k, q) => {
    for (const first of [10000, 2147483647]) {
      const body = await post(q(`first: ${first}`));
      expect((body.errors ?? []).map(e => e.extensions?.code)).not.toContain('QUERY_TOO_COMPLEX');
    }
  });
});
