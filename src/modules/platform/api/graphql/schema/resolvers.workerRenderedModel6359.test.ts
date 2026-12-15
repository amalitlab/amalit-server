/**
 * #6359 (cor:agt:040:04, rendered-values bullet, option (a); Proposed): Worker.renderedSignature / renderedTrailer
 * fill the worker's CURRENT stored template with the bind's recorded values, except `{{session.llmModel}}`, which is
 * the reading session's CURRENT model (the model belongs to the session, cor:agt:060:04). The served boot prompt and
 * its record stay frozen (#2047, cor:agt:040:03).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
const M = resolvers.Mutation as any, W = resolvers.Worker as any;
let org: any, app: any, agent: any, admin: any, outsider: any, worker: any;
const ctx = (u = admin, extra: Partial<Context> = {}): Context => ({ db, userId: u.id, roles: ['READER'], ...extra });
const rendered = async (w: any, c: Context) => [await W.renderedSignature(w, {}, c), await W.renderedTrailer(w, {}, c)];
const live = () => db.worker.findUniqueOrThrow({ where: { id: worker.id } });
/** Binds the worker; `llmModel` undefined binds without a model, as `session start` with no `--model` does. */
const bind = async (llmModel?: string) => {
  const s = await M.startSession({}, { input: { id: generateId(), tool: 'vitest', appRef: app.id, workerRef: worker.id, force: true, llmModel } }, ctx());
  return (s.session?.id ?? s.id) as string;
};
/** `hadron team session set-model X`: the session's own model report. */
const setModel = (sessionId: string, llmModel: string) => M.updateSession({}, { id: sessionId, llmModel }, ctx(admin, { sessionId }));

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().toLowerCase();
  org = await db.organization.create({ data: { name: 'Rendered', urn: `rm-${n}.example` } });
  admin = await db.user.create({ data: { githubId: 96359000, githubUsername: `rm-a-${n}`, roles: ['READER'] } });
  outsider = await db.user.create({ data: { githubId: 96359001, githubUsername: `rm-o-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  agent = await M.createAgent({}, { orgRef: org.id, name: 'Engineer', personaRole: 'engineer' }, ctx());
  await serveAgentBootPrompt(db, agent.id, '{{worker.signature}}\n{{worker.trailer}}');
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const made = await M.castWorker({}, { appRef: app.id, agentRef: agent.id, name: 'Anne' }, ctx());
  // The trailer carries the model too, so both read fields are pinned on it.
  worker = await db.worker.update({ where: { id: made.id }, data: { trailer: 'Worker: {{worker.name}} · {{session.llmModel}}' } });
});

describe('#6359 rendered lines take the session\'s current model', () => {
  it('bound without a model, then set-model: the same session reads the model in both lines', async () => {
    const sessionId = await bind();
    const c = ctx(admin, { sessionId });
    const promptBefore = (await W.prompt(worker, {}, c)) as string;
    expect(promptBefore).toMatch(/ · $/m);
    await setModel(sessionId, 'claude-sonnet-5-5');
    const [sig, trl] = await rendered(await live(), c);
    expect(sig).toMatch(/^— \[Anne, engineer\]\(.*\) · claude-sonnet-5-5$/);
    expect(trl).toBe('Worker: Anne · claude-sonnet-5-5');
    // Frozen (#2047): the served prompt keeps the model it was given, empty here.
    expect(await W.prompt(await live(), {}, c)).toBe(promptBefore);
  });

  it('bound on one model, switched to another: the read follows the session, the prompt keeps the bind', async () => {
    const sessionId = await bind('claude-opus-5-5');
    const c = ctx(admin, { sessionId });
    await setModel(sessionId, 'claude-sonnet-5-5');
    const [sig, trl] = await rendered(await live(), c);
    expect(sig).toContain('claude-sonnet-5-5');
    expect(trl).toBe('Worker: Anne · claude-sonnet-5-5');
    const prompt = (await W.prompt(await live(), {}, c)) as string;
    expect(prompt).toContain('claude-opus-5-5');
    expect(prompt).not.toContain('claude-sonnet-5-5');
  });

  it('the reading session\'s own model, not the newest open session\'s', async () => {
    const mine = await bind('model-mine');
    await bind('model-newer');
    expect((await rendered(await live(), ctx(admin, { sessionId: mine })))[1]).toBe('Worker: Anne · model-mine');
    // A reader with no session of this worker keeps the newest open session's model (unchanged).
    expect((await rendered(await live(), ctx()))[1]).toBe('Worker: Anne · model-newer');
  });

  it('recorded values stay frozen: a rename and a role change after the bind do not reach the read', async () => {
    const sessionId = await bind();
    const c = ctx(admin, { sessionId });
    await db.worker.update({ where: { id: worker.id }, data: { name: 'Renamed', role: 'reviewer' } });
    await setModel(sessionId, 'claude-sonnet-5-5');
    const [sig, trl] = await rendered(await live(), c);
    expect(sig).toMatch(/^— \[Anne, engineer\]\(.*\) · claude-sonnet-5-5$/);
    expect(trl).toBe('Worker: Anne · claude-sonnet-5-5');
  });

  it('a template edited after the bind shows in the read, with the recorded values and the live model; the prompt does not change', async () => {
    const sessionId = await bind('claude-opus-5-5');
    const c = ctx(admin, { sessionId });
    const promptBefore = (await W.prompt(worker, {}, c)) as string;
    await db.worker.update({ where: { id: worker.id }, data: { name: 'Renamed', signature: 'NEW {{worker.name}} {{worker.role}} {{session.llmModel}}', trailer: 'T2 {{worker.name}}' } });
    await setModel(sessionId, 'claude-sonnet-5-5');
    expect(await rendered(await live(), c)).toEqual(['NEW Anne engineer claude-sonnet-5-5', 'T2 Anne']);
    expect(await W.prompt(await live(), {}, c)).toBe(promptBefore);
  });

  it('a session with no model ever recorded still renders the empty model segment', async () => {
    const sessionId = await bind();
    const [sig, trl] = await rendered(await live(), ctx(admin, { sessionId }));
    expect(sig).toMatch(/^— \[Anne, engineer\]\(.*\) · $/);
    expect(trl).toBe('Worker: Anne · ');
  });

  it('the gates are unchanged: a reader without worker internals still gets null after set-model', async () => {
    const sessionId = await bind();
    await setModel(sessionId, 'claude-sonnet-5-5');
    expect(await rendered(await live(), ctx(outsider))).toEqual([null, null]);
    expect(await rendered(await live(), ctx(outsider, { sessionId }))).toEqual([null, null]);
  });
});
