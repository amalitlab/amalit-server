/**
 * amalit-server#9613 (class issue 3 of 5 under #1793): the FAN_OUT_READS rows of the shared rate class table, count-only,
 * charged by both entrances. Over the real `/graphql` and `/mcp` endpoints where the wiring is what is pinned.
 *
 * The fields and tools are the issue's list. Each counts in `FAN_OUT_READS:count`, the counter no refusing call reads (#9611's
 * amendment), so `effectiveAccess` counts there too and not in the counter `effectiveAccesses` refuses on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { db } from '../shared/integrations/db/client.js';
import { cleanDb } from '../shared/test/helpers.js';
import { RATE_WINDOW_TEST_TIMEOUT_MS, withinOneRateWindow } from '../shared/test/rateWindow.js';
import { startRateMemoryCounting } from '../modules/auth/lib/rateLimit/index.js';
import { signJwt } from '../modules/auth/auth/jwt.js';
import { createServer } from './server.js';
import { resolvers } from './api/graphql/schema/resolvers.js';
import { RATE_CLASS_TABLE, rateKey } from './rateClassTable.js';
import { chargeToolClass, withRootFieldClassCharge } from './rateClassCharge.js';

const QUERIES = `channelMessageSearch globalSearch teamChatSearch agentInstructions agentTaskList agentTaskListPage selectedSkillFilePlan
skillPlan agentServedBootPrompt compiledPromptPartChanges nodeExport renderRunNode sessionBootPrompt specDocument agentTaskTree
agentTaskTreePage appNodes appNodesPage edges memoryEdges memoryNodes nodeBatch orgBootPromptSigningPreview recoveryEdges
recoveryNodes scopeExplain specBacklinksPage specUnresolvedReferencesPage validateMemory verifyMemoryNodes accountUsageAccounts
accountUsageProjection accountUseByWorker actionRegisterIndex previewAgentTaskMatch pullRequestReadiness registerRoleCandidates
registerRolePick reviewQualityReport teamAvailability teamComposition teamHealth teamMetrics teamRoster teamUtilization
teamWorkerLoad aiSpend dashboardWidgetData dashboardWidgetDataPage deleteWorkerPreview memoryUsageSummary memoryUsageSummaryPage
usageActivity workerHistoryCounts effectiveAccess calendarEvent calendarEvents calendarSchedule calendars calendarsPage driveFile
driveFileExport driveFiles exchangeFolders exchangeFoldersPage exchangeMessages mcpServerTools mcpServerToolsPage webPolls
webPollsPage`.split(/\s+/);
const MUTATIONS = ['syncMemory', 'planNodeMove'];
const TOOLS = `agent_boot_prompt agent_tasks get_instructions search get_next_node get_nodes list_nodes list_recovery_edges
list_recovery_nodes run_action scope_explain sync_graph validate web_poll_list`.split(/\s+/).map((n) => `amalit_${n}`);
const ROWS = [...QUERIES.map((n) => rateKey('Query', n)), ...MUTATIONS.map((n) => rateKey('Mutation', n)), ...TOOLS.map((n) => rateKey('MCP', n))];

/** FAN_OUT_READS rows added after #9613, each by its own issue: #9898 the organization rename preview. */
const LATER_ROWS = [rateKey('Query', 'organizationRenamePreview'), rateKey('Query', 'openSignInRemovals')];

const COUNTED = 'FAN_OUT_READS:count';

let server: Server | undefined;
let client: Client | undefined;
let base = '';
let token = '';
let userId = '';

beforeEach(async () => {
  await cleanDb(db);
  const u = await db.user.create({ data: { githubId: 961301, githubUsername: 'rate-class-9613', roles: ['ADMIN'] } });
  userId = u.id;
  server = httpServer(await createServer());
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  token = await signJwt({ sub: u.id, githubId: u.githubId!, githubUsername: u.githubUsername!, roles: ['ADMIN'] });
  await withinOneRateWindow(db, 'FAN_OUT_READS');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await client?.close().catch(() => undefined);
  client = undefined;
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

async function post(query: string) {
  const r = await fetch(`${base}/graphql`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ query }) });
  return (await r.json()) as { data?: Record<string, unknown> | null; errors?: Array<{ message: string; extensions?: Record<string, unknown> }> };
}
async function tool(name: string, args: Record<string, unknown>) {
  if (!client) {
    client = new Client({ name: 'rate9613', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  }
  return client.callTool({ name, arguments: args });
}
/** What the limiter counted for the person in one bucket class: the largest `used` of its rows (one row per keyring alias). */
async function used(bucketClass = COUNTED): Promise<number> {
  const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: bucketClass, dimension: 'principal' } });
  return rows.reduce((m, r) => Math.max(m, Number(r.used)), 0);
}
const refs = (n: number) => Array.from({ length: n }, (_, i) => `"missing-${i}"`).join(',');

describe('#9613 the table (acceptance 1)', () => {
  it('every field and tool of the issue is charged as FAN_OUT_READS, count-only, and no other row of the class is', () => {
    expect(ROWS).toHaveLength(86);
    for (const k of ROWS) expect(RATE_CLASS_TABLE.get(k), k).toEqual({ status: 'charged', fieldClass: 'FAN_OUT_READS', countOnly: true });
    const charged = [...RATE_CLASS_TABLE].filter(([, r]) => r.status === 'charged' && r.fieldClass === 'FAN_OUT_READS').map(([k]) => k);
    // The rows of this issue, and the ones later issues added to the class (each named with its issue).
    expect(charged.sort()).toEqual([...ROWS, ...LATER_ROWS].sort());
  });

  it('every GraphQL field of the list is in the composed resolver map and is wrapped by the charge', () => {
    const raw = resolvers as unknown as Record<'Query' | 'Mutation', Record<string, unknown>>;
    const wrapped = withRootFieldClassCharge(raw);
    for (const [where, names] of [['Query', QUERIES], ['Mutation', MUTATIONS]] as const) {
      for (const n of names) {
        expect(raw[where][n], `${where}.${n}`).toBeDefined();
        expect(wrapped[where][n], `${where}.${n}`).not.toBe(raw[where][n]);
      }
    }
  });

  it('each tool of the list adds one at the tool gate\'s charge', async () => {
    const auth = { userId, roles: ['ADMIN'], workerCredential: null } as never;
    let expected = 0;
    for (const name of TOOLS) {
      await chargeToolClass(auth, db, name);
      expected += 1;
      expect(await used(), name).toBe(expected);
    }
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9613 over the real entrances', () => {
  it.each([
    ['globalSearch', 'query { globalSearch(query:"x") { __typename } }'],
    ['teamHealth', 'query { teamHealth(appRef:"x") { __typename } }'],
    ['planNodeMove', 'mutation { planNodeMove(sourceRef:"x") { __typename } }'],
  ])('GraphQL %s adds one', async (_name, query) => {
    await post(query);
    expect(await used()).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('each alias of one request is charged', async () => {
    await post('query { a: globalSearch(query:"a") { __typename } b: globalSearch(query:"b") { __typename } c: globalSearch(query:"c") { __typename } }');
    expect(await used()).toBe(3);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it.each([
    ['amalit_search', { query: 'x' }],
    ['amalit_list_nodes', { memoryUrn: 'ama:mem:none:none' }],
    ['amalit_get_nodes', { refs: ['ama:node:none:none:a'] }],
  ])('MCP %s, which reads the database itself, is charged once', async (name, args) => {
    await tool(name, args);
    expect(await used()).toBe(1);
    expect(await used('FAN_OUT_READS')).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9613 a call that names many items counts once per item (count-only: each named item is one unit counted)', () => {
  const node = (args: string) => `query { nodeBatch(${args}) { __typename } }`;

  it('nodeBatch counts the refs as sent, also ones that do not exist', async () => {
    await post(node(`refs:[${refs(3)}]`));
    expect(await used()).toBe(3);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('nodeBatch at the cap of 200 counts 200', async () => {
    await post(node(`refs:[${refs(200)}]`));
    expect(await used()).toBe(200);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('nodeBatch refused for naming too many items counts once', async () => {
    const out = await post(node(`refs:[${refs(201)}]`));
    expect(out.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(await used()).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('amalit_get_nodes over the cap of 200 counts once (the tool schema sets no cap, so the gate sees it)', async () => {
    await tool('amalit_get_nodes', { refs: Array.from({ length: 201 }, (_, i) => `ama:node:none:none:r${i}`) });
    expect(await used()).toBe(1);
    expect(await used('FAN_OUT_READS')).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('nodeBatch with a memory and a location counts once', async () => {
    await post(node('memory:"none", locPrefix:"a"'));
    expect(await used()).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('amalit_get_nodes counts the refs as sent', async () => {
    await tool('amalit_get_nodes', { refs: ['ama:node:none:none:a', 'ama:node:none:none:b', 'ama:node:none:none:c', 'ama:node:none:none:d'] });
    expect(await used()).toBe(4);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('amalit_get_nodes with a memory and a location counts once', async () => {
    await tool('amalit_get_nodes', { memoryUrn: 'ama:mem:none:none', locPrefix: 'a' });
    expect(await used()).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9613 count-only (acceptances 3, 5 and 6)', () => {
  const search = 'query { globalSearch(query:"x") { __typename } }';
  const access = () => `query { effectiveAccess(user:"${userId}", resource:"missing") { __typename } }`;

  it('effectiveAccess counts in the count-only counter, not in the one effectiveAccesses refuses on', async () => {
    await post(access());
    expect(await used()).toBe(1);
    expect(await used('FAN_OUT_READS')).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('with the class ENFORCING, calls past the limit are answered and an older call of the class is still served', async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'FAN_OUT_READS' }, data: { principalLimit: 2, keyLimit: 2, ipLimit: 2, enforcementMode: 'ENFORCING' } });
    for (let i = 0; i < 4; i += 1) {
      const out = await post(search);
      expect(out.errors).toBeUndefined();
      expect(out.data?.globalSearch).not.toBeNull();
      expect(out.data?.globalSearch).toBeDefined();
    }
    const older = await post('query { findNodes(query:"x") { __typename } }');
    expect(older.errors).toBeUndefined();
    expect(older.data?.findNodes).not.toBeNull();
    expect(older.data?.findNodes).toBeDefined();
    expect(await used()).toBe(4);
    expect(await used('FAN_OUT_READS')).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('effectiveAccess past the limit under ENFORCING leaves effectiveAccesses served, and its own refusal as it was', async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'FAN_OUT_READS' }, data: { principalLimit: 2, keyLimit: 2, ipLimit: 2, enforcementMode: 'ENFORCING' } });
    const answers = [];
    for (let i = 0; i < 4; i += 1) answers.push(await post(access()));
    // Every call is answered the one way, past the limit or not: the counting changes no answer.
    expect(answers.map((a) => JSON.stringify(a))).toEqual(Array(4).fill(JSON.stringify(answers[0])));
    expect(answers[0]!.errors?.[0]?.extensions?.code).not.toBe('RATE_LIMITED');
    const many = () => post(`query { effectiveAccesses(user:"${userId}", resources:["missing"]) { __typename } }`);
    const results: Array<Awaited<ReturnType<typeof many>>> = [];
    for (let i = 0; i < 3; i += 1) results.push(await many());
    // The first two calls are served: no error at all (a code-less error would pass a check on the code alone).
    expect(results[0]!.errors).toBeUndefined();
    expect(results[1]!.errors).toBeUndefined();
    expect(results[2]!.errors?.[0]?.extensions?.code).toBe('RATE_LIMITED');
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a call with no person, App or address is not counted and reaches its own sign-in check', async () => {
    for (const name of TOOLS) await expect(chargeToolClass({} as never, db, name), name).resolves.toBeUndefined();
    expect(await db.rateLimitBucket.count({ where: { fieldClass: { startsWith: 'FAN_OUT_READS' } } })).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  /** Fails every read of a rate policy inside a transaction, as an unreachable store does, and counts the reads it failed. */
  function breakPolicyReads(): { failed: number } {
    const seen = { failed: 0 };
    const real = db.$transaction.bind(db) as (...a: unknown[]) => Promise<unknown>;
    const fail = () => { seen.failed += 1; return Promise.reject(Object.assign(new Error('connection lost'), { code: 'P1001' })); };
    vi.spyOn(db, '$transaction').mockImplementation(((first: unknown, ...rest: unknown[]) => {
      if (typeof first !== 'function') return real(first, ...rest);
      return real((tx: object) => first(new Proxy(tx, {
        get(target, prop) {
          if (prop === 'rateLimitPolicy') return { findUnique: fail };
          const value = Reflect.get(target, prop) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      })), ...rest);
    }) as never);
    return seen;
  }

  /** Both entrances are answered, and each one met the failed policy read. */
  async function expectServedWithFailedReads(seen: { failed: number }) {
    const out = await post(search);
    expect(out.errors).toBeUndefined();
    expect(out.data?.globalSearch).toBeDefined();
    expect(seen.failed, 'GraphQL reached the broken read').toBe(1);
    expect((await tool('amalit_search', { query: 'x' })).isError).not.toBe(true);
    expect(seen.failed, 'MCP reached the broken read').toBe(2);
    expect(await used()).toBe(0);
  }

  it('the call is served when the limit store cannot be read', async () => {
    await expectServedWithFailedReads(breakPolicyReads());
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('control: with memory counting on and its policy readable, the same call is counted in memory (so the test below would see it)', async () => {
    const memory = await startRateMemoryCounting(db);
    try {
      const out = await post(search);
      expect(out.errors).toBeUndefined();
      expect(memory.counter.size).toBeGreaterThan(0);
    } finally {
      await memory.stop();
    }
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('with memory counting on and its policy never read, the call takes the exact path and is served', async () => {
    const memory = await startRateMemoryCounting(db, { store: { readPolicies: async () => null, write: async () => undefined } });
    try {
      await expectServedWithFailedReads(breakPolicyReads());
      expect(memory.counter.size).toBe(0);
    } finally {
      await memory.stop();
    }
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});
