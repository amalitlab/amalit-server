/**
 * #6405 (grants slice 1; cor:acl:140:03, the use-recording door): `hadron_record_grant_use` on the MCP surface. The judging is pinned
 * against the library and GraphQL (recordUse6405.test.ts, resolvers.grantUse6405.test.ts); this covers the SURFACE: the tool exists
 * exactly where signing is switched on, it is a gated writer that takes the caller's `session`, a worker session reaches the same door
 * and records, and a refusal carries the door's code with the one concealing answer for a caller that is not a worker session.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';


import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
import { requestActorStorage } from '../../../shared/lib/requestActor.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { upsertPlatformActions } from '../lib/grants/actions.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';
import { startWorkerSessionGql } from '../test/startWorkerSessionGql.js';
import { DB_NOW, dropTestActions, insertGrantUnguarded, raw, seedWorld, type World } from '../lib/grants/grantFixtures3668.js';

const TOOL = 'hadron_record_grant_use';
const TERMS = { target: 'logs', 'query-shape': 'counts' };
const authOf = (userId: string) => ({ userId, appId: w.appId, roles: ['READER'], clientId: `user:${userId}` }) as AuthContext;
const mcp = (userId: string) => createTestableMcpServer(authOf(userId), { sessionId: `ss-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
const text = (r: { content: Array<{ text: string }> }) => r.content[0].text;
const code = (t: string) => /^\[([a-z_]+)\]/.exec(t)?.[1].toUpperCase() ?? 'NO_ERROR';

let w: World;
let session: string;
const grant = () => insertGrantUnguarded(w, {
  user_id: null, worker_id: w.workerId, action: 'prod.read', action_values: TERMS, max_uses: 1,
  activated_at: raw(`${DB_NOW} - interval '1 minute'`), starts_at: raw(`${DB_NOW} - interval '1 minute'`), expires_at: raw(`${DB_NOW} + interval '1 hour'`),
});

beforeEach(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  await cleanDb(db);
  w = await seedWorld();
  await upsertPlatformActions(db);
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: w.userId, role: 'CONTRIBUTOR' } });
  await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
  await db.worker.update({ where: { id: w.workerId }, data: { heldByUserId: w.userId } });
  await serveAgentBootPrompt(db, w.agentId, 'Test boot prompt.');
  await db.session.deleteMany({ where: { workerId: w.workerId } }); // the fixture's own session would hold the worker
  session = await startWorkerSessionGql({ workerRef: w.workerId, userId: w.userId, appId: w.appId });
});
afterAll(async () => { await cleanDb(db); await dropTestActions(); vi.unstubAllEnvs(); });

describe('hadron_record_grant_use (#6405)', () => {
  it('is on the surface exactly where signing is on, as a gated writer that also takes grant, values and detail', () => {
    const s = mcp(w.userId);
    expect(s.toolNames()).toContain(TOOL);
    for (const p of ['session', 'grant', 'values', 'detail']) expect(() => s.toolParamSchema(TOOL, p), p).not.toThrow();
    expect(s.toolDescription(TOOL)).toMatch(/BEFORE you act/);
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
    expect(mcp(w.userId).toolNames()).not.toContain(TOOL);
  });

  it('a worker session records its grant through the same door: the receipt and one USE event naming the worker and session', async () => {
    const g = await grant();
    const r = await mcp(w.userId).callTool(TOOL, { session, grant: g, values: TERMS, detail: 'counting the log lines after the deploy' });
    expect((r as { isError?: boolean }).isError, text(r)).toBeUndefined();
    expect(JSON.parse(text(r))).toMatchObject({ grantId: g, uses: 1, usesRemaining: 0 });
    const events = await db.$queryRaw<Array<{ worker_id: string; session_id: string; detail: string }>>`SELECT worker_id, session_id, detail FROM grant_events WHERE grant_id = ${g} AND action = 'USE'`;
    expect(events).toEqual([{ worker_id: w.workerId, session_id: session, detail: 'counting the log lines after the deploy' }]);
    expect(code(text(await mcp(w.userId).callTool(TOOL, { session, grant: g, values: TERMS, detail: 'again' })))).toBe('GRANT_SPENT');
  });

  it('#6406: a described grant is recorded with its signed words as the value and the act in the detail, and the tool says so', async () => {
    const tool = mcp(w.userId);
    expect(tool.toolDescription(TOOL)).toMatch(/For act\.described, pass the signed words exactly as the grant shows them/);
    const act = 'Read the Sentry logs of the project hadron-server.\nOnly errors.';
    const g = await insertGrantUnguarded(w, {
      user_id: null, worker_id: w.workerId, action: 'act.described', action_values: { act }, max_uses: 1, activated_at: raw(`${DB_NOW} - interval '1 minute'`),
    });
    const detail = 'reading the unhandled errors since 16:20';
    expect(code(text(await mcp(w.userId).callTool(TOOL, { session, grant: g, values: { act: detail }, detail })))).toBe('GRANT_NOT_COVERING');
    const r = await mcp(w.userId).callTool(TOOL, { session, grant: g, values: { act }, detail });
    expect(JSON.parse(text(r))).toMatchObject({ grantId: g, uses: 1, usesRemaining: 0 });
  });

  it('a person with no worker session, and an unknown grant, get the one concealing answer; a value outside the terms is not covering', async () => {
    const g = await grant();
    const person = await mcp(w.userId).callTool(TOOL, { grant: g, values: TERMS, detail: 'x' });
    expect((person as { isError?: boolean }).isError).toBe(true);
    expect([code(text(person)), text(person)]).toEqual(['GRANT_NOT_FOUND', '[grant_not_found] Grant not found.']);
    expect(code(text(await mcp(w.userId).callTool(TOOL, { session, grant: generateId(), values: TERMS, detail: 'x' })))).toBe('GRANT_NOT_FOUND');
    expect(code(text(await mcp(w.userId).callTool(TOOL, { session, grant: g, values: { target: 'database', 'query-shape': 'counts' }, detail: 'x' })))).toBe('GRANT_NOT_COVERING');
    expect((await db.$queryRaw<Array<{ use_count: number }>>`SELECT use_count FROM grants WHERE id = ${g}`)[0].use_count).toBe(0);
  });

  it('a session the call names that is not the caller\'s own open session is refused and the use is not spent (#6471 blind F1)', async () => {
    const g = await grant();
    const r = await mcp(w.userId).callTool(TOOL, { session: generateId(), grant: g, values: TERMS, detail: 'x' });
    expect((r as { isError?: boolean }).isError).toBe(true);
    expect(code(text(r))).toBe('GRANT_NOT_FOUND');
    expect((await db.$queryRaw<Array<{ use_count: number }>>`SELECT use_count FROM grants WHERE id = ${g}`)[0].use_count).toBe(0);
    expect(await db.$queryRaw<unknown[]>`SELECT 1 FROM grant_events WHERE grant_id = ${g} AND action = 'USE'`).toHaveLength(0);
  });

  it('#6484 item 9: on a connection BOUND to a valid worker session, naming another worker\'s session, an ended one or an unknown one is refused, never recorded under the bound one', async () => {
    // The connection carries the caller's own live session, so ignoring the named one would record under it: the control shows it can.
    const bound = () => createTestableMcpServer({ ...authOf(w.userId), sessionId: session }, { sessionId: `ss-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
    const record = (g: string, named?: string) => requestActorStorage.run({ workerId: w.workerId, agentId: w.agentId, userId: w.userId }, () =>
      bound().callTool(TOOL, { ...(named ? { session: named } : {}), grant: g, values: TERMS, detail: 'x' }));
    const other = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: w.appId, agentId: w.agentId, name: 'other', slug: 'other', heldByUserId: w.user2Id } });
    const theirs = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: w.user2Id, workerId: other.id, agentId: w.agentId } })).id;
    const ended = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: w.userId, workerId: w.workerId, agentId: w.agentId, endedAt: new Date() } })).id;

    const g = await grant();
    for (const [label, named] of [['another worker\'s', theirs], ['ended', ended], ['unknown', generateId()]]) {
      const r = await record(g, named);
      expect([(r as { isError?: boolean }).isError, text(r)], label).toEqual([true, '[grant_not_found] Grant not found.']);
    }
    expect((await db.$queryRaw<Array<{ use_count: number }>>`SELECT use_count FROM grants WHERE id = ${g}`)[0].use_count).toBe(0);
    expect(await db.$queryRaw<unknown[]>`SELECT 1 FROM grant_events WHERE grant_id = ${g} AND action = 'USE'`).toHaveLength(0);

    expect(JSON.parse(text(await record(g)))).toMatchObject({ grantId: g, uses: 1 });
    expect(await db.$queryRaw<unknown[]>`SELECT session_id FROM grant_events WHERE grant_id = ${g} AND action = 'USE'`).toEqual([{ session_id: session }]);
  });

  it('#6484 item 10: 500 characters outside the basic plane pass the tool\'s own schema and the door; 501 reach the door\'s refusal', async () => {
    const schema = mcp(w.userId).toolParamSchema(TOOL, 'detail') as unknown as { safeParse: (v: unknown) => { success: boolean } };
    const full = '\u{1F600}'.repeat(500);
    expect([schema.safeParse(full).success, schema.safeParse(`${full}x`).success]).toEqual([true, true]);
    const g = await grant();
    expect(code(text(await mcp(w.userId).callTool(TOOL, { session, grant: g, values: TERMS, detail: `${full}x` })))).toBe('BAD_USER_INPUT');
    const r = await mcp(w.userId).callTool(TOOL, { session, grant: g, values: TERMS, detail: full });
    expect(JSON.parse(text(r))).toMatchObject({ uses: 1 });
    expect(await db.$queryRaw<unknown[]>`SELECT detail FROM grant_events WHERE grant_id = ${g} AND action = 'USE'`).toEqual([{ detail: full }]);
  });

  it('#6484 items 7, 8, 11: the tool says which characters a detail may not hold', () => {
    const schema = mcp(w.userId).toolParamSchema(TOOL, 'detail') as { description?: string };
    expect(schema.description).toContain('no control, invisible or direction-changing character, except tab, line breaks, the zero-width joiner and non-joiner, and the text and emoji variation selectors');
  });
});
