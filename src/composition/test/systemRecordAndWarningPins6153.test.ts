/**
 * #6153 S6: pins, on today's gate, of what the decision table (`accessGateDecisions6153.test.ts`) does not cover for the two
 * checks this slice moves into `core`'s register of access rules (`core/needs.ts`, "Who may read or write a memory"):
 *
 * - The SYSTEM RECORD's per-list memo (#1813): a record list builds one memo of the system-record audience from the list's
 *   own context, and it cannot span principals. Asked with that memo for another context (another object, even a copy of
 *   the same fields) the gate refuses loudly, never answers from the first principal's memo; the same context reuses it.
 *   (The table asks the list form of every caller, column gRecL, against the point form, gRec.)
 * - The TASK-VISIBILITY WARNING's grant check (`taskMemoryCoversTargetReaders`): an App's runs reach a memory through a
 *   live `memory.read` / `memory.write` grant that names it, whole or by a branch, or (`memory.read`) names its
 *   organization, so containment is unproven and the rule warns; a grant naming another memory, or no grant, leaves the
 *   proof to the readers.
 *
 * No module is mocked.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import {
  canReadMemoryRecord, filterReadableMemoryRecords, MEMORY_RECORD_GATE_SELECT, type Context, type MemoryRecordReadBatch,
} from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { newWarningScope, taskMemoryCoversTargetReaders } from '../../modules/core/api/graphql/schema/resolvers.memoryConfigWarnings.js';
import { activeMemoryReadGrant, activeMemoryWriteGrant } from '../../modules/platform/test/appGrants5404.js';

const tag = `srw6153-${generateId().slice(-8).toLowerCase()}`;
const w: Record<string, string> = {};

async function mem(name: string, data: Record<string, unknown>): Promise<string> {
  const id = generateId();
  await db.memory.create({ data: { id, name, urn: `${tag}-o:${name}`, ...data } as never });
  w[name] = id;
  return id;
}
const row = (id: string) => db.memory.findUniqueOrThrow({ where: { id }, select: MEMORY_RECORD_GATE_SELECT });

beforeAll(async () => {
  const org = await db.organization.create({ data: { id: generateId(), name: `${tag}-o`, urn: `${tag}-o` } });
  w.org = org.id;
  const other = await db.organization.create({ data: { id: generateId(), name: `${tag}-x`, urn: `${tag}-x` } });
  w.other = other.id;
  const padmin = await db.user.create({ data: { handle: `${tag}-padmin`, email: `${tag}-padmin@example.test`, roles: ['ADMIN'] } });
  w.padmin = padmin.id;
  for (const name of ['agentA', 'agentB']) {
    const agent = await db.agent.create({ data: { id: generateId(), name, urn: `${tag}-o:${name}`, organizationId: org.id } });
    await db.agent.update({ where: { id: agent.id }, data: { systemMemoryId: await mem(`sys:${name}`, { class: 'system', organizationId: org.id }) } });
  }
  const app = await db.app.create({ data: { name: 'app', urn: `${tag}-o:app`, organizationId: org.id } as never });
  w.app = app.id;
  const kb = { class: 'knowledge', organizationId: org.id, visibility: 'ORGANIZATION' };
  // The task's memory, and one target per grant shape; each target is org knowledge of the same organization, so with no
  // grant every reader of the target reads the task (the org-readable clause) and the rule does not warn.
  await mem('task', kb);
  for (const t of ['t:none', 't:whole-read', 't:whole-write', 't:branch']) await mem(t, kb);
  // An organization of its own for the target only its organization's grant names, so that grant names no other target.
  await mem('t:org-only', { class: 'knowledge', organizationId: other.id, visibility: 'ORGANIZATION' });
  await mem('task:other-org', { class: 'knowledge', organizationId: other.id, visibility: 'ORGANIZATION' });
  const otherApp = await db.app.create({ data: { name: 'app-x', urn: `${tag}-x:app`, organizationId: other.id } as never });
  const opts = { issuerUserId: padmin.id };
  await activeMemoryReadGrant(app.id, w['t:whole-read']!, opts);
  await activeMemoryWriteGrant(app.id, w['t:whole-write']!, opts);
  await activeMemoryReadGrant(app.id, w['t:branch']!, { ...opts, branch: 'notes' });
  await activeMemoryReadGrant(otherApp.id, other.id, opts);
  // A live grant on a memory that is neither target: reaches nothing the warning asks about for `t:none`.
  await activeMemoryReadGrant(app.id, await mem('elsewhere', kb), opts);
}, 30_000);

// Grants are append-only (a trigger refuses a delete); the shared cleanup knows how to empty them.
afterAll(async () => { await cleanDb(db); });

describe('#6153 S6: the system record\'s per-list memo is bound to the context that built it', () => {
  const ctxOf = () => ({ db, userId: w.padmin, roles: ['ADMIN'], clientId: `user:${w.padmin}` }) as unknown as Context;

  it('a list of system records, one memo for the list: every row answers as its point read', async () => {
    const ctx = ctxOf();
    const rows = await Promise.all([row(w['sys:agentA']!), row(w['sys:agentB']!)]);
    const point = await Promise.all(rows.map((r) => canReadMemoryRecord(ctx, r)));
    expect(point).toEqual([true, true]);
    expect((await filterReadableMemoryRecords(ctx, rows)).map((r) => r.id)).toEqual(rows.map((r) => r.id));
  });

  it('the same context asks again with the same memo: answered, no refusal', async () => {
    const ctx = ctxOf();
    const batch: MemoryRecordReadBatch = {};
    await expect(canReadMemoryRecord(ctx, await row(w['sys:agentA']!), batch)).resolves.toBe(true);
    await expect(canReadMemoryRecord(ctx, await row(w['sys:agentB']!), batch)).resolves.toBe(true);
  });

  it('another context with that memo is refused loudly, a copy of the same fields included', async () => {
    const ctx = ctxOf();
    const batch: MemoryRecordReadBatch = {};
    await expect(canReadMemoryRecord(ctx, await row(w['sys:agentA']!), batch)).resolves.toBe(true);
    await expect(canReadMemoryRecord({ ...ctx }, await row(w['sys:agentB']!), batch)).rejects.toThrow(/different principal/);
    await expect(canReadMemoryRecord(ctxOf(), await row(w['sys:agentA']!), batch)).rejects.toThrow(/different principal/);
  });

  it('a memo first built by another context refuses this one even for a row the other context never asked', async () => {
    const batch: MemoryRecordReadBatch = {};
    await canReadMemoryRecord(ctxOf(), await row(w['sys:agentA']!), batch);
    await expect(canReadMemoryRecord(ctxOf(), await row(w['sys:agentB']!), batch)).rejects.toThrow(/different principal/);
  });
});

describe('#6153 S6: the task-visibility warning counts a live App grant that reaches the target', () => {
  const covers = (target: string, task = 'task') => taskMemoryCoversTargetReaders(db, newWarningScope(), w[target]!, w[task]!);

  it('no grant reaches the target (a live grant names another memory of its organization): proven by its readers, no warning', async () => {
    expect(await covers('t:none')).toBe(true);
  });

  it('the grant on that other memory is live and counts there (so the control above is not vacuous)', async () => {
    expect(await covers('elsewhere')).toBe(false);
  });

  it('a live read grant naming the target whole: unproven (warns)', async () => {
    expect(await covers('t:whole-read')).toBe(false);
  });

  it('a live write grant naming the target: unproven (warns)', async () => {
    expect(await covers('t:whole-write')).toBe(false);
  });

  it('a live read grant naming the target by a branch: unproven (warns)', async () => {
    expect(await covers('t:branch')).toBe(false);
  });

  it('only the target\'s organization is named by a live read grant: unproven (warns)', async () => {
    expect(await covers('t:org-only', 'task:other-org')).toBe(false);
  });
});
