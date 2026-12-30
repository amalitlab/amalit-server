/**
 * #8884 (#6382 W10; QAFO = a, D-2026-12-11-005; QAFR): names and slugs as Holger ruled.
 * - A retired Worker's name is free again; a rename frees the old name once another Worker takes it, and until then
 *   the old name still leads to the Worker that held it last (QAHK, Proposed) on name lookups and mentions.
 * - Every rename re-mints the slug from the name (first naming included). The old URN text resolves to nothing (no
 *   alias, a hard break), and a slug freed so can name another Worker. Retirement keeps the slug (cor:urn:010:01).
 * - The confusable check reads the current names of live Workers only.
 * Each `it` is one line of the issue's acceptance list (and of the section added for Vera's Spec FIT).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';
import { resolveWorkerIdByName, resolveWorkerIdsByName } from './resolvers.worker.js';
import { attendeeMentionTokens } from '../../../lib/channelReadState.js';
import { resolveMentionTokens } from './resolvers.teamChat.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { addInstallWorker } from '../../../test/installWorker.js';

const M = resolvers.Mutation as any, Q = resolvers.Query as any, W = resolvers.Worker as any;
let org: any, app: any, agent: any, admin: any;
const ctx = (u = admin): Context => ({ db, userId: u.id, roles: ['READER'], workerCredential: null });
const rename = (w: { id: string }, name: string) => M.renameWorker({}, { workerRef: w.id, name }, ctx());
const cast = (name: string) => M.castWorker({}, { appRef: app.id, agentRef: agent.id, name }, ctx());
const retire = (w: { id: string }) => M.retireWorker({}, { workerRef: w.id }, ctx());
const row = (w: { id: string }) => db.worker.findUniqueOrThrow({ where: { id: w.id } });
const urnOf = async (w: { id: string }) => W.urn(await row(w), {}, ctx()) as Promise<string>;
const code = async (p: Promise<unknown>) => { try { await p; return 'RESOLVED'; } catch (e: any) { return e?.extensions?.code ?? e?.message; } };
/** The Worker a ref names, or null when it names none. */
const byRef = async (ref: string): Promise<string | null> => {
  try { return (await Q.worker({}, { ref }, ctx()))?.id ?? null; } catch (e: any) {
    if (e?.extensions?.code === 'NOT_FOUND' || /not found/i.test(String(e?.message))) return null;
    throw e;
  }
};
const byName = (name: string) => resolveWorkerIdByName(db, app.id, name);
const tokens = (w: { id: string }) => attendeeMentionTokens(db, { workerId: w.id });

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().toLowerCase();
  org = await db.organization.create({ data: { name: 'Names', urn: `names-${n}.example` } });
  admin = await db.user.create({ data: { githubId: 98884000, githubUsername: `names-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  agent = await M.createAgent({}, { orgRef: org.id, name: 'Backend', personaRole: 'backend-engineer' }, ctx());
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  // #8876: the install's own nameless Worker, as an install makes it, so retiring a cast one is not WORKER_LAST_OF_INSTALL.
  await addInstallWorker(db, app.id, agent.id);
  await serveAgentBootPrompt(db, agent.id, 'You are {{worker.name}}.');
});

describe('#8884 slugs: re-minted on every rename, no alias', () => {
  it('rename Iris → Ada changes the URN to …:ada, and the old …:iris URN resolves to nothing', async () => {
    const iris = await cast('Iris');
    const old = await urnOf(iris);
    expect(old).toMatch(/:iris$/);
    await rename(iris, 'Ada');
    expect((await row(iris)).slug).toBe('ada');
    const now = await urnOf(iris);
    expect(now).toBe(old.replace(/:iris$/, ':ada'));
    expect(await byRef(now)).toBe(iris.id);
    expect(await byRef(old)).toBeNull();
  });

  it('a second Worker named Iris gets slug iris, and the old URN text names it', async () => {
    const first = await cast('Iris');
    const old = await urnOf(first);
    await rename(first, 'Ada');
    const second = await cast('Iris');
    expect((await row(second)).slug).toBe('iris');
    expect(await byRef(old)).toBe(second.id);
  });

  it('a change of case alone keeps the slug (the Worker\'s own slug is free to it)', async () => {
    const iris = await cast('Iris');
    await rename(iris, 'IRIS');
    expect((await row(iris)).slug).toBe('iris');
  });

  it('first naming of a nameless Worker mints its slug from the name, and its id-shaped URN stops resolving', async () => {
    const id = generateId();
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id, appId: app.id, agentId: agent.id, name: null, slug: id, role: 'backend-engineer', runBy: 'PLATFORM' } });
    const old = await urnOf({ id });
    await rename({ id }, 'Nova');
    expect(await row({ id })).toMatchObject({ name: 'Nova', slug: 'nova' });
    expect(await byRef(old)).toBeNull();
  });

  it('the App alias map does not rescue an old Worker slug', async () => {
    const iris = await cast('Iris');
    const old = await urnOf(iris);
    await M.updateApp({}, { ref: app.id, urn: 'crew' }, ctx());
    const viaAlias = await urnOf(iris);
    expect(viaAlias).toMatch(/:crew:iris$/);
    expect(await byRef(old)).toBe(iris.id); // the App alias rescues the App part while the Worker slug stands
    await rename(iris, 'Ada');
    expect(await byRef(old)).toBeNull(); // <old-app-slug>:<old-worker-slug>
    expect(await byRef(viaAlias)).toBeNull(); // <new-app-slug>:<old-worker-slug>
    expect(await byRef(old.replace(/:iris$/, ':ada'))).toBe(iris.id); // <old-app-slug>:<new-worker-slug>
  });

  it('a bound worker session survives its Worker\'s rename', async () => {
    const iris = await cast('Iris');
    const s = await M.startSession({}, { input: { id: generateId(), tool: 'vitest', appRef: app.id, workerRef: iris.id, force: true } }, ctx());
    await rename(iris, 'Ada');
    const posted = await M.createTeamChatMessage({}, { appRef: app.id, sessionRef: s.id, body: 'after the rename' }, ctx());
    expect(posted).toBeTruthy();
    const message = await db.node.findFirstOrThrow({ where: { nodeType: 'chat-message', createdByWorkerId: iris.id } });
    expect(message.data).toMatchObject({ authorWorkerId: iris.id, authorName: 'Ada' });
    expect(await db.session.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ workerId: iris.id, endedAt: null });
  });
});

describe('#8884 names: free on retirement, freed by a rename once another takes them', () => {
  it('a retired Worker\'s name is castable; its slug stays reserved, so the new Iris is iris-2 and the old URN keeps naming the retired one', async () => {
    const iris = await cast('Iris');
    const old = await urnOf(iris);
    await retire(iris);
    const next = await cast('Iris');
    expect((await row(next)).slug).toBe('iris-2');
    expect(await byRef(old)).toBe(iris.id);
    expect(await byName('Iris')).toBe(next.id);
  });

  it('a former name is castable and renamable-to by another Worker', async () => {
    const iris = await cast('Iris');
    await rename(iris, 'Ada');
    const nova = await cast('Nova');
    expect(await code(rename(nova, 'iris'))).toBe('RESOLVED');
    expect(await code(cast('Ada'))).toBe('WORKER_NAME_TAKEN'); // a current name of a live Worker stays taken
  });

  it('a lookup of an old name reaches its most recent holder (QAHK): Ada, then Bea while she holds it, then Bea after she leaves it', async () => {
    const ada = await cast('Iris');
    await rename(ada, 'Ada');
    expect(await byName('Iris')).toBe(ada.id);
    expect(await byName('iris')).toBe(ada.id);
    const bea = await cast('Iris');
    expect(await byName('Iris')).toBe(bea.id);
    await rename(bea, 'Bea');
    expect(await byName('Iris')).toBe(bea.id);
    expect(await resolveWorkerIdsByName(db, app.id, ['Iris', 'Ada', 'Bea', 'Nobody'])).toEqual(
      new Map([['Iris', bea.id], ['Ada', ada.id], ['Bea', bea.id]]));
  });

  it('a mention of the old name reaches the renamed Worker until another takes the name', async () => {
    const ada = await cast('Iris');
    await rename(ada, 'Ada');
    expect((await tokens(ada)).sort()).toEqual(['ada', 'iris']);
    const bea = await cast('Iris');
    expect(await tokens(ada)).toEqual(['ada']);
    // The live holder wins even if its history row were older (a guard the clock alone never needs, kept as the lookup's).
    await db.$executeRaw`UPDATE worker_names SET taken_at = taken_at - interval '1 day' WHERE worker_id = ${bea.id}`;
    expect(await tokens(ada)).toEqual(['ada']);
    await db.$executeRaw`UPDATE worker_names SET taken_at = taken_at + interval '1 day' WHERE worker_id = ${bea.id}`;
    // Bea leaves it: the name now leads to Bea, its latest holder (QAHK), not back to Ada.
    await rename(bea, 'Bea');
    expect(await tokens(ada)).toEqual(['ada']);
    expect((await tokens(bea)).sort()).toEqual(['bea', 'iris']);
  });

  it('the confusable check reads current names of live Workers only', async () => {
    const iris = await cast('Iris');
    await rename(iris, 'Ada');
    expect(await code(cast('lris'))).toBe('RESOLVED'); // the former name confuses nobody
    const vera = await cast('Vera');
    await retire(vera);
    expect(await code(cast('Vеra'))).toBe('RESOLVED'); // Cyrillic е; the retired Vera's name is free
    expect(await code(cast('Аda'))).toBe('WORKER_NAME_CONFUSABLE'); // Cyrillic А against the live Ada
  });
});

describe('#8884 every name rule stays inside one App (security F1 on #8918)', () => {
  it('a name another App\'s Worker held, holds or gave up never reaches a Worker here, nor hides one', async () => {
    const other = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } });
    await db.appAgent.create({ data: { appId: other.id, agentId: agent.id } });
    const castThere = (name: string) => M.castWorker({}, { appRef: other.id, agentRef: agent.id, name }, ctx());

    // A name only the other App ever had: no lookup, plural, or mentionsRef here finds its Worker (the h.app_id guard).
    const cleo = await castThere('Cleo');
    await rename(cleo, 'Dina');
    expect(await byName('Cleo')).toBeNull();
    expect((await resolveWorkerIdsByName(db, app.id, ['Cleo'])).get('Cleo') ?? null).toBeNull();
    expect((await resolveMentionTokens(ctx(), app.id, 'Cleo'))?.workerId ?? null).toBeNull();
    expect(await resolveWorkerIdByName(db, other.id, 'Cleo')).toBe(cleo.id);

    // Here, Iris became Ada. The other App's live Iris neither takes the name from Ada here nor hides the token
    // (the live-holder join), and its later history row there does not either (the later-holder join).
    const ada = await cast('Iris');
    await rename(ada, 'Ada');
    const irisThere = await castThere('Iris');
    expect(await byName('Iris')).toBe(ada.id);
    expect((await tokens(ada)).sort()).toEqual(['ada', 'iris']);
    await M.renameWorker({}, { workerRef: irisThere.id, name: 'Bea' }, ctx());
    expect(await byName('Iris')).toBe(ada.id);
    expect((await tokens(ada)).sort()).toEqual(['ada', 'iris']);
    expect(await resolveWorkerIdByName(db, other.id, 'Iris')).toBe(irisThere.id);
  });
});
