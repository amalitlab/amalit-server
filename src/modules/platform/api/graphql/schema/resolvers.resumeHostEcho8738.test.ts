/**
 * #8738 (split from #8647; decision: strip on output) - the SESSION_DRIVEN_ELSEWHERE refusal echoes the stored host with
 * every C0 and C1 control character and U+2028/U+2029 replaced by a space, then trimmed, in `extensions.drivenFrom` and in
 * the message. Output only: the stored value and the comparison are as #8433/#8544 left them, and the driver the refusal
 * shows still names the driver when sent back as `expectedDrivenFrom` (#8673).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { hostAsShown, HOST_CONTROL_ONLY } from '../../../lib/ownWorkerSessions.js';

const M = resolvers.Mutation as any;
const ctx = (userId?: string, appId?: string): Context => ({ db, userId, appId, roles: ['READER'] }) as Context;

async function refusal(p: Promise<unknown>): Promise<GraphQLError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    return e as GraphQLError;
  }
  throw new Error('expected a refusal');
}

let app: { id: string; urn: string };
let holder: string;
let other: string;
let ada: string;

const start = (userId: string, workerRef: string, extra: Record<string, unknown> = {}) =>
  M.startSession({}, { input: { id: generateId(), tool: 'claude-code', appRef: app.id, workerRef, plan: 'work', ...extra } }, ctx(userId));
const claim = (userId: string, sessionId: string) => M.createResumeClaim({}, { sessionId }, ctx(userId));
const resume = (c: Context, input?: Record<string, unknown>) => M.resumeSession({}, { input: input ?? null }, c);
const row = (id: string) => db.session.findUniqueOrThrow({ where: { id } });
const claimRow = (sessionId: string) => db.resumeClaim.findFirstOrThrow({ where: { sessionId }, orderBy: { issuedAt: 'desc' } });
const lastDriven = async (id: string): Promise<string | null> =>
  (await db.$queryRaw<Array<{ h: string | null }>>`SELECT last_driven_from_host AS h FROM sessions WHERE id = ${id}`)[0]!.h;
const DAY = 24 * 60 * 60 * 1000;

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const u = (k: number, name: string) =>
    db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `r8738-${name}-${n}`, roles: ['READER'] }, select: { id: true } }).then((r) => r.id);
  const admin = await u(91, 'admin');
  holder = await u(92, 'holder');
  other = await u(93, 'other');
  const org = await db.organization.create({ data: { name: 'Tenant', urn: `r8738-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  const agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  await db.appMember.create({ data: { appId: app.id, userId: holder, role: 'member' } });
  await db.appMember.create({ data: { appId: app.id, userId: other, role: 'member' } });
  ada = await db.worker.create({ data: { appId: app.id, agentId, name: 'Ada', slug: 'ada', signature: '', trailer: '' }, select: { id: true } }).then((r) => r.id);
  await serveEveryAgent(db); // #2712: binds are served the Agent's boot prompt
});

const RAW = 'a\nb\u001b[31mc';
const SHOWN = 'a b [31mc';

describe('the refusal echoes the stored host without control characters (#8738)', () => {
  it('echoes "a\\nb ESC[31mc" as "a b [31mc" in the extension and the message; the stored value is as given', async () => {
    const s = await start(holder, ada, { host: RAW });
    const e = await refusal(resume(ctx(holder), { host: 'host-b' }));
    expect(e.extensions.code).toBe('SESSION_DRIVEN_ELSEWHERE');
    expect(e.extensions.drivenFrom).toBe(SHOWN);
    expect(e.message).toContain(`(${SHOWN})`);
    expect(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(e.message)).toBe(false);
    expect((await row(s.id)).host).toBe(RAW);
    expect(await lastDriven(s.id)).toBeNull();
  });

  it('replaces each C0, C1, DEL, U+2028 and U+2029 character, keeps ordinary text and trims', async () => {
    const stored = '\u2028 h\u0007o\u0085s\u007ft\r\u2029-1 \u009f';
    await start(holder, ada, { host: stored });
    const e = await refusal(resume(ctx(holder), { host: 'host-b' }));
    expect(e.extensions.drivenFrom).toBe('h o s t  -1');
  });

  it('echoes a plain host unchanged', async () => {
    await start(holder, ada, { host: 'host-a.example.test' });
    const e = await refusal(resume(ctx(holder), { host: 'host-b' }));
    expect(e.extensions.drivenFrom).toBe('host-a.example.test');
  });

  it('keeps the comparison on the stored value: the same stored host passes and is not rewritten', async () => {
    const s = await start(holder, ada, { host: RAW });
    expect((await resume(ctx(holder), { host: RAW })).outcome).toBe('RESUMED');
    expect(await lastDriven(s.id)).toBe(RAW);
    expect(await row(s.id)).toMatchObject({ host: RAW });
  });

  it('the host shown can be sent back as expectedDrivenFrom with force and the takeover passes', async () => {
    const s = await start(holder, ada, { host: RAW });
    const shown = (await refusal(resume(ctx(holder), { host: 'host-b' }))).extensions.drivenFrom;
    const r = await resume(ctx(holder), { host: 'host-b', force: true, expectedDrivenFrom: shown });
    expect(r.outcome).toBe('RESUMED');
    expect(await lastDriven(s.id)).toBe('host-b');
  });

  it('a stale expectedDrivenFrom still refuses, and the refusal shows the cleaned current driver', async () => {
    await start(holder, ada, { host: RAW });
    const e = await refusal(resume(ctx(holder), { host: 'host-b', force: true, expectedDrivenFrom: 'host-z' }));
    expect(e.extensions).toMatchObject({ code: 'SESSION_DRIVEN_ELSEWHERE', drivenFrom: SHOWN });
    expect(e.message).toContain(`last driven from ${SHOWN}.`);
    expect(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(e.message)).toBe(false);
  });

  it('only the exact shown form or the exact stored form names the driver: a prefix, a suffix or a longer text does not', async () => {
    await start(holder, ada, { host: RAW });
    for (const expectedDrivenFrom of ['a b', SHOWN.slice(0, -1), `${SHOWN}x`, `x${SHOWN}`, 'a']) {
      const e = await refusal(resume(ctx(holder), { host: 'host-b', force: true, expectedDrivenFrom }));
      expect(e.extensions, expectedDrivenFrom).toMatchObject({ code: 'SESSION_DRIVEN_ELSEWHERE', drivenFrom: SHOWN });
    }
  });

  it('a host of only control characters shows as a marker, never as nothing, and the marker can be sent back', async () => {
    const s = await start(holder, ada, { host: '\u001b\u0007' });
    const e = await refusal(resume(ctx(holder), { host: 'host-b' }));
    expect(e.extensions.drivenFrom).toBe(HOST_CONTROL_ONLY);
    expect(e.message).toContain(`(${HOST_CONTROL_ONLY})`);
    expect((await resume(ctx(holder), { host: 'host-b', force: true, expectedDrivenFrom: HOST_CONTROL_ONLY })).outcome).toBe('RESUMED');
    expect(await lastDriven(s.id)).toBe('host-b');
  });

  it('the raw stored value still names the driver as before, and two stored hosts that clean alike both match the shown form', async () => {
    await start(holder, ada, { host: RAW });
    expect((await resume(ctx(holder), { host: 'host-b', force: true, expectedDrivenFrom: RAW })).outcome).toBe('RESUMED');
    await M.endSession({}, { id: (await db.session.findFirstOrThrow({ where: { host: RAW } })).id }, ctx(holder));
    await start(holder, ada, { host: 'a b [31mc' });
    expect((await resume(ctx(holder), { host: 'host-c', force: true, expectedDrivenFrom: SHOWN })).outcome).toBe('RESUMED');
  });
});

describe('hostAsShown (#8738)', () => {
  const isControl = (c: number) => c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;
  it('replaces exactly the C0, DEL, C1, U+2028 and U+2029 characters, one space each', () => {
    for (let c = 0; c <= 0xa1; c++) {
      const ch = String.fromCharCode(c);
      expect(hostAsShown(`x${ch}y`), `U+${c.toString(16)}`).toBe(isControl(c) ? 'x y' : `x${ch}y`);
    }
    for (const c of [0x2028, 0x2029]) expect(hostAsShown(`x${String.fromCharCode(c)}y`)).toBe('x y');
    for (const c of [0x20, 0x7e, 0xa0, 0xa1, 0x2027, 0x202a]) expect(hostAsShown(`x${String.fromCharCode(c)}y`)).toBe(`x${String.fromCharCode(c)}y`);
  });
  it('trims, keeps a plain host, and shows an all-control host as the marker', () => {
    expect(hostAsShown('  host-a  ')).toBe('host-a');
    expect(hostAsShown('host-a.example.test')).toBe('host-a.example.test');
    expect(hostAsShown('\u0001\u2028')).toBe(HOST_CONTROL_ONLY);
  });
});
