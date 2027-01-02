/**
 * amalit-server#3628 item 3 (Xabat's contract stamp, issue comment 8288380976; the ruling on the finding; QAUO answered B by Holger, comment 8291194048: point 1 is void, every door
 * still deletes a dependent Agent's rows when its installation goes): a register row is INERT for every attendee kind while its Agent has no installation in the App.
 *   - a bare Agent attendee reads nothing (as before); a worker attendee reads, and is woken by, nothing either (main answered the row: the red probe in the first commit);
 *   - the Agent judged is the one whose columns are taken: the one the worker's open session was placed under, else `worker.agentId` (both pinned); the wake read takes no session, so it judges `worker.agentId`;
 *   - one place judges it (`attendeeColumns`), so each reader inherits it: resolveRegister, collectRegisterRows, the wake read (collectWorkersRegisterRows), attendeeRegister, Worker.prompt (each with an installed control);
 *   - ROW and DERIVED installations both; a change to an inert row is refused AGENT_NOT_INSTALLED, a delete is not;
 *   - another App's or another Agent's worker is untouched.
 * The uninstall here is a direct delete of the `app_agents` row: the real doors delete the Agent's App-owned rows too, so an inert row with a live Agent is a state the tests make.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from './workerSignature.js';
import { ensureChannelWithRoot } from './channels.js';
import { collectRegisterRows, collectWorkersRegisterRows, resolveRegister } from './resolveRegister.js';
import { serveEveryAgent } from '../test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const W = (resolvers as any).Worker;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let org: { id: string; urn: string };
let admin: { id: string };
let app: { id: string; urn: string };
let other: { id: string; urn: string };
let a: { id: string; urn: string }; // the Agent installed for real
let b: { id: string; urn: string }; // the Agent under test
let c: { id: string; urn: string }; // another Agent, installed throughout
let worker: { id: string };
let cWorker: { id: string };
let memId: string;
let kept: { id: string };
let keptEntryId: string;

async function agent(name: string) {
  return db.agent.create({ data: { id: generateId(), organizationId: org.id, name, urn: `${org.urn}:${name}`, visibility: 'ORGANIZATION', personaRole: 'engineer' } });
}
const install = (appId: string, agentId: string) => db.appAgent.create({ data: { appId, agentId } });
const uninstall = (appId: string, agentId: string) => db.appAgent.delete({ where: { appId_agentId: { appId, agentId } } });
async function derive(parent: string, child: string) {
  await db.agentOrgGrant.upsert({
    where: { orgId_agentId: { orgId: org.id, agentId: child } },
    create: { orgId: org.id, agentId: child, activatedAt: new Date(), revokedAt: null },
    update: { activatedAt: new Date(), revokedAt: null },
  });
  await db.agentImport.create({ data: { parentAgentId: parent, importedAgentId: child, position: 100, required: true, agentOrgGrantOrgId: org.id, agentOrgGrantAgentId: child } });
}
const rowsOf = async (workerId: string) => ((await resolveRegister(db, { attendee: { workerId }, actor: ctx(admin.id) }))?.rows ?? []).map((r: any) => `${r.entry.namedBy}:${r.channel.loc}`).sort();
const BOTH = ['AGENT:chats:kept', 'AGENT:chats:team'];

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'in', urn: `in-${t}` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 63280, githubUsername: `in-admin-${t}` } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } });
  await db.appMember.create({ data: { appId: app.id, userId: admin.id, role: 'admin' } });
  await db.appMember.create({ data: { appId: other.id, userId: admin.id, role: 'admin' } });
  a = await agent('a'); b = await agent('b'); c = await agent('c');
  await install(app.id, a.id); await install(app.id, b.id); await install(app.id, c.id); await install(other.id, b.id);
  memId = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: a.id } })).id;
  const otherMem = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:other-shared`, name: 'shared', class: 'app', appId: other.id, sharedMemoryOfAgentId: b.id } });
  const mk = (appId: string, agentId: string, name: string) => db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId, name, slug: name.toLowerCase(), heldByUserId: admin.id } });
  worker = await mk(app.id, b.id, 'Iris'); cWorker = await mk(app.id, c.id, 'Cleo');
  await ensureChannelWithRoot(db, { memoryId: memId, loc: 'chats:team', name: 'team', createdBy: admin.id, asDefaultOfAppId: app.id });
  await ensureChannelWithRoot(db, { memoryId: otherMem.id, loc: 'chats:team', name: 'team', createdBy: admin.id, asDefaultOfAppId: other.id });
  kept = (await ensureChannelWithRoot(db, { memoryId: memId, loc: 'chats:kept', name: 'kept', createdBy: admin.id })).channel;
  keptEntryId = (await M.createRegisterEntry({}, { input: { ownerRef: app.urn, channelRef: kept.id, attendeeRef: b.id, role: 'BOTH', description: 'kept row' } }, ctx(admin.id))).id;
  await serveEveryAgent(db);
});

describe('#3628 item 3: point 2, a worker of an uninstalled Agent reads and is woken by nothing', () => {
  it('controls: installed, the worker reads the install default and the App-owned row; the bare Agent reads them too', async () => {
    expect(await rowsOf(worker.id)).toEqual(BOTH);
    expect((await resolveRegister(db, { attendee: { agentId: b.id, appId: app.id }, actor: ctx(admin.id) }))?.rows).toHaveLength(2);
  });

  it('ROW: each reader answers rows while installed and nothing after the installation is gone (and the bare Agent does, as before)', async () => {
    const w = () => db.worker.findUniqueOrThrow({ where: { id: worker.id } });
    const prompt = async () => String(await W.prompt(await w(), {}, ctx(admin.id)));
    expect((await collectRegisterRows(db, { workerId: worker.id }))?.rows).toHaveLength(2); // controls: installed
    expect((await collectWorkersRegisterRows(db, [worker.id])).get(worker.id)).toHaveLength(2);
    expect(await Q.attendeeRegister({}, { workerRef: worker.id }, ctx(admin.id))).toHaveLength(2);
    expect(await prompt()).toContain('## Channels (register)');
    await uninstall(app.id, b.id);
    expect(await resolveRegister(db, { attendee: { agentId: b.id, appId: app.id }, actor: ctx(admin.id) })).toBeNull();
    expect(await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) })).toBeNull();
    expect(await collectRegisterRows(db, { workerId: worker.id })).toBeNull();
    expect((await collectWorkersRegisterRows(db, [worker.id])).get(worker.id)).toEqual([]); // the wake read
    expect(await Q.attendeeRegister({}, { workerRef: worker.id }, ctx(admin.id))).toEqual([]);
    expect(await prompt()).not.toContain('## Channels (register)'); // resolves, with no register block
  });

  it('DERIVED: B derived from A reads while A is installed; A uninstalled leaves B with nothing; B physically installed again reads', async () => {
    await uninstall(app.id, b.id);
    await derive(a.id, b.id);
    expect(await rowsOf(worker.id)).toEqual(BOTH); // control: B is a derived installation
    expect((await collectWorkersRegisterRows(db, [worker.id])).get(worker.id)).toHaveLength(2);
    await uninstall(app.id, a.id);
    expect(await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) })).toBeNull();
    expect((await collectWorkersRegisterRows(db, [worker.id])).get(worker.id)).toEqual([]);
    await install(app.id, b.id); // B installed directly
    expect(await rowsOf(worker.id)).toEqual(BOTH);
  });

  const placedSession = async (agentId: string) => {
    const id = generateId();
    await db.session.create({ data: { id, appId: app.id, userId: admin.id, workerId: worker.id, agentId, role: 'engineer', type: 'DEVELOPER', startedAt: new Date() } });
    return { id, actor: { ...ctx(admin.id), sessionId: id } as Context };
  };

  it('a soft-deleted Agent with an installation row is not installed: the wake read and the single read agree', async () => {
    await db.agent.update({ where: { id: b.id }, data: { deletedAt: new Date() } });
    expect(await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) })).toBeNull();
    expect((await collectWorkersRegisterRows(db, [worker.id])).get(worker.id)).toEqual([]);
  });

  it('the placed Agent is the one judged: placed Agent uninstalled gives nothing, even with worker.agentId installed', async () => {
    const s = await placedSession(a.id);
    await uninstall(app.id, a.id);
    expect(await resolveRegister(db, { attendee: { workerId: worker.id }, actor: s.actor })).toBeNull(); // worker.agentId (B) is installed, the placed Agent (A) is not
    expect(await collectRegisterRows(db, { workerId: worker.id }, s.id)).toBeNull();
    expect(await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) })).not.toBeNull(); // any other reader sees the live row: B, installed
  });

  it('the placed Agent is the one judged: placed Agent installed and worker.agentId not gives the placed Agent\'s rows, as today; another reader gets nothing', async () => {
    const s = await placedSession(a.id);
    await uninstall(app.id, b.id);
    const view = await resolveRegister(db, { attendee: { workerId: worker.id }, actor: s.actor });
    expect(view).not.toBeNull();
    expect(view?.rows.map((r: any) => r.channel.loc)).toContain('chats:team');
    expect(await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) })).toBeNull(); // worker.agentId (B) is not installed
  });

  it('no cross-tenant effect: another Agent\'s worker, and the same Agent\'s worker in another App, read as before', async () => {
    const otherWorker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: other.id, agentId: b.id, name: 'Otis', slug: 'otis', heldByUserId: admin.id } });
    const cCh = (await ensureChannelWithRoot(db, { memoryId: memId, loc: 'chats:cleo', name: 'cleo', createdBy: admin.id })).channel;
    await M.createRegisterEntry({}, { input: { ownerRef: app.urn, channelRef: cCh.id, attendeeRef: c.id } }, ctx(admin.id));
    const oCh = (await ensureChannelWithRoot(db, { memoryId: (await db.memory.findFirstOrThrow({ where: { appId: other.id } })).id, loc: 'chats:otis', name: 'otis', createdBy: admin.id })).channel;
    await M.createRegisterEntry({}, { input: { ownerRef: other.urn, channelRef: oCh.id, attendeeRef: b.id } }, ctx(admin.id));
    const before = { c: await rowsOf(cWorker.id), o: await rowsOf(otherWorker.id) };
    await uninstall(app.id, b.id);
    expect(await rowsOf(cWorker.id)).toEqual(before.c);
    expect(await rowsOf(otherWorker.id)).toEqual(before.o);
    expect(before.c.length).toBeGreaterThan(0);
    expect(before.o.length).toBeGreaterThan(0);
    const wake = await collectWorkersRegisterRows(db, [worker.id, cWorker.id, otherWorker.id]);
    expect(wake.get(worker.id)).toEqual([]);
    expect(wake.get(cWorker.id)!.length).toBe(before.c.length);
    expect(wake.get(otherWorker.id)!.length).toBe(before.o.length);
  });
});

describe('#3628 item 3: point 3 and 5, a change to an inert row is refused, a delete is not', () => {
  const snapshot = async () => db.registerEntry.findMany({ where: { appId: app.id }, orderBy: { id: 'asc' } });

  it('a change to an inert row is refused AGENT_NOT_INSTALLED and writes nothing', async () => {
    await uninstall(app.id, b.id);
    const before = await snapshot();
    await expect(M.updateRegisterEntry({}, { ref: keptEntryId, input: { description: 'changed', role: 'WATCH' } }, ctx(admin.id))).rejects.toMatchObject({ extensions: { code: 'AGENT_NOT_INSTALLED' } });
    expect(await snapshot()).toEqual(before);
  });

  it('a change to a live row still works (control), and a worker-attendee row of an uninstalled Agent is refused the same way', async () => {
    await M.updateRegisterEntry({}, { ref: keptEntryId, input: { description: 'changed' } }, ctx(admin.id));
    expect((await db.registerEntry.findUniqueOrThrow({ where: { id: keptEntryId } })).description).toBe('changed');
    const wRow = await M.createRegisterEntry({}, { input: { ownerRef: app.urn, channelRef: kept.id, attendeeRef: worker.id, role: 'POST' } }, ctx(admin.id));
    await uninstall(app.id, b.id);
    await expect(M.updateRegisterEntry({}, { ref: wRow.id, input: { role: 'BOTH' } }, ctx(admin.id))).rejects.toMatchObject({ extensions: { code: 'AGENT_NOT_INSTALLED' } });
  });

  it('point 5: the existing delete door still removes an inert row (no new door)', async () => {
    await uninstall(app.id, b.id);
    expect(await M.deleteRegisterEntry({}, { ref: keptEntryId }, ctx(admin.id))).toBe(true);
    expect((await db.registerEntry.findUniqueOrThrow({ where: { id: keptEntryId } })).deletedAt).not.toBeNull();
  });
});
