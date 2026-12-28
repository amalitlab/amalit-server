/**
 * #9237: the four remaining `[host-key]` log lines (central uses, aborted transactions, a request's use, one use of a request)
 * name the identifiers, a fixed error class and, for a known Prisma request error, its code. Never the message, `meta`, another
 * property or the error object. Each case throws an error carrying a marker everywhere an error can carry text, and asserts the
 * marker appears nowhere in what was logged; handling is unchanged. No database: the failing client is a stub.
 * The #7006 follow-ups: the revoked-Proxy case covers every #7006 site and all four of these, and the helper's `P` and four digits shape is pinned.
 */
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { requestHostKeyUseStorage, type HeldHostKeyUse } from '../../../../shared/lib/requestHostKeyUse.js';
import { settleRequestHostKeyUses } from './hostKey.js';
import { hostKeyErrorDiagnostic } from './errorDiagnostic.js';
import { launchAfterTeamResume, launchForAssignment } from './launch.js';
import { sweepSessionEndRequests } from './sessionEnd.js';
import { sweepUnreportedHostOperations } from './settle.js';

const MARKER = 'SECRET-MARKER-9237';
const markedError = () => Object.assign(new Error(`boom ${MARKER}`), { meta: { query: MARKER }, extra: MARKER });
const markedPrismaError = () => new Prisma.PrismaClientKnownRequestError(`boom ${MARKER}`, { code: 'P2002', clientVersion: 'x', meta: { target: MARKER } });
const revoked = () => { const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); return proxy; };

const use = (action: string): HeldHostKeyUse => ({ root: 0, seq: 0, appKeyId: 'k', appId: 'a', hostId: 'h', action, operationId: null, count: null, refusedCode: null, xid: null });
const asDb = (stub: object) => stub as unknown as PrismaClient;
const logged = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
const text = (spy: ReturnType<typeof logged>) => spy.mock.calls.map((args) => args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 6 }))).join(' ')).join('\n');
const onlyStrings = (spy: ReturnType<typeof logged>) => spy.mock.calls.every((args) => args.every((a) => typeof a === 'string'));
afterEach(() => vi.restoreAllMocks());

/** Run a settlement as one request holding `uses` (and one started root field, for the central recorder). */
const settle = (db: PrismaClient, uses: HeldHostKeyUse[], answer?: Parameters<typeof settleRequestHostKeyUses>[1]) =>
  requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [], uses, rootFields: [{ ordinal: 0, key: 'x' }] }, () => settleRequestHostKeyUses(db, answer));

/** The four sites, each driven to its log line by a stub whose failing call throws `thrown`. */
const SITES: Array<[string, (thrown: () => unknown) => Promise<unknown>, string]> = [
  ['central uses', (t) => settle(asDb({ appKeyScope: { findFirst: async () => { throw t(); } }, $queryRaw: async () => { throw t(); } }), [], { key: { appKeyId: 'k', appId: 'a' }, refused: new Set() }), '[host-key] could not work out the answered root fields; none is recorded centrally:'],
  ['aborted transactions', (t) => settle(asDb({ $queryRaw: async () => { throw t(); }, hostKeyUse: { create: async () => ({}) } }), [{ ...use('read'), xid: '7' }]), '[host-key] could not tell which transactions aborted; their uses are kept:'],
  ['a request\'s use', (t) => settle(asDb({ hostKeyUse: { create: async () => { throw t(); } } }), [use('read')]), '[host-key] recording a request\'s use failed: read'],
  ['one use of a request', (t) => settle(asDb({ hostKeyUse: { create: async () => { throw Object.assign(t() as object, { message: `chk_host_key_uses ${MARKER}` }); } } }), [use('read'), use('issue')]), '[host-key] recording one use of a request failed; it is left out: issue'],
];

describe.each([['an Error', markedError, 'Error'], ['a known Prisma request error', markedPrismaError, 'PrismaClientKnownRequestError P2002']] as const)('#9237 the remaining host-key log lines carry no error detail (%s)', (_l, make, expected) => {
  it.each(SITES)('%s: resolves as before, logs the identifiers and the class only', async (_site, run, prefix) => {
    const spy = logged();
    await expect(run(make)).resolves.toBeUndefined();
    const out = text(spy);
    expect(out).not.toContain(MARKER);
    expect(out).toContain(`${prefix} ${expected}`);
    expect(onlyStrings(spy)).toBe(true);
  });
});

describe('#9237 the helper and the hostile thrown value', () => {
  it('only a known Prisma request error with a code of the P and four digits shape logs a code', () => {
    expect(hostKeyErrorDiagnostic(Object.assign(new Error('x'), { code: 'P9999' }))).toEqual(['Error']);
    expect(hostKeyErrorDiagnostic(markedPrismaError())).toEqual(['PrismaClientKnownRequestError', 'P2002']);
    for (const code of [MARKER, 'P20022', 'p2002', 'P202', `P2002 ${MARKER}`]) {
      expect(hostKeyErrorDiagnostic(new Prisma.PrismaClientKnownRequestError('x', { code, clientVersion: 'x' })), code).toEqual(['PrismaClientKnownRequestError']);
    }
  });

  it('handling is unchanged: a use is still written when the aborted-transaction read fails, and both uses are written one by one when the row is refused', async () => {
    logged();
    const kept = vi.fn(async () => ({}));
    await settle(asDb({ $queryRaw: async () => { throw markedError(); }, hostKeyUse: { create: kept } }), [{ ...use('read'), xid: '7' }]);
    expect(kept).toHaveBeenCalledTimes(1);
    const each = vi.fn(async (arg: { data: { actions: string[] } }) => { if (arg.data.actions.length > 1) throw Object.assign(markedError(), { message: `chk_host_key_uses ${MARKER}` }); return {}; });
    await settle(asDb({ hostKeyUse: { create: each } }), [use('read'), use('issue')]);
    expect(each.mock.calls.map(([a]) => a.data.actions.join(','))).toEqual(['read,issue', 'read', 'issue']);
  });

  it('a revoked Proxy thrown at every site of #7006 and #9237: handling is unchanged, the log names NonError', async () => {
    const spy = logged();
    await expect(launchForAssignment(asDb({ app: { findUnique: async () => { throw revoked(); } } }), { appId: 'a', taskId: 't', workerId: 'w' })).resolves.toBeNull();
    await expect(launchAfterTeamResume(asDb({ $queryRaw: async () => { throw revoked(); } }), 'a', new Date())).resolves.toEqual([]);
    await expect(sweepSessionEndRequests(asDb({ taskSessionEndRequest: { findMany: async () => [{ id: 'req1' }], findUnique: async () => { throw revoked(); } } }))).resolves.toBe(0);
    await expect(sweepUnreportedHostOperations(asDb({ $queryRaw: async () => [{ id: 'op1', appId: 'a' }], $transaction: async () => { throw revoked(); } }))).resolves.toBe(0);
    for (const [, run] of SITES.slice(0, 3)) await expect(run(revoked)).resolves.toBeUndefined();
    // The fourth site: the row is refused by an ordinary error (the catch reads its `message`), then each single write throws a revoked Proxy.
    let calls = 0;
    const fourth = asDb({ hostKeyUse: { create: async () => { throw calls++ === 0 ? new Error(`chk_host_key_uses ${MARKER}`) : revoked(); } } });
    await expect(settle(fourth, [use('read'), use('issue')])).resolves.toBeUndefined();
    expect(calls).toBe(3);
    const out = text(spy);
    for (const line of ['launching an assigned worker failed: a t w NonError', 'after a team pause was lifted failed: a NonError', 'resolving request failed: req1 NonError', 'unreported operation failed: op1 NonError',
      'none is recorded centrally: NonError', 'their uses are kept: NonError', "recording a request's use failed: read NonError", 'it is left out: issue NonError']) expect(out).toContain(line);
  });
});
