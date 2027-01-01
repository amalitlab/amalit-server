/**
 * amalit-server#9614 (class issue 4 of 5 under #1793): the WRITES rows of the shared rate class table, count-only, charged by
 * both entrances. Over the real `/graphql` and `/mcp` endpoints where the wiring is what is pinned.
 *
 * The fields and tools are the issue's list, without the calls made on a timer (they stay uncharged until the probe has run),
 * plus three writes added to the schema after the issue's inventory.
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

const MUTATIONS = `endUserAccess emailCategorizeMessage emailDeleteMessage emailFlagMessage emailMarkRead emailSaveDraft emailUpdateDraft
exchangeMoveMessage processChatResponse runTask sendChatMessage startChat triggerAppRun
applyMemoryConfigTemplateToMemories approveMemoryNodes cloneMemory correctUsageCosts deleteMemory encryptMemory
extractParentNodeToMemory mergeMemories purgeDeletedAgents renumberSpec replaceSubtree retryFailedEmbeddings
searchReplaceInNodes searchReplaceInSpecNodes updateNodes createChannelMessage createTeamChatMessage
addAgentToAppWithGrantReport cloneAgentWithGrantReport createAgentOrgGrantWithGrantReport createAppWithGrantReport
publishAgentImportWithGrantReport reinstallAppWithGrantReport withdrawGrantSigningRequest allocateSpecNode
amendQuestion answerQuestion approveNode askQuestion beginAssetUploadV2 clearNodeHistory cloneNode completeAssetUpload
createAssetReferenceNode createComment createEdge createNode createObject createQuestionLog createReviewNode
createSpecNode createTaskNode deleteComment deleteCommentThread deleteEdge deleteNode deleteNodeRevision deleteObject
editComment mergeNodes moveNode purgeUnansweredQuestion recordNodeContentValidationReport removeEdge
reopenCommentThread replyToComment requestNodeSignature reserveSpecCitation resolveCommentThread restoreAsset
restoreNode restoreNodeRevision retireSpec retractQuestionAnswer setAssetPublicLink setQuestionLogDeciders
softDeleteAsset updateEdge updateNode updateNodeData updateNodeProperties updateNodeRevision updateObject
updateReviewNode updateSpecNode updateTaskNode withdrawQuestion withdrawSigningRequest addMemoryMember
addMemoryToAgent applyMemoryConfigTemplate attachMemoryToApp createAppMemory createMemory createMemoryConfigTemplate
createMemoryInApp createMemoryShare createMemorySubscription createNodeRoleRule createScope deleteMemoryConfigTemplate
deleteMemoryShare deleteMemorySubscription deleteNodeRoleRule deleteScope detachMemoryFromApp grantAppKeyScope
linkMemoryToUser removeMemoryFromAgent removeMemoryMember repairAgentSystemMemory revokeAppKeyScope
setMemoryAuthoredRemoteImages setMemorySourceToken transferMemoryOwnership unlockNodeRoleRule updateAgentMemoryRole
updateMemory updateMemoryConfigTemplate updateMemoryMemberRole updateMemoryShareRole updateMemorySubscription
updateNodeRoleRule updateScope acknowledgeAlarm addAgentTaskBlocker addAgentTickerSubscription
applyAgentTickerTemplates approveAutomation assignAgentTask assignReviewSeat cancelAgentTask clearAgentTaskWaiting
cloneAgentTask createAgentTickerTemplate createTeamRole createTicker declineAutomation deleteAgentModelGroup
deleteAgentTickerTemplate deleteAppModelGroup deleteTeamRole deleteTicker disposeAgentTaskFinding finishAgentTask
freezePullRequestHead handBackAgentTask liftTeamStopSignal linkDefectToPullRequest makeAgentTaskReady parkAgentTask
reAdoptAutomation reassignAgentTask recordAgentTaskProgress recordReadyCall recordReviewVerdict recordTeamWork
rejectAgentTask releaseAgentTaskExternalId removeAgentTaskBlocker removeAgentTickerSubscription reportExternalTasks
revokeAutomationTeamSnapshotGrant setAgentModelGroup setAgentTaskPriority setAgentTaskStallSchedule
setAgentTaskWaiting setAgentTaskWeight setAppDeliverySettings setAppModelGroup setAppRoleList setAppSweepMode
setAppTickerSettings setAutomationTeamSnapshotGrant setReviewSchedule setSaturationAlarmWakeRoles setTeamPause
setTeamStopSignal setWorkerWakeSettings startAgentTask updateAgentTask updateAgentTickerTemplate updateTeamCollections
updateTeamRole updateTicker withdrawReviewVerdict assignHostWorker authorizeContextResetStop castWorker
changeWorkerAgent claimContextReset compileWorkerBootPrompt deleteWorker endAgentlessSession giveHostLaunchConsent
issueHostOperation joinAgentTeamHost registerContextResetRecovery releaseWorker removeAccountLogin removeAgentTeamHost
renameWorker reportAccountLoginExpiry reportContextResetAgentStopped reportContextResetCleared
reportContextResetRelaunchFailed reportContextResetRelaunched restartWorkerSession retireWorker setAccountOwner
setHostResetContext setHostSetupSource setModelFamilyAvailability setWorkerAvailability setWorkerBootPrompt
setWorkerLeaveAlone setWorkerLifecycle setWorkerOpenTaskLimit setWorkerReportsTo subscribeWorker unassignHostWorker
unsubscribeWorker updateAgentTeamHost updateWorker withdrawHostLaunchConsent acquireEditorLock advanceChannelReadState
createResumeClaim deleteChat endAgentSession endSession markOwnTeamChatRead recordSessionOutcome recordUsage
registerSessionCheckpoint releaseEditorLock saveChatSummary startAgentSession startSession takeSessionCheckpoint
updateChatTitle updateSession addAgentToApp cancelAppRun clearAgentAIConfig clearAppAIConfig cloneAgent
compileAgentBootPrompt compileAppAgentBootPrompt createAgent createAgentOrgGrant createAgentSchedule createApp
createRevision deleteAgent deleteAgentRevision deleteAgentSchedule deleteAgentWebhook deleteApp ensureAppMember
grantApp installAgentIntoApp joinApp leaveApp linkGithubApp publishAgentImport publishRevision reinstallApp
removeAgentFromApp removeAgentImport removeAppMember restoreRevision revokeAgentOrgGrant revokeAgentSubscription
revokeAppGrant setAgentAssetUploadEnabled setAgentBase setAgentBootPrompt setAgentIndexRefs setAppAgentBootPrompt
setAppChatbotAiConfig setAppMainAgent setAppProperties setOrgBootPromptSigning uninstallAgentFromApp uninstallApp
unlinkGithubApp updateAgent updateAgentSchedule updateApp updateOrgGithubApp addChannelMember addOrgMember
adjustCredits blankGrantUseNote cancelWebPoll clearOwnerLimits createAiServiceConfig createAppUser createChannel
createConnectionGrant createDashboardWidgetPreset createGrant createHomeAssistantInstance createMcpServer
createOrganization createPrincipalGrant createRegisterEntry createResendSender deleteAiServiceConfig deleteChannel
deleteDashboardWidgetPreset deleteExchangeConnection deleteHomeAssistantInstance deleteMcpServer deleteOrganization
deleteRegisterEntry deleteResendSender deleteSlackConnection deleteTelegramConnection deleteUser deleteUserApiKey
grantCredits joinChannel leaveChannel mergeUsers mintActionTickets recordGrantUse removeChannelMember removeOrgMember
requestGrantSelectionSignature requestGrantSignature revokeAppKey revokeConnectionGrant revokeGrant
revokePrincipalGrant revokeUserApiKey setAiModelPrice setDashboardWidgets setOwnerLimits setQuotaLimit
setRateLimitPolicy setUserApiKeyHidden stopImpersonation updateAiServiceConfig updateChannel updateChannelMember
updateDashboardWidgetPreset updateHomeAssistantInstance updateMcpServer updateMyPolicy updateMyProfile updateOrgMember
updateOrganization updateRegisterEntry updateResendSender updateUserRoles withdrawGrant withdrawGrantSigningSelection
renameQuestionLog setAppQuestionDeciders`.split(/\s+/);
const TOOLS = `run_task replace_text update_nodes agent_set_base agent_set_index_refs agent_ticker_subscription_add
agent_ticker_subscription_remove amend_question answer_question ask_question create_app_memory create_comment
create_edge create_grant create_memory create_node create_object create_parent_node create_review create_scope
create_task delete_comment delete_edge delete_node delete_object delete_scope edit_comment end_session lock_memory
move_node re_adopt_automation record_content_validation record_grant_use reopen_comment_thread reply_to_comment
request_signature resolve_comment_thread restore_node retire_spec retract_question_answer
revoke_automation_team_snapshot_grant set_asset_public_link set_automation_team_snapshot_grant start_session
unlock_memory update_edge update_node update_node_data update_object update_review update_scope update_task
web_poll_cancel withdraw_question withdraw_signing_request`.split(/\s+/).map((n) => `amalit_${n}`);
const TIMER_CALLED = `registerHost collectHostOperations reportHostOperation acknowledgeWakes acknowledgeDeliveryBatches
setHostWorkerTerminals setHostWorkerAvailability reportHostSessionModel recordHostSweepRun`.split(/\s+/);
const ROWS = [...MUTATIONS.map((n) => rateKey('Mutation', n)), ...TOOLS.map((n) => rateKey('MCP', n))];
/** Charged WRITES rows added after the issue's list, one at a time: #9907's stop of a sign-in removal. */
const ADDED_LATER = ['stopSignInRemoval'];
/** The charged WRITES rows: the issue's list, since #9868 the nine calls made on a timer, and those added later. */
const WRITES_ROWS = [...ROWS, ...TIMER_CALLED.map((n) => rateKey('Mutation', n)), ...ADDED_LATER.map((n) => rateKey('Mutation', n))];
const COUNTED = 'WRITES:count';

let server: Server | undefined;
let client: Client | undefined;
let base = '';
let token = '';
let userId = '';

beforeEach(async () => {
  await cleanDb(db);
  const u = await db.user.create({ data: { githubId: 961401, githubUsername: 'rate-class-9614', roles: ['ADMIN'] } });
  userId = u.id;
  server = httpServer(await createServer());
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  token = await signJwt({ sub: u.id, githubId: u.githubId!, githubUsername: u.githubUsername!, roles: ['ADMIN'] });
  await withinOneRateWindow(db, 'WRITES');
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
    client = new Client({ name: 'rate9614', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  }
  return client.callTool({ name, arguments: args });
}
/** What the limiter counted for the person in one bucket class: the largest `used` of its rows (one row per keyring alias). */
async function used(bucketClass = COUNTED): Promise<number> {
  const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: bucketClass, dimension: 'principal' } });
  return rows.reduce((m, r) => Math.max(m, Number(r.used)), 0);
}
const nodes = (n: number) => Array.from({ length: n }, (_, i) => `ama:node:none:none:n${i}`);
const updateNode = 'mutation { updateNode(input:{ ref:"missing", name:"x" }) { __typename } }';
const message = 'mutation { createTeamChatMessage(appRef:"missing", body:"x") { __typename } }';

describe('#9614 the table (acceptance 1)', () => {
  it('every field and tool of the issue is charged as WRITES, count-only, and no other row of the class is', () => {
    expect(ROWS).toHaveLength(419);
    for (const k of ROWS) expect(RATE_CLASS_TABLE.get(k), k).toEqual({ status: 'charged', fieldClass: 'WRITES', countOnly: true });
    const charged = [...RATE_CLASS_TABLE].filter(([, r]) => r.status === 'charged' && r.fieldClass === 'WRITES').map(([k]) => k);
    expect(charged.sort()).toEqual([...WRITES_ROWS].sort());
  });

  it('the calls made on a timer are charged, count-only, as the rest of the class (#9868)', () => {
    for (const n of TIMER_CALLED) expect(RATE_CLASS_TABLE.get(rateKey('Mutation', n)), n).toEqual({ status: 'charged', fieldClass: 'WRITES', countOnly: true });
  });

  it('the three team writes of #9605 keep their own check, so none is charged twice (acceptance 2)', () => {
    for (const n of ['createAgentTask', 'createAgentTasks', 'recordAppAction']) expect(RATE_CLASS_TABLE.get(rateKey('Mutation', n)), n).toEqual({ status: 'own-check', fieldClass: 'WRITES' });
  });

  it('the calls that keep a limit of their own are not charged here (acceptance 4)', () => {
    for (const n of ['recordPiiAccess', 'runChatTurn', 'judgeChatReply']) expect(RATE_CLASS_TABLE.get(rateKey('Mutation', n))?.status, n).toBe('own-check');
  });

  it('every GraphQL field of the list is in the composed resolver map and is wrapped by the charge', () => {
    const raw = resolvers as unknown as Record<'Mutation', Record<string, unknown>>;
    const wrapped = withRootFieldClassCharge(raw);
    for (const n of MUTATIONS) {
      expect(raw.Mutation[n], n).toBeDefined();
      expect(wrapped.Mutation[n], n).not.toBe(raw.Mutation[n]);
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

describe('#9614 over the real entrances', () => {
  it.each([['updateNode', updateNode], ['createTeamChatMessage', message]])('GraphQL %s adds one', async (_name, query) => {
    await post(query);
    expect(await used()).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('each alias of one request is charged', async () => {
    await post('mutation { a: takeSessionCheckpoint(sessionId:"a") b: takeSessionCheckpoint(sessionId:"b") c: takeSessionCheckpoint(sessionId:"c") }');
    expect(await used()).toBe(3);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a tool that calls a field is charged once', async () => {
    await tool('amalit_delete_node', { urn: 'hrn:node:none:none:a' });
    expect(await used()).toBe(1);
    expect(await used('WRITES')).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9614 a call that names many items counts once per item (QAQO = A)', () => {
  const update = (n: number) => post(`mutation { updateNodes(input:{ nodes:${JSON.stringify(nodes(n))}, patch:{ seq:1 }, reason:"x" }) { __typename } }`);
  const toolUpdate = (n: number) => tool('amalit_update_nodes', { urns: nodes(n), seq: 1, reason: 'x', authoredWith: { task: 'none', reason: 'test' } });
  const apply = (n: number) => post(`mutation { applyMemoryConfigTemplateToMemories(templateRef:"missing", memoryRefs:${JSON.stringify(nodes(n))}) { __typename } }`);

  it.each([['updateNodes', update], ['amalit_update_nodes', toolUpdate], ['applyMemoryConfigTemplateToMemories', apply]] as const)(
    '%s counts each item as sent, also ones that do not exist', async (_name, call) => {
      await call(3);
      expect(await used()).toBe(3);
    }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it.each([['updateNodes', update], ['amalit_update_nodes', toolUpdate], ['applyMemoryConfigTemplateToMemories', apply]] as const)(
    '%s at the cap of 50 counts 50, and one refused for naming 51 counts once', async (_name, call) => {
      await call(50);
      expect(await used()).toBe(50);
      await call(51);
      expect(await used()).toBe(51);
    }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9614 count-only (acceptances 5 and 6)', () => {
  it('with the class ENFORCING, calls past the limit are answered and the older counter is untouched', async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'WRITES' }, data: { principalLimit: 2, keyLimit: 2, ipLimit: 2, enforcementMode: 'ENFORCING' } });
    for (let i = 0; i < 4; i += 1) expect((await post(updateNode)).errors?.[0]?.extensions?.code).not.toBe('RATE_LIMITED');
    expect(await used()).toBe(4);
    expect(await used('WRITES')).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a call with no person, App or address is not counted and reaches its own sign-in check', async () => {
    for (const name of TOOLS) await expect(chargeToolClass({} as never, db, name), name).resolves.toBeUndefined();
    expect(await db.rateLimitBucket.count({ where: { fieldClass: { startsWith: 'WRITES' } } })).toBe(0);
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

  it('the call is served when the limit store cannot be read', async () => {
    const seen = breakPolicyReads();
    const out = await post(updateNode);
    expect(out.errors?.[0]?.extensions?.code).not.toBe('GRAPHQL_VALIDATION_FAILED');
    expect(seen.failed, 'the charge reached the broken read').toBe(1);
    expect(await used()).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  /** How a running server counts these rows (#9622): in memory while the class is log-only, written to the rows later. */
  it('with memory counting on, a write is counted in memory and written to the count-only counter', async () => {
    const memory = await startRateMemoryCounting(db);
    try {
      await post(updateNode);
      await tool('amalit_delete_node', { urn: 'hrn:node:none:none:a' });
      expect(await db.rateLimitBucket.count({ where: { fieldClass: { startsWith: 'WRITES' } } }), 'no row before the write of memory').toBe(0);
      await memory.flushNow();
      expect(await used()).toBe(2);
      expect(await used('WRITES')).toBe(0);
    } finally {
      await memory.stop();
    }
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});
