/**
 * amalit-server#3628 item 3 (Xabat's contract stamp, issue comment 8288380976), point 2: a kept register row is INERT for every attendee kind while its Agent has no
 * installation in the App. A bare Agent attendee already reads nothing (`attendeeColumns` returns null); a worker of that Agent must read nothing too: workers survive an
 * uninstall (cor:agt:020:02) but read the App's data only through an installed Agent. The red-first probe is a worker of B reading a kept row after B's installation is gone.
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
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let org: { id: string; urn: string };
let admin: { id: string };
let app: { id: string; urn: string };
let agent: { id: string; urn: string };
let worker: { id: string };
let channel: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'in', urn: `in-${t}` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 63280, githubUsername: `in-admin-${t}` } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'agent', urn: `${org.urn}:agent`, visibility: 'ORGANIZATION', personaRole: 'engineer' } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: admin.id, role: 'admin' } });
  const mem = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id } });
  worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Iris', slug: 'iris', heldByUserId: admin.id } });
  channel = (await ensureChannelWithRoot(db, { memoryId: mem.id, loc: 'chats:team', name: 'team', createdBy: admin.id, asDefaultOfAppId: app.id })).channel;
  await serveEveryAgent(db);
});

const workerRows = async () => (await resolveRegister(db, { attendee: { workerId: worker.id }, actor: ctx(admin.id) }))?.rows ?? [];

describe('#3628 item 3: the probe on main', () => {
  it('a worker of an Agent whose installation is gone reads the App\'s register rows', async () => {
    const kept = (await ensureChannelWithRoot(db, { memoryId: (await db.memory.findFirstOrThrow({ where: { appId: app.id } })).id, loc: 'chats:kept', name: 'kept', createdBy: admin.id })).channel;
    await M.createRegisterEntry({}, { input: { ownerRef: app.urn, channelRef: kept.id, attendeeRef: agent.id, role: 'BOTH' } }, ctx(admin.id));
    expect((await workerRows()).map((r: any) => `${r.entry.namedBy}:${r.channel.loc}`).sort()).toEqual(['AGENT:chats:kept', 'AGENT:chats:team']); // control: installed
    await db.appAgent.delete({ where: { appId_agentId: { appId: app.id, agentId: agent.id } } });
    const bare = await resolveRegister(db, { attendee: { agentId: agent.id, appId: app.id }, actor: ctx(admin.id) });
    expect(bare).toBeNull(); // today's behaviour for a bare Agent
    expect((await workerRows()).map((r: any) => `${r.entry.namedBy}:${r.channel.loc}`)).toEqual([]); // the worker: inert too
    expect(await collectRegisterRows(db, { workerId: worker.id })).toBeNull();
    expect((await collectWorkersRegisterRows(db, [worker.id])).get(worker.id) ?? []).toEqual([]);
    void channel; void M;
  });
});
