/**
 * #9059 (server slice of amalit-cli#4565; cor:agt:070:01): `registerHost`'s answer says, for each ACCEPTED worker, the
 * ref the host listed it by (`HostRegistrationWorker.ref`), exactly as the host wrote it: an id, a URN or a name. A
 * later read of a registration has `ref: null`, as `refusedWorkers` is empty there (#4222). The field holds only text
 * the host itself sent, for Workers it was accepted for.
 *
 * Red on main: `ref` is not on the type, so each case that selects or reads it fails.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError, parse, type FieldDefinitionNode, type ObjectTypeDefinitionNode } from 'graphql';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { composeWorkerUrn } from '../../../../../shared/lib/entityRef/workerUrn.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { ensureAgentTeamHost, joinHostForKey } from '../../../test/agentTeamHost.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

let org: { id: string; urn: string };
let manager: { id: string };
let agent: { id: string };
let app: { id: string; urn: string };
let otherApp: { id: string; urn: string };
let kit: { id: string; slug: string };
let ada: { id: string; slug: string };
let zed: { id: string; slug: string };
let hostKey: { id: string };

async function mkKey(appId: string, label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
}
const keyCtx = (k: { id: string }, appId = app.id): Context => ({ workerCredential: null, db, appId, appKeyId: k.id, organizationId: org.id, roles: [] }) as Context;
const managerCtx = (): Context => ({ db, userId: manager.id, roles: ['READER'] }) as Context;

const mkWorker = (name: string, appId = app.id, agentId = agent.id) =>
  db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId, name, slug: `${name.toLowerCase()}-${generateId().slice(-6)}` },
    select: { id: true, slug: true },
  });
const urnOf = (w: { slug: string }) => composeWorkerUrn(app.urn, w.slug);

const entry = (ref: string, family = 'claude') => ({ worker: ref, family, worktrees: ['wt'] });
const register = (workers: unknown[]) =>
  M.registerHost({}, { input: { appRef: app.id, label: 'Orca', pollIntervalSeconds: 600, workers } }, keyCtx(hostKey));
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    return (e as GraphQLError).extensions?.code;
  }
  return undefined;
};
/** The registered answer rows as [workerId, ref], in workerId order. */
const pairs = (answer: { workers: any[] }) => answer.workers.map((w) => [w.workerId, w.ref]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Ref', urn: `ref9059-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 90 * 1_000_000 + n, githubUsername: `r9059-mgr-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, managerCtx());
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  otherApp = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true, urn: true } });
  kit = await mkWorker('Kit');
  ada = await mkWorker('Ada');
  zed = await mkWorker('Zed');
  hostKey = await mkKey(app.id, 'orca1');
  await joinHostForKey(db, hostKey.id, 'orca1');
  await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'host:operate', hostId: 'orca1' }, managerCtx());
  await ensureAgentTeamHost(db, app.id, 'orca1');
});

describe('#9059: the answer says the ref the host sent, as written', () => {
  it('a Worker listed by id, by URN and by name each answers with that ref (three registrations)', async () => {
    expect(pairs(await register([entry(kit.id)]))).toEqual([[kit.id, kit.id]]);
    expect(pairs(await register([entry(urnOf(ada))]))).toEqual([[ada.id, urnOf(ada)]]);
    expect(pairs(await register([entry('Zed')]))).toEqual([[zed.id, 'Zed']]);
  });

  it('a registration of three Workers by three different refs answers each with its own', async () => {
    const a = await register([entry(kit.id), entry(urnOf(ada)), entry('Zed')]);
    expect(pairs(a)).toEqual([[kit.id, kit.id], [ada.id, urnOf(ada)], [zed.id, 'Zed']].sort((x, y) => String(x[0]).localeCompare(String(y[0]))));
  });

  it('a ref that holds an OLD name the server still resolves answers as that Worker\'s ref', async () => {
    await M.renameWorker({}, { workerRef: ada.id, name: 'Adele' }, managerCtx());
    const a = await register([entry('Ada')]);
    expect(pairs(a)).toEqual([[ada.id, 'Ada']]);
  });

  it('a later registration replaces the refs: a worker dropped from the list has none', async () => {
    await register([entry('Kit'), entry('Ada')]);
    const a = await register([entry(urnOf(ada))]);
    expect(pairs(a)).toEqual([[ada.id, urnOf(ada)]]);
    expect(await db.hostRegistrationWorker.count({ where: { workerId: kit.id } })).toBe(0);
  });

  it('the ref keeps the host\'s own spelling: a lower-case name is answered lower-case', async () => {
    const a = await register([entry('kit')]);
    expect(pairs(a)).toEqual([[kit.id, 'kit']]);
  });
});

describe('#9059: a Worker listed twice is still refused', () => {
  it('two refs for one Worker (id and name) refuse with BAD_HOST_REGISTRATION', async () => {
    expect(await code(register([entry(kit.id), entry('Kit')]))).toBe('BAD_HOST_REGISTRATION');
  });
  it('a name and a URN for one Worker refuse too', async () => {
    expect(await code(register([entry('Kit'), entry(urnOf(kit))]))).toBe('BAD_HOST_REGISTRATION');
  });
  it('the same ref twice refuses too, and nothing is stored', async () => {
    expect(await code(register([entry('Kit'), entry('Kit')]))).toBe('BAD_HOST_REGISTRATION');
    expect(await db.hostRegistrationWorker.count({ where: { workerId: kit.id } })).toBe(0);
  });
});

describe('#9059: only accepted Workers carry a ref; nothing new for a refused one', () => {
  /** Under a server-held setup (#4222) a ref that is not assigned to this host is refused per row, by its ref, with one code. */
  const serverHeld = async () => {
    await M.setHostSetupSource({}, { appRef: app.id, source: 'SERVER' }, managerCtx());
    await M.assignHostWorker({}, { input: { appRef: app.id, hostId: 'orca1', worker: 'Kit', workdir: 'wt', family: 'claude' } }, managerCtx());
  };

  it('a Worker the host was not assigned is refused by its ref and has no ref in workers', async () => {
    await serverHeld();
    const a = await register([entry('Kit'), entry('Ada')]);
    expect(pairs(a)).toEqual([[kit.id, 'Kit']]);
    expect(a.refusedWorkers).toEqual([{ worker: 'Ada', code: 'HOST_WORKER_NOT_ASSIGNED' }]);
  });

  it('a Worker assigned to this host but not listed in this call is not in the answer: the stored list is this call\'s accepted list only', async () => {
    await serverHeld();
    await M.assignHostWorker({}, { input: { appRef: app.id, hostId: 'orca1', worker: 'Ada', workdir: 'wt', family: 'claude' } }, managerCtx());
    const a = await register([entry('Kit')]);
    expect(pairs(a)).toEqual([[kit.id, 'Kit']]);
    expect(a.refusedWorkers).toEqual([]);
    expect(await db.hostRegistrationWorker.count({ where: { workerId: ada.id } })).toBe(0);
  });

  it('under a server-held setup a Worker listed twice is still refused, and nothing is stored', async () => {
    await serverHeld();
    expect(await code(register([entry('Kit'), entry(kit.id)]))).toBe('BAD_HOST_REGISTRATION');
    expect(await db.hostRegistrationWorker.count({ where: { workerId: kit.id } })).toBe(0);
  });

  it('a Worker of another App, a retired one and a name that is nothing are refused by their refs and never appear in workers', async () => {
    await serverHeld();
    const foreign = await mkWorker('Foreign', otherApp.id);
    await db.worker.update({ where: { id: zed.id }, data: { retiredAt: new Date() } });
    const a = await register([entry('Kit'), entry(foreign.id), entry(zed.id), entry('Nobody')]);
    expect(pairs(a)).toEqual([[kit.id, 'Kit']]);
    expect(a.refusedWorkers.map((r: any) => [r.worker, r.code]).sort()).toEqual(
      [[foreign.id, 'HOST_WORKER_NOT_ASSIGNED'], ['Nobody', 'HOST_WORKER_NOT_ASSIGNED'], [zed.id, 'HOST_WORKER_NOT_ASSIGNED']].sort());
    expect(a.workers.map((w: any) => w.workerId)).not.toContain(foreign.id);
  });

  it('under a host-held setup, a Worker of another App refuses the registration, and nothing of it is stored', async () => {
    const foreign = await mkWorker('Foreign', otherApp.id);
    expect(await code(register([entry('Kit'), entry(foreign.id)]))).toBe('BAD_HOST_REGISTRATION');
    expect(await db.hostRegistrationWorker.count({ where: { workerId: { in: [kit.id, foreign.id] } } })).toBe(0);
  });
});

describe('#9059: a read has no sent ref', () => {
  it('hostRegistrations, and the page of it, give ref: null for every Worker', async () => {
    await register([entry('Kit'), entry(urnOf(ada))]);
    const list = await Q.hostRegistrations({}, { appRef: app.id }, managerCtx());
    expect(list).toHaveLength(1);
    expect(list[0].workers.map((w: any) => w.ref)).toEqual([null, null]);
    const page = await Q.hostRegistrationsPage({}, { appRef: app.id }, managerCtx());
    expect(page.items[0].workers.map((w: any) => w.ref)).toEqual([null, null]);
  });
});

describe('#9059: the contract', () => {
  it('HostRegistrationWorker has one nullable String field ref, and the type holds no list of refs', () => {
    const doc = parse(typeDefs as unknown as string);
    const t = doc.definitions.find((d) => d.kind === 'ObjectTypeDefinition' && d.name.value === 'HostRegistrationWorker') as ObjectTypeDefinitionNode;
    const f = (t.fields ?? []).find((x: FieldDefinitionNode) => x.name.value === 'ref');
    expect(f).toBeDefined();
    expect(f!.type.kind).toBe('NamedType');
    expect((f!.type as any).name.value).toBe('String');
    expect((t.fields ?? []).map((x) => x.name.value)).not.toContain('refs');
  });
});
