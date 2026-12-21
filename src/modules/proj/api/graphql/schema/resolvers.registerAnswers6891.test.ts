/**
 * hadron-server#6891 (slice 27 of #6864): a task warning's register answer is asked of `team` through `proj`'s slot
 * `registerAnswers` (`src/modules/proj/needs.ts`), and `resolvers.taskWarnings.ts` imports none of `team`'s files.
 *
 * Each test fills the slot with a recorder, under `team`'s name as the composition does, and puts the setup's filler
 * back afterwards. What the pins hold:
 *
 * - **one lookup per bounded read**, opened on that read's transaction with its deadline, for the App asked about,
 *   with no team memory known the first time, and the memory that first read answered handed to the request's next read
 *   (hadron-server#7539), a known "none" (null) as well;
 * - **each code is asked once, in order, for the caller's Agent**, and each answer is stored as the warning's register
 *   outcome: mapped with the task, unmapped, unresolved, or withheld;
 * - **a failed answer withholds that code and every code after it**, and is never an error to the call;
 * - **no Agent, no lookup.**
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { projNeeds, type RegisterAnswers } from '../../../needs.js';
import { emitTaskWarnings, REGISTER_TOTAL_BUDGET_MS, resolveRegisters, type TaskWarningCode, type TaskWarningsContext } from './resolvers.taskWarnings.js';

/** Every member of the slot's record: a member added to `RegisterAnswers` fails to compile here until it is listed. */
const MEMBERS: Record<keyof RegisterAnswers, true> = { openRegisterAnswers: true };

type Answer = Awaited<ReturnType<ReturnType<RegisterAnswers['openRegisterAnswers']>['answer']>>;
type Opened = { args: unknown[]; inTransaction: boolean; asked: [string, string][]; teamMemoryAsked: number };

const CODES: TaskWarningCode[] = ['task.create.no-source', 'task.assign.assignee-unavailable', 'task.assign.assignee-busy', 'task.assign.assignee-paused'];
const WITHHELD = { state: 'withheld' };

let restore: () => void = () => {};
let opened: Opened[];
let appId: string;
let userId: string;
const agentId = generateId();
const ctx = (): Context => ({ db, userId, roles: ['READER'] });
const asAgent = <T>(fn: () => Promise<T>) => runAsActor({ workerId: null, agentId, userId }, fn);

/** Fill the slot with a recorder whose lookups answer through `answer`, and whose team memory is `team` (an id, or null for an App with none). */
function fillSlot(answer: (code: string) => Answer | Promise<Answer>, team: string | null = 'team-memory-id'): void {
  expect(Object.keys(MEMBERS)).toEqual(['openRegisterAnswers']);
  const filled: RegisterAnswers = Object.freeze({
    openRegisterAnswers: (...args: Parameters<RegisterAnswers['openRegisterAnswers']>) => {
      const mine: Opened = { args, inTransaction: !('$transaction' in (args[0] as object)), asked: [], teamMemoryAsked: 0 };
      opened.push(mine);
      return {
        answer: async (code: string, agent: string) => { mine.asked.push([code, agent]); return answer(code); },
        teamMemory: async () => { mine.teamMemoryAsked += 1; return team; },
      };
    },
  });
  projNeeds.provide('registerAnswers', 'team', async () => filled);
}

beforeEach(async () => {
  await cleanDb(db);
  opened = [];
  const setupFiller = projNeeds.use('registerAnswers');
  restore = () => projNeeds.provide('registerAnswers', 'team', setupFiller);
  const n = generateId().slice(-8).toLowerCase();
  userId = (await db.user.create({ data: { handle: `ra-${n}`, roles: ['READER'] as never } })).id;
  const org = await db.organization.create({ data: { name: 'Register answers', urn: `ra6891-${n}.test` } });
  appId = (await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } })).id;
});

afterEach(() => restore());

describe("#6891 a task warning's register answer is the answer of the slot", () => {
  it('one lookup on the read transaction, each code asked once in order for the caller Agent, each state stored', async () => {
    const states: Record<string, Answer> = {
      [CODES[0]!]: { code: CODES[0]!, state: 'MAPPED', taskLoc: 'tasks:add-a-source', taskUrn: 'hrn:node:x.test:sys:tasks:add-a-source' },
      [CODES[1]!]: { code: CODES[1]!, state: 'UNMAPPED', taskLoc: null, taskUrn: null },
      [CODES[2]!]: { code: CODES[2]!, state: 'UNRESOLVED', taskLoc: null, taskUrn: null },
      [CODES[3]!]: { code: CODES[3]!, state: 'WITHHELD', taskLoc: null, taskUrn: null },
    };
    fillSlot((code) => states[code]!);
    const before = Date.now();
    const out = await asAgent(() => resolveRegisters(ctx(), appId, CODES));
    const after = Date.now();
    expect(opened).toHaveLength(1);
    const [lookup] = opened;
    expect(lookup!.inTransaction).toBe(true);
    expect((lookup!.args[1] as Context).db).toBe(lookup!.args[0]); // the context handed over reads on that transaction
    expect(lookup!.args[2]).toBe(appId);
    // The read's own deadline (#7563): `boundedRead` hands `Date.now() + REGISTER_TOTAL_BUDGET_MS`, taken after `before` and
    // before `after`. A lower bound alone passes a deadline of `Number.MAX_SAFE_INTEGER`; the upper bound does not.
    expect(lookup!.args[3]).toBeGreaterThanOrEqual(before + REGISTER_TOTAL_BUDGET_MS);
    expect(lookup!.args[3]).toBeLessThanOrEqual(after + REGISTER_TOTAL_BUDGET_MS);
    expect(lookup!.args[4]).toBeUndefined(); // no team memory known yet
    expect(lookup!.asked).toEqual(CODES.map((code) => [code, agentId]));
    expect(lookup!.teamMemoryAsked).toBe(1);
    expect([...out]).toEqual([
      [CODES[0], { state: 'mapped', taskLoc: 'tasks:add-a-source', taskUrn: 'hrn:node:x.test:sys:tasks:add-a-source' }],
      [CODES[1], { state: 'unmapped' }],
      [CODES[2], { state: 'unresolved' }],
      [CODES[3], WITHHELD],
    ]);
  });

  for (const known of ['team-memory-id', null] as const) {
    it(`the request's second read hands the team memory the first read answered (${known === null ? 'none' : 'a memory'}), and asks for it no more (#7563)`, async () => {
      fillSlot((code) => ({ code, state: 'UNMAPPED', taskLoc: null, taskUrn: null }), known);
      const request = ctx() as TaskWarningsContext;
      // Two writes of one request, each with a code the other did not ask (neither is a fact code, so neither needs the App gate read, only the register read): two bounded reads.
      await asAgent(() => emitTaskWarnings(request, null, appId, { codes: ['task.create.no-source'] }));
      await asAgent(() => emitTaskWarnings(request, null, appId, { codes: ['task.finish.open-children'] }));
      expect(opened).toHaveLength(2);
      expect(opened[0]!.args[4]).toBeUndefined();
      expect(opened[0]!.teamMemoryAsked).toBe(1);
      expect(opened[1]!.args[4]).toBe(known);
      expect(opened[1]!.teamMemoryAsked).toBe(0);
      expect(opened.map((o) => o.asked)).toEqual([[['task.create.no-source', agentId]], [['task.finish.open-children', agentId]]]);
    });
  }

  it('a second read hands back a null team memory as null, not as unknown: an App with no team memory is not looked up again (#7638)', async () => {
    fillSlot((code) => ({ code, state: 'UNMAPPED', taskLoc: null, taskUrn: null }), null);
    const shared = ctx() as TaskWarningsContext;
    await asAgent(async () => {
      await emitTaskWarnings(shared, null, appId, { codes: ['task.create.no-source'] });
      await emitTaskWarnings(shared, null, appId, { codes: ['task.cancel.open-children'] });
    });
    expect(opened).toHaveLength(2);
    expect(opened[0]!.args[4]).toBeUndefined(); // nothing known on the first read
    expect(opened[0]!.teamMemoryAsked).toBe(1);
    expect(opened[1]!.args[4]).toBeNull(); // the first read found none: `null`, which `undefined` ("not looked up") must not replace
    expect(opened[1]!.teamMemoryAsked).toBe(0);
  });

  it('a failed answer withholds that code and the codes after it, and the call still answers', async () => {
    fillSlot((code) => {
      if (code === CODES[1]) throw new Error('register read failed');
      return { code, state: 'UNMAPPED', taskLoc: null, taskUrn: null };
    });
    const out = await asAgent(() => resolveRegisters(ctx(), appId, CODES.slice(0, 3)));
    expect(opened[0]!.asked.map(([code]) => code)).toEqual(CODES.slice(0, 2));
    expect(opened[0]!.teamMemoryAsked).toBe(0);
    expect([...out]).toEqual([[CODES[0], { state: 'unmapped' }], [CODES[1], WITHHELD], [CODES[2], WITHHELD]]);
  });

  it('no Agent, or no code: no lookup', async () => {
    fillSlot((code) => ({ code, state: 'UNMAPPED', taskLoc: null, taskUrn: null }));
    expect([...await runAsActor({ workerId: null, agentId: null, userId }, () => resolveRegisters(ctx(), appId, CODES))]).toEqual([]);
    expect([...await asAgent(() => resolveRegisters(ctx(), appId, []))]).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("with the setup filler, team's own lookup answers: an App with no Team Agent maps nothing", async () => {
    const out = await asAgent(() => resolveRegisters(ctx(), appId, CODES.slice(0, 1)));
    expect([...out]).toEqual([[CODES[0], { state: 'unmapped' }]]);
  });
});
