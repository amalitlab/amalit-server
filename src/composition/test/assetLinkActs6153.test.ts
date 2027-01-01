/**
 * #6153 (S7): `core`'s slot `appRowActs` (`src/modules/core/needs.ts`, "Who is acting on an `app` row"), which the switch
 * of an asset's public link (`core/lib/asset/publicLink.ts`) asks for an asset in an `app` memory.
 *
 * Holds: the test setup and the composition fill it with the same record, under `platform+proj` (`platform`'s admission
 * and locks, `proj`'s record of an instructed act), one provider only; the slot is required, so a composition that
 * fills nothing does not start and the switch refuses on an `app` memory (but reads nothing of it on another memory); a
 * process that never loaded the composition is refused; the door asks each member at its place, on the transaction's
 * client inside the transaction, with the first admission as `expected` after the locks; what a member throws reaches
 * the caller unchanged, and a throw after the record rolls the record back; and the memory-only record answers that
 * nobody manages an `app` memory's link, while every other memory class answers as with the full record.
 *
 * This file does NOT load the composition at its start (no import of `../hooks.js` or the resolver map), so the first
 * group sees the slot as the test setup filled it; the composition is loaded in its own test, later.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { requestActorStorage } from '../../shared/lib/requestActor.js';
import {
  assertRequiredNeedsFilled, NeedsNotComposedError, NeedsSlotTakenError, NeedsUnfilledError, uncomposeNeedsForTests, unfilledRequiredNeeds,
} from '../../shared/lib/needs.js';
import { coreNeeds, type AppRowActs } from '../../modules/core/needs.js';
import type { Context } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { canManageAssetPublicLink, setAssetPublicLink, PUBLIC_LINK_MEMORY_SELECT } from '../../modules/core/lib/asset/publicLink.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { platformAppRowActs } from '../../modules/platform/lib/auth/appRowActs.js';
import { platformAccessRules } from '../../modules/platform/lib/auth/memoryAccessRules.js';
import { recordInstructedAppRowAct } from '../../modules/proj/lib/agentTasks/appRowActRecord.js';
import { APP_ROW_ACTS_PROVIDER, FULL_APP_ROW_ACTS, fullAppRowActs } from '../appRowActs.js';
import { MEMORY_ONLY_APP_ROW_ACTS, memoryOnlyAppRowActs } from '../memoryOnlyAppRowActs.js';

const MEMBERS = ['admit', 'lockDecidingRows', 'lockInstructedActor', 'lockInstructedActorRows', 'recordAct'];

type F = { holder: string; admin: string; member: string; org: string; app: string; agent: string; worker: string; session: string; team: string; asset: string; knowledge: string; kAsset: string };
let f: F;
let n = 0;
let restore: (() => void) | null = null;
const live = { kind: 'LIVE_CHAT' as const, ref: 'client-chat:turn-6153-acts' };
const ctxOf = (userId: string | undefined, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra }) as Context;
const bound = () => ctxOf(f.holder, { sessionId: f.session });
const asWorker = <T>(run: () => Promise<T>) => requestActorStorage.run({ workerId: f.worker, agentId: f.agent }, run);
const instructed = (enabled = true) => asWorker(() => setAssetPublicLink(bound(), f.asset, enabled, live));
const outcome = async (p: Promise<unknown>): Promise<{ code: string; message?: string }> => {
  try { await p; return { code: 'RESOLVED' }; } catch (e) {
    const err = e as Error & { code?: string };
    return { code: err.code ?? err.name, message: err.message };
  }
};
const memoryRow = (id: string) => db.memory.findUniqueOrThrow({ where: { id }, select: PUBLIC_LINK_MEMORY_SELECT });
const events = () => db.agentTeamEvent.findMany({ where: { appId: f.app } });
const snapshot = async () => ({
  assets: await db.asset.findMany({ orderBy: { id: 'asc' } }),
  audits: await db.assetPublicLinkAudit.findMany({ orderBy: { id: 'asc' } }),
  events: await db.agentTeamEvent.findMany({ orderBy: { id: 'asc' } }),
});
/** Swap the slot's record under the composition's name (a one-provider slot keeps its provider); restored after each test. */
function swap(record: AppRowActs) {
  const was = coreNeeds.use('appRowActs');
  coreNeeds.provide('appRowActs', APP_ROW_ACTS_PROVIDER, () => record);
  restore = () => coreNeeds.provide('appRowActs', APP_ROW_ACTS_PROVIDER, was);
}

async function mkMemory(data: Record<string, unknown>): Promise<string> {
  const id = generateId();
  await db.memory.create({ data: { id, urn: `ala6153-${++n}.test:m${n}`, name: `m${n}`, ...data } as never });
  return id;
}
async function mkAsset(memoryId: string): Promise<string> {
  const id = generateId();
  await db.asset.create({ data: { id, memoryId, filename: 'r.pdf', mimeType: 'application/pdf', sizeBytes: 1, storageKey: `k-${id}`, scanStatus: 'CLEAN' } });
  return id;
}

beforeEach(async () => {
  await cleanDb(db);
  const user = async (h: string) => (await db.user.create({ data: { handle: `ala6153-${h}-${++n}`, roles: ['READER'] } })).id;
  const [holder, admin, member] = [await user('holder'), await user('admin'), await user('member')];
  const org = (await db.organization.create({ data: { name: 'ALA', urn: `ala6153-${++n}.test` } })).id;
  await db.orgMember.createMany({ data: [
    { organizationId: org, userId: holder, role: 'CONTRIBUTOR' },
    { organizationId: org, userId: admin, role: 'ADMIN' },
    { organizationId: org, userId: member, role: 'CONTRIBUTOR' },
  ] });
  const app = (await db.app.create({ data: { organizationId: org, name: 'Team', urn: `ala6153-${++n}.test:team` } })).id;
  await db.appMember.createMany({ data: [{ appId: app, userId: holder, role: 'owner' }, { appId: app, userId: member, role: 'member' }] });
  const agent = (await db.agent.create({ data: { id: generateId(), organizationId: org, urn: `ala6153-${++n}.test:agent`, name: 'Agent' } })).id;
  await db.appAgent.create({ data: { appId: app, agentId: agent } });
  const worker = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app, agentId: agent, name: 'Caller', slug: `caller-${n}`, heldByUserId: holder } })).id;
  const session = (await db.session.create({ data: { id: generateId(), appId: app, agentId: agent, workerId: worker, userId: holder, tool: 'vitest' } })).id;
  const team = await mkMemory({ class: 'app', appId: app, organizationId: org });
  // Knowledge made in the App: another class with an `app_id`, whose link the organization's admin manages.
  const knowledge = await mkMemory({ class: 'knowledge', appId: app, organizationId: org, visibility: 'ORGANIZATION' });
  f = { holder, admin, member, org, app, agent, worker, session, team, asset: await mkAsset(team), knowledge, kAsset: await mkAsset(knowledge) };
});

afterEach(() => { restore?.(); restore = null; });

describe('who fills the slot', () => {
  it('the test setup fills it with the composition\'s record, under `platform+proj`: `platform`\'s admission and locks, `proj`\'s record', () => {
    expect(coreNeeds.providers().appRowActs).toEqual(['platform+proj']);
    expect(coreNeeds.use('appRowActs')).toBe(fullAppRowActs);
    expect(coreNeeds.use('appRowActs')()).toBe(FULL_APP_ROW_ACTS);
    expect(Object.keys(FULL_APP_ROW_ACTS)).toEqual(MEMBERS);
    expect(FULL_APP_ROW_ACTS.admit).toBe(platformAppRowActs.admit);
    expect(FULL_APP_ROW_ACTS.lockDecidingRows).toBe(platformAppRowActs.lockDecidingRows);
    expect(FULL_APP_ROW_ACTS.lockInstructedActor).toBe(platformAppRowActs.lockInstructedActor);
    expect(FULL_APP_ROW_ACTS.lockInstructedActorRows).toBe(platformAppRowActs.lockInstructedActorRows);
    expect(FULL_APP_ROW_ACTS.recordAct).toBe(recordInstructedAppRowAct);
  });

  it('one provider: a second is refused, so load order never decides who answers', () => {
    expect(() => coreNeeds.provide('appRowActs', 'memory-only', memoryOnlyAppRowActs)).toThrow(NeedsSlotTakenError);
    expect(coreNeeds.providers().appRowActs).toEqual(['platform+proj']);
  });

  it('the memory-only record states the same members, and is not the full one', () => {
    expect(memoryOnlyAppRowActs()).toBe(MEMORY_ONLY_APP_ROW_ACTS);
    expect(Object.keys(MEMORY_ONLY_APP_ROW_ACTS)).toEqual(MEMBERS);
    expect(MEMORY_ONLY_APP_ROW_ACTS).not.toBe(FULL_APP_ROW_ACTS);
  });

  it('the composition fills it with the same record, and again after it was emptied', async () => {
    const { provideCoreNeeds } = await import('../hooks.js');
    expect(coreNeeds.use('appRowActs')).toBe(fullAppRowActs);
    restore = coreNeeds.clearForTests();
    expect(coreNeeds.providers().appRowActs).toEqual([]);
    provideCoreNeeds();
    expect(coreNeeds.providers().appRowActs).toEqual(['platform+proj']);
    expect(coreNeeds.use('appRowActs')()).toBe(FULL_APP_ROW_ACTS);
  });
});

describe('with nothing filling the slot', () => {
  /** Empty every slot of `core`, then put back the access rules alone (the door's read gate asks them). */
  const emptyButAccessRules = () => {
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
  };

  it('does not start: the start check names the slot', () => {
    emptyButAccessRules();
    expect(unfilledRequiredNeeds()).toContain('core.appRowActs');
    expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
  });

  it('the switch and the read side refuse on an `app` memory, naming the slot, and write nothing', async () => {
    emptyButAccessRules();
    const before = await snapshot();
    const slot = expect.objectContaining({ name: 'NeedsUnfilledError', slots: ['core.appRowActs'] });
    await expect(setAssetPublicLink(ctxOf(f.holder), f.asset, true)).rejects.toThrow(slot);
    await expect(instructed()).rejects.toThrow(slot);
    await expect(canManageAssetPublicLink(ctxOf(f.holder), await memoryRow(f.team))).rejects.toThrow(slot);
    expect(await snapshot()).toEqual(before);
  });

  it('a memory with no `app_id` never reads the slot: its own rule switches the link', async () => {
    emptyButAccessRules();
    const plain = await mkMemory({ class: 'knowledge', organizationId: f.org, visibility: 'ORGANIZATION' });
    const asset = await mkAsset(plain);
    expect((await setAssetPublicLink(ctxOf(f.admin), asset, true)).publicLinkEnabled).toBe(true);
  });
});

describe('a process that did not load the composition', () => {
  it('is refused before the switch writes anything', async () => {
    const before = await snapshot();
    const recompose = uncomposeNeedsForTests();
    try {
      await expect(setAssetPublicLink(ctxOf(f.holder), f.asset, true)).rejects.toThrow(NeedsNotComposedError);
      expect(() => coreNeeds.use('appRowActs')).toThrow(NeedsNotComposedError);
    } finally {
      recompose();
    }
    expect(await snapshot()).toEqual(before);
  });
});

// ── What the door asks, where, and with which client ──

type Ask = { member: string; inTx: boolean; expected?: unknown; answer?: unknown; kind?: string };
const inTx = (client: unknown) => typeof (client as { $transaction?: unknown }).$transaction !== 'function';
/** The full record, recording each ask: the member, whether its client is a transaction's, `expected`, and `admit`'s answer. */
function recording(asks: Ask[]): AppRowActs {
  const full = FULL_APP_ROW_ACTS;
  return {
    admit: async (ask) => {
      const answer = await full.admit(ask);
      asks.push({ member: 'admit', inTx: inTx(ask.ctx.db), expected: ask.expected, answer });
      return answer;
    },
    lockDecidingRows: (ask) => { asks.push({ member: 'lockDecidingRows', inTx: inTx(ask.tx) }); return full.lockDecidingRows(ask); },
    lockInstructedActor: (ask) => { asks.push({ member: 'lockInstructedActor', inTx: inTx(ask.tx) }); return full.lockInstructedActor(ask); },
    lockInstructedActorRows: (ask) => { asks.push({ member: 'lockInstructedActorRows', inTx: inTx(ask.tx) }); return full.lockInstructedActorRows(ask); },
    recordAct: (ask) => { asks.push({ member: 'recordAct', inTx: inTx(ask.tx), kind: ask.admission.kind }); return full.recordAct(ask); },
  };
}

describe('the door asks each member at its place, on the transaction inside it', () => {
  it('an instructed act: admit before the transaction, the worker lock, the deciding rows, admit on the locks with the first as expected, the actor\'s rows, admit again, the record', async () => {
    const asks: Ask[] = [];
    swap(recording(asks));
    expect((await instructed()).publicLinkEnabled).toBe(true);
    expect(asks.map((a) => [a.member, a.inTx])).toEqual([
      ['admit', false], ['lockInstructedActor', true], ['lockDecidingRows', true], ['admit', true],
      ['lockInstructedActorRows', true], ['admit', true], ['recordAct', true],
    ]);
    const [first, check, write] = asks.filter((a) => a.member === 'admit');
    expect(first!.expected).toBeUndefined();
    expect(first!.answer).toMatchObject({ kind: 'instructed-worker', userId: f.holder, workerId: f.worker, agentId: f.agent, instruction: live });
    expect(check!.expected).toEqual(first!.answer);
    expect(write!.expected).toEqual(check!.answer);
    expect(asks.at(-1)!.kind).toBe('instructed-worker');
    expect(await events()).toHaveLength(1);
  });

  it('a person\'s act on an `app` memory: admit, the deciding rows, admit with the first as expected, and the record asked for a person, which writes nothing', async () => {
    const asks: Ask[] = [];
    swap(recording(asks));
    await setAssetPublicLink(ctxOf(f.holder), f.asset, true);
    expect(asks.map((a) => [a.member, a.inTx, a.kind ?? null])).toEqual([
      ['admit', false, null], ['lockDecidingRows', true, null], ['admit', true, null], ['recordAct', true, 'person'],
    ]);
    expect(asks[2]!.expected).toEqual({ kind: 'person', userId: f.holder });
    expect(await events()).toEqual([]);
  });

  it('a refused plain member: admit and the deciding rows only, nothing recorded', async () => {
    const asks: Ask[] = [];
    swap(recording(asks));
    expect((await outcome(setAssetPublicLink(ctxOf(f.member), f.asset, true))).code).toBe('PERMISSION_DENIED');
    expect(asks.map((a) => [a.member, a.inTx, a.answer ?? null])).toEqual([
      ['admit', false, null], ['lockDecidingRows', true, null], ['admit', true, null],
    ]);
  });

  it('a knowledge memory made in the App: no member but the record, asked for the admin\'s act as a person', async () => {
    const asks: Ask[] = [];
    swap(recording(asks));
    await setAssetPublicLink(ctxOf(f.admin), f.kAsset, true);
    expect(asks.map((a) => [a.member, a.inTx, a.kind])).toEqual([['recordAct', true, 'person']]);
    expect(await events()).toEqual([]);
  });
});

describe('what a member throws reaches the caller unchanged', () => {
  it('a fault of admit, before the transaction', async () => {
    const fault = new Error('admit fault 6153');
    swap({ ...FULL_APP_ROW_ACTS, admit: async () => { throw fault; } });
    const before = await snapshot();
    await expect(setAssetPublicLink(ctxOf(f.holder), f.asset, true)).rejects.toBe(fault);
    expect(await snapshot()).toEqual(before);
  });

  it('a fault of the record, after it wrote: the record, the flag and the audit roll back together', async () => {
    const fault = new Error('record fault 6153');
    swap({ ...FULL_APP_ROW_ACTS, recordAct: async (ask) => { await FULL_APP_ROW_ACTS.recordAct(ask); throw fault; } });
    const before = await snapshot();
    await expect(instructed()).rejects.toBe(fault);
    expect(await snapshot()).toEqual(before);
  });
});

describe('the memory-only record: nobody manages an `app` memory\'s link', () => {
  it('the manager as a person and their instructed worker are refused on the App\'s memory, and nothing is written', async () => {
    swap(MEMORY_ONLY_APP_ROW_ACTS);
    const before = await snapshot();
    expect(await outcome(setAssetPublicLink(ctxOf(f.holder), f.asset, true))).toEqual({ code: 'PERMISSION_DENIED', message: 'caller does not manage this asset\'s memory' });
    expect((await outcome(instructed())).code).toBe('PERMISSION_DENIED');
    expect((await outcome(setAssetPublicLink(ctxOf(f.admin), f.asset, true))).code).toBe('PERMISSION_DENIED');
    expect(await canManageAssetPublicLink(ctxOf(f.holder), await memoryRow(f.team))).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it('every other memory class answers as with the full record: the knowledge memory made in the App, personal and group memories', async () => {
    const personal = await mkMemory({ class: 'personal', userId: f.holder, organizationId: f.org });
    const group = await mkMemory({ class: 'group', organizationId: f.org, visibility: 'GROUP' });
    await db.memoryMember.create({ data: { memoryId: group, userId: f.member, role: 'owner' } });
    const cases: Array<[string, string]> = [];
    for (const memory of [f.knowledge, personal, group]) for (const user of [f.holder, f.admin, f.member]) cases.push([memory, user]);
    const answers = async () => Promise.all(cases.map(async ([memory, user]) => canManageAssetPublicLink(ctxOf(user), await memoryRow(memory))));
    const full = await answers();
    swap(MEMORY_ONLY_APP_ROW_ACTS);
    expect(await answers()).toEqual(full);
    expect(full).toContain(true);
    // And the switch itself, by the knowledge memory's manager: admitted, no record.
    expect((await setAssetPublicLink(ctxOf(f.admin), f.kAsset, true)).publicLinkEnabled).toBe(true);
    expect(await events()).toEqual([]);
  });
});
