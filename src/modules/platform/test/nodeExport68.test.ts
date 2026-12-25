/** hadron-internal#68 (cor:dmo:010:04, cor:dmo:060:03): which outgoing edges an MD or JSON node export carries, by caller. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { requireMemoryWriteAccess } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { runAuthContext } from '../../auth/lib/auth/runPrincipal.js';
import { createDbAppWithKey } from './appWithKey.js';
import { testRunAgentId } from './runAgent.js';

const Q = resolvers.Query as any;
const TARGETS = ['liveNear', 'goneNear', 'liveFar', 'goneFar'] as const;
type Target = (typeof TARGETS)[number];
let f: Awaited<ReturnType<typeof fixture>>;

async function fixture() {
  const s = generateId().toLowerCase();
  const nearOrg = await db.organization.create({ data: { name: 'Near', urn: `near-${s}.example` } });
  const farOrg = await db.organization.create({ data: { name: 'Far', urn: `far-${s}.example` } });
  const { app, appKey } = await createDbAppWithKey(db, `export68-${s}`, nearOrg.id);
  // Both PUBLIC knowledge, so an App key and a userless run read them too.
  const memory = (name: string, organizationId: string, urn: string) =>
    db.memory.create({ data: { name, urn: `${urn}:${name}`, class: 'knowledge', visibility: 'PUBLIC', organizationId } });
  const near = await memory('near', nearOrg.id, nearOrg.urn);
  const far = await memory('far', farOrg.id, farOrg.urn);
  const node = (memoryId: string, loc: string, deleted = false) =>
    db.node.create({ data: { memoryId, loc, name: loc, content: 'body', nodeType: 'record', deletedAt: deleted ? new Date() : null } });
  const hub = await node(near.id, 'docs:hub');
  const targets: Record<Target, { id: string; loc: string }> = {
    liveNear: await node(near.id, 'docs:live-near'),
    goneNear: await node(near.id, 'docs:gone-near', true),
    liveFar: await node(far.id, 'docs:live-far'),
    goneFar: await node(far.id, 'docs:gone-far', true),
  };
  let priority = 0;
  for (const t of Object.values(targets)) {
    priority += 1;
    await db.edge.create({
      data: { id: generateId(), memoryId: near.id, sourceId: hub.id, targetId: t.id, loc: `docs:hub:link:${priority}`, name: 'link', priority },
    });
  }
  const person = async (nearRole: 'OWNER' | 'READER', farRole: 'OWNER' | 'READER') => {
    const u = await db.user.create({ data: { id: generateId(), handle: `u68-${generateId().toLowerCase()}` } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: nearOrg.id, userId: u.id, role: nearRole } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: farOrg.id, userId: u.id, role: farRole } });
    return { db, userId: u.id, roles: [] } as unknown as Context;
  };
  const writer = await person('OWNER', 'OWNER');
  const reader = await person('READER', 'READER');
  const nearWriter = await person('OWNER', 'READER');
  const farWriter = await person('READER', 'OWNER');
  const schedule = await db.agentSchedule.create({
    data: { id: generateId(), organizationId: nearOrg.id, appId: app.id, name: 'S', cron: '* * * * *', entryNodeUrn: `hrn:node:${near.urn}:docs:hub` },
  });
  const run = await db.appRun.create({
    data: { id: generateId(), organizationId: nearOrg.id, appId: app.id, agentId: await testRunAgentId(db, nearOrg.id, app.id), userId: null, triggerKind: 'SCHEDULE', triggerId: schedule.id, entryNodeUrn: schedule.entryNodeUrn },
  });
  const appKeyCaller = { db, appId: app.id, appKeyId: appKey.id, roles: [] } as unknown as Context;
  const runCaller = { db, ...runAuthContext(run) } as Context;
  const impersonated = { ...writer, impersonation: { orgId: nearOrg.id } } as Context;
  // A writer's own context carrying an App key or a run id: it may write, and still is no recovery principal.
  const writerViaKey = { ...writer, appKeyId: appKey.id } as Context;
  const writerAsRun = { ...writer, clientId: 'run:synthetic' } as Context;
  return { near, hub, targets, writer, reader, nearWriter, farWriter, appKeyCaller, runCaller, writerViaKey, writerAsRun, impersonated };
}

beforeEach(async () => { await cleanDb(db); f = await fixture(); });

const FORMS = [['MD', true], ['MD', false], ['JSON', true], ['JSON', false]] as const;

/** The targets the export names. A target counts as named if either its id or its loc appears. */
async function named(ctx: Context, format: 'MD' | 'JSON', full: boolean): Promise<Target[]> {
  const out = await Q.nodeExport({}, { ref: f.hub.id, format, full }, ctx);
  return TARGETS.filter((t) => out.data.includes(f.targets[t].id) || out.data.includes(f.targets[t].loc));
}

describe('hadron-internal#68 nodeExport edges', () => {
  it.each([
    ['writer', ['liveNear', 'goneNear', 'liveFar', 'goneFar']],
    ['reader', ['liveNear', 'liveFar']],
    ['nearWriter', ['liveNear', 'goneNear', 'liveFar']],
    ['farWriter', ['liveNear', 'liveFar', 'goneFar']],
    ['appKeyCaller', ['liveNear', 'liveFar']],
    ['runCaller', ['liveNear', 'liveFar']],
    ['writerViaKey', ['liveNear', 'liveFar']],
    ['writerAsRun', ['liveNear', 'liveFar']],
    ['impersonated', ['liveNear', 'liveFar']],
  ] as const)('%s, MD and JSON, full and not', async (who, expected) => {
    for (const [format, full] of FORMS) {
      expect(await named(f[who], format, full), `${format} full=${full}`).toEqual([...expected]);
    }
  });

  it.each(['writerViaKey', 'writerAsRun'] as const)('control: %s may write the near memory', async (who) => {
    await expect(requireMemoryWriteAccess(f[who], f.near.id)).resolves.not.toThrow();
  });
});
