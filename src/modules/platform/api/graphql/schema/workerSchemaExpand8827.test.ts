/**
 * #8827 (#6382 W1, D-2026-12-11-005): the Worker schema expand.
 *
 *   - `workers.name` may be NULL: such a row inserts, and the name record (#1077) writes nothing for it;
 *   - `Worker.displayName` is the name, or for a nameless Worker its URN; `Worker.name` answers the same until W3 makes
 *     the field nullable;
 *   - `Worker.runBy` is HOST for every Worker cast, and `workers.run_by` defaults to HOST;
 *   - a nameless Worker has no mention token;
 *   - `apps.main_agent_id` exists and is cleared when its Agent row is deleted.
 *
 * Nothing in production writes a NULL name before W3; these rows are written directly.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { mentionTokenOf } from '../../../lib/mentionToken.js';
import { workerDisplayName } from '../../../lib/workerDisplayName.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';

const M = resolvers.Mutation as any;
const W = resolvers.Worker as any;

function ctx(userId?: string): Context {
  return { workerCredential: null, db, userId, roles: ['READER'] };
}

let org: { id: string; urn: string };
let admin: { id: string };
let agent: { id: string };
let app: { id: string; urn: string };

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'w1-org', urn: `w1-org-${suffix}.com` } });
  admin = await db.user.create({
    data: { id: generateId(), githubId: 88270, githubUsername: `w1-admin-${suffix}`, roles: ['READER'] },
  });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const role = await M.createAgent({}, { orgRef: org.id, name: 'W1 Engineer', personaRole: 'w1-engineer' }, ctx(admin.id));
  agent = { id: role.id };
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'W1 App', urn: `${org.urn}:w1-team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await serveEveryAgent(db);
});

async function namelessWorker() {
  const id = generateId();
  return db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id, appId: app.id, agentId: agent.id, name: null, slug: id.toLowerCase() },
  });
}

describe('#8827 a Worker with no name', () => {
  it('inserts, and the name record writes no row for it', async () => {
    const w = await namelessWorker();
    expect(w.name).toBeNull();
    expect(await db.workerName.count({ where: { workerId: w.id } })).toBe(0);
  });

  it('naming it records the name; un-naming it keeps the record', async () => {
    const w = await namelessWorker();
    await db.worker.update({ where: { id: w.id }, data: { name: 'Iris' } });
    expect((await db.workerName.findMany({ where: { workerId: w.id } })).map((r) => r.name)).toEqual(['Iris']);
    await db.worker.update({ where: { id: w.id }, data: { name: null } });
    expect((await db.workerName.findMany({ where: { workerId: w.id } })).map((r) => r.name)).toEqual(['Iris']);
  });

  it('displayName answers its URN and name is null (#8876: nullable from W3); a named Worker answers its name', async () => {
    const nameless = await namelessWorker();
    const urn = `hrn:worker:${org.urn}:w1-team:${nameless.slug}`;
    expect(await W.displayName(nameless, {}, ctx(admin.id))).toBe(urn);
    expect(await W.name(nameless, {}, ctx(admin.id))).toBeNull(); // #8876 (W3): Worker.name is nullable; displayName shows it
    const named = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Ada', slug: 'ada' },
    });
    expect(await W.displayName(named, {}, ctx(admin.id))).toBe('Ada');
    expect(await W.name(named, {}, ctx(admin.id))).toBe('Ada');
  });

  it('has no mention token', () => {
    expect(mentionTokenOf(null)).toBeNull();
    expect(mentionTokenOf(undefined)).toBeNull();
    expect(mentionTokenOf('Iris')).toBe('iris');
  });

  it('is shown on server-rendered surfaces by its URN, then its slug, then its id', () => {
    expect(workerDisplayName({ id: 'w1', name: 'Iris', slug: 'iris' }, 'acme.example:ops')).toBe('Iris');
    expect(workerDisplayName({ id: 'w1', name: null, slug: 'quill-2' }, 'acme.example:ops')).toBe('hrn:worker:acme.example:ops:quill-2');
    expect(workerDisplayName({ id: 'w1', name: null, slug: 'quill-2' }, null)).toBe('quill-2');
    expect(workerDisplayName({ id: 'w1', name: null })).toBe('w1');
  });
});

describe('#8827 Worker.runBy', () => {
  it('defaults to HOST in the database and reads HOST for a cast Worker', async () => {
    const cast = await M.castWorker({}, { appRef: app.id, agentRef: agent.id, name: 'Bo' }, ctx(admin.id));
    const row = await db.worker.findUniqueOrThrow({ where: { id: cast.id } });
    expect(row.runBy).toBe('HOST');
    expect(row.viaImportOfAgentId).toBeNull();
    expect(W.runBy(row)).toBe('HOST');
  });
});

describe('#8827 App.mainAgentId', () => {
  it('is cleared when its Agent row is deleted', async () => {
    const other = await db.agent.create({
      data: { organizationId: org.id, name: 'W1 Main', urn: `${org.urn}:w1-main`, personaRole: 'w1-main' },
    });
    await db.app.update({ where: { id: app.id }, data: { mainAgentId: other.id } });
    await db.agent.delete({ where: { id: other.id } });
    expect((await db.app.findUniqueOrThrow({ where: { id: app.id } })).mainAgentId).toBeNull();
  });
});
