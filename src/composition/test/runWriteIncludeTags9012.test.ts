/**
 * amalit-server#9012 (QAJA = refuse, Holger 2026-12-27; cor:dmo:150:04): a run never writes a live include tag into an
 * existing page, and never makes a person's page literal or turns a literal node non-literal while its text holds a tag.
 * Both write sites: amalit_update_node and a headless run's writeTo. Literal is judged from the STORED node.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbRunConsentPrincipal } from '../../shared/test/helpers.js';
import { activeMemoryReadGrant, activeMemoryWriteGrant } from '../../modules/platform/test/appGrants5404.js';
import { generateId } from '../../shared/lib/id.js';
import { serveAgentBootPrompt } from '../../modules/platform/test/servedBootPrompt.js';
import { appRunMutations } from '../../modules/platform/api/graphql/schema/resolvers.appRun.js';
import { mintAppRun } from '../../modules/platform/jobs/appRuns.js';
import { makeProdRunDeps, runContext } from '../../modules/platform/jobs/appRunDeps.js';
import { writeNodeCore } from '../../modules/core/api/graphql/schema/resolvers.mutation.node.js';
import { runAuthoring } from '../../modules/platform/lib/runner/runAuthoring.js';
import { RUN_WRITTEN_DATA_KEY } from '../../modules/core/lib/includes/spliceIncludes.js';
import { amalitCreateNode, amalitUpdateNode } from '../../modules/platform/lib/runner/tools/nodeTools.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const server = new ApolloServer<Context>({ typeDefs, resolvers });
const NODE_Q = `query($ref: ID!, $raw: Boolean) { node(ref: $ref, raw: $raw) { nodeType content data } }`;

async function world(withUser = true) {
  const user = await db.user.create({ data: { handle: 'ro-owner' } });
  const org = await db.organization.create({ data: { name: 'Ro', urn: 'plain.test' } });
  await db.orgMember.create({ data: { userId: user.id, organizationId: org.id, role: 'ADMIN' } });
  const app = await db.app.create({ data: { name: 'Ro', urn: 'plain.test:app', organizationId: org.id } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'owner' } });
  const agent = await db.agent.create({ data: { name: 'Ro agent', urn: 'plain.test:agent', organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  const memory = await db.memory.create({ data: { name: 'Flow', urn: 'plain.test:flow', class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id } });
  // The run writes where the App holds a signed memory.write grant (#5404), as the Agent's read-write item reaches it.
  await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: memory.id, role: 'read-write' } });
  const grantor = await createDbRunConsentPrincipal(db, org.id, app.id);
  await db.orgMember.update({ where: { organizationId_userId: { organizationId: org.id, userId: grantor.userId } }, data: { role: 'ADMIN' } });
  await activeMemoryWriteGrant(app.id, memory.id, { issuerUserId: grantor.userId });
  if (!withUser) await activeMemoryReadGrant(app.id, memory.id, { issuerUserId: grantor.userId });
  await db.node.create({ data: { memoryId: memory.id, loc: 'entry', name: 'Entry', isRunnable: true, content: 'approved' } });
  await db.node.create({ data: { memoryId: memory.id, loc: 'b', name: 'b', content: 'B-BODY' } });
  const ctx = { workerCredential: null, db, userId: user.id, roles: [] } as Context;
  const schedule = await appRunMutations.createAgentSchedule({}, { input: { appRef: app.id, name: 'Ro', cron: '* * * * *', entryNodeUrn: 'hrn:node:plain.test:flow:entry', runAsSelf: true } }, ctx);
  const run = await mintAppRun(db, { appId: app.id, owner: { organizationId: org.id }, agentId: agent.id, ...(withUser ? { userId: user.id } : {}), triggerKind: 'SCHEDULE', triggerId: schedule.id, entryNodeUrn: schedule.entryNodeUrn });
  return { ctx, run, memory };
}
const read = async (ctx: Context, loc: string, raw = false) => {
  const res = await server.executeOperation({ query: NODE_Q, variables: { ref: `hrn:node:plain.test:flow:${loc}`, raw } }, { contextValue: ctx });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental result');
  return (res.body.singleResult.data as { node: { nodeType: string; content: string; data: Record<string, unknown> } | null }).node;
};

const TAG = '{{> b}}';
const URN = (loc: string) => `hrn:node:plain.test:flow:${loc}`;
type W = Awaited<ReturnType<typeof world>>;
const toolCtx = (w: W) => ({ log: () => {}, db, run: w.run, principal: runContext(db, w.run) });
const put = (w: W, loc: string, content: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { memoryId: w.memory.id, loc, name: loc, nodeType: 'info', content, ...extra } });
const row = (w: W, loc: string) => db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc, memoryId: w.memory.id } } });
const upd = (w: W, loc: string, args: Record<string, unknown>) => amalitUpdateNode.execute(toolCtx(w), { urn: URN(loc), ...args }) as Promise<{ updated: boolean; error?: { code?: string; tag?: string; message?: string } }>;
const output = async (w: W, loc: string, spec: Record<string, unknown>, text: string) => {
  await db.node.update({ where: { loc_memoryId: { loc: 'entry', memoryId: w.memory.id } }, data: { data: { output: { writeTo: URN(loc), ...spec } } } });
  return makeProdRunDeps(db).writeOutput(w.run, URN('entry'), text);
};

beforeEach(async () => { await cleanDb(db); });

describe('#9104 (QAJF = yes; cor:dmo:150:04): a run\'s replace keeps an include tag the page already holds', () => {
  type Site = (w: W, loc: string, content: string) => Promise<boolean>;
  const viaTool: Site = async (w, loc, content) => (await upd(w, loc, { content })).updated;
  const viaOutput: Site = (w, loc, content) => output(w, loc, {}, content).then(() => true, (e) => {
    if (!/RUN_INCLUDE_TAG_REFUSED|can't add an include tag/.test(String(e?.extensions?.code ?? '') + String(e?.message))) throw e;
    return false;
  });
  describe.each([['amalit_update_node', viaTool], ['headless output (replace)', viaOutput]] as const)('%s', (_name, write) => {
    it('keeps a tag whose target the run cannot read: accepted, and the page\'s INCLUDE edge stays', async () => {
      const w = await world();
      const org = await db.organization.create({ data: { name: 'Else', urn: 'else.test' } });
      const secret = await db.memory.create({ data: { name: 'S', urn: 'else.test:s', class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id } });
      const hidden = await db.node.create({ data: { memoryId: secret.id, loc: 'hidden', name: 'hidden', content: 'H-BODY' } });
      const tag = '{{> hrn:node:else.test:s:hidden}}';
      const page = await put(w, 'out:p', `Mine ${tag}`);
      await db.edge.create({ data: { id: generateId(), memoryId: w.memory.id, sourceId: page.id, targetId: hidden.id, loc: `inc-${page.id}`, name: 'includes', governedKind: 'INCLUDE' } });
      expect(await write(w, 'out:p', `Rewritten ${tag}`)).toBe(true);
      expect((await row(w, 'out:p')).content).toBe(`Rewritten ${tag}`);
      const edges = await db.edge.findMany({ where: { sourceId: page.id, governedKind: 'INCLUDE' } });
      expect(edges.map((e) => e.targetId)).toEqual([hidden.id]);
    });

    it.each([
      ['a new tag', `Hello ${TAG}`, `Hello ${TAG} {{> entry}}`],
      ['a second copy', `Hello ${TAG}`, `Hello ${TAG} ${TAG}`],
      ['a changed setting (rev)', `Hello ${TAG}`, 'Hello {{> b rev=1}}'],
      ['a changed setting (approved)', `Hello ${TAG}`, 'Hello {{> b approved}}'],
      ['a tag the page held only in Markdown code', 'Hello `{{> b}}`', `Hello ${TAG}`],
    ])('refuses %s, and writes nothing', async (_case, stored, next) => {
      const w = await world();
      await put(w, 'out:p', stored);
      const before = await row(w, 'out:p');
      expect(await write(w, 'out:p', next)).toBe(false);
      const after = await row(w, 'out:p');
      expect(after.content).toBe(stored);
      expect(after.revSeq).toBe(before.revSeq);
    });
  });

  it('the refusal says to keep the page\'s own tags and leave out only the ones the run added; the tool says the same', async () => {
    const w = await world();
    await put(w, 'page', `Hello ${TAG}`);
    const out = await upd(w, 'page', { content: `Hello ${TAG} {{> entry}}` });
    expect(out.error?.message).toMatch(/^A run can't add an include tag the page did not already hold: /);
    expect(out.error?.message).toMatch(/keep the page's own tags/i);
    expect(out.error?.message).toMatch(/only the ones you added/i);
    expect(amalitUpdateNode.description).toMatch(/keep the page's own include tags/i);
    expect(amalitUpdateNode.description).not.toMatch(/without the tag/);
  });
});

describe.each([['with an on-behalf-of user', true], ['without one', false]])('a run writes into an existing page %s (#9012, QAJA = refuse)', (_n, withUser) => {
  const mk = async () => {
    const w = await world(withUser);
    // #9040: the run is minted with the on-behalf-of user, or without one: say which (it was compared with itself).
    if (withUser) expect(w.run.userId).toBeTruthy(); else expect(w.run.userId).toBeNull();
    return w;
  };


  // #9109: a userless run's write reaches the include rules under its App's write grant (the grant judges the place first), so a
    // tag the run ADDS is refused by them, as a user-backed run's is; a tag the page already holds is the #9109 suite's.
    it.skipIf(withUser)('a userless run: a tag it adds is refused, a tag-free write is accepted, and the page is not stamped', async () => {
      const w = await mk();
      await put(w, 'page', `Hello ${TAG}`);
      await put(w, 'out:page', 'was', { data: { keep: 1 } });
      // #9040: assert WHICH gate answered. The include rules do (RUN_INCLUDE_TAG_REFUSED), not the grant or anything else:
      // a refusal of any other kind would have passed the old `() => true`.
      const viaTool = await upd(w, 'page', { content: `new ${TAG} {{> entry}}` });
      expect(viaTool).toMatchObject({ updated: false, error: { code: 'RUN_INCLUDE_TAG_REFUSED' } });
      const viaOutput = await output(w, 'out:page', {}, `now ${TAG}`).then(() => null, (e: { extensions?: { code?: string } }) => e);
      expect(viaOutput?.extensions?.code).toBe('RUN_INCLUDE_TAG_REFUSED');
      expect(await row(w, 'page')).toMatchObject({ content: `Hello ${TAG}` });
      expect((await row(w, 'out:page')).content).toBe('was');
      expect((await upd(w, 'page', { content: 'plain words' })).updated).toBe(true);
      const id = await output(w, 'out:page', {}, 'now plain');
      const r = await db.node.findUniqueOrThrow({ where: { id: id! } });
      expect(r).toMatchObject({ content: 'now plain', nodeType: 'info', data: { keep: 1 } });
    });

  describe('amalit_update_node', () => {
    it.skipIf(!withUser)('refuses a live tag the page did not hold; nothing is written, and the refusal does not name a target\'s existence', async () => {
      const w = await mk();
      await put(w, 'page', `Hello ${TAG}`);
      const before = await row(w, 'page');
      for (const content of ['new {{> missing:nowhere}}', `${TAG} and {{> entry}}`]) {
        const out = await upd(w, 'page', { content });
        expect(out.updated).toBe(false);
        expect(out.error?.code).toBe('RUN_INCLUDE_TAG_REFUSED');
        expect(out.error?.message).not.toMatch(/does not exist|doesn't exist|readable|unavailable|not found/i);
      }
      const after = await row(w, 'page');
      expect(after.content).toBe(before.content);
      expect(after.revSeq).toBe(before.revSeq);
    });

    // #9104 (QAJF = yes): a replace keeps a tag the page already holds; it was refused under #9012.
    it.skipIf(!withUser)('accepts a replace that keeps a tag the page already holds, moved or not (turned around by #9104)', async () => {
      const w = await mk();
      for (const content of ['new {{> b}}', 'Hello {{> b}} again']) {
        await db.node.deleteMany({ where: { memoryId: w.memory.id, loc: 'page' } });
        await put(w, 'page', `Hello ${TAG}`);
        expect((await upd(w, 'page', { content })).updated).toBe(true);
        expect((await row(w, 'page')).content).toBe(content);
        expect((await read(w.ctx, 'page'))?.content).toContain('B-BODY');
      }
    });

    it.skipIf(!withUser)('accepts text without a tag, a tag in code, and a write that leaves the text alone; a person\'s page still resolves its own tag', async () => {
      const w = await mk();
      await put(w, 'page', `Hello ${TAG}`);
      expect((await upd(w, 'page', { name: 'renamed' })).updated).toBe(true);
      expect((await read(w.ctx, 'page'))?.content).toContain('B-BODY');
      expect((await upd(w, 'page', { content: 'plain words' })).updated).toBe(true);
      expect((await upd(w, 'page', { content: 'as code `{{> b}}` here\n\n```\n{{> b}}\n```\n' })).updated).toBe(true);
    });

    it.skipIf(!withUser)('leaves a malformed tag to the writer\'s own INVALID_INCLUDE', async () => {
      const w = await mk();
      await put(w, 'page', 'x');
      await expect(upd(w, 'page', { content: 'bad {{> }} tag' })).rejects.toThrow(/INVALID_INCLUDE|include/i);
      expect((await row(w, 'page')).content).toBe('x');
    });

    it.skipIf(!withUser)('accepts a tag where the stored node is already literal (record, chat-message, a run\'s stamp)', async () => {
      const w = await mk();
      await put(w, 'rec', 'r', { nodeType: 'record' });
      await put(w, 'stamped', 's', { data: { appRunId: 'run-x' } });
      for (const loc of ['rec', 'stamped']) {
        expect((await upd(w, loc, { content: `with ${TAG}` })).updated).toBe(true);
        expect((await read(w.ctx, loc))?.content).toBe(`with ${TAG}`);
      }
    });

    it('does not let the call\'s own data or nodeType make a person\'s page literal (delta 2)', async () => {
      const w = await mk();
      await put(w, 'page', `Hello ${TAG}`);
      expect((await upd(w, 'page', { data: { appRunId: 'x', k: 1 } })).updated).toBe(true);
      const afterStamp = await row(w, 'page');
      expect((afterStamp.data as Record<string, unknown>).appRunId).toBeUndefined();
      expect((afterStamp.data as Record<string, unknown>).k).toBe(1);
      expect((await read(w.ctx, 'page'))?.content).toContain('B-BODY'); // still a template
      const out = await upd(w, 'page', { nodeType: 'record' });
      expect(out.updated).toBe(false);
      expect(out.error?.code).toBe('RUN_INCLUDE_TAG_REFUSED');
      expect((await row(w, 'page')).nodeType).toBe('info');
    });

    it.skipIf(!withUser)('refuses turning a literal node non-literal while its text holds a live tag: one call and two calls (delta 6)', async () => {
      const w = await mk();
      await put(w, 'rec', 'r', { nodeType: 'record' });
      const one = await upd(w, 'rec', { content: `t ${TAG}`, nodeType: 'info' });
      expect(one.updated).toBe(false);
      expect(one.error?.code).toBe('RUN_INCLUDE_TAG_REFUSED');
      expect(await row(w, 'rec')).toMatchObject({ nodeType: 'record', content: 'r' });
      expect((await upd(w, 'rec', { content: `t ${TAG}` })).updated).toBe(true); // literal: accepted
      const two = await upd(w, 'rec', { nodeType: 'info' });
      expect(two.updated).toBe(false);
      expect(two.error?.code).toBe('RUN_INCLUDE_TAG_REFUSED');
      expect((await row(w, 'rec')).nodeType).toBe('record');
      expect((await upd(w, 'rec', { content: 'no tag now', nodeType: 'info' })).updated).toBe(true); // no live tag: allowed
    });

    it.skipIf(!withUser)('a node the run created itself is literal and takes a tag (QYZ = A)', async () => {
      const w = await mk();
      await amalitCreateNode.execute(toolCtx(w), { urn: URN('mine'), name: 'mine', content: 'x' });
      expect((await upd(w, 'mine', { content: `y ${TAG}` })).updated).toBe(true);
      expect((await read(w.ctx, 'mine'))?.content).toBe(`y ${TAG}`);
    });
  });

  describe('headless output (writeTo)', () => {
    it.skipIf(!withUser)('into an existing page: text without a tag is accepted and the page is NOT stamped or retyped; a tag is refused and nothing is written (delta 1)', async () => {
      const w = await mk();
      await put(w, 'out:page', 'was', { data: { keep: 1 } });
      await expect(output(w, 'out:page', {}, `now ${TAG}`)).rejects.toThrow(/can't add an include tag/);
      expect(await row(w, 'out:page')).toMatchObject({ content: 'was', nodeType: 'info' });
      const id = await output(w, 'out:page', {}, 'now plain');
      const r = await db.node.findUniqueOrThrow({ where: { id: id! } });
      expect(r).toMatchObject({ loc: 'out:page', content: 'now plain', nodeType: 'info', data: { keep: 1 } });
      expect((r.data as Record<string, unknown>).appRunId).toBeUndefined();
    });

    it.skipIf(!withUser)('append: the page\'s own tags never cause a refusal; a new tag does, also through an open code fence (delta 3)', async () => {
      const w = await mk();
      await put(w, 'out:log', `Log ${TAG}`);
      await output(w, 'out:log', { mode: 'append' }, 'one more line');
      expect((await row(w, 'out:log')).content).toBe(`Log ${TAG}\n\n---\n\none more line`);
      expect((await read(w.ctx, 'out:log'))?.content).toContain('B-BODY');
      await expect(output(w, 'out:log', { mode: 'append' }, 'sneaky {{> hrn:node:plain.test:flow:entry}}')).rejects.toThrow(/can't add an include tag/);
      await put(w, 'out:fence', 'open\n\n```\ncode');
      await expect(output(w, 'out:fence', { mode: 'append' }, '```\n\n{{> b}}')).rejects.toThrow(/can't add an include tag/);
      expect((await row(w, 'out:fence')).content).toBe('open\n\n```\ncode');
    });

    it.skipIf(!withUser)('replace: keeping the page\'s own tag is accepted and the page still resolves it (#9104)', async () => {
      const w = await mk();
      await put(w, 'out:kept', `Log ${TAG}`);
      await output(w, 'out:kept', {}, `Rewritten, still ${TAG}`);
      expect((await row(w, 'out:kept')).content).toBe(`Rewritten, still ${TAG}`);
      expect((await read(w.ctx, 'out:kept'))?.content).toContain('B-BODY');
    });

    it.skipIf(!withUser)('append: a second copy of a tag the page already holds is a tag the page did not hold, and is refused', async () => {
      const w = await mk();
      await put(w, 'out:twice', `Log ${TAG}`);
      await expect(output(w, 'out:twice', { mode: 'append' }, `again ${TAG}`)).rejects.toThrow(/can't add an include tag/);
      expect((await row(w, 'out:twice')).content).toBe(`Log ${TAG}`);
    });

    it.each(['reference', 'system'])('into an existing %s node: it keeps its type and data and is not stamped; a tag is refused (moved from #9016)', async (nodeType) => {
      const w = await mk();
      await put(w, 'out:typed', 'was', { nodeType, data: { asset: 'a1' } });
      if (withUser) await expect(output(w, 'out:typed', {}, `now ${TAG}`)).rejects.toThrow(/can't add an include tag/);
      const id = await output(w, 'out:typed', {}, 'now plain');
      const r = await db.node.findUniqueOrThrow({ where: { id: id! } });
      expect(r).toMatchObject({ nodeType, content: 'now plain', data: { asset: 'a1' } });
      expect((await upd(w, 'out:typed', { content: 'by tool' })).updated).toBe(true);
      expect((await row(w, 'out:typed')).nodeType).toBe(nodeType);
    });

    it.skipIf(!withUser)('into an existing literal target (a legacy record) a tag is text, stamped as before', async () => {
      const w = await mk();
      await put(w, 'out:legacy', 'old', { nodeType: 'record' });
      const id = await output(w, 'out:legacy', {}, `now ${TAG}`);
      const r = await db.node.findUniqueOrThrow({ where: { id: id! } });
      expect(r.nodeType).toBe('record');
      expect((r.data as Record<string, unknown>).appRunId).toBe(w.run.id);
      expect((await read(w.ctx, 'out:legacy'))?.content).toBe(`now ${TAG}`);
    });

    it.skipIf(!withUser)('into a NEW target the output is info, stamped, literal: a tag in it is text', async () => {
      const w = await mk();
      const id = await output(w, 'out:fresh', {}, `fresh ${TAG}`);
      const r = await db.node.findUniqueOrThrow({ where: { id: id! } });
      expect(r.nodeType).toBe('info');
      expect((await read(w.ctx, 'out:fresh'))?.content).toBe(`fresh ${TAG}`);
    });
  });
});

describe('#9040 the writer judges the call\'s own `data` against the stored node', () => {
  // The tool deletes a stamp it did not earn before it calls the writer (nodeTools.ts), so the tool-level tests never reach the
  // writer's own judgement. This calls writeNodeCore directly with `includeTagPolicy`: a stamp (`appRunId`) in `data` would make the
  // plain page literal, which a run cannot do to an existing page (cor:dmo:150:04, QAJA). Whether "a run can do neither to an existing
  // node" is a decided rule is for Holger to confirm (#9016, Proposed); this pins what the server does today, no more.
  it('refuses a stamp in `data` on a plain page that holds a tag, and writes nothing', async () => {
    const w = await world();
    const page = await put(w, 'plain', `Hello ${TAG}`);
    const before = await row(w, 'plain');
    const principal = runContext(db, w.run);
    const err = await writeNodeCore(
      { memoryId: w.memory.id, loc: 'plain', data: { [RUN_WRITTEN_DATA_KEY]: w.run.id }, reason: 'pin' } as never,
      principal,
      'update',
      { ownerLimit: 'count-only', sizeCeiling: 'check', authoring: runAuthoring(principal, w.run, null), targetNodeId: page.id, includeTagPolicy: 'no-more' },
    ).then(() => null, (e: { extensions?: { code?: string } }) => e);
    expect(err?.extensions?.code).toBe('RUN_INCLUDE_TAG_REFUSED');
    const after = await row(w, 'plain');
    expect(after).toMatchObject({ content: `Hello ${TAG}`, nodeType: 'info', data: null });
    expect(after.revSeq).toBe(before.revSeq);
  });
});

