/**
 * #6234 (cor:agt:070:07; QEG-QEJ, all A): the request's one host-key use row, settled by `settleRequestHostKeyUses` inside an
 * opened request store, through the helpers the doors use: root-field order (not finishing order), a transaction's use
 * counted only if it committed, every operation listed (Peter, team chat #193317), and the CHECKs on the two lists. The
 * HTTP pins are in `resolvers.hostKeyUsePerRequest6234.test.ts`.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { dropTestActions, seedWorld, type World } from '../../../../platform/lib/grants/grantFixtures3668.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { markHostKeyUsesCollected, requestHostKeyUseStorage, rootFieldsFinished, withRootFieldOrdinals } from '../../../../../shared/lib/requestHostKeyUse.js';
import { signingFieldUsePlugin } from '../../../../core/api/graphql/signingFieldUsePlugin.js';
import { hostKeyUsePlugin } from '../hostKeyUsePlugin.js';
import { hostOfKeyForRecord, recordHostKeyUse, recordHostKeyUseApart, settleRequestHostKeyUses } from '../../../lib/hostOperations/hostKey.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const R = resolvers as any;
let w: World;
let hostKeyId: string;

afterAll(async () => {
  await cleanDb(db);
  await dropTestActions();
});

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: w.userId, role: 'ADMIN' } });
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  hostKeyId = (await db.appKey.create({ data: { id: generateId(), appId: w.appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: 'orca1' }, select: { id: true } })).id;
  await joinHostForKey(db, hostKeyId, 'orca1');
  await R.Mutation.grantAppKeyScope({}, { id: hostKeyId, scope: 'host:operate', hostId: 'orca1' }, { db, userId: w.userId, roles: ['READER'] } as Context);
});

type Row = { action: string; actions: string[] | null; count: number | null; refusedCode: string | null; operationId: string | null; operationIds: string[] | null };
const rows = async (): Promise<Row[]> =>
  (await db.hostKeyUse.findMany({ where: { appKeyId: hostKeyId }, orderBy: [{ usedAt: 'asc' }, { id: 'asc' }] }))
    .map((r) => ({ action: r.action, actions: r.actions, count: r.count, refusedCode: r.refusedCode, operationId: r.operationId, operationIds: r.operationIds }));
const shape = (r: Row) => [r.action, r.actions, r.count, r.refusedCode];

/** The settlement itself, inside one opened request store, through the helpers the doors use. */
describe('#6234 the request\'s one row: order, transactions and operations', () => {
  const key = () => ({ appKeyId: hostKeyId, appId: w.appId });
  const inCollectingRequest = <T>(fn: () => Promise<T>) =>
    requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [], settles: true }, async () => {
      markHostKeyUsesCollected();
      const out = await fn();
      await settleRequestHostKeyUses(db);
      return out;
    });

  it('8a: root-field order, not finishing order: the first root\'s refusal wins even when it is written last', async () => {
    const wrapped = withRootFieldOrdinals({
      Query: {
        slow: async () => { await new Promise((r) => setTimeout(r, 60)); await recordHostKeyUseApart(db, key(), 'read', { refusedCode: 'FIRST_ROOT' }); },
        fast: async () => { await recordHostKeyUseApart(db, key(), 'signing', { refusedCode: 'SECOND_ROOT' }); },
      },
    }) as { Query: { slow: () => Promise<void>; fast: () => Promise<void> } };
    await inCollectingRequest(async () => { await Promise.all([wrapped.Query.slow(), wrapped.Query.fast()]); });
    expect((await rows()).map(shape)).toEqual([['read', ['read', 'signing'], null, 'FIRST_ROOT']]);
  });

  it('8b: a use recorded in a transaction counts only if it committed: a rolled-back try adds nothing, its retry counts once', async () => {
    const hostId = (await hostOfKeyForRecord(db, key()))!;
    await inCollectingRequest(async () => {
      await db.$transaction(async (tx) => { await recordHostKeyUse(tx, { ...key(), hostId }, 'collect', { count: 5 }); throw new Error('deadlock'); }).catch(() => undefined);
      await db.$transaction((tx) => recordHostKeyUse(tx, { ...key(), hostId }, 'collect', { count: 2 }));
      expect(await rows()).toEqual([]); // held for the request's end, not written in the transaction
      await recordHostKeyUseApart(db, key(), 'read', { count: 1 });
    });
    expect((await rows()).map(shape)).toEqual([['collect', ['collect', 'read'], 3, null]]);
  });

  it('8c: every operation the request named is listed, first first, no repeats, and operationId is the first', async () => {
    const [o1, o2] = [generateId(), generateId()];
    await inCollectingRequest(async () => {
      await recordHostKeyUseApart(db, key(), 'read', { count: 1 });
      await recordHostKeyUseApart(db, key(), 'report', { operationId: o1, refusedCode: 'HOST_OPERATION_NOT_FOUND' });
      await recordHostKeyUseApart(db, key(), 'report', { operationId: o2, refusedCode: 'HOST_OPERATION_NOT_FOUND' });
      await recordHostKeyUseApart(db, key(), 'report', { operationId: o1, refusedCode: 'HOST_OPERATION_NOT_FOUND' });
    });
    const [row] = await rows();
    expect(row).toEqual({ action: 'read', actions: ['read', 'report'], count: 1, refusedCode: 'HOST_OPERATION_NOT_FOUND', operationId: o1, operationIds: [o1, o2] });
  });

  it('8d: nothing held, nothing written; a store whose plugin did not start (no collecting) writes each use itself, as before', async () => {
    await inCollectingRequest(async () => undefined);
    expect(await rows()).toEqual([]);
    await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [], settles: true }, async () => {
      await recordHostKeyUseApart(db, key(), 'read', { count: 1 });
      await recordHostKeyUseApart(db, key(), 'read', { count: 2 });
    });
    expect((await rows()).map((r) => [r.action, r.actions, r.count])).toEqual([['read', [], 1], ['read', [], 2]]); // written by the door, no list (NULL, read back as [])
  });

  it('8f: a use that arrives after the request\'s row was written is written on its own, never lost (the backstop)', async () => {
    await inCollectingRequest(async () => { await recordHostKeyUseApart(db, key(), 'read', { count: 1 }); });
    const store = { doorRecorded: false, txRows: [], settles: true };
    await requestHostKeyUseStorage.run(store, async () => {
      markHostKeyUsesCollected();
      await recordHostKeyUseApart(db, key(), 'read', { count: 2 });
      await settleRequestHostKeyUses(db);
      await recordHostKeyUseApart(db, key(), 'signing', { refusedCode: 'LATE' }); // a root still running when the row went
    });
    expect((await rows()).map(shape)).toEqual([['read', ['read'], 1, null], ['read', ['read'], 2, null], ['signing', [], null, 'LATE']]);
  });

  it('9a (blind P2-1): a root field that starts while the earlier ones are awaited is waited for too', async () => {
    let lateDone = false;
    const late = async () => { await new Promise((r) => setTimeout(r, 60)); lateDone = true; };
    const wrapped = withRootFieldOrdinals({
      Query: { late, first: async () => { await new Promise((r) => setTimeout(r, 20)); void wrapped.Query.late(); } },
    }) as { Query: { late: () => Promise<void>; first: () => Promise<void> } };
    await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [] }, async () => {
      void wrapped.Query.first();
      await rootFieldsFinished();
      expect(lateDone).toBe(true);
    });
  });

  it('9b (blind P2-2): a signing step that throws still leaves the request\'s row, and the error still surfaces', async () => {
    const boom = new Error('signing settlement failed');
    const spy = vi.spyOn(signingFieldUsePlugin, 'requestDidStart').mockResolvedValue({ willSendResponse: async () => { throw boom; } });
    try {
      await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [] }, async () => {
        const listener = await hostKeyUsePlugin.requestDidStart!({} as never);
        await recordHostKeyUseApart(db, key(), 'read', { count: 4 });
        await expect(listener!.willSendResponse!({ contextValue: { db } } as never)).rejects.toBe(boom);
      });
    } finally {
      spy.mockRestore();
    }
    expect((await rows()).map(shape)).toEqual([['read', ['read'], 4, null]]);
  });

  it('9c (blind P2-3): every hook of the signing listener is kept, not only willSendResponse', async () => {
    const executionDidStart = vi.fn();
    const spy = vi.spyOn(signingFieldUsePlugin, 'requestDidStart').mockResolvedValue({ executionDidStart, willSendResponse: async () => undefined });
    try {
      await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [] }, async () => {
        const listener = await hostKeyUsePlugin.requestDidStart!({} as never);
        expect(listener!.executionDidStart).toBe(executionDidStart);
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('8e: the CHECK refuses a list that does not lead with action/operation_id, repeats, or names an unknown action', async () => {
    const hostId = (await hostOfKeyForRecord(db, key()))!;
    const mk = (data: Record<string, unknown>) => db.hostKeyUse.create({ data: { id: generateId(), appKeyId: hostKeyId, appId: w.appId, hostId, ...data } as any });
    await expect(mk({ action: 'read', actions: ['signing', 'read'] })).rejects.toThrow(/chk_host_key_uses_actions/);
    await expect(mk({ action: 'read', actions: ['read', 'read'] })).rejects.toThrow(/chk_host_key_uses_actions/);
    await expect(mk({ action: 'read', actions: ['read', 'shell'] })).rejects.toThrow(/chk_host_key_uses_actions/);
    await expect(mk({ action: 'read', actions: ['read', 'report'], operationId: 'a', operationIds: ['b', 'a'] })).rejects.toThrow(/chk_host_key_uses_actions/);
    await expect(mk({ action: 'read', actions: ['read', 'signing'], operationId: 'a', operationIds: ['a'] })).rejects.toThrow(/chk_host_key_uses_actions/);
    await expect(mk({ action: 'read', operationIds: ['a'] })).rejects.toThrow(/chk_host_key_uses_actions/);
    // a row of one action keeps every per-action rule: a counted task_write is still refused
    await expect(mk({ action: 'task_write', actions: ['task_write'], refusedCode: 'FORBIDDEN', count: 3 })).rejects.toThrow(/chk_host_key_uses_shape/);
    // a row of several: a refused task_write beside a counted read is the ruled shape (QEH, QEI)
    await expect(mk({ action: 'task_write', actions: ['task_write', 'read'], refusedCode: 'FORBIDDEN', count: 3 })).resolves.toBeTruthy();
  });
});

