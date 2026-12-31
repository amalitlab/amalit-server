/**
 * amalit-server#9615 (class issue 5 of 5 under #1793): every read left over is charged as OTHER_READS, count-only, by both
 * entrances. Over the real `/graphql` and `/mcp` endpoints where the wiring is what is pinned.
 *
 * The fields and tools are the issue's list, without the calls made on a timer (they stay uncharged until the probe has run),
 * plus three reads added to the schema after the issue's inventory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { db } from '../shared/integrations/db/client.js';
import { cleanDb } from '../shared/test/helpers.js';
import { generateId } from '../shared/lib/id.js';
import { RATE_WINDOW_TEST_TIMEOUT_MS, withinOneRateWindow } from '../shared/test/rateWindow.js';
import { startRateMemoryCounting } from '../modules/auth/lib/rateLimit/index.js';
import { signJwt } from '../modules/auth/auth/jwt.js';
import { createServer } from './server.js';
import { resolvers } from './api/graphql/schema/resolvers.js';
import { RATE_CLASS_TABLE, rateKey } from './rateClassTable.js';
import { chargeToolClass, withRootFieldClassCharge } from './rateClassCharge.js';

const QUERIES = `accountLogins actionTickets agentAssets agentModelGroups agentModelGroupsPage agentProcessListPage agentRevisions
agentSchedules agentSubscriptions agentSubscriptionsPage agentTaskExternalIdChanges agentTasks agentTeamEvents
agentTeamEventsPage agentTeamHosts agentTeamHostsPage agentTickerSubscriptions agentTickerSubscriptionsPage
agentTickerTemplates agentWebhooks agents aiModelPrices aiProviderEndpoints aiServiceConfigs appDeliverySettings
appGrants appKeys appKeysPage appRoleLists appRuns appTickerSettings appWorkerGrants apps assets
attendeeRegisterPage authenticationStatus automationApprovals automationTeamSnapshotGrants channelMessages channels
chatAiConfigChoices chatAiConfigChoicesPage chatHistory chatHistoryPage chatServedPrompts chatTurnLimitMaximums
commentThreads connectionGrants creditLedgerEntries dashboardWidgetPresets dashboardWidgetPresetsPage
dashboardWidgets dashboardWidgetsPage effectiveModelGroups effectiveModelGroupsPage exchangeConnections
exchangeConnectionsPage grantActions grants heldWorkers homeAssistantInstanceOps homeAssistantInstances
hostRegistrationsPage hostSweepRuns hostSweepRunsPage impersonationSessions marketplaceAgents
marketplaceMemories marketplaceOrganizations mcpServers memories memoryAssets memoryConfigTemplates memoryMembers
myAgentSubscriptions myAgentSubscriptionsPage myChannels myChats myChatsPage myGrants myHostLaunchConsents
myHostLaunchConsentsPage myPasskeys myPasskeysPage mySignIns myUserApiKeys myUserApiKeysPage nodeEdgeRemovals
nodeEdgeRemovalsPage nodeRevisions nodeRevisionsPage organizations ownerLimits principalGrants publicAgents
questionLogs questionLogsPage questions quotaCounters rateLimitPolicies registerEntries resendSenders
resolveAiServiceConfigs resolveAiServiceConfigsPage saturationAlarmWakeRoles scopes secretChangeRequests
secretChangeRequestsPage sessions sessionsPage slackConnections teamRoles teamStopSignals teamWorkItems
telegramConnections tickers tickersPage usageEvents usageEventsPage users workerWakeSettings workers action agent
agentProcessList agentTask agentTaskLint agentTaskStallSchedule agentTeamHost aiModelPrice aiServiceConfig app
appKeyScopeCatalogue appMemoryScope appRun assetDownloadUrl attendeeRegister authContext automationApproval
automationTeamSnapshotGrant castWorkerPreview channel channelReadState chatEffectiveToolChoice chatToolChoiceFor
checkNodeSchema comment compiledPromptProvenance connectionFlow connectionGrant contextReset creditBalance edge
effectiveActionPolicy externalTasksReport grant grantSigningRequest grantSigningSelection homeAssistantInstance
hostWorkerView impersonationSession installMemory latestAppRun mcpServer me memory memoryConfig memoryConfigTemplate
mergeUsersPreview myChannelMembership nextNode node nodeAuthoringCheck nodeRevision nodeUsage object
orgBootPromptSigning organization previewAgentSchedule previewAutomation principalGrant publicOrganization question
questionLog recoveryNode registerEntry resendSender resolveAIConfig resolveUrn scope secretChangeRequest serverInfo
signingRequest slackConnection teamSpecSchema telegramConnection ticker user verifyNode verifyQuestion worker
appQuestionDeciders userAccessEndRecords accountLinkOptions`.split(/\s+/);
const TOOLS = `agent_processes agent_task_lint agent_ticker_subscription_list check_node_schema get_automation_team_snapshot_grant
get_comment get_node get_object get_question get_recovery_node get_run get_signing_request list_apps
list_automation_team_snapshot_grants list_comments list_memories list_question_logs list_questions list_scopes
preview_automation server_info set_active_app set_active_memory set_active_org set_active_scope whoami`.split(/\s+/).map((n) => `amalit_${n}`);
const TIMER_CALLED = `hostOperations dueWakes deliveryBatches hostDesiredState hostRegistrations hostSetup agentTasksPage teamChatMessages session myApp`.split(/\s+/);
const ROWS = [...QUERIES.map((n) => rateKey('Query', n)), ...TOOLS.map((n) => rateKey('MCP', n))];

const COUNTED = 'OTHER_READS:count';

let server: Server | undefined;
let client: Client | undefined;
let base = '';
let token = '';
let userId = '';

beforeEach(async () => {
  await cleanDb(db);
  const u = await db.user.create({ data: { githubId: 961501, githubUsername: 'rate-class-9615', roles: ['ADMIN'] } });
  userId = u.id;
  server = httpServer(await createServer());
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  token = await signJwt({ sub: u.id, githubId: u.githubId!, githubUsername: u.githubUsername!, roles: ['ADMIN'] });
  await withinOneRateWindow(db, 'OTHER_READS');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await client?.close().catch(() => undefined);
  client = undefined;
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

async function post(query: string, signedIn = true) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (signedIn) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(`${base}/graphql`, { method: 'POST', headers, body: JSON.stringify({ query }) });
  return (await r.json()) as { data?: Record<string, unknown> | null; errors?: Array<{ message: string; extensions?: Record<string, unknown> }> };
}
async function tool(name: string, args: Record<string, unknown>) {
  if (!client) {
    client = new Client({ name: 'rate9615', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  }
  return client.callTool({ name, arguments: args });
}
/** What the limiter counted in one bucket class and dimension: the largest `used` of its rows (one row per keyring alias). */
async function used(bucketClass = COUNTED, dimension = 'principal'): Promise<number> {
  const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: bucketClass, dimension } });
  return rows.reduce((m, r) => Math.max(m, Number(r.used)), 0);
}

describe('#9615 the table (acceptances 1 and 2)', () => {
  it('every field and tool of the issue is charged as OTHER_READS, count-only, and no other row of the class is', () => {
    for (const k of ROWS) expect(RATE_CLASS_TABLE.get(k), k).toEqual({ status: 'charged', fieldClass: 'OTHER_READS', countOnly: true });
    const charged = [...RATE_CLASS_TABLE].filter(([, r]) => r.status === 'charged' && r.fieldClass === 'OTHER_READS').map(([k]) => k);
    expect(charged.sort()).toEqual([...ROWS].sort());
  });

  it('the only rows not charged yet wait for the cost of a call made on a timer to be measured', () => {
    const waiting = [...RATE_CLASS_TABLE].filter(([k, r]) => r.status === 'not-charged-yet' && k.startsWith('Query.'));
    expect(waiting.map(([k]) => k).sort()).toEqual(TIMER_CALLED.map((n) => rateKey('Query', n)).sort());
    for (const [k, r] of waiting) expect(r, k).toEqual({ status: 'not-charged-yet', fieldClass: 'OTHER_READS' });
    const others = [...RATE_CLASS_TABLE].filter(([, r]) => r.status === 'not-charged-yet');
    // The rest are #9614's nine timer-called writes.
    expect(others.filter(([, r]) => r.fieldClass !== 'OTHER_READS').map(([, r]) => r.fieldClass)).toEqual(Array(9).fill('WRITES'));
  });

  it('every GraphQL field of the list is in the composed resolver map and is wrapped by the charge', () => {
    const raw = resolvers as unknown as Record<'Query', Record<string, unknown>>;
    const wrapped = withRootFieldClassCharge(raw);
    for (const n of QUERIES) {
      expect(raw.Query[n], n).toBeDefined();
      expect(wrapped.Query[n], n).not.toBe(raw.Query[n]);
    }
    for (const n of TIMER_CALLED) {
      expect(raw.Query[n], n).toBeDefined();
      expect(wrapped.Query[n], n).toBe(raw.Query[n]);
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

describe('#9615 over the real entrances', () => {
  it('GraphQL node adds one', async () => {
    await post('{ node(ref:"ama:node:none:none:a") { id } }');
    expect(await used()).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('each alias of one request is charged', async () => {
    await post('{ a: me { id } b: me { id } c: me { id } }');
    expect(await used()).toBe(3);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a tool that calls a field is charged once', async () => {
    await tool('amalit_get_node', { urn: 'hrn:node:none:none:a' });
    expect(await used()).toBe(1);
    expect(await used('OTHER_READS')).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a call made on a timer adds nothing', async () => {
    await post('{ dueWakes(hostRef:"missing") { __typename } }');
    expect(await db.rateLimitBucket.count()).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it.each(['{ serverInfo { __typename } }', '{ authenticationStatus }', '{ marketplaceAgents { __typename } }'])(
    '%s still answers without sign-in, and is counted by address (acceptance 3)', async (query) => {
      const out = await post(query, false);
      expect(out.errors).toBeUndefined();
      expect(await used(COUNTED, 'ip')).toBe(1);
      expect(await used()).toBe(0);
    }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9615 count-only (acceptances 4 and 5)', () => {
  it('with the class ENFORCING, calls past the limit are answered and the older counter is untouched', async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'OTHER_READS' }, data: { principalLimit: 2, keyLimit: 2, ipLimit: 2, enforcementMode: 'ENFORCING' } });
    for (let i = 0; i < 4; i += 1) expect((await post('{ me { id } }')).errors).toBeUndefined();
    expect(await used()).toBe(4);
    expect(await used('OTHER_READS')).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a call is served when the limit store cannot be read', async () => {
    const real = db.$transaction.bind(db) as (...a: unknown[]) => Promise<unknown>;
    let failed = 0;
    const fail = () => { failed += 1; return Promise.reject(Object.assign(new Error('connection lost'), { code: 'P1001' })); };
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
    expect((await post('{ me { id } }')).errors).toBeUndefined();
    expect(failed, 'the charge reached the broken read').toBe(1);
    expect(await used()).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  /** How a running server counts these rows (#9622): in memory while the class is log-only, written to the rows later. */
  it('with memory counting on, a read is counted in memory and written to the count-only counter', async () => {
    const memory = await startRateMemoryCounting(db);
    try {
      await post('{ me { id } }');
      await tool('amalit_whoami', {});
      expect(await db.rateLimitBucket.count({ where: { fieldClass: { startsWith: 'OTHER_READS' } } }), 'no row before the write of memory').toBe(0);
      await memory.flushNow();
      expect(await used()).toBe(2);
      expect(await used('OTHER_READS')).toBe(0);
    } finally {
      await memory.stop();
    }
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9615 the secrets of a person or an organization are counted like an App\'s', () => {
  async function secretOf(ownerType: 'user' | 'org') {
    let ownerId = userId;
    if (ownerType === 'org') {
      const org = await db.organization.create({ data: { name: 'o9615', urn: 'o9615' } });
      await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
      ownerId = org.id;
    }
    const s = await db.secret.create({ data: { name: 'k', ownerType, ownerId, kind: 'token', valueEncrypted: 'x' } });
    return { id: s.id, ownerId };
  }

  it.each(['user', 'org'] as const)('secret and secrets of a %s add one each, and none is refused over the limit', async (ownerType) => {
    const { id, ownerId } = await secretOf(ownerType);
    await db.rateLimitPolicy.update({ where: { fieldClass: 'OTHER_READS' }, data: { principalLimit: 1, keyLimit: 1, ipLimit: 1, enforcementMode: 'ENFORCING' } });
    const one = await post(`{ secret(ref:"${id}") { id } }`);
    const list = await post(`{ secrets(ownerType:"${ownerType}", ownerRef:"${ownerId}") { total } }`);
    expect(one.errors).toBeUndefined();
    expect(list.errors).toBeUndefined();
    expect(one.data?.secret).toEqual({ id });
    expect(list.data?.secrets).toEqual({ total: 1 });
    expect(await used()).toBe(2);
    expect(await used('OTHER_READS')).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9615 where the secret reads are charged', () => {
  it('a caller who does not see the owner adds nothing', async () => {
    const other = await db.user.create({ data: { githubId: 961502, githubUsername: 'rate-class-9615-other' } });
    const s = await db.secret.create({ data: { name: 'k', ownerType: 'user', ownerId: other.id, kind: 'token', valueEncrypted: 'x' } });
    expect((await post(`{ secret(ref:"${s.id}") { id } }`)).data).toEqual({ secret: null });
    expect((await post(`{ secrets(ownerType:"user", ownerRef:"${other.id}") { total } }`)).data).toEqual({ secrets: { total: 0 } });
    expect(await db.rateLimitBucket.count()).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('an App\'s secret is still refused over the limit when the class is enforcing', async () => {
    const org = await db.organization.create({ data: { name: 'a9615', urn: 'a9615' } });
    await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
    const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'A', urn: 'a9615:a' } });
    await db.appMember.create({ data: { appId: app.id, userId, role: 'ADMIN' } });
    const s = await db.secret.create({ data: { name: 'k', ownerType: 'app', ownerId: app.id, kind: 'token' } });
    await db.rateLimitPolicy.update({ where: { fieldClass: 'OTHER_READS' }, data: { principalLimit: 1, keyLimit: 1, ipLimit: 1, enforcementMode: 'ENFORCING' } });
    const read = () => post(`{ secret(ref:"${s.id}") { id } }`);
    expect((await read()).data).toEqual({ secret: { id: s.id } });
    expect((await read()).errors?.[0]?.extensions?.code).toBe('RATE_LIMITED');
    const list = await post(`{ secrets(ownerType:"app", ownerRef:"${app.id}") { total } }`);
    expect(list.errors?.[0]?.extensions?.code).toBe('RATE_LIMITED');
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});
