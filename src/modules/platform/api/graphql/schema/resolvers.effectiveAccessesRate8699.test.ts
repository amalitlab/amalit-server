/**
 * #8699 (cor:api:260:02, QAET = A, scenario S6): `effectiveAccesses` is a weighted operation in the `FAN_OUT_READS` class.
 * An admitted call spends N from the user's budget and N from the address's, N = the resources it NAMES (an absent or
 * unopenable entry costs the same as one that resolves). A call refused before any work (over the cap, or a whole-call
 * FORBIDDEN) spends one. The single form `effectiveAccess` is not charged, as before.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { RATE_WINDOW_TEST_TIMEOUT_MS, withinOneRateWindow } from '../../../../../shared/test/rateWindow.js';
import { seedRateConfig } from '../../../../auth/lib/rateLimit/index.js';
import { transportRateIdentity } from '../../../../auth/lib/rateLimit/identity.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { EFFECTIVE_ACCESSES_MAX } from './resolvers.query.effectiveAccess.js';

const Q = resolvers.Query as unknown as {
  effectiveAccess: (p: unknown, a: { user: string; resource: string }, c: Context) => Promise<unknown>;
  effectiveAccesses: (p: unknown, a: { user: string; resources: string[] }, c: Context) => Promise<unknown[]>;
};
const ADDRESS = '203.0.113.7';
let reader: string, other: string;
const KNOW = 'hrn:mem:o8699.test:know';
/** `n` names that resolve to nothing: each is that entry's null, and costs what a resolving one costs. */
const absent = (n: number) => Array.from({ length: n }, (_, i) => `hrn:mem:o8699.test:nope-${i}`);

/** The caller as the GraphQL endpoint builds it: a user, and the trusted client address its limiter identity carries. */
const ctx = (userId: string): Context =>
  ({ db, userId, roles: ['READER'], workerCredential: null, limiterIdentity: transportRateIdentity({ userId } as never, ADDRESS) }) as unknown as Context;

/** What this window's FAN_OUT_READS buckets hold, per dimension (each dimension's aliases hold the same count). */
async function spent(): Promise<{ principal: bigint; ip: bigint }> {
  const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: 'FAN_OUT_READS' }, select: { dimension: true, used: true } });
  const max = (dim: string) => rows.filter((r) => r.dimension === dim).reduce((m, r) => (r.used > m ? r.used : m), 0n);
  return { principal: max('principal'), ip: max('ip') };
}

async function code(p: Promise<unknown>): Promise<string | undefined> {
  try { await p; return undefined; } catch (e) { return (e as { extensions?: { code?: string } }).extensions?.code; }
}

beforeEach(async () => {
  await cleanDb(db);
  await db.$transaction(seedRateConfig);
  const org = (await db.organization.create({ data: { name: 'O', urn: 'o8699.test' } })).id;
  reader = (await db.user.create({ data: { id: generateId(), handle: 'rd8699', roles: ['READER'] } })).id;
  other = (await db.user.create({ data: { id: generateId(), handle: 'ot8699', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org, userId: reader, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: org, userId: other, role: 'READER' } });
  await db.memory.create({ data: { name: 'know', urn: 'o8699.test:know', organizationId: org, class: 'knowledge', visibility: 'ORGANIZATION' } });
  await withinOneRateWindow(db, 'FAN_OUT_READS');
});

describe('#8699 effectiveAccesses spends one unit per resource it names', () => {
  it('one resource named: one from the user\'s budget and one from the address\'s', async () => {
    await Q.effectiveAccesses(null, { user: reader, resources: [KNOW] }, ctx(reader));
    expect(await spent()).toEqual({ principal: 1n, ip: 1n });
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it(`${EFFECTIVE_ACCESSES_MAX} resources named, nearly all absent: ${EFFECTIVE_ACCESSES_MAX} from each budget`, async () => {
    const answers = await Q.effectiveAccesses(null, { user: reader, resources: [KNOW, ...absent(EFFECTIVE_ACCESSES_MAX - 1)] }, ctx(reader));
    expect(answers.filter((a) => a === null)).toHaveLength(EFFECTIVE_ACCESSES_MAX - 1);
    expect(await spent()).toEqual({ principal: BigInt(EFFECTIVE_ACCESSES_MAX), ip: BigInt(EFFECTIVE_ACCESSES_MAX) });
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a name given twice is named twice: two units', async () => {
    await Q.effectiveAccesses(null, { user: reader, resources: [KNOW, KNOW] }, ctx(reader));
    expect(await spent()).toEqual({ principal: 2n, ip: 2n });
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it(`${EFFECTIVE_ACCESSES_MAX + 1} names: refused BAD_USER_INPUT before any work, and one unit spent`, async () => {
    expect(await code(Q.effectiveAccesses(null, { user: reader, resources: absent(EFFECTIVE_ACCESSES_MAX + 1) }, ctx(reader)))).toBe('BAD_USER_INPUT');
    expect(await spent()).toEqual({ principal: 1n, ip: 1n });
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a whole-call FORBIDDEN spends one unit, however many resources it names', async () => {
    // A READER may not audit another person: the caller gate refuses the whole call.
    expect(await code(Q.effectiveAccesses(null, { user: other, resources: [KNOW, ...absent(20)] }, ctx(reader)))).toBe('FORBIDDEN');
    expect(await spent()).toEqual({ principal: 1n, ip: 1n });
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('the single form effectiveAccess spends nothing, as before', async () => {
    await Q.effectiveAccess(null, { user: reader, resource: KNOW }, ctx(reader));
    expect(await spent()).toEqual({ principal: 0n, ip: 0n });
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#8699 a call over the budget', () => {
  it('a caller with no budget left is refused RATE_LIMITED, spends nothing more, and reads no resource', async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'FAN_OUT_READS' }, data: { principalLimit: 3, enforcementMode: 'ENFORCING' } });
    await Q.effectiveAccesses(null, { user: reader, resources: [KNOW, ...absent(2)] }, ctx(reader));
    expect(await spent()).toEqual({ principal: 3n, ip: 3n });
    let memoryReads = 0;
    const counted = new Proxy(db, { get(t, k, r) { if (k === 'memory') memoryReads++; return Reflect.get(t, k, r); } });
    const c = { ...ctx(reader), db: counted } as unknown as Context;
    expect(await code(Q.effectiveAccesses(null, { user: reader, resources: [KNOW] }, c))).toBe('RATE_LIMITED');
    expect(memoryReads).toBe(0);
    expect(await spent()).toEqual({ principal: 3n, ip: 3n });
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a caller with budget for the entry but not for the rest is refused RATE_LIMITED before any answer', async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'FAN_OUT_READS' }, data: { principalLimit: 2, enforcementMode: 'ENFORCING' } });
    await Q.effectiveAccesses(null, { user: reader, resources: [KNOW] }, ctx(reader));
    // One unit used of two: the entry charge is admitted, the remaining 9 of the 10 named are not.
    expect(await code(Q.effectiveAccesses(null, { user: reader, resources: [KNOW, ...absent(9)] }, ctx(reader)))).toBe('RATE_LIMITED');
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});
