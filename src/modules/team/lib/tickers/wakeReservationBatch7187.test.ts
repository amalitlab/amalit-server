/**
 * #7187 — one batched upsert writes every wake reservation of a poll (cor:agt:080:12, cor:agt:080:15).
 *
 * It was one `INSERT … ON CONFLICT` per woken worker. These pins hold what must not change with the batching: the same rows
 * (`wake`, `wake_key`, `absorbed_keys`, `reserved_at`, `app_id`), a re-handed worker's row updated in place, nothing sent for an
 * empty list, and a worker listed twice refused loudly with nothing written. The statement count itself is the dbops baseline row
 * `wake poll / host-key / DueWakes` (`pnpm test:dbops`).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import { upsertWakeReservations, type WakeReservationRow } from './dueWakes.js';

let app: { id: string };
let workers: string[];

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-10).toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: 'wb-org', urn: `wb-org-${suffix}.com` } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  workers = [];
  for (const n of ['a', 'b', 'c']) {
    const w = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: `W${n}`, slug: `w${n}` }, select: { id: true } });
    workers.push(w.id);
  }
});

const wakeOf = (tag: string) => ({ channels: [], reasons: [{ kind: 'TASK', tag }], exempt: false, anchorAtMs: 1234 }) as never;
/** What the caller passes: the poll's clock as a naive-UTC timestamp, read back as text so no zone enters the comparison. */
const NOW = toNaiveUtc(new Date('2026-12-25T12:00:00.000Z'));
const LATER = toNaiveUtc(new Date('2026-12-25T12:01:00.000Z'));
const rowsOf = () => db.$queryRaw<Array<{ worker_id: string; app_id: string; reserved_at: string; wake_key: string; wake: unknown; absorbed_keys: string[] }>>`
  SELECT worker_id, app_id, to_char(reserved_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS reserved_at, wake_key, wake, absorbed_keys FROM app_wake_reservations ORDER BY worker_id`;
const sorted = (ids: string[]) => [...ids].sort();

describe('#7187 upsertWakeReservations', () => {
  it('writes one row per worker with the same values the per-row upsert wrote, in one statement', async () => {
    const reserve: WakeReservationRow[] = [
      { workerId: workers[0]!, key: 'k-fresh', wake: wakeOf('fresh') },
      { workerId: workers[1]!, key: 'k-same', wake: wakeOf('same'), absorbed: [] },
      { workerId: workers[2]!, key: 'k-joined', wake: wakeOf('joined'), absorbed: ['k-old', 'k-older'] },
    ];
    let statements = 0;
    await db.$transaction(async (tx) => {
      const counting = new Proxy(tx, { get: (t, p, r) => (p === '$executeRaw' ? (...a: unknown[]) => { statements++; return (t.$executeRaw as (...x: unknown[]) => unknown)(...a); } : Reflect.get(t, p, r)) });
      await upsertWakeReservations(counting as typeof tx, app.id, NOW, reserve);
    });
    expect(statements).toBe(1);
    const got = await rowsOf();
    expect(got.map((r) => r.worker_id)).toEqual(sorted(workers));
    for (const r of reserve) {
      const row = got.find((g) => g.worker_id === r.workerId)!;
      expect(row.app_id).toBe(app.id);
      expect(row.wake_key).toBe(r.key);
      expect(row.wake).toEqual(JSON.parse(JSON.stringify(r.wake)));
      expect(row.absorbed_keys).toEqual(r.absorbed ?? []);
      expect(row.reserved_at).toBe('2026-12-25T12:00:00');
    }
  });

  it('updates an existing reservation in place (an unchanged re-hand keeps its key; a joined reason gains the old key)', async () => {
    await db.$transaction((tx) => upsertWakeReservations(tx, app.id, NOW, [{ workerId: workers[0]!, key: 'k1', wake: wakeOf('one') }]));
    await db.$transaction((tx) => upsertWakeReservations(tx, app.id, LATER, [
      { workerId: workers[0]!, key: 'k2', wake: wakeOf('two'), absorbed: ['k1'] },
      { workerId: workers[1]!, key: 'k3', wake: wakeOf('three') },
    ]));
    const got = await rowsOf();
    expect(got).toHaveLength(2);
    const a = got.find((g) => g.worker_id === workers[0]!)!;
    expect([a.wake_key, a.absorbed_keys, a.reserved_at]).toEqual(['k2', ['k1'], '2026-12-25T12:01:00']);
    expect(a.wake).toEqual(JSON.parse(JSON.stringify(wakeOf('two'))));
  });

  it('sends nothing for an empty list', async () => {
    let statements = 0;
    await db.$transaction(async (tx) => {
      const counting = new Proxy(tx, { get: (t, p, r) => (p === '$executeRaw' ? () => { statements++; } : Reflect.get(t, p, r)) });
      await upsertWakeReservations(counting as typeof tx, app.id, NOW, []);
    });
    expect(statements).toBe(0);
    expect(await rowsOf()).toEqual([]);
  });

  it('refuses a worker listed twice, loudly, and writes nothing', async () => {
    const dup: WakeReservationRow[] = [
      { workerId: workers[0]!, key: 'k1', wake: wakeOf('one') },
      { workerId: workers[1]!, key: 'k2', wake: wakeOf('two') },
      { workerId: workers[0]!, key: 'k3', wake: wakeOf('three') },
    ];
    await expect(db.$transaction((tx) => upsertWakeReservations(tx, app.id, NOW, dup))).rejects.toThrow(/listed twice/);
    expect(await rowsOf()).toEqual([]);
  });
});
