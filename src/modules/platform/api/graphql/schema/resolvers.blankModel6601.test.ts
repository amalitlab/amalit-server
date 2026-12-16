/**
 * #6601 — an empty or whitespace-only `llmModel` is refused with BAD_USER_INPUT on the three session inputs, before any write
 * (cor:agt:060:04). Omitted and null still leave the recorded model as it was.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
const ctx = (userId?: string, appId?: string): Context => ({ db, userId, appId, roles: ['READER'] }) as Context;

async function envelope(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    const g = e as GraphQLError;
    return JSON.stringify({ message: g.message, extensions: g.extensions });
  }
  throw new Error('expected a refusal');
}

let app: { id: string; urn: string };
let holder: string;
let other: string;
let ada: string;
let bea: string;

const start = (userId: string, workerRef: string, extra: Record<string, unknown> = {}) =>
  M.startSession({}, { input: { id: generateId(), tool: 'claude-code', appRef: app.id, workerRef, plan: 'work', ...extra } }, ctx(userId));
const claim = (userId: string, sessionId: string) => M.createResumeClaim({}, { sessionId }, ctx(userId));
const resume = (c: Context, input?: Record<string, unknown>) => M.resumeSession({}, { input: input ?? null }, c);
const row = (id: string) => db.session.findUniqueOrThrow({ where: { id } });
const claimRow = (sessionId: string) => db.resumeClaim.findFirstOrThrow({ where: { sessionId }, orderBy: { issuedAt: 'desc' } });
const model = { tool: 'claude-code', llmModel: 'claude-opus-5-5' };

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const u = (k: number, name: string) =>
    db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `r6601-${name}-${n}`, roles: ['READER'] }, select: { id: true } }).then((r) => r.id);
  const admin = await u(91, 'admin');
  holder = await u(92, 'holder');
  other = await u(93, 'other');
  const org = await db.organization.create({ data: { name: 'Tenant', urn: `r6601-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  const agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  await db.appMember.create({ data: { appId: app.id, userId: holder, role: 'member' } });
  await db.appMember.create({ data: { appId: app.id, userId: other, role: 'member' } });
  const w = (name: string) => db.worker.create({ data: { appId: app.id, agentId, name, slug: name.toLowerCase(), signature: '', trailer: '' }, select: { id: true } }).then((r) => r.id);
  ada = await w('Ada');
  bea = await w('Bea');
  await serveEveryAgent(db); // #2712: binds are served the Agent's boot prompt
});

const update = (userId: string, id: string, args: Record<string, unknown>) => M.updateSession({}, { id, ...args }, ctx(userId));
const blanks = ['', '  ', '\t\n'];
const refusal = /llmModel must not be blank/;
/** What a refused report must leave alone: the session's model, family and report time, and the worker's row (its last-used record). */
const state = async (sessionId: string) => ({
  session: await row(sessionId),
  worker: await db.worker.findUniqueOrThrow({ where: { id: ada } }),
});

describe('#6601 a blank llmModel is refused', () => {
  it.each(blanks)('updateSession(%j) is BAD_USER_INPUT and changes nothing', async (llmModel) => {
    const s = await start(holder, ada, model);
    const before = await state(s.id);
    const out = await envelope(update(holder, s.id, { llmModel, family: 'glm' }));
    expect(out).toMatch(refusal);
    expect(out).toContain('BAD_USER_INPUT');
    expect(await state(s.id)).toEqual(before);
  });

  it.each(blanks)('startSession with llmModel %j is BAD_USER_INPUT and starts nothing', async (llmModel) => {
    const before = await db.worker.findUniqueOrThrow({ where: { id: ada } });
    expect(await envelope(start(holder, ada, { llmModel }))).toMatch(refusal);
    expect(await db.session.count()).toBe(0);
    expect(await db.worker.findUniqueOrThrow({ where: { id: ada } })).toEqual(before);
  });

  it.each(blanks)('resumeSession with llmModel %j is BAD_USER_INPUT, changes nothing and does not spend the claim', async (llmModel) => {
    const s = await start(holder, ada, { ...model, tool: 'codex' });
    await claim(holder, s.id);
    const before = await state(s.id);
    expect(await envelope(resume(ctx(holder), { llmModel }))).toMatch(refusal);
    expect(await state(s.id)).toEqual(before);
    expect((await claimRow(s.id)).consumedAt).toBeNull();
  });

  it('a caller who may not resume gets NOTHING_TO_RESUME, not the blank refusal', async () => {
    const out = await envelope(resume({ db, appId: app.id, roles: [] } as unknown as Context, { llmModel: '' }));
    expect(out).not.toMatch(refusal);
    expect(out).toContain('NOTHING_TO_RESUME');
  });

  it('a caller without write access is refused as before, not told about the blank', async () => {
    const s = await start(holder, ada);
    expect(await envelope(update(other, s.id, { llmModel: '' }))).not.toMatch(refusal);
  });

  it('omitted and null leave the recorded model on update and resume', async () => {
    const s = await start(holder, ada, model);
    await update(holder, s.id, { branch: 'x' });
    await update(holder, s.id, { llmModel: null });
    await resume(ctx(holder), { llmModel: null });
    await resume(ctx(holder), {});
    expect(await row(s.id)).toMatchObject({ llmModel: 'claude-opus-5-5', family: 'claude' });
  });
});
