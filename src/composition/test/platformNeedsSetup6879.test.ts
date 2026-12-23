/**
 * hadron-server#6879: the test setup fills `platform`'s slot `runTools` as the composition does
 * (`src/composition/test/registerHooks.ts`).
 *
 * This file loads nothing of the composition's hooks, so what it reads is what the setup provided: a test that starts a
 * run without loading the server still learns which tools exist. The setup's filler loads the tool list when it is
 * first asked, not when the setup file is imported, which is why the slot answers with a promise.
 */
import { describe, expect, it, vi } from 'vitest';
import { platformNeeds } from '../../modules/platform/needs.js';

describe("the test setup fills platform's slot runTools", () => {
  it("under the composition's name", () => {
    expect(platformNeeds.providers().runTools).toEqual(['composition']);
    expect(platformNeeds.unfilled()).toEqual([]);
  });

  it("and platform's slot usageActivity under analytics' name, with analytics' bucket-size guard (hadron-server#6873)", () => {
    expect(platformNeeds.providers().usageActivity).toEqual(['analytics']);
    const { isBucketSize } = platformNeeds.use('usageActivity')();
    expect(['DAY', 'WEEK', 'MONTH'].map((v) => isBucketSize(v))).toEqual([true, true, true]);
    expect(['day', 'DROP TABLE nodes', '__proto__', 7, null].map((v) => isBucketSize(v))).toEqual([false, false, false, false, false]);
  });

  it("and its usageActivity filler runs analytics' query with the caller's own context and arguments, the same objects", async () => {
    const { usageQueries } = await import('../../modules/analytics/api/graphql/schema/resolvers.query.usage.js');
    const answer = [{ bucketStart: 'x' }];
    const spy = vi.spyOn(usageQueries, 'usageActivity').mockResolvedValue(answer as never);
    try {
      const args = { from: '2026-12-01T00:00:00.000Z', memoryRefs: ['hrn:mem:acme:notes'] };
      const ctx = { userId: 'the-caller' } as never;
      await expect(platformNeeds.use('usageActivity')().query(args, ctx)).resolves.toBe(answer);
      expect(spy).toHaveBeenCalledTimes(1);
      const [parent, passedArgs, passedCtx] = spy.mock.calls[0]!;
      expect(parent).toBeNull();
      expect(passedArgs).toBe(args);
      expect(passedCtx === ctx, "the context handed on is the caller's own object").toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("and platform's six slots of team under team's name, with team's own functions (hadron-server#6883)", async () => {
    const state = await import('../../modules/team/lib/stopSignals/state.js');
    const lifecycle = await import('../../modules/team/lib/stopSignals/lifecycle.js');
    const resets = await import('../../modules/team/lib/contextReset/contextReset.js');
    const launch = await import('../../modules/team/lib/hostOperations/launch.js');
    const templates = await import('../../modules/team/lib/tickers/agentTickerTemplates.js');
    const tickerLock = await import('../../modules/team/lib/tickers/appTickerLock.js');
    const reasonViews = await import('../../modules/team/lib/tickers/reasonViews.js');
    const roleAffinity = await import('../../modules/team/lib/roleRepoAffinity.js');
    const terminal = await import('../../modules/team/lib/workerTerminal.js');
    for (const slot of ['stopSignals', 'workerResets', 'launchGrants', 'generatedTickers', 'roleRepoAffinity', 'workerTerminal'] as const) {
      expect(platformNeeds.providers()[slot], slot).toEqual(['team']);
    }
    const same = (record: object, own: Record<string, unknown>) => {
      expect(Object.keys(record).sort()).toEqual(Object.keys(own).sort());
      for (const [member, fn] of Object.entries(own)) expect((record as Record<string, unknown>)[member], member).toBe(fn);
    };
    same(await platformNeeds.use('stopSignals')(), {
      lockStopFence: state.lockStopFence, appStopSignalLive: state.appStopSignalLive, reconcileStopCoverage: lifecycle.reconcileStopCoverage,
    });
    same(await platformNeeds.use('workerResets')(), { isWorkerResetting: resets.isWorkerResetting });
    same(await platformNeeds.use('launchGrants')(), {
      loadLiveGrant: launch.loadLiveGrant, sameHold: launch.sameHold, consumeGrant: launch.consumeGrant, failOperation: launch.failOperation,
    });
    same(await platformNeeds.use('generatedTickers')(), {
      lockAppTickers: tickerLock.lockAppTickers, lockAgentTemplates: templates.lockAgentTemplates,
      planGeneratedTickers: templates.planGeneratedTickers, instantiateAgentTickerTemplates: templates.instantiateAgentTickerTemplates,
      endGeneratedTickersForWorker: templates.endGeneratedTickersForWorker,
      enumReasons: reasonViews.enumReasons, alarmReasonsOf: reasonViews.alarmReasonsOf,
      GeneratedTickerLimitError: templates.GeneratedTickerLimitError, GeneratedAgentNotInstalledError: templates.GeneratedAgentNotInstalledError,
      GeneratedTickerNameTakenError: templates.GeneratedTickerNameTakenError, GeneratedNameTooLongError: templates.GeneratedNameTooLongError,
    });
    same(await platformNeeds.use('roleRepoAffinity')(), { loadAppRepoAffinity: roleAffinity.loadAppRepoAffinity });
    const { workerTerminalView } = await platformNeeds.use('workerTerminal')();
    const stored = { host: { id: 'h1', label: 'host one' }, status: 'idle', prompt: 'empty', reason: null, lastTurnAt: null, checkedAt: '2026-12-17T09:01:00.000Z', reportedAt: '2026-12-17T09:01:05.000Z' };
    expect(workerTerminalView(stored)).toEqual(terminal.workerTerminalView(stored as never));
    expect(workerTerminalView(null)).toBeNull();
  });

  it("and platform's five more slots of team, the same way (hadron-server#6884)", async () => {
    const teamHosts = await import('../../modules/team/lib/hostOperations/teamHosts.js');
    const hostOperation = await import('../../modules/team/api/graphql/schema/resolvers.hostOperation.js');
    const postStamp = await import('../../modules/team/lib/tickers/postStamp.js');
    const actionIndex = await import('../../modules/team/api/graphql/schema/resolvers.actionRegisterIndex.js');
    const actionAnswer = await import('../../modules/team/lib/actionRegister/answer.js');
    const checkPending = await import('../../modules/team/lib/tickers/checkPending.js');
    for (const slot of ['teamHosts', 'hostKeyUseReads', 'postStamps', 'actionAnswers', 'pendingChecks'] as const) {
      expect(platformNeeds.providers()[slot], slot).toEqual(['team']);
    }
    const same = (record: object, own: Record<string, unknown>) => {
      expect(Object.keys(record).sort()).toEqual(Object.keys(own).sort());
      for (const [member, fn] of Object.entries(own)) expect((record as Record<string, unknown>)[member] === fn, `${member} is team's function`).toBe(true);
    };
    same(await platformNeeds.use('teamHosts')(), { isLiveTeamHost: teamHosts.isLiveTeamHost });
    same(await platformNeeds.use('hostKeyUseReads')(), {
      appKeyHostUses: hostOperation.appKeyHostUses, appKeyHostUsesPage: hostOperation.appKeyHostUsesPage,
    });
    same(await platformNeeds.use('postStamps')(), { lockStampAuthority: postStamp.lockStampAuthority, wakeStampsFor: postStamp.wakeStampsFor });
    same(await platformNeeds.use('actionAnswers')(), {
      askingAgentId: actionIndex.askingAgentId, resolveActionAnswer: actionAnswer.resolveActionAnswer,
    });
    same(await platformNeeds.use('pendingChecks')(), { loadPendingReasons: checkPending.loadPendingReasons });
  });

  it("and platform's slot hostKeys under team's name, with team's own three functions (hadron-server#6884)", async () => {
    const hostKey = await import('../../modules/team/lib/hostOperations/hostKey.js');
    expect(platformNeeds.providers().hostKeys).toEqual(['team']);
    const record = await platformNeeds.use('hostKeys')();
    expect(Object.keys(record).sort()).toEqual(['keyEverHeldHostOperate', 'recordHostKeyUseApart', 'recordedKeyCall']);
    expect(record.keyEverHeldHostOperate === hostKey.keyEverHeldHostOperate, "keyEverHeldHostOperate is team's function").toBe(true);
    expect(record.recordHostKeyUseApart === hostKey.recordHostKeyUseApart, "recordHostKeyUseApart is team's function").toBe(true);
    expect(record.recordedKeyCall === hostKey.recordedKeyCall, "recordedKeyCall is team's function").toBe(true);
  });

  it("with the server's tool list: the always-on tools, a known name's definition, and the unknown names", async () => {
    const { resolveRunTools, ALWAYS_ON_TOOLS } = await import('../lib/runner/tools/index.js');
    const names = ['amalit_read_node', 'no_such_tool'];
    const asked = await platformNeeds.use('runTools')(names);
    const direct = resolveRunTools(names);
    expect(asked.unknown).toEqual(['no_such_tool']);
    expect(asked.tools.map((t) => t.name)).toEqual([...ALWAYS_ON_TOOLS.map((t) => t.name), 'amalit_read_node']);
    asked.tools.forEach((t, i) => expect(t).toBe(direct.tools[i]));
  });
});
