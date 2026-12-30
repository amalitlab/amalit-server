/**
 * amalit-server#9109 (cor:dmo:150:04; QAJF, QAJG): an agent run with no on-behalf-of user writes under its App's
 * `memory.write` grant. The grant's check used to refuse any write whose text held `{{>` anywhere, before the include rules
 * were asked. Now the grant covers the place first, and only then are the run's tags judged, on the locked row, by the
 * same rules a user-backed run meets (#9012, #9104, #9105):
 *  - a live tag the page already holds passes, and keeps its edge;
 *  - a tag that makes no edge passes: one in Markdown code, one in a literal node, one in a page the run creates;
 *  - a live tag the run adds to a page is refused, and the refusal says nothing about the tag's target;
 *  - a place outside the grant gets one refusal, whether a page is there, holds the tag, or not;
 *  - the stored row is read under the write's own lock, so a competing edit can't swap a tag in between;
 *  - a run WITH an on-behalf-of user behaves as before (control).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbRunConsentPrincipal } from '../../shared/test/helpers.js';
import { activeMemoryReadGrant, activeMemoryWriteGrant } from '../../modules/platform/test/appGrants5404.js';
import { generateId } from '../../shared/lib/id.js';
import { serveAgentBootPrompt } from '../../modules/platform/test/servedBootPrompt.js';
import { appRunMutations } from '../../modules/platform/api/graphql/schema/resolvers.appRun.js';
import { mintAppRun } from '../../modules/platform/jobs/appRuns.js';
import { makeProdRunDeps, runContext } from '../../modules/platform/jobs/appRunDeps.js';
import { amalitCreateNode, amalitUpdateNode } from '../../modules/platform/lib/runner/tools/nodeTools.js';
import { userlessRunHoldsMemoryWriteGrant } from '../../modules/platform/lib/grants/writeGrant.js';
import { writeNodeCore } from '../../modules/core/api/graphql/schema/resolvers.mutation.node.js';
import { RUN_INCLUDE_TAG_POLICY, includesJudgedBy } from '../../modules/core/lib/includes/runWriteTags.js';
import { runAuthoring } from '../../modules/platform/lib/runner/runAuthoring.js';
import type { Context } from '../api/graphql/schema/resolvers.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

/** `prefix`: the loc prefix the App's write and read grants cover (the whole memory when absent). */
async function world(opts: { withUser?: boolean; prefix?: string } = {}) {
  const withUser = opts.withUser ?? false;
  const user = await db.user.create({ data: { handle: 'gr-owner' } });
  const org = await db.organization.create({ data: { name: 'Gr', urn: 'grant.test' } });
  await db.orgMember.create({ data: { userId: user.id, organizationId: org.id, role: 'ADMIN' } });
  const app = await db.app.create({ data: { name: 'Gr', urn: 'grant.test:app', organizationId: org.id } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'owner' } });
  const agent = await db.agent.create({ data: { name: 'Gr agent', urn: 'grant.test:agent', organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  const memory = await db.memory.create({ data: { name: 'Flow', urn: 'grant.test:flow', class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id } as never });
  await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: memory.id, role: 'read-write' } });
  const grantor = await createDbRunConsentPrincipal(db, org.id, app.id);
  await db.orgMember.update({ where: { organizationId_userId: { organizationId: org.id, userId: grantor.userId } }, data: { role: 'ADMIN' } });
  await activeMemoryWriteGrant(app.id, memory.id, { issuerUserId: grantor.userId, ...(opts.prefix ? { prefix: opts.prefix } : {}) });
  await activeMemoryReadGrant(app.id, memory.id, { issuerUserId: grantor.userId, ...(opts.prefix ? { branch: opts.prefix } : {}) });
  await db.node.create({ data: { memoryId: memory.id, loc: 'entry', name: 'Entry', isRunnable: true, content: 'approved' } });
  const b = await db.node.create({ data: { memoryId: memory.id, loc: 'b', name: 'b', content: 'B-BODY' } });
  // A memory of another organization the run can't read: a tag naming it must be refused as a missing one is.
  const other = await db.organization.create({ data: { name: 'Else', urn: 'else.test' } });
  const secret = await db.memory.create({ data: { name: 'S', urn: 'else.test:s', class: 'knowledge', visibility: 'ORGANIZATION', organizationId: other.id } as never });
  const hidden = await db.node.create({ data: { memoryId: secret.id, loc: 'hidden', name: 'hidden', content: 'H-BODY' } });
  const ctx = { workerCredential: null, db, userId: user.id, roles: [] } as Context;
  const schedule = await appRunMutations.createAgentSchedule({}, { input: { appRef: app.id, name: 'Gr', cron: '* * * * *', entryNodeUrn: 'hrn:node:grant.test:flow:entry', runAsSelf: true } }, ctx);
  const run = await mintAppRun(db, { appId: app.id, owner: { organizationId: org.id }, agentId: agent.id, ...(withUser ? { userId: user.id } : {}), triggerKind: 'SCHEDULE', triggerId: schedule.id, entryNodeUrn: schedule.entryNodeUrn });
  expect(run.userId ?? null).toBe(withUser ? user.id : null);
  return { run, memory, b, hidden };
}

type W = Awaited<ReturnType<typeof world>>;
const TAG = '{{> b}}';
const HIDDEN = '{{> hrn:node:else.test:s:hidden}}';
const URN = (loc: string) => `hrn:node:grant.test:flow:${loc}`;
const toolCtx = (w: W) => ({ log: () => {}, db, run: w.run, principal: runContext(db, w.run) });
const put = (w: W, loc: string, content: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { memoryId: w.memory.id, loc, name: loc, nodeType: 'info', content, ...extra } });
const row = (w: W, loc: string) => db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc, memoryId: w.memory.id } } });
const edgesOf = async (id: string) =>
  (await db.edge.findMany({ where: { sourceId: id, governedKind: 'INCLUDE' }, select: { targetId: true } })).map((e) => e.targetId).sort();
const holdEdge = (w: W, sourceId: string, targetId: string) => db.edge.create({
  data: { id: generateId(), memoryId: w.memory.id, sourceId, targetId, loc: `includes:${sourceId}:${targetId}`, name: 'includes', governedKind: 'INCLUDE' },
});

type Outcome = { ok: boolean; code: string; message: string };
/** Either door's answer, as the model would see it: a tool result's error, or a thrown refusal. */
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(
  (r) => {
    const res = r as { updated?: boolean; created?: boolean; error?: { code?: string; message?: string } } | string | null | undefined;
    if (res && typeof res === 'object' && (res.updated === false || res.created === false)) {
      return { ok: false, code: String(res.error?.code ?? ''), message: String(res.error?.message ?? '') };
    }
    return { ok: true, code: '', message: '' };
  },
  (e: { extensions?: { code?: string }; message?: string }) => ({ ok: false, code: String(e?.extensions?.code ?? ''), message: String(e?.message ?? '') }),
);
const upd = (w: W, loc: string, args: Record<string, unknown>) => settle(amalitUpdateNode.execute(toolCtx(w), { urn: URN(loc), ...args }));
const create = (w: W, loc: string, content: string) => settle(amalitCreateNode.execute(toolCtx(w), { urn: URN(loc), name: loc, content }));
const output = async (w: W, loc: string, spec: Record<string, unknown>, text: string) => {
  await db.node.update({ where: { loc_memoryId: { loc: 'entry', memoryId: w.memory.id } }, data: { data: { output: { writeTo: URN(loc), ...spec } } } });
  return settle(makeProdRunDeps(db).writeOutput(w.run, URN('entry'), text));
};
type Door = (w: W, loc: string, content: string) => Promise<Outcome>;
const DOORS: Array<[string, Door]> = [
  ['amalit_update_node', (w, loc, content) => upd(w, loc, { content })],
  ['headless output (replace)', (w, loc, content) => output(w, loc, {}, content)],
];

beforeEach(async () => { await cleanDb(db); });

describe('#9109: a userless run under a write grant', () => {
  describe.each(DOORS)('%s', (_door, write) => {
    it('keeps a tag the page already holds: accepted, and the page keeps its INCLUDE edge', async () => {
      const w = await world();
      const page = await put(w, 'out:p', `Mine ${TAG}`);
      await holdEdge(w, page.id, w.b.id);
      expect(await write(w, 'out:p', `Rewritten ${TAG}`)).toMatchObject({ ok: true });
      expect((await row(w, 'out:p')).content).toBe(`Rewritten ${TAG}`);
      expect(await edgesOf(page.id)).toEqual([w.b.id]);
    });

    it('keeps a tag whose target the run cannot read: accepted, its edge stays, and no new edge is made', async () => {
      const w = await world();
      const { hidden } = w;
      const page = await put(w, 'out:p', `Mine ${HIDDEN}`);
      await holdEdge(w, page.id, hidden.id);
      expect(await write(w, 'out:p', `Rewritten ${HIDDEN}`)).toMatchObject({ ok: true });
      expect(await edgesOf(page.id)).toEqual([hidden.id]);
    });

    it('keeps a held tag that has no edge yet: accepted, and no edge is created, though the run could read the target', async () => {
      const w = await world();
      const page = await put(w, 'out:p', `Mine ${TAG}`);
      expect(await write(w, 'out:p', `Rewritten ${TAG}`)).toMatchObject({ ok: true });
      expect(await edgesOf(page.id)).toEqual([]);
    });

    it('drops a held tag: accepted, and the page\'s own edge to it goes', async () => {
      const w = await world();
      const page = await put(w, 'out:p', `Mine ${TAG}`);
      await holdEdge(w, page.id, w.b.id);
      expect(await write(w, 'out:p', 'Mine, no tag now')).toMatchObject({ ok: true });
      expect(await edgesOf(page.id)).toEqual([]);
    });

    it('writes a tag in Markdown code: accepted as text, and no edge is made', async () => {
      const w = await world();
      const page = await put(w, 'out:p', 'plain');
      expect(await write(w, 'out:p', 'see `{{> b}}` here')).toMatchObject({ ok: true });
      expect((await row(w, 'out:p')).content).toBe('see `{{> b}}` here');
      expect(await edgesOf(page.id)).toEqual([]);
    });

    it('writes tags into a node that is already literal (a record): accepted as text, also an unreadable or malformed one, and no edge is made', async () => {
      const w = await world();
      const rec = await put(w, 'out:r', 'log', { nodeType: 'record' });
      const text = `log ${TAG} ${HIDDEN} {{> b bogus=1}}`;
      expect(await write(w, 'out:r', text)).toMatchObject({ ok: true });
      expect((await row(w, 'out:r')).content).toBe(text);
      expect(await edgesOf(rec.id)).toEqual([]);
    });

    it.each([
      ['a readable target', TAG],
      ['a target that does not exist', '{{> nowhere}}'],
      ['a target the run cannot read', HIDDEN],
    ])('refuses a live tag it adds to a page (%s), writes nothing, and the refusal is the same for each', async (_c, tag) => {
      const w = await world();
      const page = await put(w, 'out:p', 'plain');
      const r = await write(w, 'out:p', `plain ${tag}`);
      expect(r.ok).toBe(false);
      expect(r.message).not.toMatch(/B-BODY|H-BODY|doesn't exist|does not exist|can't read|cannot read|unavailable|not found/i);
      const after = await row(w, 'out:p');
      expect(after.content).toBe('plain');
      expect(after.revSeq).toBe(page.revSeq);
      expect(await edgesOf(page.id)).toEqual([]);
    });

    it('refuses a tag it adds next to one the page already holds', async () => {
      const w = await world();
      const page = await put(w, 'out:p', `Mine ${TAG}`);
      await holdEdge(w, page.id, w.b.id);
      expect((await write(w, 'out:p', `Mine ${TAG} {{> entry}}`)).ok).toBe(false);
      expect((await row(w, 'out:p')).content).toBe(`Mine ${TAG}`);
      expect(await edgesOf(page.id)).toEqual([w.b.id]);
    });
  });

  it('one refusal for a tag added to a page, whatever the target: same code, same text bar the tag', async () => {
    const w = await world();
    await put(w, 'out:p', 'plain');
    const seen = new Set<string>();
    for (const tag of [TAG, '{{> nowhere}}', HIDDEN]) {
      const r = await upd(w, 'out:p', { content: `plain ${tag}` });
      seen.add(JSON.stringify([r.code, r.message.replace(tag, '<tag>')]));
    }
    expect(seen.size).toBe(1);
  });

  it('creates a node with tags in it: the run\'s node is literal, so the text is stored as written and no edge is made', async () => {
    const w = await world();
    const viaTool = await create(w, 'out:new', `made ${TAG} ${HIDDEN}`);
    expect(viaTool).toMatchObject({ ok: true });
    const made = await row(w, 'out:new');
    expect(made.content).toBe(`made ${TAG} ${HIDDEN}`);
    expect(await edgesOf(made.id)).toEqual([]);

    expect(await output(w, 'out:fresh', {}, `fresh ${TAG}`)).toMatchObject({ ok: true });
    const fresh = await row(w, 'out:fresh');
    expect(fresh.content).toBe(`fresh ${TAG}`);
    expect(await edgesOf(fresh.id)).toEqual([]);
  });

  it('can\'t turn a record holding a tag into a page, with or without new text', async () => {
    const w = await world();
    await put(w, 'out:r', `log ${TAG}`, { nodeType: 'record' });
    expect((await upd(w, 'out:r', { nodeType: 'info' })).ok).toBe(false);
    expect((await upd(w, 'out:r', { nodeType: 'info', content: `log ${TAG} more` })).ok).toBe(false);
    expect((await row(w, 'out:r')).nodeType).toBe('record');
  });

  // Victor (8135798322): the grant covers the place first, and only then is the stored row read. The place is outside the
  // run's read grant too, so nothing else it may do tells it whether a page is there.
  it.each(DOORS)('a place outside the grant (%s): one refusal whether a page there holds the tag, holds none, or there is no page', async (_door, write) => {
    const w = await world({ prefix: 'out:' });
    const held = await put(w, 'priv:held', `Mine ${TAG}`);
    await holdEdge(w, held.id, w.b.id);
    await put(w, 'priv:bare', 'plain');
    const answers: Outcome[] = [];
    for (const loc of ['priv:held', 'priv:bare', 'priv:none']) {
      const r = await write(w, loc, `Rewritten ${TAG}`);
      answers.push({ ...r, message: r.message.replace(URN(loc), '<urn>').replace(loc, '<loc>') });
    }
    expect(answers[0].ok).toBe(false);
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    expect((await row(w, 'priv:held')).content).toBe(`Mine ${TAG}`);
    expect((await row(w, 'priv:bare')).content).toBe('plain');
    expect(await db.node.count({ where: { memoryId: w.memory.id, loc: 'priv:none' } })).toBe(0);
  });

  it('judges the tags on the locked row: a competing edit that drops the tag first makes the run\'s "kept" tag an added one', async () => {
    const w = await world();
    const page = await put(w, 'out:p', `Mine ${TAG}`);
    await holdEdge(w, page.id, w.b.id);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => { locked = r; });
    const competitor = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${page.id} FOR UPDATE`;
      await tx.node.update({ where: { id: page.id }, data: { content: 'Mine, no tag' } });
      await tx.edge.deleteMany({ where: { sourceId: page.id, governedKind: 'INCLUDE' } });
      locked();
      await held;
    }, { timeout: 20_000 });
    await isLocked;
    const run = upd(w, 'out:p', { content: `Rewritten ${TAG}` });
    await new Promise((r) => setTimeout(r, 400));
    release();
    await competitor;
    expect((await run).ok).toBe(false);
    expect((await row(w, 'out:p')).content).toBe('Mine, no tag');
    expect(await edgesOf(page.id)).toEqual([]);
  });
});

// Jimmy (8170235502, F1): the relaxation is for a run door only. A write that does not judge its own tags (no
// `includeTagPolicy`, so no `includesJudged`) still meets condition 4: no content write by the grant to a page holding an
// INCLUDE edge, whatever the new text holds.
describe('#9109: the grant relaxes condition 4 only for a door that judges the tags', () => {
  it('the grant check: a page with an INCLUDE edge is refused without includesJudged and covered with it', async () => {
    const w = await world();
    const page = await put(w, 'out:p', `Mine ${TAG}`);
    await holdEdge(w, page.id, w.b.id);
    await put(w, 'out:q', 'plain');
    const auth = runContext(db, w.run);
    expect(await userlessRunHoldsMemoryWriteGrant(db, auth, w.memory.id, { loc: 'out:p', verb: 'update' })).toBe(false);
    expect(await userlessRunHoldsMemoryWriteGrant(db, auth, w.memory.id, { loc: 'out:p', verb: 'update', includesJudged: true })).toBe(true);
    // Control: the same check on a page with no INCLUDE edge passes without it, so the edge is what refused above.
    expect(await userlessRunHoldsMemoryWriteGrant(db, auth, w.memory.id, { loc: 'out:q', verb: 'update' })).toBe(true);
  });

  const coreUpdate = (w: W, loc: string, content: string) => {
    const principal = runContext(db, w.run);
    return settle(writeNodeCore(
      { memoryId: w.memory.id, loc, content, reason: 'test: a door without includeTagPolicy' } as never,
      principal,
      'update',
      { ownerLimit: 'count-only', sizeCeiling: 'check', authoring: runAuthoring(principal, w.run) },
    ));
  };

  it.each([
    ['keeps the held tag', `Rewritten ${TAG}`],
    ['holds no tag', 'Rewritten, no tag'],
  ])('a write without includeTagPolicy to a page with an INCLUDE edge is refused when the new text %s', async (_c, content) => {
    const w = await world();
    const page = await put(w, 'out:p', `Mine ${TAG}`);
    await holdEdge(w, page.id, w.b.id);
    const r = await coreUpdate(w, 'out:p', content);
    expect(r).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    const after = await row(w, 'out:p');
    expect(after.content).toBe(`Mine ${TAG}`);
    expect(after.revSeq).toBe(page.revSeq);
    expect(await edgesOf(page.id)).toEqual([w.b.id]);
  });

  it('control: the same write to a page with no INCLUDE edge is accepted', async () => {
    const w = await world();
    await put(w, 'out:q', 'plain');
    expect(await coreUpdate(w, 'out:q', 'Rewritten, no tag')).toMatchObject({ ok: true });
    expect((await row(w, 'out:q')).content).toBe('Rewritten, no tag');
  });
});

describe('#9109 control: a run WITH an on-behalf-of user is judged as before', () => {
  it('keeps a held tag, refuses an added one, takes a tag in code or in a record as text', async () => {
    const w = await world({ withUser: true });
    const page = await put(w, 'out:p', `Mine ${TAG}`);
    await holdEdge(w, page.id, w.b.id);
    expect(await upd(w, 'out:p', { content: `Rewritten ${TAG}` })).toMatchObject({ ok: true });
    expect((await upd(w, 'out:p', { content: `Rewritten ${TAG} {{> entry}}` })).ok).toBe(false);
    expect(await upd(w, 'out:p', { content: 'see `{{> entry}}`' })).toMatchObject({ ok: true });
    await put(w, 'out:r', 'log', { nodeType: 'record' });
    expect(await upd(w, 'out:r', { content: `log ${TAG}` })).toMatchObject({ ok: true });
    // A user-backed run's held tag with no edge still gets its edge, as any writer who can read the target does.
    const bare = await put(w, 'out:q', `Q ${TAG}`);
    expect(await upd(w, 'out:q', { content: `Q again ${TAG}` })).toMatchObject({ ok: true });
    expect(await edgesOf(bare.id)).toEqual([w.b.id]);
  });
});

// A caller the run doors never are: it passes the run's policy, but not the stamp the doors put in `data`. Its created row is a page.
const coreCreate = (w: W, loc: string, content: string, extra: Record<string, unknown> = {}) => {
  const principal = runContext(db, w.run);
  return settle(writeNodeCore(
    { memoryId: w.memory.id, loc, name: loc, nodeType: 'info', content, reason: 'test: a create with the run policy and no stamp', ...extra } as never,
    principal,
    'create',
    { ownerLimit: 'count-only', sizeCeiling: 'check', authoring: runAuthoring(principal, w.run), includeTagPolicy: RUN_INCLUDE_TAG_POLICY },
  ));
};

// amalit-server#9287 (follow-ups of #9259): pins that the create wiring and the output door's claim stay tied to the write.
describe('#9287: the create check is wired through the write core', () => {
  const count = (w: W, loc: string) => db.node.count({ where: { memoryId: w.memory.id, loc, deletedAt: null } });

  it('refuses a live tag in a created page (not literal), and the node is not made', async () => {
    const w = await world();
    const r = await coreCreate(w, 'out:page', `made ${TAG}`);
    expect(r).toMatchObject({ ok: false, code: 'RUN_INCLUDE_TAG_REFUSED' });
    expect(await count(w, 'out:page')).toBe(0);
  });

  it('refuses it for a create onto a tombstone too (the revive is a create), and the row stays deleted', async () => {
    const w = await world();
    const dead = await put(w, 'out:dead', 'old', { deletedAt: new Date() });
    const r = await coreCreate(w, 'out:dead', `made ${TAG}`);
    expect(r).toMatchObject({ ok: false, code: 'RUN_INCLUDE_TAG_REFUSED' });
    expect((await row(w, 'out:dead')).deletedAt).not.toBeNull();
    expect((await row(w, 'out:dead')).content).toBe('old');
    expect(dead.id).toBe((await row(w, 'out:dead')).id);
  });

  it('controls: a created page without a tag, and a created node the run stamped with a tag, are accepted', async () => {
    const w = await world();
    expect(await coreCreate(w, 'out:plain', 'no tag here')).toMatchObject({ ok: true });
    expect(await count(w, 'out:plain')).toBe(1);
    expect(await coreCreate(w, 'out:stamped', `made ${TAG}`, { data: { appRunId: w.run.id } })).toMatchObject({ ok: true });
    const made = await row(w, 'out:stamped');
    expect(made.content).toBe(`made ${TAG}`);
    expect(await edgesOf(made.id)).toEqual([]);
  });
});

describe('#9287: a user-backed run\'s created node is judged too', () => {
  it('amalit_create_node by a run with an on-behalf-of user: the node is stamped, so a tag in it is text and makes no edge', async () => {
    const w = await world({ withUser: true });
    expect(await create(w, 'out:new', `made ${TAG} ${HIDDEN}`)).toMatchObject({ ok: true });
    const made = await row(w, 'out:new');
    expect(made.content).toBe(`made ${TAG} ${HIDDEN}`);
    expect(await edgesOf(made.id)).toEqual([]);
    // Control: the update door of the same run still refuses a tag added to a page (the #9109 control above).
    await put(w, 'out:p', 'plain');
    expect((await upd(w, 'out:p', { content: `plain ${TAG}` })).ok).toBe(false);
  });

  // The door always stamps what it creates, so its created row is literal and a judged and an unjudged create look alike there.
  // What the door's `includeTagPolicy` buys a user-backed run is the core's judgement of a created page, so pin that: a page created
  // with the policy and no stamp is refused for this principal as for a userless one (without the policy it would be stored).
  it('the write core judges a user-backed run\'s created page: a live tag in it is refused, and the node is not made', async () => {
    const w = await world({ withUser: true });
    expect(await coreCreate(w, 'out:page', `made ${TAG}`)).toMatchObject({ ok: false, code: 'RUN_INCLUDE_TAG_REFUSED' });
    expect(await db.node.count({ where: { memoryId: w.memory.id, loc: 'out:page', deletedAt: null } })).toBe(0);
    expect(await coreCreate(w, 'out:plain', 'no tag here')).toMatchObject({ ok: true });
  });
});

describe('#9287: the output door\'s pre-check claims what its write does', () => {
  it('names one policy for both: the constant the write passes judges its own tags', () => {
    expect(includesJudgedBy(RUN_INCLUDE_TAG_POLICY)).toBe(true);
    expect(includesJudgedBy(undefined)).toBe(false);
  });

  it('a grant-covered page that holds an INCLUDE edge passes the pre-check and the write together (a userless run)', async () => {
    const w = await world();
    const page = await put(w, 'out:p', `Mine ${TAG}`);
    await holdEdge(w, page.id, w.b.id);
    expect(await output(w, 'out:p', {}, `Rewritten ${TAG}`)).toMatchObject({ ok: true });
    expect((await row(w, 'out:p')).content).toBe(`Rewritten ${TAG}`);
    expect(await edgesOf(page.id)).toEqual([w.b.id]);
  });
});
