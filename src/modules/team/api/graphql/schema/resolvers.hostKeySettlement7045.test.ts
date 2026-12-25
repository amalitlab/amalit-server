/**
 * #7045 slice A (cor:agt:070:07): the two settlement follow-ups of #7026.
 * F1: a signing field with no GraphQL operation around it parks nothing (nothing would settle it, and it records none of its
 * own), while `AgentTask.clonedFrom` there still records for itself. F3: the operation's end asks ONE count for every use
 * row written in a call's own transaction, not one per row.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { hostKeyDoorRecorded, markHostKeyUsesHeld, requestHostKeyUseStorage } from '../../../../../shared/lib/requestHostKeyUse.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { dropTestActions, seedWorld, type World } from '../../../../platform/lib/grants/grantFixtures3668.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { settleSigningFieldUse, signingFieldReadCall } from '../../../../core/api/graphql/schema/signingKeyUse5815.js';
import { recordHostKeyUse } from '../../../lib/hostOperations/hostKey.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;

let w: World;
let manager: { id: string };
let keyId: string;

const ctxFor = (): Context => ({ workerCredential: null, db, appId: w.appId, appKeyId: keyId, organizationId: w.orgId, roles: [] }) as Context;
const rows = async () =>
  (await db.hostKeyUse.findMany({ where: { appKeyId: keyId }, orderBy: [{ usedAt: 'asc' }, { id: 'asc' }] })).map((r) => [r.action, r.count, r.refusedCode]);
const store = () => ({ doorRecorded: false, txRows: [], settles: true });

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  manager = { id: w.userId };
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: manager.id, role: 'ADMIN' } });
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  keyId = (await db.appKey.create({ data: { id: generateId(), appId: w.appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: 'orca1' }, select: { id: true } })).id;
  await joinHostForKey(db, keyId, 'orca1');
  await M.grantAppKeyScope({}, { id: keyId, scope: 'host:operate', hostId: 'orca1' }, { db, userId: manager.id, roles: ['READER'] } as Context);
});
afterAll(async () => {
  await cleanDb(db);
  await dropTestActions();
});

describe('#7045 F1: with no operation, a field parks nothing', () => {
  it('a signing field outside a GraphQL request answers and writes no row, however often it is settled', async () => {
    const ctx = ctxFor();
    await expect(signingFieldReadCall(ctx, async () => 'a')).resolves.toBe('a');
    await settleSigningFieldUse(ctx);
    expect(await rows()).toEqual([]);
  });

  it('a store with no settling plugin is no operation either', async () => {
    const ctx = ctxFor();
    await requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [] }, async () => {
      await signingFieldReadCall(ctx, async () => 'a');
      await settleSigningFieldUse(ctx);
    });
    expect(await rows()).toEqual([]);
  });

  it('keep green: clonedFrom outside a GraphQL request still writes exactly one use row', async () => {
    const actor = { db, userId: manager.id, roles: ['READER'] } as Context;
    const mk = async (title: string) => {
      const made = await M.createAgentTask({}, { input: { appRef: w.appId, title, closeSessionWhenDone: false } }, actor);
      return (made.id ?? made.task?.id) as string;
    };
    const source = await mk('source');
    const clone = await db.agentTask.update({ where: { id: await mk('clone') }, data: { clonedFromId: source } });
    const out = await (resolvers as any).AgentTask.clonedFrom(clone, {}, ctxFor());
    expect(out?.id).toBe(source);
    expect(await rows()).toEqual([['read', 1, null]]);
  });
});

describe('#7045 F3: one count for every transaction-written row', () => {
  const record = () => db.$transaction((tx) => recordHostKeyUse(tx, { appKeyId: keyId, appId: w.appId, hostId: 'orca1' }, 'read', { count: 1 }));
  const rolledBack = () =>
    db.$transaction(async (tx) => {
      await recordHostKeyUse(tx, { appKeyId: keyId, appId: w.appId, hostId: 'orca1' }, 'read', { count: 1 });
      throw new Error('rollback');
    }).catch(() => undefined);
  const check = async (calls: Array<() => Promise<unknown>>, holding = false) =>
    requestHostKeyUseStorage.run(store(), async () => {
      if (holding) markHostKeyUsesHeld(); // #6234: what a GraphQL request does: the uses are held, not written
      for (const call of calls) await call();
      // A written row is asked for by `count`, a held use by its transaction's status: one query either way.
      const spy = holding ? vi.spyOn(db, '$queryRaw') : vi.spyOn(db.hostKeyUse, 'count');
      try {
        return { recorded: await hostKeyDoorRecorded(db), queries: spy.mock.calls.length };
      } finally {
        spy.mockRestore();
      }
    });

  it('three recorded calls are checked with one query', async () => {
    expect(await check([record, record, record])).toEqual({ recorded: true, queries: 1 });
  });
  it('one committed row among rolled-back ones is recorded, with one query', async () => {
    expect(await check([rolledBack, record, rolledBack])).toEqual({ recorded: true, queries: 1 });
  });
  it('#7555: one committed held use among rolled-back ones is recorded, with one query', async () => {
    expect(await check([rolledBack, record, rolledBack], true)).toEqual({ recorded: true, queries: 1 });
  });
  it('rows that all rolled back are not recorded', async () => {
    expect(await check([rolledBack, rolledBack])).toEqual({ recorded: false, queries: 1 });
  });
  it('#6234: three held uses are checked with one query', async () => {
    expect(await check([record, record, record], true)).toEqual({ recorded: true, queries: 1 });
    expect(await rows()).toEqual([]); // held for the request's one row, none written by the call
  });
  it('#6234: held uses that all rolled back are not recorded, with one query', async () => {
    expect(await check([rolledBack, rolledBack], true)).toEqual({ recorded: false, queries: 1 });
  });
  it('no transaction row asks nothing', async () => {
    expect(await check([])).toEqual({ recorded: false, queries: 0 });
  });
});
