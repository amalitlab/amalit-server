/**
 * #7006: the four host-operation log lines (launch x2, session end, settle) name a fixed prefix, the identifiers, the error
 * class and a Prisma code. Never the message, `meta`, another property, the stack or the error itself. Each case throws an
 * error carrying a marker everywhere an error can carry text and asserts the marker appears nowhere in what was logged;
 * handling is unchanged. No database: the failing client is a stub.
 */
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { launchAfterTeamResume, launchForAssignment } from './launch.js';
import { sweepSessionEndRequests } from './sessionEnd.js';
import { sweepUnreportedHostOperations } from './settle.js';

const MARKER = 'SECRET-MARKER-7006';
const markedError = () => Object.assign(new Error(`boom ${MARKER}`), { meta: { query: MARKER }, extra: MARKER });
const markedPrismaError = () => new Prisma.PrismaClientKnownRequestError(`boom ${MARKER}`, { code: 'P2002', clientVersion: 'x', meta: { target: MARKER } });

const logged = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
const text = (spy: ReturnType<typeof logged>) => spy.mock.calls.map((args) => args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 6 }))).join(' ')).join('\n');
const onlyStrings = (spy: ReturnType<typeof logged>) => spy.mock.calls.every((args) => args.every((a) => typeof a === 'string'));
afterEach(() => vi.restoreAllMocks());

const asDb = (stub: object) => stub as unknown as PrismaClient;
const FAILING = [
  ['an Error', markedError, 'Error'],
  ['a known Prisma request error', markedPrismaError, 'PrismaClientKnownRequestError P2002'],
] as const;

describe.each(FAILING)('#7006 host-operation log lines carry no error detail (%s)', (_label, make, expected) => {
  it('launchForAssignment: returns null, logs the three identifiers and the class only', async () => {
    const spy = logged();
    const db = asDb({ app: { findUnique: async () => { throw make(); } } });
    await expect(launchForAssignment(db, { appId: 'app1', taskId: 'task1', workerId: 'worker1', family: 'claude' })).resolves.toBeNull();
    const out = text(spy);
    expect(out).not.toContain(MARKER);
    expect(out).not.toContain('claude');
    expect(out).toContain(`[host-launch] launching an assigned worker failed: app1 task1 worker1 ${expected}`);
    expect(onlyStrings(spy)).toBe(true);
  });

  it('launchAfterTeamResume: returns [], logs the appId and the class only', async () => {
    const spy = logged();
    const db = asDb({ $queryRaw: async () => { throw make(); } });
    await expect(launchAfterTeamResume(db, 'app1', new Date())).resolves.toEqual([]);
    const out = text(spy);
    expect(out).not.toContain(MARKER);
    expect(out).toContain(`[host-launch] starting workers after a team pause was lifted failed: app1 ${expected}`);
    expect(onlyStrings(spy)).toBe(true);
  });

  it('sweepSessionEndRequests: resolves 0 and goes on, logs the request id and the class only', async () => {
    const spy = logged();
    const db = asDb({ taskSessionEndRequest: { findMany: async () => [{ id: 'req1' }, { id: 'req2' }], findUnique: async () => { throw make(); } } });
    await expect(sweepSessionEndRequests(db)).resolves.toBe(0);
    const out = text(spy);
    expect(out).not.toContain(MARKER);
    expect(out).toContain(`[session-end] resolving request failed: req1 ${expected}`);
    expect(out).toContain(`[session-end] resolving request failed: req2 ${expected}`);
    expect(onlyStrings(spy)).toBe(true);
  });

  it('sweepUnreportedHostOperations: settles 0 and goes on, logs the operation id and the class only', async () => {
    const spy = logged();
    const db = asDb({ $queryRaw: async () => [{ id: 'op1', appId: 'app1' }, { id: 'op2', appId: 'app1' }], $transaction: async () => { throw make(); } });
    await expect(sweepUnreportedHostOperations(db)).resolves.toBe(0);
    const out = text(spy);
    expect(out).not.toContain(MARKER);
    expect(out).toContain(`[host-ops] settling an unreported operation failed: op1 ${expected}`);
    expect(out).toContain(`[host-ops] settling an unreported operation failed: op2 ${expected}`);
    expect(onlyStrings(spy)).toBe(true);
  });
});

describe('#7006 a hostile thrown value cannot turn a handled failure into a throw', () => {
  it('a revoked Proxy thrown at each site: handling is unchanged, the log names NonError', async () => {
    const spy = logged();
    const revoked = () => { const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); return proxy; };
    await expect(launchForAssignment(asDb({ app: { findUnique: async () => { throw revoked(); } } }), { appId: 'a', taskId: 't', workerId: 'w' })).resolves.toBeNull();
    await expect(sweepUnreportedHostOperations(asDb({ $queryRaw: async () => [{ id: 'op1', appId: 'a' }], $transaction: async () => { throw revoked(); } }))).resolves.toBe(0);
    expect(text(spy)).toContain('failed: op1 NonError');
  });
});
