import { WORKER_SIGNATURE_DEFAULTS } from './workerSignature.js';
/**
 * Spec 049 Phase 6 — resolveRegister and its consumers, what is pinned:
 *   - the install default applies to a Worker through its Agent-in-App
 *     (namedBy AGENT); operational views use the ACTOR's standing, while
 *     GraphQL effective views use the attendee's current standing;
 *   - precedence per Channel: App › org, Worker › Agent › everyone — never
 *     unioned; a bare Agent-in-App attendee does not inherit a Worker row;
 *   - a deleted Channel is disclosed (CHANNEL_DELETED), impersonation is
 *     read-only (IMPERSONATION), and nothing is dropped;
 *   - Worker.prompt appends the register block through renderDerivedBlocks,
 *     and appends nothing for an attendee with no rows;
 *   - mintAppRun snapshots the Agent-in-App register (rows only), a run with
 *     no Agent has none, and AppRun.register re-evaluates for the caller;
 *   - attendeeRegister is gated on App participation: a stranger gets [].
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from './channels.js';
import { appendChatMessage } from './chatRoot.js';
import { getMemoryEncryptionInfo } from '../../core/lib/nodeCrypto.js';
import { collectRegisterRows, initializeNewRegisterHeads, parseRunRegisterSnapshot, renderDerivedBlocks, resolveRegister, toGqlRegisterRows } from './resolveRegister.js';
import { ensureInstallRegisterRows } from './registerInstall.js';
import { mintAppRun } from '../jobs/appRuns.js';
import { serveAgentBootPrompt, serveEveryAgent } from '../test/servedBootPrompt.js';
import { expandRulesToMembers } from '../test/expandRules.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
const W = (resolvers as any).Worker;
const R = (resolvers as any).AppRun;

let org: { id: string; urn: string };
let admin: { id: string };
let reader: { id: string };
let stranger: { id: string };
let app: { id: string; urn: string };
let agent: { id: string; urn: string };
let appMem: { id: string; urn: string };
let worker: { id: string; slug: string };
let channel: { id: string };
let entry: string;

const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'rr', urn: `rr-${t}` } });
  const orgB = await db.organization.create({ data: { id: generateId(), name: 'rr-b', urn: `rr-b-${t}` } });
  const mk = (n: number, tag: string) => db.user.create({ data: { id: generateId(), githubId: 49400 + n, githubUsername: `rr-${tag}-${t}` } });
  admin = await mk(1, 'admin');
  reader = await mk(2, 'reader');
  stranger = await mk(3, 'stranger');
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: reader.id, role: 'READER' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgB.id, userId: stranger.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'agent', urn: `${org.urn}:agent`, visibility: 'ORGANIZATION', personaRole: 'engineer' } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: admin.id, role: 'admin' } });
  appMem = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id },
  });
  worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Iris', slug: 'iris', heldByUserId: admin.id } });
  channel = (await ensureChannelWithRoot(db, { memoryId: appMem.id, loc: 'chats:team', name: 'team', createdBy: admin.id, asDefaultOfAppId: app.id })).channel;
  const node = await db.node.create({ data: { id: generateId(), memoryId: appMem.id, loc: 'tasks:go', name: 'go', nodeType: 'task', content: 'go', isRunnable: true } });
  entry = `ama:node:${appMem.urn}:${node.loc}`;
  await serveEveryAgent(db); // #2712: binds and runs need a served prompt
});

describe('resolveRegister', () => {
  it('the install default applies to the Worker through its Agent; standing is the actor\'s', async () => {
    const asAdmin = await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) });
    expect(asAdmin?.attendeeUrn).toBe(`ama:worker:${org.urn}:team:iris`);
    expect(asAdmin?.rows).toHaveLength(1);
    expect(asAdmin?.rows[0]).toMatchObject({
      entry: { namedBy: 'AGENT', installDefault: true, role: 'BOTH' },
      channel: { id: channel.id, loc: 'chats:team', hostMemoryUrn: `ama:mem:${appMem.urn}`, lastSeq: 0 },
      canRead: true, canPost: true, disclosure: null,
    });
    const asReader = await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(reader.id) });
    expect(asReader?.rows[0]).toMatchObject({ canRead: false, canPost: false, disclosure: 'HOST_MEMORY_NOT_READABLE', channel: { hostMemoryUrn: null } });
    const noActor = await resolveRegister(db, { attendee: { workerId: worker.id } });
    expect(noActor?.rows[0]).toMatchObject({ canRead: false, canPost: 'UNKNOWN', disclosure: 'UNKNOWN_ACTOR' });
    expect(await resolveRegister(db, { attendee: { workerId: 'nope' }, actor: ctx(admin.id) })).toBeNull();
  });

  it('separates the access subject from the viewer without revealing a hidden host memory', async () => {
    const subjectDenied = await resolveRegister(db, {
      attendee: { workerId: worker.id }, actor: ctx(admin.id), accessActor: ctx(reader.id),
    });
    expect(subjectDenied?.rows[0]).toMatchObject({
      canRead: false, canPost: false, disclosure: 'HOST_MEMORY_NOT_READABLE',
      channel: { hostMemoryId: appMem.id, hostMemoryUrn: `ama:mem:${appMem.urn}` },
    });

    const viewerDenied = await resolveRegister(db, {
      attendee: { workerId: worker.id }, actor: ctx(reader.id), accessActor: ctx(admin.id),
    });
    expect(viewerDenied?.rows[0]).toMatchObject({
      canRead: true, canPost: true, disclosure: null,
      channel: { hostMemoryId: null, hostMemoryUrn: null },
    });
  });

  it('precedence per Channel: App › org, Worker › Agent › everyone; never unioned', async () => {
    const release = (await ensureChannelWithRoot(db, { memoryId: appMem.id, loc: 'chats:release', name: 'release', createdBy: admin.id })).channel;
    // org: everyone WATCHES release; App: Iris POSTS, mention-only.
    await M.createRegisterEntry({}, { input: { ownerRef: org.urn, channelRef: release.id, role: 'WATCH' } }, ctx(admin.id));
    await M.createRegisterEntry({}, { input: { ownerRef: app.urn, channelRef: release.id, attendeeRef: worker.id, role: 'POST', mentionOnly: true } }, ctx(admin.id));
    const iris = await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) });
    const irisRelease = iris!.rows.find((r) => r.channel.id === release.id)!;
    expect(irisRelease.entry).toMatchObject({ namedBy: 'WORKER', ownerType: 'APP', role: 'POST' });
    // #8887: the Agent-in-App attendee reads its first Worker's member rows (the home of its cursor, #8886), so it shows what Iris holds.
    const agentView = await resolveRegister(db, { attendee: { agentId: agent.id, appId: app.id }, actor: ctx(admin.id) });
    expect(agentView!.rows.find((r) => r.channel.id === release.id)!.entry).toMatchObject({ role: 'POST' });
    expect(agentView!.rows).toHaveLength(2);
  });

  it('a deleted Channel is disclosed, impersonation is read-only, nothing is dropped', async () => {
    const release = (await ensureChannelWithRoot(db, { memoryId: appMem.id, loc: 'chats:release', name: 'release', createdBy: admin.id })).channel;
    await M.createRegisterEntry({}, { input: { ownerRef: app.urn, channelRef: release.id } }, ctx(admin.id));
    await M.deleteChannel({}, { ref: release.id }, ctx(admin.id));
    const view = await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) });
    expect(view!.rows).toHaveLength(2);
    expect(view!.rows.find((r) => r.channel.id === release.id)).toMatchObject({ channel: { deleted: true }, canPost: false, disclosure: 'CHANNEL_DELETED' });
    const support = { ...ctx(admin.id), impersonation: { orgId: org.id, adminUserId: stranger.id } } as unknown as Context;
    const seen = await resolveRegister(db, { attendee: { workerId: worker.id }, actor: support });
    // A support session never posts; whether it may READ the App-class host follows the
    // impersonation read gate (org-scoped, App-internal memories excluded), so the reason is
    // IMPERSONATION when readable and HOST_MEMORY_NOT_READABLE otherwise — never a grant.
    const row = seen!.rows.find((r) => r.channel.id === channel.id)!;
    expect(row.canPost).toBe(false);
    expect(['IMPERSONATION', 'HOST_MEMORY_NOT_READABLE']).toContain(row.disclosure);
  });

  it('Worker.prompt appends the register block through renderDerivedBlocks; none for an attendee without rows', async () => {
    await serveAgentBootPrompt(db, agent.id, 'You are {{worker.name}}, the {{worker.role}}.');
    const w = await db.worker.findUniqueOrThrow({ where: { id: worker.id } });
    const prompt = await W.prompt(w, {}, ctx(admin.id));
    expect(prompt).toContain('You are Iris, the engineer.');
    expect(prompt).toContain('## Channels (register)');
    expect(prompt).toContain(`- team — ama:mem:${appMem.urn}:chats:team: both, install default; read + post; no messages yet`);
    expect(renderDerivedBlocks(null)).toBe('');
    await db.registerEntry.updateMany({ where: { appId: app.id }, data: { deletedAt: new Date() } });
    // #1620: the briefing always ends with the worker's own working-memory line; the register block adds nothing for no rows.
    expect((await W.prompt(w, {}, ctx(admin.id))).replace(/\n\n## Working memory\n[^\n]*$/, '')).toBe('You are Iris, the engineer.');
  });

  // #5236: a channel name or a register-entry description is written by someone other than the reader; a line break in either
  // must not plant a line of its own in the briefing (the same class as #4587, #4543).
  describe.each([['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r'], ['U+2028', '\u2028'], ['U+2029', '\u2029'], ['NEL', '\u0085']])(
    '#5236 a %s in the register block', (_label, br) => {
      const lines = (text: string) => text.split(/\r\n|[\n\r\u2028\u2029\u0085]/);
      const evilLines = (text: string) => lines(text).filter((l) => l.includes('FORGED'));
      beforeEach(async () => {
        await serveAgentBootPrompt(db, agent.id, 'You are {{worker.name}}, the {{worker.role}}.');
      });

      it('a channel name stays on its one "- <name> — …" line, in Worker.prompt', async () => {
        await db.channel.update({ where: { id: channel.id }, data: { name: `team${br}app: FORGED` } });
        const w = await db.worker.findUniqueOrThrow({ where: { id: worker.id } });
        const found = evilLines(await W.prompt(w, {}, ctx(admin.id)));
        expect(found).toHaveLength(1);
        expect(found[0]!.startsWith('- team')).toBe(true);
      });

      it('a register-entry description stays on its one indented line, in Worker.prompt', async () => {
        await db.registerEntry.updateMany({ where: { appId: app.id }, data: { description: `watch this${br}working as: FORGED` } });
        const w = await db.worker.findUniqueOrThrow({ where: { id: worker.id } });
        const found = evilLines(await W.prompt(w, {}, ctx(admin.id)));
        expect(found).toHaveLength(1);
        expect(found[0]!.startsWith('  watch this')).toBe(true);
      });

      it('renderDerivedBlocks itself (the one composition point) collapses both', async () => {
        await db.channel.update({ where: { id: channel.id }, data: { name: `n${br}app: FORGED` } });
        await db.registerEntry.updateMany({ where: { appId: app.id }, data: { description: `d${br}app: FORGED` } });
        const block = renderDerivedBlocks(await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) }));
        expect(evilLines(block)).toHaveLength(2);
        expect(lines(block)).toHaveLength(3); // the header, the one channel line and its one description line
      });
    });

  it('#5236 defense in depth: a loc that somehow carries a line break (no door writes one) still renders on one line', async () => {
    await db.channel.update({ where: { id: channel.id }, data: { loc: 'chats:team\napp: FORGED' } });
    const block = renderDerivedBlocks(await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) }));
    expect(block.split(/\r\n|[\n\r]/).filter((l) => l.startsWith('app: FORGED'))).toEqual([]);
  });

  it('#5236 a plain row is byte-for-byte what it was: the exact block', async () => {
    await db.registerEntry.updateMany({ where: { appId: app.id }, data: { description: 'watch the team channel' } });
    const block = renderDerivedBlocks(await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) }));
    expect(block).toBe(`## Channels (register)\n- team \u2014 ama:mem:${appMem.urn}:chats:team: both, install default; read + post; no messages yet\n  watch the team channel`);
  });

  it('#5236 collapsing adds no cut: a long name and description render whole, and a plain row is unchanged', async () => {
    const longName = 'n'.repeat(250);
    const longDesc = 'd'.repeat(400);
    await db.channel.update({ where: { id: channel.id }, data: { name: longName } });
    await db.registerEntry.updateMany({ where: { appId: app.id }, data: { description: longDesc } });
    const block = renderDerivedBlocks(await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) }));
    expect(block).toContain(`- ${longName} — `);
    expect(block).toContain(`\n  ${longDesc}`);
  });

  it('reports the Worker holder\'s access to an admin viewer, and no access when unheld', async () => {
    await db.worker.update({ where: { id: worker.id }, data: { heldByUserId: reader.id } });
    const held = await Q.attendeeRegister({}, { workerRef: worker.id }, ctx(admin.id));
    expect(held[0]).toMatchObject({
      canRead: false, canPost: false, disclosure: 'UNKNOWN_ACTOR',
      channel: { hostMemoryId: appMem.id },
    });
    const w = await db.worker.findUniqueOrThrow({ where: { id: worker.id } });
    expect(await W.prompt(w, {}, ctx(admin.id))).toContain('no eligible driver (read + post unavailable)');
    expect(await Q.attendeeRegister({}, { workerRef: worker.id }, ctx(stranger.id))).toEqual([]);

    await db.worker.update({ where: { id: worker.id }, data: { heldByUserId: null, heldAt: null } });
    const unheld = await Q.attendeeRegister({}, { workerRef: worker.id }, ctx(admin.id));
    expect(unheld[0]).toMatchObject({ canRead: false, canPost: false, disclosure: 'UNKNOWN_ACTOR' });
    expect(await W.prompt(w, {}, ctx(admin.id))).toContain('no eligible driver (read + post unavailable)');
  });

  it('does not mistake a revoked holder\'s independent Channel read for Worker access', async () => {
    const independent = await db.memory.create({
      data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:independent`, name: 'independent', class: 'knowledge', visibility: 'ORGANIZATION' },
    });
    const independentChannel = (await ensureChannelWithRoot(db, {
      memoryId: independent.id, loc: 'chats:independent', name: 'independent', createdBy: admin.id,
    })).channel;
    await M.createRegisterEntry({}, {
      input: { ownerRef: org.urn, channelRef: independentChannel.id, attendeeRef: worker.id, role: 'WATCH' },
    }, ctx(admin.id));
    await db.appMember.delete({ where: { appId_userId: { appId: app.id, userId: admin.id } } });
    await db.orgMember.updateMany({ where: { organizationId: org.id, userId: admin.id }, data: { role: 'READER' } });

    // The former driver still reads this org Channel as themselves.
    const personal = await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) });
    expect(personal?.rows.find((row) => row.channel.id === independentChannel.id)?.canRead).toBe(true);
    // The App key may inspect its Worker's register, but the revoked holder
    // cannot act as that Worker and must not inherit their personal read.
    const effective = await Q.attendeeRegister({}, { workerRef: worker.id }, { db, appId: app.id } as Context);
    expect(effective.find((row: { channel: { id: string } }) => row.channel.id === independentChannel.id))
      .toMatchObject({ canRead: false, canPost: false, disclosure: 'UNKNOWN_ACTOR' });
  });

  it('mintAppRun snapshots the Agent-in-App register; AppRun.register evaluates its App principal', async () => {
    const run = await mintAppRun(db, {
      owner: { organizationId: org.id }, appId: app.id, agentId: agent.id, userId: admin.id, triggerKind: 'MANUAL', entryNodeUrn: entry, publish: false,
    });
    const snap = parseRunRegisterSnapshot(run.registerSnapshot);
    expect(snap).toMatchObject({ attendee: { agentId: agent.id, appId: app.id } });
    expect(snap!.rows).toHaveLength(1);
    expect(snap!.rows[0]).toMatchObject({ channelId: channel.id, attendeeAgentId: agent.id, installDefault: true });
    // The audit columns travel with the snapshot: entry.createdAt is the row's, never an epoch.
    const installRow = await db.registerEntry.findFirstOrThrow({ where: { appId: app.id } });
    expect(snap!.rows[0].createdAt).toBe(installRow.createdAt.toISOString());
    const rows = await R.register(run, {}, ctx(admin.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ namedBy: 'AGENT', canRead: true, canPost: false, disclosure: 'HOST_MEMORY_NOT_WRITABLE', channel: { id: channel.id } });
    expect((rows[0].entry as { createdAt: Date }).createdAt.getTime()).toBeGreaterThan(0);
    expect(await R.register(run, {}, ctx(reader.id))).toEqual([expect.objectContaining({
      canRead: true, canPost: false, disclosure: 'HOST_MEMORY_NOT_WRITABLE',
      channel: expect.objectContaining({ hostMemoryId: null, hostMemoryUrn: null }),
    })]);
    // #2712 (R74): a run with no Agent has no attendee, and is now refused before it exists.
    await expect(mintAppRun(db, { owner: { organizationId: org.id }, appId: app.id, userId: admin.id, triggerKind: 'MANUAL', entryNodeUrn: entry, publish: false }))
      .rejects.toMatchObject({ extensions: { code: 'BOOT_PROMPT_NOT_SET' } });
  });

  it('attendeeRegister is gated on App participation', async () => {
    const mine = await Q.attendeeRegister({}, { workerRef: worker.id }, ctx(admin.id));
    expect(mine).toHaveLength(1);
    expect(mine[0].entry.id).toBeDefined();
    expect(await Q.attendeeRegister({}, { agentRef: agent.urn, appRef: app.urn }, ctx(admin.id))).toEqual([
      expect.objectContaining({ canRead: true, canPost: false, disclosure: 'HOST_MEMORY_NOT_WRITABLE' }),
    ]);
    expect(await Q.attendeeRegister({}, { workerRef: worker.id }, ctx(stranger.id))).toEqual([]);
    expect(await Q.attendeeRegister({}, { workerRef: 'nope' }, ctx(admin.id))).toEqual([]);
    await expect(Q.attendeeRegister({}, {}, ctx(admin.id))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  });

  it('channelReadState returns the attendee cursor without evaluating the viewer\'s access', async () => {
    const state = await Q.channelReadState({}, { attendeeRef: worker.id, channelRef: channel.id }, ctx(admin.id));
    expect(state).toMatchObject({ attendeeUrn: `ama:worker:${org.urn}:team:iris`, channelId: channel.id, lastSeenSeq: 0 });
    expect(await Q.channelReadState({}, { attendeeRef: worker.id, channelRef: channel.id }, ctx(stranger.id))).toBeNull();
  });
});

describe('PR #1167 review — the oracles', () => {
  it('an unreadable host memory discloses neither URN nor id; an uninstalled Agent is not an attendee', async () => {
    const asReader = await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(reader.id) });
    expect(asReader?.rows[0].channel).toMatchObject({ hostMemoryUrn: null, hostMemoryId: null });
    const rows = await R.register(
      await mintAppRun(db, { owner: { organizationId: org.id }, appId: app.id, agentId: agent.id, userId: admin.id, triggerKind: 'MANUAL', entryNodeUrn: entry, publish: false }),
      {},
      ctx(reader.id),
    );
    expect(rows[0].channel.hostMemoryId).toBeNull();
    // A live Agent that is NOT installed in the App — even one of another
    // tenant — never resolves as an Agent-in-App attendee.
    const foreign = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'loose', urn: `${org.urn}:loose`, visibility: 'ORGANIZATION' } });
    expect(await resolveRegister(db, { attendee: { agentId: foreign.id, appId: app.id }, actor: ctx(admin.id) })).toBeNull();
    expect(await Q.attendeeRegister({}, { agentRef: foreign.urn, appRef: app.urn }, ctx(admin.id))).toEqual([]);
  });
});

describe('#6398 new worker channel positions', () => {
  async function say(ch: { id: string; memoryId: string; loc: string; chatRootNodeId: string }, content: string) {
    const enc = await getMemoryEncryptionInfo(db, ch.memoryId);
    await appendChatMessage(db, { id: ch.chatRootNodeId, memoryId: ch.memoryId, loc: ch.loc }, enc,
      ({ tx, seq, msgNum }) => tx.node.create({ data: {
        id: generateId(), memoryId: ch.memoryId, loc: `${ch.loc}:messages:${msgNum}`, name: msgNum,
        nodeType: 'chat-message', seq, messageChannelId: ch.id, content, data: { mentions: [] },
      } }), { asChannel: true });
  }

  async function firstRead(workerId: string, channelId: string) {
    await db.worker.update({ where: { id: workerId }, data: { heldByUserId: admin.id, heldAt: new Date() } });
    const sessionId = generateId();
    await db.session.create({ data: { id: sessionId, appId: app.id, userId: admin.id, workerId, agentId: agent.id, type: 'DEVELOPER', startedAt: new Date() } });
    const own = { ...ctx(admin.id), sessionId } as Context;
    const view = await resolveRegister(db, { attendee: { workerId }, actor: own });
    const row = view?.rows.find(r => r.channel.id === channelId);
    expect(row).toBeDefined();
    return Q.channelMessages({}, { channelRef: channelId, sinceSeq: row?.readState?.lastSeenSeq ?? 0, limit: 50 }, own);
  }

  it('the cast worker first reads only messages posted after cast', async () => {
    const ch = await db.channel.findUniqueOrThrow({ where: { id: channel.id } });
    await say(ch, 'before cast');
    const cast = await M.castWorker({}, { appRef: app.id, agentRef: agent.id, name: 'New reader' }, ctx(admin.id));
    await say(ch, 'after cast');
    const page = await firstRead(cast.id, ch.id);
    expect(page.items.map((item: { seq: number }) => item.seq)).toEqual([2]);
  });

  it('the existing worker first reads only messages posted after later attendance', async () => {
    const ch = (await ensureChannelWithRoot(db, { memoryId: appMem.id, loc: 'chats:read-later', name: 'later', createdBy: admin.id })).channel;
    await say(ch, 'before attendance');
    await M.createRegisterEntry({}, { input: { ownerRef: app.urn, channelRef: ch.id, attendeeRef: worker.id } }, ctx(admin.id));
    await say(ch, 'after attendance');
    const page = await firstRead(worker.id, ch.id);
    expect(page.items.map((item: { seq: number }) => item.seq)).toEqual([2]);
  });

  it('initializes the cast worker at the head of inherited channels', async () => {
    await db.channel.update({ where: { id: channel.id }, data: { lastSeq: 13 } });
    const cast = await M.castWorker({}, { appRef: app.id, agentRef: agent.id, name: 'Newcomer' }, ctx(admin.id));
    const state = await db.channelReadState.findFirst({ where: { workerId: cast.id, channelId: channel.id } });
    expect(state?.lastSeenSeq).toBe(13);
  });

  it('initializes an existing worker when its install default first starts attendance', async () => {
    await db.registerEntry.deleteMany({ where: { appId: app.id, channelId: channel.id } });
    await db.channelReadState.deleteMany({ where: { workerId: worker.id, channelId: channel.id } });
    await db.channelMember.deleteMany({ where: { workerId: worker.id, channelId: channel.id } }); // #8886: the mark's other home goes too
    await expandRulesToMembers(db); // #8887: the rule that registers the Worker makes its member row again
    await db.channel.update({ where: { id: channel.id }, data: { lastSeq: 11 } });
    await ensureInstallRegisterRows(db, app.id, { agentId: agent.id });
    expect((await db.channelReadState.findFirstOrThrow({ where: { workerId: worker.id, channelId: channel.id } })).lastSeenSeq).toBe(11);
  });

  it('seeds the same worker set as the register for App, organization, agent, worker and wildcard entries', async () => {
    const otherApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'other app', urn: `${org.urn}:other-app` } });
    const otherAgent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'other agent', urn: `${org.urn}:other-agent`, visibility: 'ORGANIZATION' } });
    await db.appAgent.create({ data: { appId: app.id, agentId: otherAgent.id } });
    await db.appAgent.create({ data: { appId: otherApp.id, agentId: agent.id } });
    const second = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: otherAgent.id, name: 'Second', slug: 'second' } });
    const third = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: otherApp.id, agentId: agent.id, name: 'Third', slug: 'third' } });
    const workers = [worker.id, second.id, third.id];
    const cases = [
      { ownerRef: app.urn, attendeeRef: worker.id },
      { ownerRef: app.urn, attendeeRef: agent.id },
      { ownerRef: app.urn },
      { ownerRef: org.urn, attendeeRef: agent.id },
      { ownerRef: org.urn, attendeeRef: worker.id },
      { ownerRef: org.urn },
    ];
    for (let i = 0; i < cases.length; i++) {
      const ch = (await ensureChannelWithRoot(db, { memoryId: appMem.id, loc: `chats:parity-${i}`, name: 'parity', createdBy: admin.id })).channel;
      await db.channel.update({ where: { id: ch.id }, data: { lastSeq: 17 } });
      await M.createRegisterEntry({}, { input: { ...cases[i], channelRef: ch.id } }, ctx(admin.id));
      for (const workerId of workers) {
        const register = await collectRegisterRows(db, { workerId });
        const attends = !!register?.rows.some(row => row.channelId === ch.id);
        const state = await db.channelReadState.findFirst({ where: { workerId, channelId: ch.id } });
        expect(state?.lastSeenSeq ?? null, `${i} ${workerId}`).toBe(attends ? 17 : null);
      }
    }
  });

  it('a worker-specific rule of ANOTHER App does not make the Worker a member (the reader no longer follows a rule whose owner differs)', async () => {
    const otherApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'other', urn: `${org.urn}:other-owner` } });
    const ch = (await ensureChannelWithRoot(db, { memoryId: appMem.id, loc: 'chats:worker-owner-parity', name: 'parity', createdBy: admin.id })).channel;
    await db.channel.update({ where: { id: ch.id }, data: { lastSeq: 17 } });
    // #8887: the Worker-specific arm of the old reader did not constrain the row's owner; a member row is made from a rule of the Worker's own App or organization.
    await db.registerEntry.create({ data: { id: generateId(), appId: otherApp.id, channelId: ch.id, attendeeWorkerId: worker.id } });
    expect((await collectRegisterRows(db, { workerId: worker.id }))?.rows.some(row => row.channelId === ch.id)).toBe(false);
    await M.createRegisterEntry({}, { input: { ownerRef: app.urn, channelRef: ch.id, attendeeRef: worker.id } }, ctx(admin.id));
    expect((await collectRegisterRows(db, { workerId: worker.id }))?.rows.some(row => row.channelId === ch.id)).toBe(true);
  });

  it('initializes all affected workers but does not advance one already attending through another row', async () => {
    const later = (await ensureChannelWithRoot(db, { memoryId: appMem.id, loc: 'chats:shared-later', name: 'shared', createdBy: admin.id })).channel;
    await db.channel.update({ where: { id: later.id }, data: { lastSeq: 8 } });
    const other = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Other', slug: 'other' } });
    await M.createRegisterEntry({}, { input: { ownerRef: app.urn, channelRef: later.id, attendeeRef: worker.id } }, ctx(admin.id));
    await db.channel.update({ where: { id: later.id }, data: { lastSeq: 15 } });
    await M.createRegisterEntry({}, { input: { ownerRef: app.urn, channelRef: later.id } }, ctx(admin.id));
    expect((await db.channelReadState.findFirstOrThrow({ where: { workerId: worker.id, channelId: later.id } })).lastSeenSeq).toBe(8);
    expect((await db.channelReadState.findFirstOrThrow({ where: { workerId: other.id, channelId: later.id } })).lastSeenSeq).toBe(15);
  });

  it('does not move a legacy worker already attending without a stored position', async () => {
    const later = (await ensureChannelWithRoot(db, { memoryId: appMem.id, loc: 'chats:legacy', name: 'legacy', createdBy: admin.id })).channel;
    await db.channel.update({ where: { id: later.id }, data: { lastSeq: 9 } });
    await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: later.id, attendeeAgentId: agent.id } });
    await M.createRegisterEntry({}, { input: { ownerRef: app.urn, channelRef: later.id, attendeeRef: worker.id } }, ctx(admin.id));
    expect(await db.channelReadState.findFirst({ where: { workerId: worker.id, channelId: later.id } })).toBeNull();
  });

  it('keeps a legacy zero position after a register entry is removed and re-added', async () => {
    const later = (await ensureChannelWithRoot(db, { memoryId: appMem.id, loc: 'chats:legacy-again', name: 'legacy', createdBy: admin.id })).channel;
    await db.channel.update({ where: { id: later.id }, data: { lastSeq: 9 } });
    await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: later.id, attendeeWorkerId: worker.id, deletedAt: new Date() } });
    await M.createRegisterEntry({}, { input: { ownerRef: app.urn, channelRef: later.id, attendeeRef: worker.id } }, ctx(admin.id));
    expect(await db.channelReadState.findFirst({ where: { workerId: worker.id, channelId: later.id } })).toBeNull();
  });

  it('starts a new attendance at the head and preserves an existing position when re-added', async () => {
    const later = (await ensureChannelWithRoot(db, { memoryId: appMem.id, loc: 'chats:later', name: 'later', createdBy: admin.id })).channel;
    await db.channel.update({ where: { id: later.id }, data: { lastSeq: 21 } });
    const row = await M.createRegisterEntry({}, { input: { ownerRef: app.urn, channelRef: later.id, attendeeRef: worker.id } }, ctx(admin.id));
    expect((await db.channelReadState.findFirst({ where: { workerId: worker.id, channelId: later.id } }))?.lastSeenSeq).toBe(21);
    await M.deleteRegisterEntry({}, { ref: row.id }, ctx(admin.id));
    await db.channel.update({ where: { id: later.id }, data: { lastSeq: 30 } });
    await M.createRegisterEntry({}, { input: { ownerRef: app.urn, channelRef: later.id, attendeeRef: worker.id } }, ctx(admin.id));
    expect((await db.channelReadState.findFirst({ where: { workerId: worker.id, channelId: later.id } }))?.lastSeenSeq).toBe(21);
  });

  // ── #6786: pins for the seeding paths (each turns red under the mutation named on the issue) ──────────────────────────────────────

  /** Wait until the cast's `SELECT ... FOR UPDATE` on the channels waits on a lock (each vitest worker has its own database, so the wait is the call's). */
  async function untilTheSeedWaitsOnTheChannelLock(failed: Promise<unknown>) {
    for (let i = 0; i < 100; i += 1) {
      const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%FROM channels%FOR UPDATE%'`;
      if (n > 0) return;
      await Promise.race([new Promise(r => setTimeout(r, 25)), failed]);
    }
    throw new Error('the cast never waited on the channel lock');
  }

  it('P1: a soft-deleted channel gets no read position, at cast and on a new register entry', async () => {
    const gone = (await ensureChannelWithRoot(db, { memoryId: appMem.id, loc: 'chats:gone', name: 'gone', createdBy: admin.id })).channel;
    await db.channel.update({ where: { id: gone.id }, data: { lastSeq: 5, deletedAt: new Date() } });
    const everyone = await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: gone.id } });
    const cast = await M.castWorker({}, { appRef: app.id, agentRef: agent.id, name: 'Late' }, ctx(admin.id));
    // The control: the live channel the cast inherits does get its position, so the cast did seed.
    expect(await db.channelReadState.findFirst({ where: { workerId: cast.id, channelId: channel.id } })).not.toBeNull();
    expect(await db.channelReadState.findFirst({ where: { workerId: cast.id, channelId: gone.id } })).toBeNull();
    await db.registerEntry.delete({ where: { id: everyone.id } });
    // The same call for a live channel with no entry seeds the app's workers (the control), and for the deleted one it seeds none.
    const live = (await ensureChannelWithRoot(db, { memoryId: appMem.id, loc: 'chats:p1-live', name: 'live', createdBy: admin.id })).channel;
    await db.channel.update({ where: { id: live.id }, data: { lastSeq: 3 } });
    const entryFor = (channelId: string) => ({ appId: app.id, organizationId: null, channelId, attendeeWorkerId: null, attendeeAgentId: null });
    await db.$transaction(tx => initializeNewRegisterHeads(tx, entryFor(live.id)));
    expect((await db.channelReadState.findFirstOrThrow({ where: { workerId: worker.id, channelId: live.id } })).lastSeenSeq).toBe(3);
    await db.$transaction(tx => initializeNewRegisterHeads(tx, entryFor(gone.id)));
    expect(await db.channelReadState.count({ where: { channelId: gone.id } })).toBe(0);
  });

  // Without the early return the empty channel list reaches `Prisma.join([])`, which throws, so the cast would fail.
  it('P2: a cast joins the App\'s default Channel even when no rule names it, and only that Channel', async () => {
    await db.registerEntry.deleteMany({ where: { appId: app.id } });
    const cast = await M.castWorker({}, { appRef: app.id, agentRef: agent.id, name: 'Bare' }, ctx(admin.id));
    expect(await db.worker.findUnique({ where: { id: cast.id } })).not.toBeNull();
    expect((await db.channelMember.findMany({ where: { workerId: cast.id } })).map((m) => [m.channelId, m.active, m.removedAt])).toEqual([[channel.id, true, null]]);
  });

  it('P3: a post uncommitted when a cast starts: the cast waits for it, and the seeded head includes that message', async () => {
    const ch = await db.channel.findUniqueOrThrow({ where: { id: channel.id } });
    let posted!: () => void; let release!: () => void;
    const isPosted = new Promise<void>(r => { posted = r; });
    const gate = new Promise<void>(r => { release = r; });
    // The post's own steps, held before its commit: the message, then the channel's watermark (which locks the channel row).
    const post = db.$transaction(async tx => {
      await tx.node.create({ data: {
        id: generateId(), memoryId: ch.memoryId, loc: `${ch.loc}:messages:001`, name: '001', nodeType: 'chat-message', seq: ch.lastSeq + 1,
        messageChannelId: ch.id, content: 'in flight', data: { mentions: [] },
      } });
      await tx.channel.updateMany({ where: { id: ch.id }, data: { lastSeq: ch.lastSeq + 1, lastMessageAt: new Date() } });
      posted();
      await gate;
    }, { timeout: 30_000 });
    await Promise.race([isPosted, post]); // a failure before the post is held shows here, not as a hang
    let castDone = false;
    const cast = M.castWorker({}, { appRef: app.id, agentRef: agent.id, name: 'Waiter' }, ctx(admin.id)).then((r: { id: string }) => { castDone = true; return r; });
    try {
      await untilTheSeedWaitsOnTheChannelLock(cast);
      expect(castDone).toBe(false);
    } finally {
      release();
      await post;
    }
    const made = await cast;
    expect((await db.channelReadState.findFirstOrThrow({ where: { workerId: made.id, channelId: ch.id } })).lastSeenSeq).toBe(ch.lastSeq + 1);
  });

  it('P5: the workers the install default seeds are exactly those the register says attend, with another Agent\'s worker in the App', async () => {
    const otherAgent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'other agent', urn: `${org.urn}:other-agent-p5`, visibility: 'ORGANIZATION' } });
    await db.appAgent.create({ data: { appId: app.id, agentId: otherAgent.id } });
    const other = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: otherAgent.id, name: 'Other', slug: 'other-p5' } });
    await db.registerEntry.deleteMany({ where: { appId: app.id, channelId: channel.id } });
    await db.channelReadState.deleteMany({ where: { channelId: channel.id } });
    await db.channelMember.deleteMany({ where: { channelId: channel.id } }); // #8886: the mark's other home goes too
    await expandRulesToMembers(db); // #8887: the rule that registers the Worker makes its member row again
    await db.channel.update({ where: { id: channel.id }, data: { lastSeq: 11 } });
    await ensureInstallRegisterRows(db, app.id, { agentId: agent.id });
    // Every worker of the App, so a third one cannot slip past: the seeded set is exactly the set the register says attends.
    const everyWorker = await db.worker.findMany({ where: { appId: app.id }, select: { id: true } });
    expect(everyWorker.map(w => w.id).sort()).toEqual([worker.id, other.id].sort());
    for (const { id: workerId } of everyWorker) {
      const attends = !!(await collectRegisterRows(db, { workerId }))?.rows.some(row => row.channelId === channel.id);
      expect(attends, workerId).toBe(workerId === worker.id);
      const state = await db.channelReadState.findFirst({ where: { workerId, channelId: channel.id } });
      expect(state?.lastSeenSeq ?? null, workerId).toBe(attends ? 11 : null);
    }
  });

  it('P6: the first read after a cast, through the real bind flow, holds only what was posted after the cast', async () => {
    const ch = await db.channel.findUniqueOrThrow({ where: { id: channel.id } });
    await say(ch, 'before cast');
    const cast = await M.castWorker({}, { appRef: app.id, agentRef: agent.id, name: 'Binder' }, ctx(admin.id));
    await say(ch, 'after cast');
    const session = await M.startSession({}, { input: { id: generateId(), tool: 'vitest', appRef: app.id, workerRef: cast.id, force: true } }, ctx(admin.id));
    const own = { ...ctx(admin.id), sessionId: session.id } as Context;
    const view = await resolveRegister(db, { attendee: { workerId: cast.id }, actor: own });
    const row = view?.rows.find(r => r.channel.id === ch.id);
    expect(row?.readState?.lastSeenSeq).toBe(1);
    const page = await Q.channelMessages({}, { channelRef: ch.id, sinceSeq: row?.readState?.lastSeenSeq ?? 0, limit: 50 }, own);
    expect(page.items.map((item: { seq: number }) => item.seq)).toEqual([2]);
  });

  it('P7: a seeded row carries the incarnation of the channel when it was seeded', async () => {
    const ch = await db.channel.findUniqueOrThrow({ where: { id: channel.id } });
    // A recreation as the channel code does it (the watermark reset, the incarnation raised); the next post then takes the next number of the chat root.
    await say(ch, 'old life');
    await db.channel.update({ where: { id: ch.id }, data: { lastSeq: 0, lastMessageAt: null, incarnation: { increment: 1 } } });
    expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).incarnation).toBe(2);
    await say(ch, 'new life');
    const cast = await M.castWorker({}, { appRef: app.id, agentRef: agent.id, name: 'Reborn' }, ctx(admin.id));
    const state = await db.channelReadState.findFirstOrThrow({ where: { workerId: cast.id, channelId: ch.id } });
    const head = (await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).lastSeq;
    expect(head).toBeGreaterThan(0);
    expect(state.channelIncarnation).toBe(2); // the column has no default (null), so only the seed's own write can set it
    expect(state.lastSeenSeq).toBe(head);
  });
});

/**
 * The Channel half of a register row follows the VIEWER's read of the host memory, as the host memory's own URN and id do: a viewer who cannot read it
 * is told the row's id, kind, deleted flag and reason, and not its name, loc or activity (cor:acl:110:02; QXM B).
 */
describe('RegisterViewChannel name, loc and activity follow the viewer\'s host-memory read', () => {
  type GqlRow = ReturnType<typeof toGqlRegisterRows>[number];
  const hidden = { name: null, loc: null, lastSeq: null, lastMessageAt: null };
  const stamp = new Date('2027-01-01T10:00:00Z');
  let outsider: { id: string };
  let secret: { id: string };
  let open: { id: string };

  /** `outsider` is a member of the App and of no organization, so an organization-visible memory is closed to them; `admin` reads both. */
  beforeEach(async () => {
    const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
    outsider = await db.user.create({ data: { id: generateId(), githubId: 49410, githubUsername: `rr-outsider-${t}` } });
    await db.appMember.create({ data: { appId: app.id, userId: outsider.id, role: 'member' } });
    const orgMem = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:org-only`, name: 'org-only', class: 'knowledge', visibility: 'ORGANIZATION' } });
    secret = (await ensureChannelWithRoot(db, { memoryId: orgMem.id, loc: 'chats:zz-secret', name: 'secret', createdBy: admin.id })).channel;
    await db.channel.update({ where: { id: secret.id }, data: { lastSeq: 7, lastMessageAt: stamp } });
    // A Channel of the App's own memory, which the App's members read: the same register's readable row, so a null cannot come from a missing row.
    open = channel;
    await M.createRegisterEntry({}, { input: { ownerRef: org.urn, channelRef: secret.id, attendeeRef: worker.id, role: 'WATCH' } }, ctx(admin.id));
  });
  const byId = (rows: GqlRow[], id: string) => rows.find((r) => r.channel.id === id)!;

  it('attendeeRegister: a viewer who cannot read the host memory gets the reason and no name, loc or activity', async () => {
    const rows = await Q.attendeeRegister({}, { workerRef: worker.id }, ctx(outsider.id)) as GqlRow[];
    // The row's standing is the attendee's (its holder reads the memory); only what the viewer is shown of the Channel is the viewer's.
    expect(byId(rows, secret.id)).toMatchObject({
      canRead: true, canPost: true, disclosure: null,
      channel: { id: secret.id, kind: expect.any(String), deleted: false, hostMemoryUrn: null, hostMemoryId: null, ...hidden },
    });
    expect(byId(rows, open.id).channel).toMatchObject({ id: open.id, name: 'team', loc: 'chats:team', lastSeq: 0 });
    // Nothing else of the hidden row carries what the channel hides: not the entry, not the attendee's cursor.
    expect(JSON.stringify(byId(rows, secret.id))).not.toMatch(/secret|seq\W+7/);
  });

  it('the attendee\'s cursor on a hidden Channel is withheld with its watermark', async () => {
    await db.channelMember.updateMany({ where: { channelId: secret.id, workerId: worker.id }, data: { lastSeenSeq: 7 } });
    const asAdmin = await Q.attendeeRegister({}, { workerRef: worker.id }, ctx(admin.id)) as GqlRow[];
    expect(byId(asAdmin, secret.id).lastSeenSeq).toBe(7);
    const asOutsider = await Q.attendeeRegister({}, { workerRef: worker.id }, ctx(outsider.id)) as GqlRow[];
    expect(byId(asOutsider, secret.id).lastSeenSeq).toBeNull();
  });

  it('a deleted Channel the viewer cannot read keeps its kind and deleted flag and shows no name', async () => {
    await db.channel.update({ where: { id: secret.id }, data: { deletedAt: new Date() } });
    const rows = await Q.attendeeRegister({}, { workerRef: worker.id }, ctx(outsider.id)) as GqlRow[];
    expect(byId(rows, secret.id)).toMatchObject({ disclosure: 'CHANNEL_DELETED', channel: { id: secret.id, kind: (await db.channel.findUniqueOrThrow({ where: { id: secret.id } })).kind, deleted: true, ...hidden } });
  });

  it('AppRun.register: the same, for a run\'s snapshot', async () => {
    const run = await mintAppRun(db, { owner: { organizationId: org.id }, appId: app.id, agentId: agent.id, userId: admin.id, triggerKind: 'MANUAL', entryNodeUrn: entry, publish: false });
    const rows = await R.register(run, {}, ctx(outsider.id)) as GqlRow[];
    expect(byId(rows, secret.id).channel).toMatchObject({ id: secret.id, kind: expect.any(String), deleted: false, hostMemoryUrn: null, ...hidden });
    expect(byId(rows, open.id).channel).toMatchObject({ name: 'team', loc: 'chats:team' });
  });

  it('a viewer who can read the host memory sees all of it (the control)', async () => {
    const asAdmin = await Q.attendeeRegister({}, { workerRef: worker.id }, ctx(admin.id)) as GqlRow[];
    expect(byId(asAdmin, secret.id).channel).toMatchObject({ name: 'secret', loc: 'chats:zz-secret', lastSeq: 7, lastMessageAt: stamp, hostMemoryId: expect.any(String) });
  });

  it('the gate keys on the viewer\'s read, not the attendee\'s', async () => {
    // The attendee (its holder) can read the host memory and the viewer cannot: hidden.
    const viewerDenied = toGqlRegisterRows((await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(outsider.id), accessActor: ctx(admin.id) }))!);
    expect(byId(viewerDenied, secret.id)).toMatchObject({ canRead: true, channel: { id: secret.id, ...hidden } });
    // The viewer can read it and the attendee cannot: shown, with the attendee's reason.
    const viewerAllowed = toGqlRegisterRows((await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id), accessActor: ctx(outsider.id) }))!);
    expect(byId(viewerAllowed, secret.id)).toMatchObject({ canRead: false, disclosure: 'HOST_MEMORY_NOT_READABLE', channel: { name: 'secret', loc: 'chats:zz-secret', lastSeq: 7 } });
  });

  it('a loc the viewer cannot read does not order its row', async () => {
    const earlier = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:org-only-2`, name: 'org-only-2', class: 'knowledge', visibility: 'ORGANIZATION' } }));
    const aaa = (await ensureChannelWithRoot(db, { memoryId: earlier.id, loc: 'chats:aaa', name: 'aaa', createdBy: admin.id })).channel;
    await M.createRegisterEntry({}, { input: { ownerRef: org.urn, channelRef: aaa.id, attendeeRef: worker.id, role: 'WATCH' } }, ctx(admin.id));
    const view = (await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(outsider.id) }))!;
    const ids = toGqlRegisterRows(view).map((r) => r.channel.id);
    // The two closed rows come first, by id (their locs sort 'aaa' < 'zz-secret', which the viewer must not learn), then the readable row.
    expect(ids).toEqual([aaa.id, secret.id].sort().concat(open.id));
  });

  describe('the register block in the briefing (renderDerivedBlocks: the Worker prompt, the recovery reads and amalit_whoami)', () => {
    const leaks = (text: string) => ['secret', 'zz-secret', 'seq 7', 'channel is at', 'new since', 'nothing new'].filter((w) => text.includes(w));

    it('a non-reader sees the row, its role, its standing and the reason, and no name, loc or sequence', async () => {
      const block = renderDerivedBlocks(await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(outsider.id), accessActor: ctx(admin.id) }));
      expect(leaks(block)).toEqual([]);
      expect(block).toContain(`- channel ${secret.id} \u2014 host memory hidden from this viewer: both; read + post`);
      // The readable row of the same register prints as before.
      expect(block).toContain(`- team \u2014 ama:mem:${appMem.urn}:chats:team: both, install default; read + post; no messages yet`);
    });

    it('the order of the block does not depend on a loc the viewer cannot read', async () => {
      const mem = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:org-only-3`, name: 'org-only-3', class: 'knowledge', visibility: 'ORGANIZATION' } });
      const aaa = (await ensureChannelWithRoot(db, { memoryId: mem.id, loc: 'chats:aaa', name: 'aaa', createdBy: admin.id })).channel;
      await M.createRegisterEntry({}, { input: { ownerRef: org.urn, channelRef: aaa.id, attendeeRef: worker.id, role: 'WATCH' } }, ctx(admin.id));
      // Hidden locs 'aaa' and 'zz-secret' lie on both sides of the readable 'team'; the hidden rows come first, by id, whatever their locs.
      const block = renderDerivedBlocks(await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(outsider.id), accessActor: ctx(admin.id) }));
      const order = block.split('\n').filter((l) => l.startsWith('- ')).map((l) => (l.match(/^- channel (\S+)/)?.[1] ?? 'open'));
      expect(order).toEqual([...[aaa.id, secret.id].sort(), 'open']);
    });

    it('a reader sees the block as it was', async () => {
      const block = renderDerivedBlocks(await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) }));
      expect(block).toContain('- secret \u2014 ama:mem:');
      expect(block).toContain(':chats:zz-secret: both; read + post; nothing new (at seq 7)');
    });

    it('Worker.prompt for a non-reader carries none of it either', async () => {
      await serveAgentBootPrompt(db, agent.id, 'You are {{worker.name}}, the {{worker.role}}.');
      const w = await db.worker.findUniqueOrThrow({ where: { id: worker.id } });
      const prompt = await W.prompt(w, {}, ctx(outsider.id));
      expect(prompt).toContain('## Channels (register)');
      expect(leaks(prompt)).toEqual([]);
      expect(prompt).toContain(`- channel ${secret.id} \u2014 host memory hidden from this viewer`);
    });
  });
});

/**
 * The entry's description is owner-written text about the Channel, so the attendee view shows it only to a viewer who may read the host memory
 * (Refs hadron-internal#301). The row, its disclosure and its reason stay (cor:dmo:090:05); the owner-side read is its own gate.
 */
describe('RegisterEntry.description in the attendee view follows the viewer\'s host-memory read', () => {
  type GqlRow = ReturnType<typeof toGqlRegisterRows>[number];
  const TEXT = 'triage the payroll escalations';
  let outsider: { id: string };
  let secret: { id: string };
  let entryId: string;

  beforeEach(async () => {
    const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
    outsider = await db.user.create({ data: { id: generateId(), githubId: 49411, githubUsername: `rd-outsider-${t}` } });
    await db.appMember.create({ data: { appId: app.id, userId: outsider.id, role: 'member' } });
    const orgMem = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:org-only-d`, name: 'org-only-d', class: 'knowledge', visibility: 'ORGANIZATION' } });
    secret = (await ensureChannelWithRoot(db, { memoryId: orgMem.id, loc: 'chats:zz-desc', name: 'desc-channel', createdBy: admin.id })).channel;
    const made = await M.createRegisterEntry({}, { input: { ownerRef: org.urn, channelRef: secret.id, attendeeRef: worker.id, role: 'WATCH', description: TEXT } }, ctx(admin.id)) as { id: string };
    entryId = made.id;
  });
  const byId = (rows: GqlRow[], id: string) => rows.find((r) => r.channel.id === id)!;

  it('a viewer who cannot read the host memory gets the row and its reason, and a null description', async () => {
    const rows = await Q.attendeeRegister({}, { workerRef: worker.id }, ctx(outsider.id)) as GqlRow[];
    const row = byId(rows, secret.id);
    expect(row).toMatchObject({ canRead: true, canPost: true, disclosure: null, entry: { id: entryId, description: null } });
    expect(JSON.stringify(rows)).not.toContain(TEXT);
  });

  it('a viewer who can read the host memory sees the description (the control)', async () => {
    const rows = await Q.attendeeRegister({}, { workerRef: worker.id }, ctx(admin.id)) as GqlRow[];
    expect(byId(rows, secret.id).entry).toMatchObject({ id: entryId, description: TEXT });
  });

  it('the owner side still reads the description', async () => {
    const entry = await Q.registerEntry({}, { ref: entryId }, ctx(admin.id)) as { description: string | null };
    expect(entry.description).toBe(TEXT);
  });

  it('keys on the viewer\'s read, not the attendee\'s', async () => {
    const viewerDenied = toGqlRegisterRows((await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(outsider.id), accessActor: ctx(admin.id) }))!);
    expect(byId(viewerDenied, secret.id)).toMatchObject({ canRead: true, entry: { description: null } });
    const viewerAllowed = toGqlRegisterRows((await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id), accessActor: ctx(outsider.id) }))!);
    expect(byId(viewerAllowed, secret.id)).toMatchObject({ canRead: false, disclosure: 'HOST_MEMORY_NOT_READABLE', entry: { description: TEXT } });
  });

  it('an impersonating caller who cannot read the host memory gets the row, its reason and no description', async () => {
    // The impersonation read gate excludes App-internal memories, so the App's own Channel is the closed one.
    await db.registerEntry.updateMany({ where: { channelId: channel.id }, data: { description: TEXT } });
    const support = { ...ctx(admin.id), impersonation: { orgId: org.id, adminUserId: outsider.id } } as unknown as Context;
    const view = (await resolveRegister(db, { attendee: { workerId: worker.id }, actor: support }))!;
    expect(view.rows.find((r) => r.channel.id === channel.id)!.viewerCanRead).toBe(false);
    const rows = toGqlRegisterRows(view);
    expect(byId(rows, channel.id)).toMatchObject({ disclosure: 'HOST_MEMORY_NOT_READABLE', canPost: false, entry: { description: null } });
    expect(JSON.stringify(byId(rows, channel.id))).not.toContain(TEXT);
  });

  it('AppRun.register: the same, for a run\'s snapshot', async () => {
    const run = await mintAppRun(db, { owner: { organizationId: org.id }, appId: app.id, agentId: agent.id, userId: admin.id, triggerKind: 'MANUAL', entryNodeUrn: entry, publish: false });
    // The snapshot's own rows are the attendee's; one of them names the closed Channel and carries the text.
    const snap = run.registerSnapshot as { rows: Array<Record<string, unknown>> };
    const injected = generateId();
    const withText = { registerSnapshot: { ...snap, rows: [...snap.rows, { ...snap.rows[0], id: injected, channelId: secret.id, description: TEXT }] } };
    const byEntry = (rows: GqlRow[]) => rows.find((r) => (r.entry as { id: string }).id === injected)!;
    const asAdmin = await R.register(withText, {}, ctx(admin.id)) as GqlRow[];
    expect(byEntry(asAdmin).entry.description).toBe(TEXT);
    const rows = await R.register(withText, {}, ctx(outsider.id)) as GqlRow[];
    expect(byEntry(rows)).toMatchObject({ channel: { id: secret.id }, entry: { description: null } });
    expect(JSON.stringify(rows)).not.toContain(TEXT);
  });

  it('the briefing block carries the description for a reader and not for a non-reader', async () => {
    const asAdmin = renderDerivedBlocks(await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) }));
    expect(asAdmin).toContain(`\n  ${TEXT}`);
    const asOutsider = renderDerivedBlocks(await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(outsider.id), accessActor: ctx(admin.id) }));
    expect(asOutsider).not.toContain(TEXT);
    expect(asOutsider).toContain(`- channel ${secret.id} \u2014 host memory hidden from this viewer: both`);
  });
});
