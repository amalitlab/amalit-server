/**
 * hadron-server#6884, part A (#6153, slice 20): `platform`'s App key scopes, team-chat post, task-match instruction
 * and worker check status reach `team` through five more slots of `platform` (`platform/needs.ts`, "Five more slots
 * of `team`"), and the host id's format moved down to `platform`.
 *
 * Four of the functions behind these slots judge or lock for the CALLER: the host-use reads gate the read themselves
 * (cor:agt:070:07), `askingAgentId` is a gate, `resolveActionAnswer` reads as the caller (cor:agt:110:03), and
 * `lockStampAuthority` locks the caller's rows in the post's transaction. So what these tests hold is that the
 * functions are `team`'s own, that the caller's context and transaction reach them as the same objects, and that an
 * empty slot refuses. The order of the post's locks is held where it was, by the post's own tests against the real
 * database, which now run through the slot.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { providePlatformNeeds } from '../hooks.js';
import { platformNeeds } from '../../modules/platform/needs.js';
import * as calls from '../../modules/platform/lib/needsCalls.js';
import { HOST_ID_PATTERN } from '../../modules/platform/lib/hostId.js';
import * as teamHostTypes from '../../modules/team/lib/hostOperations/types.js';
import * as teamHostsLib from '../../modules/team/lib/agentTasks/hosts.js';
import * as teamHosts from '../../modules/team/lib/hostOperations/teamHosts.js';
import * as hostOperation from '../../modules/team/api/graphql/schema/resolvers.hostOperation.js';
import * as postStamp from '../../modules/team/lib/tickers/postStamp.js';
import * as actionIndex from '../../modules/team/api/graphql/schema/resolvers.actionRegisterIndex.js';
import * as actionAnswer from '../../modules/team/lib/actionRegister/answer.js';
import * as checkPending from '../../modules/team/lib/tickers/checkPending.js';
import { assertRequiredNeedsFilled, NeedsUnfilledError, unfilledRequiredNeeds } from '../../shared/lib/needs.js';

type ReadSlot = 'teamHosts' | 'hostKeyUseReads' | 'postStamps' | 'actionAnswers' | 'pendingChecks';
const SLOTS: ReadSlot[] = ['teamHosts', 'hostKeyUseReads', 'postStamps', 'actionAnswers', 'pendingChecks'];

/** `team`'s own functions, by slot and member. */
const TEAMS_OWN: Record<ReadSlot, Record<string, unknown>> = {
  teamHosts: { isLiveTeamHost: teamHosts.isLiveTeamHost },
  hostKeyUseReads: { appKeyHostUses: hostOperation.appKeyHostUses, appKeyHostUsesPage: hostOperation.appKeyHostUsesPage },
  postStamps: { lockStampAuthority: postStamp.lockStampAuthority, wakeStampsFor: postStamp.wakeStampsFor },
  actionAnswers: { askingAgentId: actionIndex.askingAgentId, resolveActionAnswer: actionAnswer.resolveActionAnswer },
  pendingChecks: { loadPendingReasons: checkPending.loadPendingReasons },
};

const asked = (slot: ReadSlot): Promise<Record<string, unknown>> =>
  (platformNeeds.use(slot) as unknown as () => Promise<Record<string, unknown>>)();

describe("platform's five more slots of team (hadron-server#6884)", () => {
  it("the composition fills each under team's name with team's own functions, nothing added and nothing left out", async () => {
    const restore = platformNeeds.clearForTests();
    try {
      for (const slot of SLOTS) expect(platformNeeds.unfilled()).toContain(`platform.${slot}`);
      providePlatformNeeds();
      expect(platformNeeds.unfilled()).toEqual([]);
      for (const slot of SLOTS) {
        expect(platformNeeds.providers()[slot], slot).toEqual(['team']);
        const record = await asked(slot);
        const own = TEAMS_OWN[slot];
        expect(Object.keys(record).sort(), slot).toEqual(Object.keys(own).sort());
        for (const [member, fn] of Object.entries(own)) expect(record[member] === fn, `${slot}.${member} is team's function`).toBe(true);
        expect(Object.isFrozen(record), `${slot} is frozen`).toBe(true);
      }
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

describe("platform's calls through the five slots (platform/lib/needsCalls.ts)", () => {
  // One row for each call: its slot, and distinct stand-in arguments, compared by identity. `ctx` and `tx` stand for
  // the caller's request context and transaction.
  const ctx = { ctx: 'the caller' };
  const tx = { tx: 'the caller' };
  const db = { db: true };
  const now = new Date('2026-12-17T10:00:00.000Z');
  const key = { id: 'key', appId: 'app' };
  const first = { first: 5 };
  const page = { limit: 5, offset: 10 };
  const app = { id: 'app', organizationId: 'org', ownerUserId: null };
  const before = async () => {};
  const mentions = ['iris'];
  const held = { authority: null };
  const workerIds = ['w1', 'w2'];
  const TABLE: Record<keyof typeof calls, [ReadSlot, unknown[]]> = {
    isLiveTeamHost: ['teamHosts', [tx, 'app', 'host-1']],
    appKeyHostUses: ['hostKeyUseReads', [key, first, ctx]],
    appKeyHostUsesPage: ['hostKeyUseReads', [key, page, ctx]],
    lockStampAuthority: ['postStamps', [ctx, tx, app, before]],
    wakeStampsFor: ['postStamps', [ctx, tx, app, 'author', mentions, held]],
    askingAgentId: ['actionAnswers', [ctx, 'app', 'agent-ref']],
    resolveActionAnswer: ['actionAnswers', [ctx, 'app', 'the-code', 'agent']],
    loadPendingReasons: ['pendingChecks', [db, 'app', workerIds, now]],
  };
  const call = (name: string, args: unknown[]) =>
    (calls as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!(...args);

  it("every call hands its arguments on as the same objects, the caller's context and transaction among them, once, and returns what the slot answered", async () => {
    const restore = platformNeeds.clearForTests();
    try {
      const seen: Array<{ slot: ReadSlot; member: string; args: unknown[] }> = [];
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
        const out = await call(name, args);
        expect(seen, name).toHaveLength(1);
        expect(seen[0]!.slot, name).toBe(slot);
        expect(seen[0]!.member, name).toBe(name);
        expect(seen[0]!.args, name).toHaveLength(args.length);
        seen[0]!.args.forEach((a, i) => expect(a === args[i], `${name}, argument ${i + 1} is the same object`).toBe(true));
        expect(out === answers.get(name), `${name} returns the slot's answer`).toBe(true);
      }
    } finally {
      restore();
    }
  });

  it('a call through an empty slot rejects: it never reads as "no such host", "no uses", "may not stamp" or "nothing pending"', async () => {
    const restore = platformNeeds.clearForTests();
    try {
      for (const [name, [, args]] of Object.entries(TABLE)) {
        await expect(call(name, args), name).rejects.toBeInstanceOf(NeedsUnfilledError);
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

describe('where the five slots are asked, and with what', () => {
  const src = join(import.meta.dirname, '..', '..');
  const SCOPE = 'modules/platform/api/graphql/schema/resolvers.appKeyScope.ts';
  const CHAT = 'modules/platform/api/graphql/schema/resolvers.teamChat.ts';
  const INSTRUCTIONS = 'modules/platform/lib/taskMatch/instructions.ts';
  const CHECK = 'modules/platform/lib/workerCheckStatus.ts';
  const CALLS = 'modules/platform/lib/needsCalls.ts';
  /** hadron-server#6890: `proj`'s task doors ask `resolveActionAnswer` through `actionAnswers` too, as the caller. */
  const TASK_DOORS = 'modules/proj/api/graphql/schema/resolvers.agentTask.ts';
  const text = (name: string) => readFileSync(join(src, ...name.split('/')), 'utf8');
  const count = (source: string, call: string) => source.split(call).length - 1;

  it("the slots are read in platform's calls file and nowhere else; five files import the calls", () => {
    const readers: Record<string, string[]> = {};
    const importers: string[] = [];
    for (const file of sourceFiles(src)) {
      const body = readFileSync(file, 'utf8');
      const name = relative(src, file).split(sep).join('/');
      const read = SLOTS.filter((slot) => new RegExp(`use\\(['"]${slot}['"]\\)`).test(body));
      if (read.length > 0) readers[name] = read;
      if (/from ['"][^'"]*\/needsCalls\.js['"]|import\(['"][^'"]*\/needsCalls\.js['"]\)/.test(body)) importers.push(name);
    }
    expect(readers).toEqual({ [CALLS]: SLOTS });
    // hadron-server#6891 (slice 27): `proj`'s PR protocol asks for an action answer through the calls (`resolveActionAnswer`).
    expect(importers.sort()).toEqual([CHAT, SCOPE, INSTRUCTIONS, CHECK, TASK_DOORS, 'modules/proj/api/graphql/schema/resolvers.prProtocol.ts'].sort());
  });

  it("the four functions that judge or lock for the caller are called with the caller's context and transaction, as before", () => {
    // Each exact call, once; and no other call of the same function in its file.
    for (const [file, fn, call] of [
      [SCOPE, 'appKeyHostUses', 'appKeyHostUses(key, a, ctx)'],
      [SCOPE, 'appKeyHostUsesPage', 'appKeyHostUsesPage(key, a, ctx)'],
      [CHAT, 'lockStampAuthority', 'await lockStampAuthority(ctx, tx, app, useTeamTags && app && !opts.system ? holdTeamGraph : undefined)'],
      [CHAT, 'wakeStampsFor', "await wakeStampsFor(ctx, tx, app, typeof envelope.authorWorkerId === 'string' ? envelope.authorWorkerId : null, useTeamTags ? mentions.filter(token => token !== 'team') : mentions, stampAuthority)"],
      [INSTRUCTIONS, 'askingAgentId', 'await askingAgentId(ctx, appId, args.agentRef)'],
    ] as const) {
      const source = text(file);
      expect(count(source, call), call).toBe(1);
      expect((source.match(new RegExp(`\\b${fn}\\(`, 'g')) ?? []).length, `${fn} in ${file}`).toBe(1);
    }
    // `resolveActionAnswer` is asked twice, for the event's code and for the no-match code, both as the caller.
    const instructions = text(INSTRUCTIONS);
    expect(count(instructions, 'await resolveActionAnswer(ctx, appId, eventCode, agentId)')).toBe(1);
    expect(count(instructions, 'await resolveActionAnswer(ctx, appId, NO_MATCH_CODE, agentId)')).toBe(1);
    expect((instructions.match(/\bresolveActionAnswer\(/g) ?? []).length).toBe(2);
  });
});

describe("the host id's format (platform/lib/hostId.ts)", () => {
  it("is one pattern: team's two exports are platform's object", () => {
    expect(teamHostTypes.HOST_ID_PATTERN).toBe(HOST_ID_PATTERN);
    expect(teamHostsLib.HOST_ID_PATTERN).toBe(HOST_ID_PATTERN);
    expect(HOST_ID_PATTERN.source).toBe('^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$');
    expect(HOST_ID_PATTERN.flags).toBe('');
  });

  it('accepts and refuses what it did', () => {
    for (const ok of ['a', 'host-1', 'Mac.local:2', 'A_b.c:d-e', 'x'.repeat(128)]) expect(HOST_ID_PATTERN.test(ok), ok).toBe(true);
    for (const bad of ['', '-host', '.host', 'host one', 'host/1', 'höst', 'x'.repeat(129)]) expect(HOST_ID_PATTERN.test(bad), bad).toBe(false);
  });
});
