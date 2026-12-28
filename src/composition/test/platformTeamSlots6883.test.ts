/**
 * hadron-server#6883, part B (#6153, slice 19): a session start and a worker write reach `team`'s stop signals,
 * context resets, launch grants, tickers, role repositories and terminal view through six slots of `platform`
 * (`platform/needs.ts`, "The six slots of `team`"), and `platform`'s two resolver files no longer import `team`.
 *
 * What must not change is what these tests hold:
 *
 * - **the functions that run are `team`'s own.** The composition hands each slot a record whose members are the very
 *   functions `team` exports, so a call takes the locks `team`'s function takes and makes `team`'s decision;
 * - **the arguments arrive untouched.** Each call of `platform/lib/workerWriteNeeds.ts` hands its arguments on as
 *   the same objects, the transaction client among them, and returns the member's answer;
 * - **the launch grant decision** (cor:agt:070:04: a launch grant is used once, by the holder it was issued to) is
 *   asked in the same three places with the same arguments, and nowhere else;
 * - **a missed wiring refuses.** An empty slot stops the server from starting, and a call through it rejects: it
 *   never reads as "no stop signal", "not resetting" or "grant not needed".
 *
 * That the order of the locks is unchanged is held where it was: the resolvers' own lock-order tests run against
 * the real database through these slots (the test setup fills them with the same functions; see
 * `platformNeedsSetup6879.test.ts`).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { providePlatformNeeds } from '../hooks.js';
import { platformNeeds } from '../../modules/platform/needs.js';
import * as calls from '../../modules/platform/lib/workerWriteNeeds.js';
import * as stopState from '../../modules/team/lib/stopSignals/state.js';
import * as stopLifecycle from '../../modules/team/lib/stopSignals/lifecycle.js';
import * as resets from '../../modules/team/lib/contextReset/contextReset.js';
import * as launch from '../../modules/team/lib/hostOperations/launch.js';
import * as templates from '../../modules/team/lib/tickers/agentTickerTemplates.js';
import * as tickerLock from '../../modules/team/lib/tickers/appTickerLock.js';
import * as reasonViews from '../../modules/team/lib/tickers/reasonViews.js';
import * as roleAffinity from '../../modules/team/lib/roleRepoAffinity.js';
import { workerTerminalView } from '../../modules/team/lib/workerTerminal.js';
import { assertRequiredNeedsFilled, NeedsUnfilledError, unfilledRequiredNeeds } from '../../shared/lib/needs.js';

type TeamSlot = 'stopSignals' | 'workerResets' | 'launchGrants' | 'generatedTickers' | 'roleRepoAffinity' | 'workerTerminal';
const SLOTS: TeamSlot[] = ['stopSignals', 'workerResets', 'launchGrants', 'generatedTickers', 'roleRepoAffinity', 'workerTerminal'];

/** `team`'s own functions, by slot and member. `workerTerminalView` is the one member the filler wraps. */
const TEAMS_OWN: Record<Exclude<TeamSlot, 'workerTerminal'>, Record<string, unknown>> = {
  stopSignals: {
    lockStopFence: stopState.lockStopFence,
    appStopSignalLive: stopState.appStopSignalLive,
    reconcileStopCoverage: stopLifecycle.reconcileStopCoverage,
  },
  workerResets: { isWorkerResetting: resets.isWorkerResetting },
  launchGrants: {
    loadLiveGrant: launch.loadLiveGrant,
    sameHold: launch.sameHold,
    consumeGrant: launch.consumeGrant,
    failOperation: launch.failOperation,
  },
  generatedTickers: {
    lockAppTickers: tickerLock.lockAppTickers,
    lockAgentTemplates: templates.lockAgentTemplates,
    planGeneratedTickers: templates.planGeneratedTickers,
    instantiateAgentTickerTemplates: templates.instantiateAgentTickerTemplates,
    endGeneratedTickersForWorker: templates.endGeneratedTickersForWorker,
    enumReasons: reasonViews.enumReasons,
    alarmReasonsOf: reasonViews.alarmReasonsOf,
    GeneratedTickerLimitError: templates.GeneratedTickerLimitError,
    GeneratedAgentNotInstalledError: templates.GeneratedAgentNotInstalledError,
    GeneratedTickerNameTakenError: templates.GeneratedTickerNameTakenError,
    GeneratedNameTooLongError: templates.GeneratedNameTooLongError,
  },
  roleRepoAffinity: { loadAppRepoAffinity: roleAffinity.loadAppRepoAffinity },
};

const asked = (slot: TeamSlot): Promise<Record<string, unknown>> =>
  (platformNeeds.use(slot) as unknown as () => Promise<Record<string, unknown>>)();

describe("platform's six slots of team (hadron-server#6883)", () => {
  it("the composition fills each under team's name with team's own functions, nothing added and nothing left out", async () => {
    const restore = platformNeeds.clearForTests();
    try {
      for (const slot of SLOTS) expect(platformNeeds.unfilled()).toContain(`platform.${slot}`);
      providePlatformNeeds();
      expect(platformNeeds.unfilled()).toEqual([]);
      for (const slot of SLOTS) expect(platformNeeds.providers()[slot]).toEqual(['team']);
      for (const [slot, own] of Object.entries(TEAMS_OWN)) {
        const record = await asked(slot as TeamSlot);
        expect(Object.keys(record).sort(), slot).toEqual(Object.keys(own).sort());
        for (const [member, fn] of Object.entries(own)) expect(record[member], `${slot}.${member}`).toBe(fn);
        // Every caller is handed the same record, so none may change it (hadron-server#7130, blind review F10).
        expect(Object.isFrozen(record), `${slot} is frozen`).toBe(true);
      }
      expect(Object.isFrozen(await platformNeeds.use('workerTerminal')())).toBe(true);
      expect(Object.isFrozen(platformNeeds.use('usageActivity')())).toBe(true);
    } finally {
      restore();
    }
  });

  it("the terminal view is team's: the filler names the stored JSON's type and does nothing else", async () => {
    const restore = platformNeeds.clearForTests();
    try {
      providePlatformNeeds();
      const record = await platformNeeds.use('workerTerminal')();
      expect(Object.keys(record)).toEqual(['workerTerminalView']);
      const stored = {
        host: { id: 'h1', label: 'host one' }, status: 'idle', prompt: 'empty', reason: null,
        lastTurnAt: '2026-12-17T09:00:00.000Z', checkedAt: '2026-12-17T09:01:00.000Z', reportedAt: '2026-12-17T09:01:05.000Z',
      };
      expect(record.workerTerminalView(stored)).toEqual(workerTerminalView(stored as never));
      expect(record.workerTerminalView(stored)).not.toBeNull();
      expect(record.workerTerminalView(null)).toBeNull();
      expect(record.workerTerminalView(undefined)).toBeNull();
    } finally {
      restore();
    }
  });

  it('an empty slot refuses and stops the server from starting', () => {
    const restore = platformNeeds.clearForTests();
    try {
      for (const slot of SLOTS) {
        expect(() => platformNeeds.use(slot), slot).toThrow(NeedsUnfilledError);
        expect(unfilledRequiredNeeds()).toContain(`platform.${slot}`);
      }
      expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
    } finally {
      restore();
    }
  });
});

describe("platform's calls through the slots (platform/lib/workerWriteNeeds.ts)", () => {
  // One row for each call: its slot, and distinct stand-in arguments. The stand-ins are compared by identity.
  const tx = { tx: true };
  const db = { db: true };
  const ctx = { ctx: true };
  const now = new Date('2026-12-17T10:00:00.000Z');
  const plan = { appId: 'app', agentId: 'agent', workerName: 'w' };
  const cast = { appId: 'app', agentId: 'agent', worker: { id: 'w1', name: 'w' }, createdBy: 'u1' };
  const ended = { workerId: 'w1', deletedBy: 'u1', at: now };
  const opts = { memoize: true };
  const stored = { status: 'idle' };
  const TABLE: Record<keyof typeof calls, [TeamSlot, unknown[]]> = {
    lockStopFence: ['stopSignals', [tx, 'app', 'exclusive']],
    appStopSignalLive: ['stopSignals', [db, 'app']],
    reconcileStopCoverage: ['stopSignals', [tx, 'app', now]],
    isWorkerResetting: ['workerResets', [tx, 'w1', 'app', now]],
    loadLiveGrant: ['launchGrants', [db, 'hdr_launch_x', now]],
    consumeGrant: ['launchGrants', [tx, 'grant', 'session', now]],
    failOperation: ['launchGrants', [tx, 'operation', now, 'the reason']],
    lockAppTickers: ['generatedTickers', [tx, 'app']],
    lockAgentTemplates: ['generatedTickers', [tx, 'agent', 'shared']],
    planGeneratedTickers: ['generatedTickers', [tx, plan]],
    instantiateAgentTickerTemplates: ['generatedTickers', [tx, cast]],
    endGeneratedTickersForWorker: ['generatedTickers', [tx, ended]],
    loadAppRepoAffinity: ['roleRepoAffinity', [ctx, 'app', opts]],
    workerTerminalView: ['workerTerminal', [stored]],
  };

  it('every call hands its arguments on as the same objects, once, and returns what the slot answered', async () => {
    const restore = platformNeeds.clearForTests();
    try {
      const seen: Array<{ slot: TeamSlot; member: string; args: unknown[] }> = [];
      const answers = new Map<string, { answerOf: string }>();
      for (const slot of SLOTS) {
        const record = new Proxy({}, {
          get: (_t, member: string) => (member === 'then' ? undefined : (...args: unknown[]) => {
            seen.push({ slot, member, args });
            const answer = { answerOf: member };
            answers.set(member, answer);
            return answer;
          }),
        });
        platformNeeds.provide(slot, 'team', (async () => record) as never);
      }
      expect(Object.keys(calls).sort()).toEqual(Object.keys(TABLE).sort());
      for (const [name, [slot, args]] of Object.entries(TABLE)) {
        seen.length = 0;
        const out = await (calls as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!(...args);
        expect(seen, name).toHaveLength(1);
        expect(seen[0]!.slot, name).toBe(slot);
        expect(seen[0]!.member, name).toBe(name);
        expect(seen[0]!.args, name).toHaveLength(args.length);
        seen[0]!.args.forEach((a, i) => expect(a, `${name}, argument ${i + 1}`).toBe(args[i]));
        expect(out, name).toBe(answers.get(name));
      }
    } finally {
      restore();
    }
  });

  it('a call through an empty slot rejects: it never reads as "no signal", "not resetting" or "grant not needed"', async () => {
    const restore = platformNeeds.clearForTests();
    try {
      for (const [name, [, args]] of Object.entries(TABLE)) {
        await expect(
          (calls as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!(...args), name,
        ).rejects.toBeInstanceOf(NeedsUnfilledError);
      }
    } finally {
      restore();
    }
  });
});

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry !== 'generated' && entry !== 'node_modules') out.push(...sourceFiles(path));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) out.push(path);
  }
  return out;
}

describe('where the slots are asked (cor:agt:070:04 for the launch grant)', () => {
  it('no decision or refusal answers with a promise that a caller could forget to await (hadron-server#7130, blind review F1)', () => {
    const session = readFileSync(join(import.meta.dirname, '..', '..', 'modules', 'platform', 'api', 'graphql', 'schema', 'resolvers.mutation.session.ts'), 'utf8');
    const worker = readFileSync(join(import.meta.dirname, '..', '..', 'modules', 'platform', 'api', 'graphql', 'schema', 'resolvers.worker.ts'), 'utf8');
    // `!promise` is always false: an awaited `sameHold` whose `await` went missing would admit every changed hold.
    expect(session).not.toMatch(/await sameHold\(/);
    expect(calls).not.toHaveProperty('sameHold');
    // A thrown promise is no refusal: the function answers at once, from a record its caller read before its `try`.
    expect(worker).toContain('function generatedTickerRefusal(e: unknown, refusals: TickerRefusals): GraphQLError | null {');
    expect(worker).not.toMatch(/async function generatedTickerRefusal|await generatedTickerRefusal\(/);
    expect(worker.split('throw generatedTickerRefusal(e, ').length - 1).toBe(3);
  });

  const src = join(import.meta.dirname, '..', '..');
  const SESSION = 'modules/platform/api/graphql/schema/resolvers.mutation.session.ts';
  const WORKER = 'modules/platform/api/graphql/schema/resolvers.worker.ts';
  const CALLS = 'modules/platform/lib/workerWriteNeeds.ts';
  /** hadron-server#6890: `proj`'s task doors ask `isWorkerResetting` through `workerResets` too. */
  const TASK_DOORS = 'modules/proj/api/graphql/schema/resolvers.agentTask.ts';
  const text = (name: string) => readFileSync(join(src, ...name.split('/')), 'utf8');

  it("the six slots are read in platform's calls file and, for the members with no call, in the worker resolver; nowhere else", () => {
    const readers: Record<string, string[]> = {};
    const importers: string[] = [];
    for (const file of sourceFiles(src)) {
      const body = readFileSync(file, 'utf8');
      const name = relative(src, file).split(sep).join('/');
      const read = SLOTS.filter((slot) => new RegExp(`use\\(['"]${slot}['"]\\)`).test(body));
      if (read.length > 0) readers[name] = read;
      if (/from ['"][^'"]*\/workerWriteNeeds\.js['"]|import\(['"][^'"]*\/workerWriteNeeds\.js['"]\)/.test(body)) importers.push(name);
    }
    expect(readers).toEqual({
      [CALLS]: SLOTS,
      // `sameHold`, read from the record where it is used, so that it answers at once.
      [SESSION]: ['launchGrants'],
      // The four refusal classes and the two views of a reasons list, read where they are used.
      [WORKER]: ['generatedTickers'],
    });
    // hadron-server#6891 (slice 27): `proj`'s roster shows a worker's terminal through the calls (`workerTerminalView`).
    // hadron-server#7497: the task write transaction moved to platform and asks the stop fence through the calls.
    // hadron-server#8876 (#6382 W3): the install reconcile retires Workers at an uninstall with retireWorker's side effects, so it
    // and the uninstall (which takes the stop fence and the App ticker lock first) ask through the calls too.
    expect(importers.sort()).toEqual([SESSION, WORKER, TASK_DOORS, 'modules/platform/api/graphql/schema/taskWriteTx.ts', 'modules/proj/api/graphql/schema/resolvers.agentTaskMatching.ts',
      'modules/platform/api/graphql/schema/resolvers.helpers.agentInstall.ts', 'modules/platform/lib/installWorkers.ts'].sort());
  });

  it('the launch grant is asked in the same three places of a session start, with the same arguments, and failed in one', () => {
    const session = text(SESSION);
    const count = (source: string, call: string) => source.split(call).length - 1;
    // Each exact call, once; and no other call of the same function in the file.
    for (const [fn, call] of [
      ['loadLiveGrant', 'await loadLiveGrant(ctx.db, given.launchGrant, now)'],
      ['sameHold', '!sameHold(launch.hold, { userId: locked.held_by_user_id, at: locked.held_at })'],
      ['consumeGrant', '!(await consumeGrant(tx, launch.grant.id, created.id, new Date()))'],
      ['failOperation', 'failOperation(tx, grant.operationId, new Date(), reason)'],
    ] as const) {
      expect(count(session, call), call).toBe(1);
      // amalit-server#8996: `redeemLaunchGrant` reads the grant once more, itself, before it has a holder to act as.
      expect((session.match(new RegExp(`\\b${fn}\\(`, 'g')) ?? []).length, fn).toBe(fn === 'loadLiveGrant' ? 2 : 1);
    }
    expect(count(session, 'await loadLiveGrant(ctx.db, given.launchGrant, new Date())')).toBe(1);
    // `sameHold` is `team`'s function out of the slot's record, read just before, and it answers at once.
    expect(count(session, "const { sameHold } = await platformNeeds.use('launchGrants')();")).toBe(1);
    // No other file of `platform` asks about a launch grant.
    const worker = text(WORKER);
    for (const fn of ['loadLiveGrant', 'sameHold', 'consumeGrant', 'failOperation']) {
      expect((worker.match(new RegExp(`\\b${fn}\\b`, 'g')) ?? []).length, fn).toBe(0);
    }
  });
});
