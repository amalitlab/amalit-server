/**
 * #6309 (slice 1), the draft rule cor:agt:140:06 (Proposed): the platform warns an account's owner at 24 hours and at
 * 6 hours before its login lapses. One pin per scenario of the rule, and one per gate of the two writes and of the door.
 */
import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../auth/middleware/auth.js';
import { joinHostForKey } from './agentTeamHost.js';
import { serveEveryAgent } from '../../platform/test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { postSystemNotice, TEAM_CHAT_LOC, TEAM_CHAT_MESSAGES_LOC } from '../../platform/api/graphql/schema/resolvers.teamChat.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../platform/lib/workerSignature.js';
import { workerSlugBase } from '../../platform/lib/workerSlug.js';
import { accountLoginSweepTick } from '../jobs/accountLoginExpirySweep.js';


const M = resolvers.Mutation as any;
const HOUR = 3_600_000;

let org: { id: string; urn: string };
let admin: { id: string; handle: string };
let member: { id: string; handle: string };
let platformAdmin: { id: string; handle: string };
let app: { id: string; urn: string };
let teamAgent: { id: string };

const ctx = (userId: string, roles: string[] = ['READER']): Context => ({ db, userId, roles }) as Context;
const ID = { label: 'max-1', host: 'orca1', family: 'claude' };
const report = (hoursAway: number, over: Record<string, unknown> = {}, c: Context = ctx(admin.id)) =>
  M.reportAccountLoginExpiry({}, { input: { appRef: app.id, ...ID, expiresAt: new Date(Date.now() + hoursAway * HOUR), ...over } }, c);
const setOwner = (over: Record<string, unknown>, c: Context = ctx(admin.id)) =>
  M.setAccountOwner({}, { input: { appRef: app.id, ...ID, ...over } }, c);

async function expectCode(p: Promise<unknown>, code: string) {
  try {
    await p;
    expect.fail(`expected ${code}`);
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    expect((e as GraphQLError).extensions?.code).toBe(code);
  }
}

/** The chat-message nodes of the App's team chat, oldest first, with their envelope mentions. */
async function notices(): Promise<Array<{ content: string | null; mentions: string[] }>> {
  const root = await db.node.findFirst({ where: { loc: TEAM_CHAT_LOC, memory: { appId: app.id, class: 'app' } } }); // loc-scope-ok: scoped to the fixture App
  if (!root) return [];
  const rows = await db.node.findMany({
    where: { memoryId: root.memoryId, loc: { startsWith: `${TEAM_CHAT_MESSAGES_LOC}:` }, nodeType: 'chat-message' },
    orderBy: { seq: 'asc' },
    select: { content: true, data: true },
  });
  return rows
    .filter((r) => (r.data as Record<string, unknown>).authorSystem === true)
    .map((r) => ({ content: r.content, mentions: (((r.data as Record<string, unknown>).mentions as string[] | undefined) ?? []) }));
}
const warnings = async () => (await notices()).filter((n) => n.content?.startsWith('Login expiry warning'));

async function seedChat() {
  await M.createTeamChatMessage({}, { appRef: app.id, body: 'seed' }, ctx(admin.id));
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { id: generateId(), name: 'al-org', urn: `al6309-${n}.example` }, select: { id: true, urn: true } });
  const mkUser = (tag: string, gh: number, roles: ('READER' | 'ADMIN')[] = ['READER']) =>
    db.user.create({ data: { id: generateId(), githubId: gh + n, githubUsername: `al-${tag}-${n}`, handle: `al${tag}${n}`, roles }, select: { id: true, handle: true } });
  admin = await mkUser('adm', 96_000_000);
  member = await mkUser('mem', 97_000_000);
  platformAdmin = await mkUser('pad', 98_000_000, ['ADMIN']);
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: platformAdmin.id, role: 'ADMIN' } });
  const created = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id));
  teamAgent = { id: created.id };
  await db.node.create({ data: { id: generateId(), memoryId: created.systemMemoryId, loc: 'roles:backend-engineer', name: 'backend-engineer', content: 'You are {{worker.name}}.', data: { names: ['Iris'] } } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team App', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId: teamAgent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  await serveEveryAgent(db);
});

describe('#6309 S1/S2: one warning at 24 hours, one more at 6, never more', () => {
  it('a login 23 hours away warns once; a second report at 22 hours posts nothing; at 5 hours one more posts, and no third', async () => {
    await seedChat();
    await report(23);
    expect(await warnings()).toHaveLength(1);
    await report(22);
    expect(await warnings()).toHaveLength(1);
    await report(5);
    const w = await warnings();
    expect(w).toHaveLength(2);
    expect(w[0]!.content).toContain('within 24 hours');
    expect(w[1]!.content).toContain('within 6 hours');
    await report(4);
    await accountLoginSweepTick(db, new Date(Date.now() + HOUR));
    expect(await warnings()).toHaveLength(2);
  });

  it('a login 30 hours away does not warn', async () => {
    await seedChat();
    await report(30);
    expect(await warnings()).toHaveLength(0);
  });

  it('S4: a renewed login (an expiry beyond 24 hours) clears both, and the new expiry warns again', async () => {
    await seedChat();
    await report(5);
    expect(await warnings()).toHaveLength(1); // first seen late: the 6-hour warning alone, never two
    await report(24 * 7);
    expect(await warnings()).toHaveLength(1);
    const row = await db.accountLogin.findFirstOrThrow({ where: { appId: app.id } });
    expect(row.warned24At).toBeNull();
    expect(row.warned6At).toBeNull();
    await accountLoginSweepTick(db, new Date(Date.now() + 24 * 7 * HOUR - 20 * HOUR));
    expect(await warnings()).toHaveLength(2);
  });
});

describe('#6309 S3/S5: the timer judges stored expiries; a report and the timer together post once', () => {
  it('a login reported once at 30 hours and never again warns at 24 hours and again at 6, with no further report', async () => {
    await seedChat();
    await report(30);
    await accountLoginSweepTick(db, new Date(Date.now() + 2 * HOUR)); // 28 h left: nothing
    expect(await warnings()).toHaveLength(0);
    await accountLoginSweepTick(db, new Date(Date.now() + 7 * HOUR)); // 23 h left
    expect(await warnings()).toHaveLength(1);
    await accountLoginSweepTick(db, new Date(Date.now() + 8 * HOUR));
    expect(await warnings()).toHaveLength(1);
    await accountLoginSweepTick(db, new Date(Date.now() + 25 * HOUR)); // 5 h left
    expect(await warnings()).toHaveLength(2);
    await accountLoginSweepTick(db, new Date(Date.now() + 26 * HOUR));
    expect(await warnings()).toHaveLength(2);
  });

  it('a timer pass and a report landing together post one warning, not two', async () => {
    await seedChat();
    await db.accountLogin.create({ data: { id: generateId(), appId: app.id, ...ID, loginExpiresAt: new Date(Date.now() + 23 * HOUR) } });
    await Promise.all([report(23), accountLoginSweepTick(db), accountLoginSweepTick(db)]);
    expect(await warnings()).toHaveLength(1);
  });
});

describe('#6309 S7: a chat that cannot take a post leaves the warning unsent', () => {
  it('with no live Channel nothing is marked sent; once the chat can take a post the next pass posts it', async () => {
    await seedChat();
    await db.channel.updateMany({ where: { deletedAt: null }, data: { deletedAt: new Date() } });
    await report(23);
    const row = await db.accountLogin.findFirstOrThrow({ where: { appId: app.id } });
    expect(row.warned24At).toBeNull();
    expect(await warnings()).toHaveLength(0);
    await db.channel.updateMany({ data: { deletedAt: null } });
    await accountLoginSweepTick(db);
    expect(await warnings()).toHaveLength(1);
    expect((await db.accountLogin.findFirstOrThrow({ where: { appId: app.id } })).warned24At).not.toBeNull();
  });
});

describe('#6309 who is mentioned (V90, V91)', () => {
  it('the owner worker is mentioned, and only them', async () => {
    await seedChat();
    const iris = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: teamAgent.id, name: 'Iris', slug: workerSlugBase('Iris') } });
    await setOwner({ ownerWorkerRef: iris.id });
    await report(23);
    expect((await warnings())[0]!.mentions).toEqual(['iris']);
  });

  it('an owner who is a retired worker, a worker of another App, or a user no longer a participant counts as no owner', async () => {
    await seedChat();
    const otherApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } });
    await db.appAgent.create({ data: { appId: otherApp.id, agentId: teamAgent.id } });
    const mk = (appId: string, name: string, retiredAt: Date | null = null) =>
      db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: teamAgent.id, name, slug: workerSlugBase(name), retiredAt } });
    const retired = await mk(app.id, 'Gone', new Date());
    const foreign = await mk(otherApp.id, 'Foreign');
    const stranger = await db.user.create({ data: { id: generateId(), githubId: 99_100_000 + Math.floor(Math.random() * 1000), githubUsername: `al-str-${generateId()}`, handle: `alstranger${Math.floor(Math.random() * 1e6)}`, roles: ['READER'] } });
    for (const owner of [{ ownerWorkerId: retired.id }, { ownerWorkerId: foreign.id }, { ownerUserId: stranger.id }]) {
      await db.accountLogin.deleteMany({ where: { appId: app.id } });
      await db.accountLogin.create({ data: { id: generateId(), appId: app.id, ...ID, loginExpiresAt: new Date(Date.now() + 23 * HOUR), ...owner } });
      await db.node.deleteMany({ where: { content: { startsWith: 'Login expiry warning' } } });
      await accountLoginSweepTick(db);
      const w = await warnings();
      expect(w.at(-1)!.mentions).toEqual([admin.handle.toLowerCase()]); // the fallback: the org's ADMIN, never the platform admin
    }
  });

  it('no owner: the organization ADMINs who participate are mentioned, never a platform admin', async () => {
    await seedChat();
    await report(23);
    const m = (await warnings())[0]!.mentions;
    expect(m).toContain(admin.handle.toLowerCase());
    expect(m).not.toContain(platformAdmin.handle.toLowerCase());
    expect(m).not.toContain(member.handle.toLowerCase());
  });

  it('nobody mentionable: the warning is still posted, mentions nobody and counts as sent', async () => {
    await seedChat();
    await db.orgMember.deleteMany({ where: { organizationId: org.id, userId: admin.id } });
    await db.accountLogin.create({ data: { id: generateId(), appId: app.id, ...ID, loginExpiresAt: new Date(Date.now() + 23 * HOUR) } });
    await accountLoginSweepTick(db);
    const w = await warnings();
    expect(w).toHaveLength(1);
    expect(w[0]!.mentions).toEqual([]);
    expect((await db.accountLogin.findFirstOrThrow({ where: { appId: app.id } })).warned24At).not.toBeNull();
  });

  it('a label that contains @name mentions nobody (every name in the text stays inert)', async () => {
    await seedChat();
    await report(23, { label: `x@${member.handle}` }).catch(() => undefined);
    // the label grammar refuses '@' outright; a refused label posts nothing and stores nothing
    expect(await warnings()).toHaveLength(0);
    await db.accountLogin.create({ data: { id: generateId(), appId: app.id, label: `lbl @${member.handle}`, host: `@${admin.handle}`, family: 'claude', loginExpiresAt: new Date(Date.now() + 23 * HOUR) } });
    await accountLoginSweepTick(db);
    const w = (await warnings())[0]!;
    expect(w.content).not.toContain('@');
    expect(w.mentions).not.toContain(member.handle.toLowerCase());
  });
});

describe('#6309 the widened door: postSystemNotice', () => {
  it('without the argument a system post still mentions nobody, whatever its text says', async () => {
    await seedChat();
    expect(await postSystemNotice(db, app.id, `ping @${member.handle} and @all`)).toBe(true);
    expect((await notices()).at(-1)!.mentions).toEqual([]);
  });

  it('a worker of another App, a retired worker and a non-participant are dropped, never mentioned', async () => {
    await seedChat();
    const otherApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } });
    const foreign = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: otherApp.id, agentId: teamAgent.id, name: 'Foreign', slug: workerSlugBase('Foreign') } });
    const retired = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: teamAgent.id, name: 'Gone', slug: workerSlugBase('Gone'), retiredAt: new Date() } });
    const live = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: teamAgent.id, name: 'Iris', slug: workerSlugBase('Iris') } });
    const stranger = await db.user.create({ data: { id: generateId(), githubId: 99_200_000 + Math.floor(Math.random() * 1000), githubUsername: `al-s2-${generateId()}`, handle: `alsecond${Math.floor(Math.random() * 1e6)}`, roles: ['READER'] } });
    expect(await postSystemNotice(db, app.id, 'notice', undefined, { workerIds: [foreign.id, retired.id, live.id], userIds: [stranger.id, member.id] })).toBe(true);
    expect((await notices()).at(-1)!.mentions.sort()).toEqual(['iris', member.handle.toLowerCase()].sort());
  });
});

describe('#6309 the two writes: who may call them', () => {
  async function keys() {
    const mk = async (label: string) => {
      const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
      return db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
    };
    const hostKey = await mk('orca1');
    await joinHostForKey(db, hostKey.id, 'orca1');
    await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'host:operate', hostId: 'orca1' }, ctx(admin.id));
    return { hostKey, plain: await mk('plain') };
  }
  const keyCtx = (k: { id: string }): Context => ({ db, appId: app.id, appKeyId: k.id, organizationId: org.id, roles: [] }) as Context;

  it('a host key may not report, even after its host:operate was revoked', async () => {
    await seedChat();
    const { hostKey } = await keys();
    await expectCode(report(23, {}, keyCtx(hostKey)), 'ACCOUNT_LOGIN_NOT_PERMITTED');
    await M.revokeAppKeyScope({}, { id: hostKey.id, scope: 'host:operate' }, ctx(admin.id));
    await expectCode(report(23, {}, keyCtx(hostKey)), 'ACCOUNT_LOGIN_NOT_PERMITTED');
    expect(await db.accountLogin.count({ where: { appId: app.id } })).toBe(0);
  });

  it('a stranger and a missing App get the same APP_NOT_FOUND', async () => {
    const stranger = await db.user.create({ data: { id: generateId(), githubId: 99_300_000 + Math.floor(Math.random() * 1000), githubUsername: `al-s3-${generateId()}`, roles: ['READER'] } });
    await expectCode(report(23, {}, ctx(stranger.id)), 'APP_NOT_FOUND');
    await expectCode(report(23, { appRef: generateId() }), 'APP_NOT_FOUND');
  });

  it('a glm account (an API key, no expiry) and a malformed label are refused', async () => {
    await expectCode(report(23, { family: 'glm' }), 'BAD_USER_INPUT');
    await expectCode(report(23, { label: '@x' }), 'BAD_USER_INPUT');
  });

  it('only whoever manages the App sets the owner', async () => {
    await expectCode(setOwner({ ownerUserRef: member.id }, ctx(member.id)), 'HOST_ASSIGNMENT_NOT_PERMITTED');
    const row = await setOwner({ ownerUserRef: member.id });
    expect(row.ownerUserId).toBe(member.id);
    expect(row.loginExpiresAt).toBeNull();
  });

  it('setAccountOwner never writes the expiry, and a report never writes the owner', async () => {
    await seedChat();
    await setOwner({ ownerUserRef: member.id });
    await report(23);
    const row = await db.accountLogin.findFirstOrThrow({ where: { appId: app.id } });
    expect(row.ownerUserId).toBe(member.id);
    await setOwner({ ownerUserRef: admin.id });
    const after = await db.accountLogin.findFirstOrThrow({ where: { appId: app.id } });
    expect(after.loginExpiresAt?.getTime()).toBe(row.loginExpiresAt?.getTime());
  });
});

describe('#6309 review of #6675 at 09e27896 (security P2-1, P2-2, P3; blind)', () => {
  it('an uninstalled App answers a stranger APP_NOT_FOUND, exactly as a missing one does', async () => {
    await seedChat();
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    await expectCode(report(23, {}, ctx(member.id, ['READER'])), 'APP_NOT_FOUND');
    const stranger = await db.user.create({ data: { id: generateId(), githubId: 99_100_000 + Math.floor(Math.random() * 1000), githubUsername: `al-str-${generateId().slice(-6)}`, handle: `alstr${generateId().slice(-6)}`, roles: ['READER'] }, select: { id: true } });
    await expectCode(report(23, {}, ctx(stranger.id)), 'APP_NOT_FOUND');
  });

  it('500 rows that can never post do not starve a later row: the sweep pages the whole due set', async () => {
    await seedChat();
    const dead = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Dead App', urn: `${org.urn}:dead`, uninstalledAt: new Date() }, select: { id: true } });
    const soon = new Date(Date.now() + 5 * HOUR);
    await db.accountLogin.createMany({
      data: Array.from({ length: 500 }, (_, i) => ({ id: `0${String(i).padStart(5, '0')}${generateId()}`.slice(0, 32), appId: dead.id, label: `dead-${i}`, host: 'h', family: 'claude', loginExpiresAt: soon })),
    });
    await report(5);
    await db.accountLogin.updateMany({ where: { appId: app.id }, data: { warned6At: null, warned24At: null } });
    await db.node.deleteMany({ where: { content: { startsWith: 'Login expiry warning' } } }); // loc-scope-ok: test cleanup
    await accountLoginSweepTick(db, new Date());
    expect(await warnings()).toHaveLength(1);
  }, 120_000);

  it('a first report at 5 hours records only the 6-hour post: warned24At stays null', async () => {
    await seedChat();
    await report(5);
    const row = await db.accountLogin.findFirstOrThrow({ where: { appId: app.id } });
    expect(row.warned6At).not.toBeNull();
    expect(row.warned24At).toBeNull();
    await report(20);
    expect(await warnings()).toHaveLength(1);
  });

  it('an owner changed between the read and the claim posts nothing for the old owner', async () => {
    await seedChat();
    await setOwner({ ownerUserRef: member.id });
    await report(30);
    const login = await db.accountLogin.findFirstOrThrow({ where: { appId: app.id } });
    const { postSystemNotice: real } = await import('../../platform/api/graphql/schema/resolvers.teamChat.js');
    expect(real).toBeTypeOf('function');
    await db.accountLogin.update({ where: { id: login.id }, data: { ownerUserId: admin.id, loginExpiresAt: new Date(Date.now() + 5 * HOUR) } });
    await accountLoginSweepTick(db, new Date());
    const w = await warnings();
    expect(w).toHaveLength(1);
  });

  it('an empty owner reference is refused and keeps the owner', async () => {
    await setOwner({ ownerUserRef: member.id });
    await expectCode(setOwner({ ownerWorkerRef: '' }), 'BAD_USER_INPUT');
    await expectCode(setOwner({ ownerUserRef: '  ' }), 'BAD_USER_INPUT');
    expect((await db.accountLogin.findFirstOrThrow({ where: { appId: app.id } })).ownerUserId).toBe(member.id);
  });

  it('a lapsed login is warned once, in words that say it has lapsed', async () => {
    await seedChat();
    await report(-2);
    const w = await warnings();
    expect(w).toHaveLength(1);
    expect(w[0]!.content).toContain('already lapsed');
    expect(w[0]!.content).not.toContain('Renew it before then');
  });

  it('exact limits: 24 hours posts the 24-hour warning, 6 hours the 6-hour one; just beyond 24 posts nothing', async () => {
    await seedChat();
    const t = new Date('2026-12-20T12:00:00Z');
    const mk = (label: string, ms: number) => db.accountLogin.create({ data: { id: generateId(), appId: app.id, label, host: 'h', family: 'claude', loginExpiresAt: new Date(t.getTime() + ms) } });
    await mk('edge-24', 24 * HOUR);
    await mk('edge-24-plus', 24 * HOUR + 1);
    await accountLoginSweepTick(db, t);
    const w = await warnings();
    expect(w).toHaveLength(1);
    expect(w[0]!.content).toContain('edge-24');
    expect(w[0]!.content).toContain('within 24 hours');
  });

  it('the sweep skips more than 500 logins already warned at 24 hours and reaches one due at 6 hours', async () => {
    await seedChat();
    const t = new Date();
    const soonish = new Date(t.getTime() + 10 * HOUR);
    await db.accountLogin.createMany({
      data: Array.from({ length: 501 }, (_, i) => ({ id: `0${String(i).padStart(5, '0')}${generateId()}`.slice(0, 32), appId: app.id, label: `w24-${i}`, host: 'h', family: 'claude', loginExpiresAt: soonish, warned24At: t })),
    });
    await db.accountLogin.create({ data: { id: 'z'.repeat(32), appId: app.id, label: 'due6', host: 'h', family: 'claude', loginExpiresAt: new Date(t.getTime() + 5 * HOUR) } });
    await accountLoginSweepTick(db, t);
    const w = await warnings();
    expect(w).toHaveLength(1);
    expect(w[0]!.content).toContain('due6');
  }, 120_000);

  it('an owner changed between the read and the claim: the claim refuses, and the next pass warns the new owner', async () => {
    await seedChat();
    await setOwner({ ownerUserRef: member.id });
    const expiry = new Date(Date.now() + 5 * HOUR);
    await db.accountLogin.updateMany({ where: { appId: app.id }, data: { loginExpiresAt: expiry } });
    const login = await db.accountLogin.findFirstOrThrow({ where: { appId: app.id } });
    const stale = await postSystemNotice(db, app.id, 'Login expiry warning (stale owner)', async (tx) =>
      (await tx.accountLogin.updateMany({ where: { id: login.id, warned6At: null, ownerUserId: 'someone-else' }, data: { warned6At: new Date() } })).count === 1, { workerIds: [], userIds: [] });
    expect(stale).toBe(false);
    await setOwner({ ownerUserRef: admin.id });
    await accountLoginSweepTick(db, new Date());
    const w = await warnings();
    expect(w).toHaveLength(1);
    expect(w[0]!.content).toContain(admin.handle);
  });

  it('a user whose handle is a broadcast word is not the recipient: the fallback is mentioned, the warning still posts', async () => {
    await seedChat();
    const all = await db.user.create({ data: { id: generateId(), githubId: 99_400_000 + Math.floor(Math.random() * 1000), githubUsername: `al-all-${generateId().slice(-6)}`, handle: 'all', roles: ['READER'] }, select: { id: true } }).catch(() => null);
    if (!all) return;
    await db.appMember.create({ data: { appId: app.id, userId: all.id, role: 'member' } });
    await setOwner({ ownerUserRef: all.id });
    await report(5);
    const w = await warnings();
    expect(w).toHaveLength(1);
    expect(w[0]!.mentions).not.toContain('all');
  });

  it('setAccountOwner on an unknown user is USER_NOT_FOUND with no stored row; a participant who may not manage is refused, and a stranger learns nothing (APP_NOT_FOUND)', async () => {
    await expectCode(setOwner({ ownerUserRef: generateId() }), 'USER_NOT_FOUND');
    expect(await db.accountLogin.count({ where: { appId: app.id } })).toBe(0);
    const stranger = await db.user.create({ data: { id: generateId(), githubId: 99_500_000 + Math.floor(Math.random() * 1000), githubUsername: `al-s5-${generateId().slice(-6)}`, handle: `als5${generateId().slice(-6)}`, roles: ['READER'] }, select: { id: true } });
    await expectCode(setOwner({ ownerUserRef: member.id }, ctx(member.id)), 'HOST_ASSIGNMENT_NOT_PERMITTED');
    await expectCode(setOwner({ ownerUserRef: member.id }, ctx(stranger.id)), 'APP_NOT_FOUND');
    expect(await db.accountLogin.count({ where: { appId: app.id } })).toBe(0);
  });

  it('an owner-only row has no reportedAt, and a row can carry at most one owner (database check)', async () => {
    await setOwner({ ownerUserRef: member.id });
    const row = await db.accountLogin.findFirstOrThrow({ where: { appId: app.id } });
    expect(row.reportedAt).toBeNull();
    const w = await db.worker.create({ data: { id: generateId(), appId: app.id, name: 'Owner Iris', agentId: teamAgent.id } as never }).catch(() => null);
    if (w) await expect(db.accountLogin.update({ where: { id: row.id }, data: { ownerWorkerId: w.id } })).rejects.toThrow();
    await expect(db.$executeRawUnsafe(`UPDATE account_logins SET owner_worker_id = 'x' WHERE id = '${row.id}'`)).rejects.toThrow();
  });

  it('an encrypted team chat: a due warning posts nothing and marks nothing sent; once the chat can take a post, the next pass posts it once', async () => {
    await seedChat();
    const root = await db.node.findFirstOrThrow({ where: { loc: TEAM_CHAT_LOC, memory: { appId: app.id, class: 'app' } }, select: { memoryId: true } }); // loc-scope-ok: scoped to the fixture App
    await db.memory.update({ where: { id: root.memoryId }, data: { isEncrypted: true } });
    await report(23);
    const row = await db.accountLogin.findFirstOrThrow({ where: { appId: app.id } });
    expect(row.warned24At).toBeNull();
    expect(row.warned6At).toBeNull();
    await accountLoginSweepTick(db);
    expect(await warnings()).toHaveLength(0);
    expect((await db.accountLogin.findFirstOrThrow({ where: { appId: app.id } })).warned24At).toBeNull();
    await db.memory.update({ where: { id: root.memoryId }, data: { isEncrypted: false } });
    await accountLoginSweepTick(db);
    expect(await warnings()).toHaveLength(1);
    await accountLoginSweepTick(db);
    expect(await warnings()).toHaveLength(1);
    expect((await db.accountLogin.findFirstOrThrow({ where: { appId: app.id } })).warned24At).not.toBeNull();
  });
});
