/**
 * hadron-server#7555 (#7521 review follow-up; cor:agt:070:07, one call is one use) — the per-request host key use store holds
 * its transaction references per KIND: a row id, or a transaction id in a request that collects its uses, each asked of its
 * own counter. A late row id (`parkHostKeyUse` answers false once the uses were taken, so the caller writes its own row and
 * marks it) must never be counted as a transaction id, and neither kind may hide a use of the other that committed.
 */
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../../generated/prisma/index.js';
import {
  hostKeyDoorRecorded,
  markHostKeyTxRow,
  markHostKeyUsesCollected,
  parkHostKeyUse,
  requestHostKeyUseStorage,
  takeParkedHostKeyUses,
  type CommittedUseCounter,
  type RequestHostKeyUse,
} from '../lib/requestHostKeyUse.js';

const db = {} as PrismaClient;
const use = (xid: string) => ({ appKeyId: 'k', appId: 'a', hostId: 'h', action: 'read', operationId: null, count: 1, refusedCode: null, xid });
/** A counter that finds the ids in `committed`, and records what it was asked. */
const counter = (committed: string[]) => vi.fn<CommittedUseCounter>(async (_db, ids) => ids.filter((id) => committed.includes(id)).length);
const store = (): RequestHostKeyUse => ({ doorRecorded: false, txRows: [], settles: true });

describe('#7555: the store holds one reference kind per counter', () => {
  it('a held use of a committed transaction stands though a row id of the other kind was marked after the uses were taken', async () => {
    const xids = counter(['x1']);
    const rows = counter([]); // the late row's own transaction rolled back
    const recorded = await requestHostKeyUseStorage.run(store(), async () => {
      markHostKeyUsesCollected();
      expect(parkHostKeyUse(use('x1'), xids)).toBe(true);
      expect(takeParkedHostKeyUses()).toHaveLength(1);
      // The writer is told "not held" now, so it writes its own row and marks it.
      expect(parkHostKeyUse(use('x2'), xids)).toBe(false);
      markHostKeyTxRow('r1', rows);
      return hostKeyDoorRecorded(db);
    });
    expect(recorded).toBe(true);
    // Each counter is asked only about its own kind (the second is not asked at all once the first found a committed use).
    expect(xids.mock.calls.map((c) => c[1])).toEqual([['x1']]);
    expect(rows).not.toHaveBeenCalled();
  });

  it('a committed late row stands though the held use of the request rolled back', async () => {
    const recorded = await requestHostKeyUseStorage.run(store(), async () => {
      markHostKeyUsesCollected();
      parkHostKeyUse(use('x1'), counter([]));
      takeParkedHostKeyUses();
      markHostKeyTxRow('r1', counter(['r1']));
      return hostKeyDoorRecorded(db);
    });
    expect(recorded).toBe(true);
  });

  it('neither kind committed: not recorded, each counter asked once', async () => {
    const xids = counter([]);
    const rows = counter([]);
    const recorded = await requestHostKeyUseStorage.run(store(), async () => {
      markHostKeyUsesCollected();
      parkHostKeyUse(use('x1'), xids);
      parkHostKeyUse(use('x2'), xids);
      takeParkedHostKeyUses();
      markHostKeyTxRow('r1', rows);
      markHostKeyTxRow('r2', rows);
      return hostKeyDoorRecorded(db);
    });
    expect(recorded).toBe(false);
    expect(xids.mock.calls.map((c) => c[1])).toEqual([['x1', 'x2']]);
    expect(rows.mock.calls.map((c) => c[1])).toEqual([['r1', 'r2']]);
  });

  it('a row id marked first and a transaction id after are kept apart the same way', async () => {
    const recorded = await requestHostKeyUseStorage.run(store(), async () => {
      markHostKeyTxRow('r1', counter([]));
      markHostKeyUsesCollected();
      parkHostKeyUse(use('x1'), counter(['x1']));
      return hostKeyDoorRecorded(db);
    });
    expect(recorded).toBe(true);
  });

  it('a store with no reference asks no counter, and answers false (outside a request too)', async () => {
    const asked = counter(['x']);
    expect(await requestHostKeyUseStorage.run(store(), () => hostKeyDoorRecorded(db))).toBe(false);
    expect(asked).not.toHaveBeenCalled();
    expect(await hostKeyDoorRecorded(db)).toBe(false);
  });

  it('a use held apart stands without asking any counter', async () => {
    const asked = counter([]);
    const recorded = await requestHostKeyUseStorage.run(store(), async () => {
      markHostKeyUsesCollected();
      parkHostKeyUse({ ...use('x1'), xid: null }); // recorded apart: no transaction, no counter
      markHostKeyTxRow('r1', asked);
      return hostKeyDoorRecorded(db);
    });
    expect(recorded).toBe(true);
    expect(asked).not.toHaveBeenCalled();
  });

  it('#7668: marks filed under one counter make one group, so that counter is asked once for all of them', async () => {
    const shared = counter(['r2']);
    const recorded = await requestHostKeyUseStorage.run(store(), async () => {
      markHostKeyTxRow('r1', shared);
      markHostKeyTxRow('r2', shared);
      markHostKeyTxRow('r3', shared);
      expect(requestHostKeyUseStorage.getStore()!.txRows).toEqual([{ ids: ['r1', 'r2', 'r3'], count: shared }]);
      return hostKeyDoorRecorded(db);
    });
    expect(recorded).toBe(true);
    expect(shared.mock.calls.map((c) => c[1])).toEqual([['r1', 'r2', 'r3']]);
  });

  it('#7668: a counter that rejects in the first group ends the check, and a committed use in a later group is not read', async () => {
    // Pins today's behaviour: the check fails (the caller then writes its own row, so a use is over-counted, never under-counted).
    const failing = vi.fn<CommittedUseCounter>(async () => {
      throw new Error('count failed');
    });
    const later = counter(['x1']);
    await requestHostKeyUseStorage.run(store(), async () => {
      markHostKeyTxRow('r1', failing);
      markHostKeyUsesCollected();
      parkHostKeyUse(use('x1'), later);
      await expect(hostKeyDoorRecorded(db)).rejects.toThrow('count failed');
    });
    expect(failing).toHaveBeenCalledTimes(1);
    expect(later).not.toHaveBeenCalled();
  });
});
