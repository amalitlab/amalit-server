/**
 * #6922 (hrn:node:hadronmemory.com:specs:cor:urn:010:01): each `hostWorkerView` row returns `workerUrn`, the worker's URN composed
 * from the stored slug (never the name), null when the App's URN cannot be composed, and as a plain string only.
 *
 * Red on main: the field does not exist on the row.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { parse, type FieldDefinitionNode, type ObjectTypeDefinitionNode } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { ensureAgentTeamHost, joinHostForKey } from '../../../test/agentTeamHost.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { sweepLostHosts } from '../../../lib/agentTasks/hosts.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

let org: { id: string; urn: string };
let manager: { id: string };
let outsider: { id: string };
let agent: { id: string };
let app: { id: string; urn: string };
let kit: { id: string };
let ada: { id: string };
const keys = new Map<string, { id: string }>();

async function mkKey(appId: string, label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
}
const keyCtx = (k: { id: string }, appId = app.id): Context => ({ workerCredential: null, db, appId, appKeyId: k.id, organizationId: org.id, roles: [] }) as Context;
const managerCtx = (): Context => ({ db, userId: manager.id, roles: ['READER'] }) as Context;
const outsiderCtx = (): Context => ({ db, userId: outsider.id, roles: ['READER'] }) as Context;

const mkWorker = (name: string, extra: Record<string, unknown> = {}, appId = app.id) =>
  db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId: agent.id, name, slug: `${name.toLowerCase()}-${generateId().slice(-6)}`, ...extra }, select: { id: true } });

/** A host: joined to the App, with a key holding host:operate for it. */
async function mkHost(hostId: string) {
  const k = await mkKey(app.id, hostId);
  await joinHostForKey(db, k.id, hostId);
  await M.grantAppKeyScope({}, { id: k.id, scope: 'host:operate', hostId }, managerCtx());
  keys.set(hostId, k);
  return k;
}
const host = (hostId: string) => keys.get(hostId)!;
const register = (hostId: string, workers: { id: string }[], label = `Host ${hostId}`) =>
  M.registerHost({}, { input: { appRef: app.id, label, pollIntervalSeconds: 600, workers: workers.map((w) => ({ worker: w.id, family: 'claude', worktrees: [`wt-${hostId}`] })) } }, keyCtx(host(hostId)));
const place = (hostId: string, w: { id: string }) =>
  M.assignHostWorker({}, { input: { appRef: app.id, hostId, worker: w.id, workdir: `wt-${hostId}`, family: 'claude' } }, managerCtx());
const lapse = (hostId: string) =>
  db.hostRegistration.updateMany({ where: { appId: app.id, hostId }, data: { refreshedAt: new Date(Date.now() - 3 * 86_400_000) } });
const stored = (hostId: string) => db.hostRegistration.findFirstOrThrow({ where: { appId: app.id, hostId } });
const view = (ctx: Context, a: { limit?: number | null; offset?: number | null } = {}) => Q.hostWorkerView({}, { appRef: app.id, ...a }, ctx);
const row = (page: { items: any[] }, w: { id: string }) => page.items.find((i) => i.workerId === w.id);
/** host_key_uses is append-only (a trigger refuses a delete), so each test reads the rows after its own mark. */
const marks = new Map<string, number>();
const markUses = async () => { for (const [hostId, k] of keys) marks.set(hostId, await db.hostKeyUse.count({ where: { appKeyId: k.id } })); };
const uses = async (hostId: string) =>
  (await db.hostKeyUse.findMany({ where: { appKeyId: host(hostId).id }, orderBy: [{ usedAt: 'asc' }, { id: 'asc' }] }))
    .slice(marks.get(hostId) ?? 0).map((r) => [r.action, r.count, r.refusedCode]);

beforeEach(async () => {
  await cleanDb(db);
  keys.clear();
  marks.clear();
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'View', urn: `view6922-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 69 * 1_000_000 + n, githubUsername: `v6922-mgr-${n}`, roles: ['READER'] }, select: { id: true } });
  outsider = await db.user.create({ data: { githubId: 70 * 1_000_000 + n, githubUsername: `v6922-out-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, managerCtx());
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  kit = await mkWorker('Kit');
  ada = await mkWorker('Ada');
  await mkHost('orca1');
  await mkHost('orca2');
  await markUses();
});

const slugOf = async (w: { id: string }) => (await db.worker.findUniqueOrThrow({ where: { id: w.id }, select: { slug: true } })).slug;

describe('#6922: workerUrn on each row', () => {
  it('is hrn:worker:<root>:<app-slug>:<worker slug>, from the stored slug and never the name', async () => {
    const slug = await slugOf(kit);
    expect(slug).not.toBe('Kit');
    await place('orca1', kit);
    const r = row(await view(managerCtx()), kit);
    expect(r.workerName).toBe('Kit');
    expect(r.workerUrn).toBe(`hrn:worker:${org.urn}:team:${slug}`);
  });

  it('is null for every row when the App URN cannot be composed, and the page and the other fields stay intact', async () => {
    await place('orca1', kit);
    await place('orca2', ada);
    await db.app.update({ where: { id: app.id }, data: { urn: 'nocolon' } });
    const page = await view(managerCtx());
    expect(page.total).toBe(2);
    expect(page.items).toHaveLength(2);
    for (const w of [kit, ada]) expect(row(page, w)).toMatchObject({ workerUrn: null, placedHostsTotal: 1 });
    expect(row(page, kit).workerName).toBe('Kit');
  });

  it('is a plain string: the field is a nullable String in the SDL, not an object', () => {
    const doc = parse(typeDefs as unknown as string);
    const t = doc.definitions.find((d): d is ObjectTypeDefinitionNode => d.kind === 'ObjectTypeDefinition' && d.name.value === 'HostWorkerViewRow')!;
    const f = t.fields!.find((x: FieldDefinitionNode) => x.name.value === 'workerUrn')!;
    expect(f).toBeDefined();
    expect(f.type).toMatchObject({ kind: 'NamedType', name: { value: 'String' } });
  });

  it('a host key still sees only its own rows, each with its workerUrn', async () => {
    await register('orca1', [kit]);
    await place('orca1', kit);
    await register('orca2', [ada]);
    await place('orca2', ada);
    const page = await view(keyCtx(host('orca1')));
    expect(page.items.map((i: any) => i.workerId)).toEqual([kit.id]);
    expect(page.total).toBe(1);
    expect(page.items[0].workerUrn).toBe(`hrn:worker:${org.urn}:team:${await slugOf(kit)}`);
  });
});
