import { resolveRegisters } from '../../../proj/api/graphql/schema/resolvers.taskWarnings.js';
import { runAsActor } from '../../../../shared/lib/requestActor.js';
import { afterEach, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { tickFixture2733, tickNow2733, tickTaskLoc2733 } from '../../test/tickRegister2733.js';
import { computeDueWakes } from './dueWakes.js';
import * as effectiveMemory from '../../../platform/lib/effectiveSystemMemory.js';
import { canReadMemory } from '../../../core/mcp/access-control.js';
import { resolvers } from '../../../../composition/api/graphql/schema/resolvers.js';
import { RegisterData } from '../actionRegister/lookup.js';
afterEach(() => vi.restoreAllMocks());
it('pins the task final fetch to the authorized memory across a real move', async () => {
  const f = await tickFixture2733();
  await db.appMember.create({ data: { appId: f.app.id, userId: f.outside.id, role: 'owner' } });
  const org = await db.organization.create({ data: { name: 'Private destination', urn: f.org.urn + '-hidden' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: f.admin.id, role: 'ADMIN' } });
  const foreign = await f.agent('Hidden', org.id);
  expect(await canReadMemory(db, f.context(f.outside.id), foreign.systemMemoryId)).toBe(false);
  await f.entry('tick.shared');
  const task = await f.node(f.roleA.systemMemoryId, tickTaskLoc2733, { isRunnable: true });
  const w = await f.worker('Alpha');
  const t = await f.ticker('Shared');
  await db.tickerSubscription.create({ data: { tickerId: t.id, workerId: w.id } });
  const original = effectiveMemory.findEffectiveNodeIdByLoc;
  let moved = false;
  vi.spyOn(effectiveMemory, 'findEffectiveNodeIdByLoc').mockImplementation(async (tx, memoryId, loc, inheritRoot) => {
    const hit = await original(tx, memoryId, loc, inheritRoot);
    if (!moved && memoryId === f.roleA.systemMemoryId && loc === tickTaskLoc2733) {
      moved = true;
      await (resolvers.Mutation as any).moveNode(null, { sourceRef: task.id, targetMemoryRef: foreign.systemMemoryId }, f.context());
    }
    return hit;
  });
  const out = await computeDueWakes({ ctx: f.context(f.outside.id), app: f.app, reader: { manager: true, userId: f.outside.id }, requester: { userId: f.outside.id }, now: tickNow2733 });
  expect(moved).toBe(true);
  expect((await db.node.findUniqueOrThrow({ where: { id: task.id } })).memoryId).toBe(foreign.systemMemoryId);
  expect(JSON.stringify(out)).not.toContain(foreign.memory.urn);
});

/** The context with a database client whose transactions keep their work but not their timeout (#7001): only this file's resolve uses it. */
const withoutReadTimeout = <C extends { db: unknown }>(ctx: C): C => {
  const real = ctx.db as typeof db;
  const patient = new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === '$transaction') return (fn: unknown, options?: object) => (target.$transaction as any)(fn, { ...options, timeout: 120_000, maxWait: 120_000 });
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...ctx, db: patient };
};

/** #7001: a move that outlasts REGISTER_TOTAL_BUDGET_MS (1000 ms), as one on a loaded host does. */
const SLOW_MOVE_MS = 1100;

it.each(['entry', 'task'])('keeps warning %s resolution inside its gated memory during a move', async kind => {
  const f = await tickFixture2733();
  const org = await db.organization.create({ data: { name: 'Private destination', urn: f.org.urn + '-hidden' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: f.admin.id, role: 'ADMIN' } });
  const foreign = await f.agent('Hidden', org.id);
  expect(await canReadMemory(db, f.context(f.member.id), foreign.systemMemoryId)).toBe(false);
  const code = 'ticker.code.unmapped' as const;
  const entry = await f.entry(code);
  const task = await f.node(f.roleA.systemMemoryId, tickTaskLoc2733, { isRunnable: true });
  const w = await f.worker('Alpha');
  const selected = kind === 'entry' ? entry : task;
  const memory = kind === 'entry' ? f.team.systemMemoryId : f.roleA.systemMemoryId;
  const loc = kind === 'entry' ? 'register:' + code : tickTaskLoc2733;
  const move = async () => {
    await runAsActor({ workerId: null, agentId: null, userId: f.admin.id }, () => (resolvers.Mutation as any).moveNode(null, { sourceRef: selected.id, targetMemoryRef: foreign.systemMemoryId }, f.context()));
    await new Promise(r => setTimeout(r, SLOW_MOVE_MS));
  };
  let moved = false;
  if (kind === 'entry') {
    // #3491: the entry is read through the shared lookup's rows, after the whole-chain gate. Move it into the hidden
    // memory between that gate and the row read: the read must find nothing there, never the hidden copy.
    const entryRow = RegisterData.prototype.entryRow;
    vi.spyOn(RegisterData.prototype, 'entryRow').mockImplementation(async function (this: RegisterData, memoryId: string, rowCode: string) {
      if (!moved && memoryId === memory && rowCode === code) { moved = true; await move(); }
      return entryRow.call(this, memoryId, rowCode);
    });
  } else {
    const original = effectiveMemory.findEffectiveNodeIdByLoc;
    vi.spyOn(effectiveMemory, 'findEffectiveNodeIdByLoc').mockImplementation(async (tx, memoryId, candidateLoc, inheritRoot) => {
      const hit = await original(tx, memoryId, candidateLoc, inheritRoot);
      if (!moved && memoryId === memory && candidateLoc === loc) { moved = true; await move(); }
      return hit;
    });
  }
  // #7001: this case is about the GATE during a move, not the register's budget (which resolvers.taskWarningsGate3491 pins). The budget
  // is spent two ways, both of which a slow host can trip, and either turns the gated 'unresolved' into the budget's 'withheld': the
  // wall-clock deadline (Date.now() + REGISTER_TOTAL_BUDGET_MS) and the read transaction's own timeout (REGISTER_TOTAL_BUDGET_MS + 500).
  // Hold both for this one resolve; vi.restoreAllMocks (afterEach) puts the clock back.
  const frozenNow = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(frozenNow);
  const out = await runAsActor({ workerId: w.id, agentId: f.roleA.id, userId: f.member.id }, () => resolveRegisters(withoutReadTimeout(f.context(f.member.id)), f.app.id, [code]));
  vi.mocked(Date.now).mockRestore();
  expect(moved).toBe(true);
  expect((await db.node.findUniqueOrThrow({ where: { id: selected.id } })).memoryId).toBe(foreign.systemMemoryId);
  expect(out.get(code)).toEqual({ state: kind === 'entry' ? 'unmapped' : 'unresolved' });
  expect(JSON.stringify([...out])).not.toContain(foreign.memory.urn);
}, 30_000);
