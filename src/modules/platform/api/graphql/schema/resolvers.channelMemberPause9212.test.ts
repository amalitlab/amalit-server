/**
 * amalit-server#9212: who may end a pause on a Channel member, red first. Spec cor:dmo:090:00 "Members of a Channel", ending a
 * pause (Decided, Holger, QALU = yes): pausing is moderation; when someone else paused a member, only a person who may write the
 * host memory and is not that member may end the pause. The two Proposed lines (Victor, for Holger), built as written: a member
 * who paused themself may end that pause; leaving and joining again does not end a pause made by someone else.
 * Gate: https://github.com/amalitlab/amalit-server/issues/9212#issuecomment-8167238970 (Xan, T3).
 */
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import { recordCredentialSwitchOn } from '../../../lib/workerSessionCredential.js';
import { resolveCredentialContextWithStatus } from '../../../../auth/middleware/auth.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';

const M = resolvers.Mutation as any;

type Row = { id: string };
let owner: Row, reader: Row, writer: Row, workerA: Row, pc: Row;
let org: { id: string; urn: string }, app: Row, agent: Row;

const ctx = (userId?: string, extra: Partial<Context> = {}): Context =>
  ({ db, userId, roles: ['READER'], workerCredential: null, ...extra }) as Context;
const code = (p: Promise<unknown>, c: string) => expect(p).rejects.toMatchObject({ extensions: { code: c } });
const join = (who: Row) => M.joinChannel({}, { channelRef: pc.id }, ctx(who.id));
/** #9244 (QALG): a reader may not join, so a reader's membership is a writer's add. */
const addReader = () => M.addChannelMember({}, { channelRef: pc.id, userRef: reader.id }, ctx(owner.id));
const setActive = (memberId: string, active: boolean, c: Context) => M.updateChannelMember({}, { memberId, active }, c);
const row = (id: string) => db.channelMember.findUniqueOrThrow({ where: { id } });

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const t = generateId().toLowerCase();
  org = await db.organization.create({ data: { name: 'cp', urn: `cp-${t}.example` } });
  const user = (tag: string) => db.user.create({ data: { handle: `cp-${tag}-${t}` } });
  [owner, reader, writer] = [await user('owner'), await user('reader'), await user('writer')];
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'CONTRIBUTOR' } });
  for (const u of [reader, writer]) await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: 'READER' } });
  agent = await db.agent.create({ data: { organizationId: org.id, name: 'Alpha', urn: `${org.urn}:alpha`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'cp-app', urn: `${org.urn}:cp-app` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: owner.id, role: 'admin' } });
  workerA = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Ada', slug: 'ada' } });
  const personal = await db.memory.create({
    data: { organizationId: org.id, urn: `${org.urn}:notes`, name: 'notes', class: 'personal', userId: owner.id, visibility: null },
  });
  await db.memoryShare.create({ data: { memoryId: personal.id, granteeId: reader.id, grantorId: owner.id, role: 'reader' } });
  await db.memoryShare.create({ data: { memoryId: personal.id, granteeId: writer.id, grantorId: owner.id, role: 'writer' } });
  pc = (await ensureChannelWithRoot(db, { memoryId: personal.id, loc: 'chats:journal', name: 'journal', createdBy: owner.id })).channel;
});

describe('#9212 a pause someone else made is ended only by another person who may write the host memory (QALU)', () => {
  it('paused by a writer, the member cannot end it: CHANNEL_MEMBER_PAUSED, and nothing is written', async () => {
    const r = await addReader();
    await setActive(r.id, false, ctx(owner.id));
    expect(await row(r.id)).toMatchObject({ active: false, pausedBy: owner.id, pausedByWorkerId: null });
    await code(setActive(r.id, true, ctx(reader.id)), 'CHANNEL_MEMBER_PAUSED');
    expect(await row(r.id)).toMatchObject({ active: false, pausedBy: owner.id });
  });

  it('also when the member may write the host memory themself', async () => {
    const r = await join(writer);
    await setActive(r.id, false, ctx(owner.id));
    await code(setActive(r.id, true, ctx(writer.id)), 'CHANNEL_MEMBER_PAUSED');
    expect((await row(r.id)).active).toBe(false);
  });

  it('the refusal holds the rest of the write too: a notify change in the same call is not made', async () => {
    const r = await addReader();
    await setActive(r.id, false, ctx(owner.id));
    await code(M.updateChannelMember({}, { memberId: r.id, active: true, notify: 'NONE' }, ctx(reader.id)), 'CHANNEL_MEMBER_PAUSED');
    expect(await row(r.id)).toMatchObject({ active: false, notify: 'ALL' });
  });

  it('another writer ends it, and the record of who paused is cleared', async () => {
    const r = await addReader();
    await setActive(r.id, false, ctx(owner.id));
    expect(await setActive(r.id, true, ctx(writer.id))).toMatchObject({ active: true, pausedBy: null, pausedByWorkerId: null });
  });

  it('the writer who paused may end their own pause of someone else', async () => {
    const r = await addReader();
    await setActive(r.id, false, ctx(owner.id));
    expect(await setActive(r.id, true, ctx(owner.id))).toMatchObject({ active: true });
  });

  it('a member re-pausing does not turn someone else\'s pause into their own', async () => {
    const r = await addReader();
    await setActive(r.id, false, ctx(owner.id));
    await setActive(r.id, false, ctx(reader.id));
    expect(await row(r.id)).toMatchObject({ active: false, pausedBy: owner.id });
    await code(setActive(r.id, true, ctx(reader.id)), 'CHANNEL_MEMBER_PAUSED');
  });

  it('a writer pausing a member who paused themself makes it the writer\'s pause', async () => {
    const r = await addReader();
    await setActive(r.id, false, ctx(reader.id));
    await setActive(r.id, false, ctx(owner.id));
    expect(await row(r.id)).toMatchObject({ active: false, pausedBy: owner.id });
    await code(setActive(r.id, true, ctx(reader.id)), 'CHANNEL_MEMBER_PAUSED');
  });

  it('a row paused before #9212 (no record of who paused) reads as paused by a writer', async () => {
    const r = await addReader();
    await db.channelMember.update({ where: { id: r.id }, data: { active: false } });
    expect(await row(r.id)).toMatchObject({ pausedBy: null, pausedByWorkerId: null });
    await code(setActive(r.id, true, ctx(reader.id)), 'CHANNEL_MEMBER_PAUSED');
    expect(await setActive(r.id, true, ctx(owner.id))).toMatchObject({ active: true });
  });

  it('a person who cannot write the host memory still cannot touch another member\'s row', async () => {
    const r = await join(writer);
    await setActive(r.id, false, ctx(owner.id));
    await code(setActive(r.id, true, ctx(reader.id)), 'FORBIDDEN');
  });
});

describe('#9212 Proposed (Victor, for Holger): a member who paused themself may end that pause', () => {
  it('paused by oneself, ended by oneself', async () => {
    const r = await addReader();
    expect(await setActive(r.id, false, ctx(reader.id))).toMatchObject({ active: false, pausedBy: reader.id });
    expect(await setActive(r.id, true, ctx(reader.id))).toMatchObject({ active: true, pausedBy: null });
  });
});

describe('#9212 a Worker member, and a member acting through a Worker (a REAL worker-session credential, #9199)', () => {
  const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
  let saved: string | undefined;
  let ac: Row;
  beforeEach(async () => {
    saved = process.env[SWITCH];
    process.env[SWITCH] = 'true';
    await recordCredentialSwitchOn(db);
    await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
    // An App memory the App's credentials reach; the owner and the writer are App admins, so both write it.
    await db.appMember.create({ data: { appId: app.id, userId: writer.id, role: 'admin' } });
    const host = await db.memory.create({ data: { organizationId: org.id, appId: app.id, urn: `${org.urn}:appmem`, name: 'appmem', class: 'app' as never } });
    ac = (await ensureChannelWithRoot(db, { memoryId: host.id, loc: 'chats:desk', name: 'desk', createdBy: owner.id })).channel;
  });
  afterEach(() => { if (saved === undefined) delete process.env[SWITCH]; else process.env[SWITCH] = saved; });

  /** The context the token step builds for a worker session `holder` starts for Ada (not built by hand). */
  async function asWorker(holder: Row): Promise<Context> {
    const session = await M.startSession({}, { input: { id: generateId(), workerRef: workerA.id, appRef: app.id } }, ctx(holder.id));
    const raw = (resolvers as any).Session.credential(session) as string;
    const req = { headers: { authorization: `Bearer ${raw}` }, ip: '127.0.0.1', get: () => undefined } as unknown as Request;
    const { auth, credentialStatus } = await resolveCredentialContextWithStatus(req, db);
    expect(credentialStatus).toBe('authenticated');
    expect(auth.workerCredential).toMatchObject({ workerId: workerA.id });
    return { ...auth, db } as unknown as Context;
  }
  const addAda = () => M.addChannelMember({}, { channelRef: ac.id, workerRef: workerA.id }, ctx(owner.id));
  const joinAc = (who: Row) => M.joinChannel({}, { channelRef: ac.id }, ctx(who.id));

  it('a Worker paused by a person cannot end the pause itself; its holder, a writer who is not the member, can', async () => {
    const w = await addAda();
    await setActive(w.id, false, ctx(owner.id));
    expect(await row(w.id)).toMatchObject({ pausedBy: owner.id, pausedByWorkerId: null });
    await code(setActive(w.id, true, await asWorker(owner)), 'CHANNEL_MEMBER_PAUSED');
    expect(await setActive(w.id, true, ctx(owner.id))).toMatchObject({ active: true });
  });

  it('a Worker that paused itself may end that pause', async () => {
    const w = await addAda();
    const ada = await asWorker(owner);
    await setActive(w.id, false, ada);
    expect(await row(w.id)).toMatchObject({ pausedBy: owner.id, pausedByWorkerId: workerA.id });
    expect(await setActive(w.id, true, ada)).toMatchObject({ active: true, pausedByWorkerId: null });
  });

  it('a paused person cannot end the pause through a Worker they hold: they are still that member', async () => {
    const r = await joinAc(writer);
    await setActive(r.id, false, ctx(owner.id));
    await code(setActive(r.id, true, await asWorker(writer)), 'CHANNEL_MEMBER_PAUSED');
    expect((await row(r.id)).active).toBe(false);
  });

  it('a person pausing their own row through a Worker they hold paused themself', async () => {
    const r = await joinAc(writer);
    await setActive(r.id, false, await asWorker(writer));
    expect(await row(r.id)).toMatchObject({ pausedBy: writer.id, pausedByWorkerId: workerA.id });
    expect(await setActive(r.id, true, ctx(writer.id))).toMatchObject({ active: true });
  });
});

describe('#9212 the way around: leaving, removal and joining again keep a pause', () => {
  it('Proposed: leave and join again after someone else\'s pause: still paused, and still not the member\'s to end', async () => {
    const r = await join(writer);
    await setActive(r.id, false, ctx(owner.id));
    await M.leaveChannel({}, { channelRef: pc.id }, ctx(writer.id));
    expect(await join(writer)).toMatchObject({ id: r.id, removedAt: null, active: false, pausedBy: owner.id });
    await code(setActive(r.id, true, ctx(writer.id)), 'CHANNEL_MEMBER_PAUSED');
  });

  it('paused, then removed, then added back by a writer: comes back paused (QAMC lets a removed member come back)', async () => {
    const r = await addReader();
    await setActive(r.id, false, ctx(owner.id));
    await M.removeChannelMember({}, { memberId: r.id }, ctx(owner.id));
    expect(await M.addChannelMember({}, { channelRef: pc.id, userRef: reader.id }, ctx(writer.id))).toMatchObject({
      id: r.id, removedAt: null, active: false, pausedBy: owner.id,
    });
  });

  it('a paused Worker removed and added again comes back paused', async () => {
    const w = await M.addChannelMember({}, { channelRef: pc.id, workerRef: workerA.id }, ctx(owner.id));
    await setActive(w.id, false, ctx(owner.id));
    await M.removeChannelMember({}, { memberId: w.id }, ctx(owner.id));
    expect(await M.addChannelMember({}, { channelRef: pc.id, workerRef: workerA.id }, ctx(owner.id))).toMatchObject({ active: false });
  });

  it('a member who paused themself and left comes back paused, and may end it', async () => {
    const r = await join(writer);
    await setActive(r.id, false, ctx(writer.id));
    await M.leaveChannel({}, { channelRef: pc.id }, ctx(writer.id));
    expect(await join(writer)).toMatchObject({ active: false, pausedBy: writer.id });
    expect(await setActive(r.id, true, ctx(writer.id))).toMatchObject({ active: true });
  });
});

describe('#9212 the decision and the write are one: a pause that lands first wins', () => {
  it('a member ending their own pause waits for a writer\'s pause that holds the row, then is refused', async () => {
    const r = await addReader();
    await setActive(r.id, false, ctx(reader.id));
    const pg = new Client({ connectionString: process.env.DATABASE_URL });
    await pg.connect();
    try {
      await pg.query('BEGIN');
      await pg.query('SELECT 1 FROM channel_members WHERE id = $1 FOR UPDATE', [r.id]);
      let settled = false;
      const attempt = setActive(r.id, true, ctx(reader.id)).finally(() => { settled = true; });
      attempt.catch(() => {});
      await new Promise((res) => setTimeout(res, 300));
      expect(settled).toBe(false);
      await pg.query('UPDATE channel_members SET paused_by = $1 WHERE id = $2', [owner.id, r.id]);
      await pg.query('COMMIT');
      await code(attempt, 'CHANNEL_MEMBER_PAUSED');
    } finally {
      await pg.end();
    }
    expect(await row(r.id)).toMatchObject({ active: false, pausedBy: owner.id });
  });
});

describe('#9212 the schema: expand-safe', () => {
  const file = (p: string) => readFileSync(new URL(`../../../../../../prisma/${p}`, import.meta.url), 'utf8');
  const MIGRATION = 'migrations/20261229170000_channel_member_paused_by_9212/migration.sql';

  it('the migration applies channel-member-pause-invariants.sql verbatim, and post-push applies it', () => {
    expect(file(MIGRATION)).toContain(file('channel-member-pause-invariants.sql'));
    expect(file('post-push.sql')).toContain('\\ir channel-member-pause-invariants.sql');
  });

  it('the previous image ends a pause without clearing who paused: the record goes, so its next pause reads as someone else\'s', async () => {
    const r = await addReader();
    await setActive(r.id, false, ctx(reader.id));
    await db.$executeRaw`UPDATE channel_members SET active = true WHERE id = ${r.id}`;
    expect(await row(r.id)).toMatchObject({ active: true, pausedBy: null, pausedByWorkerId: null });
    await db.$executeRaw`UPDATE channel_members SET active = false WHERE id = ${r.id}`;
    await code(setActive(r.id, true, ctx(reader.id)), 'CHANNEL_MEMBER_PAUSED');
  });

  it('an active row never keeps a record of who paused, on update and on insert', async () => {
    const r = await addReader();
    await db.$executeRaw`UPDATE channel_members SET paused_by = ${owner.id} WHERE id = ${r.id}`;
    expect((await row(r.id)).pausedBy).toBeNull();
    const made = await db.channelMember.create({ data: { channelId: pc.id, userId: writer.id, active: true, pausedBy: owner.id } });
    expect(made).toMatchObject({ active: true, pausedBy: null, pausedByWorkerId: null });
  });

  it('the previous image brings a removed member back with active = true: the database keeps the pause and its record', async () => {
    const r = await addReader();
    await setActive(r.id, false, ctx(owner.id));
    await M.removeChannelMember({}, { memberId: r.id }, ctx(owner.id));
    await db.$executeRaw`UPDATE channel_members SET removed_at = NULL, removed_by = NULL, active = true WHERE id = ${r.id}`;
    expect(await row(r.id)).toMatchObject({ removedAt: null, active: false, pausedBy: owner.id });
  });

  it('a write to a member that is not a return is not changed: a writer still ends a pause by writing active alone', async () => {
    const r = await addReader();
    await setActive(r.id, false, ctx(owner.id));
    await db.$executeRaw`UPDATE channel_members SET active = true WHERE id = ${r.id}`;
    expect(await row(r.id)).toMatchObject({ active: true, pausedBy: null });
  });

  it('the migration file, run whole, twice, keeps paused rows paused with no record (read as a writer\'s pause)', async () => {
    const paused = await addReader();
    const live = await join(writer);
    await db.channelMember.update({ where: { id: paused.id }, data: { active: false } });
    const pg = new Client({ connectionString: process.env.DATABASE_URL });
    await pg.connect();
    try {
      for (let i = 0; i < 2; i++) await pg.query(`BEGIN;\n${file(MIGRATION)}\nCOMMIT;`);
    } finally {
      await pg.end();
    }
    expect(await row(paused.id)).toMatchObject({ active: false, pausedBy: null, pausedByWorkerId: null });
    expect(await row(live.id)).toMatchObject({ active: true, pausedBy: null });
    await code(setActive(paused.id, true, ctx(reader.id)), 'CHANNEL_MEMBER_PAUSED');
  });
});
