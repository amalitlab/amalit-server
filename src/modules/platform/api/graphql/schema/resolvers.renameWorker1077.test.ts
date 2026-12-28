/**
 * #1077 / hrn:node:hadronmemory.com:specs:cor:agt:020:02: a worker can be renamed. Stamped history keeps the old name,
 * and a rename applies the cast's name checks with the cast's codes. A1 to A9 are the issue's acceptance list; the counts
 * read (A8) is in src/modules/team/api/graphql/schema/resolvers.workerHistoryCounts1077.test.ts.
 * #8884 (#6382 W10; QAFO = a, QAFR) changed three of them, which state the new rule here: the slug and so the URN follow
 * the new name (A1, A7), and a name is taken only while a live worker holds it (A4, A5); the rest of #8884 is pinned in
 * resolvers.workerNamesSlugs8884.test.ts.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';
import { addInstallWorker } from '../../../test/installWorker.js';

const M = resolvers.Mutation as any, Q = resolvers.Query as any, W = resolvers.Worker as any;
let org: any, app: any, agent: any, admin: any, staff: any, member: any, outsider: any, jonas: any;
const ctx = (u = admin, extra: Partial<Context> = {}): Context => ({ db, userId: u.id, roles: ['READER'], workerCredential: null, ...extra });
const rename = (w: { id: string }, name: string, c = ctx()) => M.renameWorker({}, { workerRef: w.id, name }, c);
const cast = (name: string, c = ctx()) => M.castWorker({}, { appRef: app.id, agentRef: agent.id, name }, c);
const row = (w: { id: string } = jonas) => db.worker.findUniqueOrThrow({ where: { id: w.id } });
const events = () => db.agentTeamEvent.findMany({ where: { appId: app.id, type: 'worker.renamed' }, orderBy: { createdAt: 'asc' } });
const names = (w: { id: string } = jonas) => db.workerName.findMany({ where: { workerId: w.id }, orderBy: { createdAt: 'asc' } });
const code = async (p: Promise<unknown>) => { try { await p; return 'RESOLVED'; } catch (e: any) { return e?.extensions?.code ?? e?.message; } };
const bind = (w: { id: string } = jonas) =>
  M.startSession({}, { input: { id: generateId(), tool: 'vitest', appRef: app.id, workerRef: w.id, force: true } }, ctx());

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().toLowerCase();
  org = await db.organization.create({ data: { name: 'Rename', urn: `rename-${n}.example` } });
  const user = (i: number) => db.user.create({ data: { githubId: 91077000 + i, githubUsername: `rename-${n}-${i}`, roles: ['READER'] } });
  [admin, staff, member, outsider] = await Promise.all([0, 1, 2, 3].map(user));
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: staff.id, role: 'CONTRIBUTOR' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  agent = await M.createAgent({}, { orgRef: org.id, name: 'Backend', personaRole: 'backend-engineer' }, ctx());
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  // #8876: the install's own Worker, so retiring/deleting the cast one is not retiring the Agent's last (WORKER_LAST_OF_INSTALL)
  await addInstallWorker(db, app.id, agent.id);
  await serveAgentBootPrompt(db, agent.id, 'You are {{worker.name}}.');
  jonas = await cast('Jonas');
});

describe('#1077 renameWorker: the rename', () => {
  it('A1 (#8884): changes the name and the slug and nothing else; the URN follows the new name', async () => {
    const before = await row();
    const urn = await W.urn(before, {}, ctx());
    const out = await rename(jonas, '  Vera ');
    expect(out).toMatchObject({ id: jonas.id, name: 'Vera' });
    const { name: _a, slug: _s, updatedAt: _b, updatedBy: _c, ...kept } = before;
    expect(await row()).toMatchObject({ ...kept, name: 'Vera', slug: 'vera' });
    expect(await W.urn(await row(), {}, ctx())).toBe(urn.replace(/:jonas$/, ':vera'));
  });

  it('A2: a worker with history is renamed with no force flag, and stamped records keep the old name', async () => {
    const s = await bind();
    await M.createTeamChatMessage({}, { appRef: app.id, sessionRef: s.id, body: 'old post' }, ctx());
    await M.recordTeamWork({}, { appRef: app.id, sessionRef: s.id, tool: 'github', kind: 'pr', ref: 'acme/app#1', action: 'opened' }, ctx());
    await rename(jonas, 'Sam');
    const message = await db.node.findFirstOrThrow({ where: { nodeType: 'chat-message', createdByWorkerId: jonas.id } });
    expect(message.data).toMatchObject({ authorName: 'Jonas', authorWorkerId: jonas.id });
    const record = await db.node.findFirstOrThrow({ where: { objectType: 'worklog', memory: { appId: app.id } } });
    expect(record.properties).toMatchObject({ workerName: 'Jonas', workerId: jonas.id });
  });

  it('A6: a worker takes back a name it had, with no second row for it', async () => {
    await rename(jonas, 'Sam');
    expect((await rename(jonas, 'Jonas')).name).toBe('Jonas');
    expect((await names()).map((r) => r.name)).toEqual(['Jonas', 'Sam']);
  });

  it('A7 (#8884): the URN published before the rename resolves to nothing; the new one resolves to the same worker', async () => {
    const urn = await W.urn(await row(), {}, ctx());
    expect((await Q.worker({}, { ref: urn }, ctx())).id).toBe(jonas.id);
    await rename(jonas, 'Sam');
    expect(await code(Q.worker({}, { ref: urn }, ctx()))).not.toBe('RESOLVED');
    expect(await Q.worker({}, { ref: await W.urn(await row(), {}, ctx()) }, ctx())).toMatchObject({ id: jonas.id, name: 'Sam' });
  });

  it('keeps the name as typed, and a change of case alone is the worker\'s own name', async () => {
    expect((await rename(jonas, 'JONAS')).name).toBe('JONAS');
    expect((await rename(jonas, 'steve')).name).toBe('steve');
    expect(await names()).toHaveLength(2);
  });

  it('records one worker.renamed event with ids only; the same name again changes and records nothing', async () => {
    await rename(jonas, 'Sam');
    const before = await row();
    await rename(jonas, 'Sam');
    expect(await row()).toEqual(before);
    const [event, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(event).toMatchObject({ actorUserId: admin.id, actorWorkerId: null, subjectWorkerId: jonas.id });
    const ids = new Map((await names()).map((r) => [r.name, r.id]));
    expect(event.payload).toEqual({ fromNameId: ids.get('Jonas'), toNameId: ids.get('Sam') });
  });
});

describe('#1077 renameWorker: a name belongs to one casting', () => {
  it.each(['Sam', 'SAM'])('A3: a name another live worker holds is taken (%s)', async (name) => {
    await cast('Sam');
    const before = await row();
    expect(await code(rename(jonas, name))).toBe('WORKER_NAME_TAKEN');
    expect(await row()).toEqual(before);
    expect(await events()).toEqual([]);
  });

  it('A4 (#8884): a retired worker\'s name is free', async () => {
    const sam = await cast('Sam');
    await M.retireWorker({}, { workerRef: sam.id }, ctx());
    expect((await rename(jonas, 'Sam')).name).toBe('Sam');
  });

  it('A5 (#8884): a former name is free for a cast\'s preview and another worker\'s rename, in any case; then that worker holds it', async () => {
    const nova = await cast('Nova');
    await rename(jonas, 'Sam');
    for (const name of ['Jonas', 'jonas']) {
      expect(await code(Q.castWorkerPreview({}, { appRef: app.id, agentRef: agent.id, name }, ctx()))).toBe('RESOLVED');
    }
    expect((await rename(nova, 'jonas')).name).toBe('jonas');
    expect(await code(cast('Jonas'))).toBe('WORKER_NAME_TAKEN');
    expect(await code(rename(jonas, 'JONAS'))).toBe('WORKER_NAME_TAKEN');
  });

  it('#8884: a former name of a retired worker is free', async () => {
    await rename(jonas, 'Sam');
    await M.retireWorker({}, { workerRef: jonas.id }, ctx());
    expect((await cast('Jonas')).name).toBe('Jonas');
  });

  it('#8884: a lookalike of a former name is free; a lookalike of a live worker\'s current name is confusable', async () => {
    const nova = await cast('Nova');
    await rename(jonas, 'Sam');
    const cyrillic = 'Jоnas'; // Cyrillic o
    expect((await rename(nova, cyrillic)).name).toBe(cyrillic);
    expect(await code(cast('Jonas'))).toBe('WORKER_NAME_CONFUSABLE');
    expect(await code(rename(jonas, 'Sаm'))).toBe('RESOLVED'); // Cyrillic а: its own current name never collides with it
  });

  it('two workers racing for one name: one gets it, the other is refused', async () => {
    const nova = await cast('Nova');
    const results = await Promise.all([code(rename(jonas, 'Sam')), code(rename(nova, 'Sam'))]);
    expect(results.sort()).toEqual(['RESOLVED', 'WORKER_NAME_TAKEN']);
  });

  it('another App may use the former name', async () => {
    await rename(jonas, 'Sam');
    const other = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } });
    await db.appAgent.create({ data: { appId: other.id, agentId: agent.id } });
    expect((await M.castWorker({}, { appRef: other.id, agentRef: agent.id, name: 'Jonas' }, ctx())).name).toBe('Jonas');
  });
});

describe('#1077 renameWorker: refusals change nothing', () => {
  it.each([['   ', 'WORKER_NAME_REQUIRED'], ['All', 'WORKER_NAME_RESERVED'], ['TEAM!', 'WORKER_NAME_RESERVED']])(
    'applies the cast\'s name checks: %j is %s', async (name, expected) => {
      const before = await row();
      expect(await code(rename(jonas, name))).toBe(expected);
      expect(await row()).toEqual(before);
    });

  it('a retired worker is not renamed', async () => {
    await M.retireWorker({}, { workerRef: jonas.id }, ctx());
    expect(await code(rename(jonas, 'Sam'))).toBe('WORKER_RETIRED');
    expect((await row()).name).toBe('Jonas');
  });

  it.each(['staff', 'member', 'outsider', 'key', 'impersonation', 'run', 'session'])('A9: refuses %s', async (kind) => {
    await cast('Sam');
    const c = kind === 'staff' ? ctx(staff) : kind === 'member' ? ctx(member) : kind === 'outsider' ? ctx(outsider)
      : kind === 'key' ? { workerCredential: null, db, appId: app.id, roles: [] } as Context
      : kind === 'impersonation' ? ctx(admin, { roles: [], impersonation: { sessionId: generateId(), actorUserId: outsider.id, orgId: org.id, expiresAt: new Date(Date.now() + 60_000) } })
      : ctx();
    // 'Sam' is taken, 'All' is reserved: a refused caller learns neither.
    for (const name of ['Vera', 'Sam', 'All']) {
      const call = () => rename(jonas, name, c);
      const result = kind === 'session' ? runAsActor({ workerId: jonas.id, agentId: agent.id }, call)
        : kind === 'run' ? runAsActor({ workerId: null, agentId: agent.id }, call) : call();
      expect(await code(result)).toBe(kind === 'outsider' ? 'WORKER_NOT_FOUND' : 'FORBIDDEN');
    }
    expect((await row()).name).toBe('Jonas');
    expect(await events()).toEqual([]);
  });
});

describe('#1077 renameWorker: the second admission, under the locks', () => {
  it('a manager who loses the role after the first admission, before their membership is locked, is refused and nothing changes', async () => {
    let revoked = 0;
    const racing = new Proxy(db, { get(target, key) {
      if (key === '$transaction') return (fn: any, options: any) => db.$transaction((tx) => fn(new Proxy(tx, { get(t, k) {
        if (k === '$queryRaw') return async (sql: any, ...values: any[]) => {
          if (/FROM app_members .*FOR SHARE/s.test(String(sql)) && revoked++ === 0) {
            await db.orgMember.updateMany({ where: { organizationId: org.id, userId: admin.id }, data: { role: 'READER' } });
          }
          return t.$queryRaw(sql, ...values);
        };
        const value = (t as any)[k]; return typeof value === 'function' ? value.bind(t) : value;
      } })), options);
      const value = (target as any)[key]; return typeof value === 'function' ? value.bind(target) : value;
    } });
    const before = await row();
    expect(await code(rename(jonas, 'Sam', ctx(admin, { db: racing as any })))).toBe('FORBIDDEN');
    expect(revoked).toBeGreaterThan(0);
    expect(await row()).toEqual(before);
    expect(await events()).toEqual([]);
  });
});

describe('#1077 worker_names: the database keeps the record', () => {
  it('a writer that knows nothing of the table still records the name; #8884: it may take a former one, which both keep as history', async () => {
    await db.$executeRaw`UPDATE workers SET name = 'Sam' WHERE id = ${jonas.id}`;
    expect((await names()).map((r) => r.name)).toEqual(['Jonas', 'Sam']);
    const nova = await cast('Nova');
    await db.$executeRaw`UPDATE workers SET name = 'jonas' WHERE id = ${nova.id}`;
    expect((await names(nova)).map((r) => r.name)).toEqual(['Nova', 'jonas']);
    await expect(db.$executeRaw`UPDATE workers SET name = 'SAM' WHERE id = ${nova.id}`).rejects.toThrow(/workers_app_name_uniq|23505/);
  });

  it('when only the database can tell, its refusal is still WORKER_NAME_TAKEN for a current name; #8884: a former one is free', async () => {
    const nova = await cast('Nova');
    await rename(jonas, 'Sam');
    // Blind the two reads that come before the write, so each constraint is what refuses.
    const blind = new Proxy(db, { get(target, key) {
      if (key === '$transaction') return (fn: any, options: any) => db.$transaction((tx) => fn(new Proxy(tx, { get(t, k) {
        if (k === '$queryRaw') return (sql: any, ...values: any[]) => /unnest/.test(String(sql)) ? Promise.resolve([]) : t.$queryRaw(sql, ...values);
        // #8884: the confusable read is of live workers' current names; blind it, and leave the slug mint's read alone.
        if (k === 'worker') return new Proxy(t.worker, { get(wt, wk) {
          if (wk === 'findMany') return (args: any) => (args?.where?.retiredAt === null ? Promise.resolve([]) : wt.findMany(args));
          const v = (wt as any)[wk]; return typeof v === 'function' ? v.bind(wt) : v;
        } });
        const value = (t as any)[k]; return typeof value === 'function' ? value.bind(t) : value;
      } })), options);
      const value = (target as any)[key]; return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(await code(rename(nova, 'sam', ctx(admin, { db: blind as any })))).toBe('WORKER_NAME_TAKEN');
    expect((await row(nova)).name).toBe('Nova');
    expect((await rename(nova, 'jonas', ctx(admin, { db: blind as any }))).name).toBe('jonas');
  });

  it('a never-used worker that was renamed can still be deleted, and its names go with it', async () => {
    await rename(jonas, 'Sam');
    await M.deleteWorker({}, { workerRef: jonas.id, confirmNoExternalAttribution: true }, ctx());
    expect(await names()).toEqual([]);
    expect((await cast('Jonas')).name).toBe('Jonas');
  });
});
