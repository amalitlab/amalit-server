/**
 * hadron-internal#267: triggers (Schedule, Webhook, web-fetch poll) a Memory transfer left on the SOURCE Organization, from
 * before amalit-server#8725 made the transfer count a trigger stored under the legacy `urn:` scheme. (a) finds them,
 * read-only, matching the entry node's Memory through `entryNodeId` (the URN only where there is no id); (b) switches
 * each off, records what a re-attach needs, tells the source Organization's owners, and is idempotent; a re-attach puts
 * the prior state back.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import {
  detachLeftBehindTriggers,
  listLeftBehindTriggers,
  reattachDetachedTriggers,
  type DetachNotice,
} from './transferredTriggers.js';
import { tellOwnersByEmail } from './detachNotice.js';
import { runDetachCli } from './detachCli.js';

const SRC = 'trg-src';
const DEST = 'trg-dest';
const LOC = 'flows:daily';
const LEGACY_ENTRY = `urn:node:${SRC}:specs:${LOC}`; // what a pre-#8725 trigger stored: the legacy scheme, the OLD address

let admin: { id: string };
let ownerA: { id: string };
let ownerB: { id: string };
let ownerDest: { id: string };
let src: { id: string };
let dest: { id: string };
let foreign: { id: string };
let memory: { id: string };
let otherMemory: { id: string }; // the source's, never transferred
let nodeId: string; // in `memory`
let otherNodeId: string; // in `otherMemory`
let appSrc: { id: string };
let appDest: { id: string };
let appForeign: { id: string };
let agent: { id: string };

const ctx = (): Context => ({ workerCredential: null, db, userId: admin.id, roles: ['READER'] });
const transfer = (orgRef: string, memoryRef = memory.id) => resolvers.Mutation.transferMemoryOwnership(
  null, { memoryRef, orgRef, targetClass: 'knowledge', dryRun: false } as never, ctx());

type Who = { orgId?: string; appId?: string; entryNodeId?: string | null; enabled?: boolean; deleted?: boolean };
const addSchedule = (entryNodeUrn: string, o: Who = {}) => db.agentSchedule.create({ data: {
  id: generateId(), organizationId: o.orgId ?? src.id, appId: o.appId ?? appSrc.id, name: `s-${generateId().slice(0, 6)}`,
  cron: '0 * * * *', nextRunAt: new Date('2026-12-30T00:00:00Z'), entryNodeUrn, entryNodeId: o.entryNodeId ?? null, enabled: o.enabled ?? true,
  ...(o.deleted ? { deletedAt: new Date() } : {}) } });
const addWebhook = (entryNodeUrn: string, o: Who = {}) => db.agentWebhook.create({ data: {
  id: generateId(), secret: generateId(), organizationId: o.orgId ?? src.id, appId: o.appId ?? appSrc.id, name: `w-${generateId().slice(0, 6)}`,
  entryNodeUrn, entryNodeId: o.entryNodeId ?? null, enabled: o.enabled ?? true, ...(o.deleted ? { deletedAt: new Date() } : {}) } });
const addPoll = async (entryNodeUrn: string, o: Who & { cancelled?: boolean } = {}) => {
  const run = await db.appRun.create({ data: {
    id: generateId(), organizationId: o.orgId ?? src.id, appId: o.appId ?? appSrc.id, agentId: agent.id, triggerKind: 'MANUAL',
    entryNodeUrn: 'unrelated:x:start', status: 'COMPLETED' } as never });
  return db.webFetchPollBinding.create({ data: {
    jobId: generateId(), sourceRunId: run.id, organizationId: o.orgId ?? src.id, appId: o.appId ?? appSrc.id, entryNodeUrn,
    url: 'https://example.test/watch', ...(o.cancelled ? { cancelledAt: new Date() } : {}) } });
};

/** Every row of the three trigger tables, as JSON, for before/after comparison. */
async function triggerRows() {
  return JSON.parse(JSON.stringify({
    schedules: await db.agentSchedule.findMany({ orderBy: { id: 'asc' } }),
    webhooks: await db.agentWebhook.findMany({ orderBy: { id: 'asc' } }),
    polls: await db.webFetchPollBinding.findMany({ orderBy: { jobId: 'asc' } }),
  }));
}

/** The seeded set: four triggers of the source left behind, one matched by id AND by URN, and the controls that are not. */
async function seed() {
  const byId = await addSchedule(LEGACY_ENTRY.replace(LOC, 'flows:renamed'), { entryNodeId: nodeId }); // the entry was renamed: the id still finds it
  const byUrn = await addSchedule(LEGACY_ENTRY); // no entry id (a row never launched since the stamp): the URN finds it
  const both = await addSchedule(`ama:node:${SRC}:specs:${LOC}`, { entryNodeId: nodeId }); // id and URN agree: ONE row
  const hook = await addWebhook(LEGACY_ENTRY, { entryNodeId: nodeId });
  const poll = await addPoll(LEGACY_ENTRY);
  const disabled = await addSchedule(LEGACY_ENTRY, { enabled: false });
  const controls = {
    foreign: await addSchedule(LEGACY_ENTRY, { orgId: foreign.id, appId: appForeign.id }), // another tenant's reference
    newOwner: await addSchedule(`ama:node:${DEST}:specs:${LOC}`, { orgId: dest.id, appId: appDest.id, entryNodeId: nodeId }),
    deleted: await addSchedule(LEGACY_ENTRY, { deleted: true }),
    cancelledPoll: await addPoll(LEGACY_ENTRY, { cancelled: true }),
    untransferred: await addSchedule(`urn:node:${SRC}:other:${LOC}`, { entryNodeId: otherNodeId }),
    elsewhere: await addSchedule(LEGACY_ENTRY.replace('specs', 'other')), // the source's, another memory, by URN
    idElsewhere: await addSchedule(LEGACY_ENTRY, { entryNodeId: otherNodeId }), // URN says `memory`, the id says another: the id decides
  };
  return { byId, byUrn, both, hook, poll, disabled, controls };
}

beforeEach(async () => {
  await cleanDb(db);
  admin = await db.user.create({ data: { id: generateId(), githubId: 920_001, githubUsername: 'trg-admin', handle: 'trg-admin', roles: ['READER'] } });
  ownerA = await db.user.create({ data: { id: generateId(), githubId: 920_002, githubUsername: 'trg-owner-a', handle: 'trg-owner-a', email: 'owner-a@example.test', roles: ['READER'] } });
  ownerB = await db.user.create({ data: { id: generateId(), githubId: 920_003, githubUsername: 'trg-owner-b', handle: 'trg-owner-b', email: 'owner-b@example.test', roles: ['READER'] } });
  ownerDest = await db.user.create({ data: { id: generateId(), githubId: 920_004, githubUsername: 'trg-owner-d', handle: 'trg-owner-d', email: 'owner-d@example.test', roles: ['READER'] } });
  const gone = await db.user.create({ data: { id: generateId(), githubId: 920_005, githubUsername: 'trg-gone', handle: 'trg-gone', roles: ['READER'] } });
  src = await db.organization.create({ data: { id: generateId(), name: 'Trigger Source', urn: SRC } });
  dest = await db.organization.create({ data: { id: generateId(), name: 'Trigger Dest', urn: DEST } });
  foreign = await db.organization.create({ data: { id: generateId(), name: 'Trigger Foreign', urn: 'trg-foreign' } });
  for (const [org, user, role] of [
    [src, admin, 'ADMIN'], [dest, admin, 'ADMIN'], [src, ownerA, 'OWNER'], [src, ownerB, 'OWNER'], [dest, ownerDest, 'OWNER'],
  ] as const) await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: user.id, role } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: src.id, userId: gone.id, role: 'OWNER', deletedAt: new Date() } });
  memory = await db.memory.create({ data: { id: generateId(), organizationId: src.id, urn: `${SRC}:specs`, name: 'Specs', class: 'knowledge', visibility: 'ORGANIZATION' } });
  otherMemory = await db.memory.create({ data: { id: generateId(), organizationId: src.id, urn: `${SRC}:other`, name: 'Other', class: 'knowledge', visibility: 'ORGANIZATION' } });
  nodeId = (await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: LOC, name: 'daily', nodeType: 'record' } })).id;
  otherNodeId = (await db.node.create({ data: { id: generateId(), memoryId: otherMemory.id, loc: LOC, name: 'daily', nodeType: 'record' } })).id;
  appSrc = await db.app.create({ data: { id: generateId(), organizationId: src.id, urn: `${SRC}:tool`, name: 'Tool' } });
  appDest = await db.app.create({ data: { id: generateId(), organizationId: dest.id, urn: `${DEST}:tool`, name: 'Dest Tool' } });
  appForeign = await db.app.create({ data: { id: generateId(), organizationId: foreign.id, urn: 'trg-foreign:tool', name: 'Foreign Tool' } });
  const sysMem = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'sys', urn: 'trg-sys:m', organizationId: src.id } });
  agent = await db.agent.create({ data: { id: generateId(), name: 'ag', urn: 'trg-ag:agent', organizationId: src.id, systemMemoryId: sysMem.id } });
  // The transfer is the real one, made BEFORE any trigger exists (so it is not refused): the state the fix now prevents is then created.
  expect((await transfer(dest.id)).applied).toBe(true);
});

describe('(a) the triggers left on the source organization', () => {
  it('lists each live trigger of the former owner whose entry node is in the transferred memory, once, with its kind, id, org, memory and transfer time', async () => {
    const s = await seed();
    const rows = await listLeftBehindTriggers(db);
    const key = (r: { kind: string; id: string }) => `${r.kind}:${r.id}`;
    expect(rows.map(key).sort()).toEqual([
      `schedule:${s.byId.id}`, `schedule:${s.byUrn.id}`, `schedule:${s.both.id}`, `webhook:${s.hook.id}`, `poll:${s.poll.jobId}`, `schedule:${s.disabled.id}`,
    ].sort());
    const log = await db.memoryLogEntry.findFirstOrThrow({ where: { memoryId: memory.id, message: { startsWith: 'Memory transferred from ' } } });
    const by = new Map(rows.map((r) => [key(r), r]));
    expect(by.get(`schedule:${s.byId.id}`)).toMatchObject({
      kind: 'schedule', organizationId: src.id, appId: appSrc.id, memoryId: memory.id, matchedBy: 'entryNodeId', enabled: true, detached: false,
      entryNodeUrn: s.byId.entryNodeUrn, transferredAt: log.createdAt,
    });
    expect(by.get(`schedule:${s.byUrn.id}`)).toMatchObject({ matchedBy: 'urn', memoryId: memory.id });
    expect(by.get(`schedule:${s.both.id}`)).toMatchObject({ matchedBy: 'entryNodeId' });
    expect(by.get(`webhook:${s.hook.id}`)).toMatchObject({ kind: 'webhook', matchedBy: 'entryNodeId' });
    expect(by.get(`poll:${s.poll.jobId}`)).toMatchObject({ kind: 'poll', matchedBy: 'urn', organizationId: src.id, enabled: null });
    expect(by.get(`schedule:${s.disabled.id}`)).toMatchObject({ enabled: false }); // a disabled live trigger can be switched on again
  });

  it('does not list another tenant\'s trigger, the new owner\'s, a deleted or cancelled one, one on an untransferred memory, or one whose id names another memory', async () => {
    const s = await seed();
    const listed = new Set((await listLeftBehindTriggers(db)).map((r) => r.id));
    for (const [name, row] of Object.entries(s.controls)) {
      expect(listed.has('jobId' in row ? row.jobId : row.id), name).toBe(false);
    }
  });

  it('lists nothing before any trigger is left, and nothing once the memory is back with the organization', async () => {
    expect(await listLeftBehindTriggers(db)).toEqual([]);
    await seed();
    expect((await listLeftBehindTriggers(db)).length).toBeGreaterThan(0);
    // the new owner holds no trigger on it (a Webhook of its own would refuse the way back), so the transfer back applies
    await db.agentSchedule.deleteMany({ where: { organizationId: dest.id } });
    expect((await transfer(src.id)).applied).toBe(true);
    expect(await listLeftBehindTriggers(db)).toEqual([]);
  });

  it('an address the Memory used to have, held by another live Memory now: the holder wins only where it has a live node at that loc (as the node resolver decides)', async () => {
    await seed();
    const holder = await db.memory.create({ data: { id: generateId(), organizationId: src.id, urn: `${SRC}:specs`, name: 'New specs', class: 'knowledge', visibility: 'ORGANIZATION' } });
    const mine = await addSchedule(LEGACY_ENTRY); // by URN only
    const listed = async () => new Set((await listLeftBehindTriggers(db)).map((r) => r.id)).has(mine.id);
    expect(await listed()).toBe(true); // the holder has no node at the loc: the address still reaches the transferred Memory through its alias
    const node = await db.node.create({ data: { id: generateId(), memoryId: holder.id, loc: LOC, name: 'new daily', nodeType: 'record' } });
    expect(await listed()).toBe(false); // the holder has a live node there: its trigger is the holder's own
    await db.node.update({ where: { id: node.id }, data: { deletedAt: new Date() } });
    expect(await listed()).toBe(true); // CONTROL: a deleted node does not win
    await db.node.update({ where: { id: node.id }, data: { deletedAt: null } });
    await db.memory.update({ where: { id: holder.id }, data: { deletedAt: new Date() } });
    expect(await listed()).toBe(true); // CONTROL: nor does a deleted Memory
  });

  it('writes nothing: the three trigger tables, the detachment records and the logs are unchanged', async () => {
    await seed();
    const before = [await triggerRows(), await db.triggerDetachment.count(), await db.appLogEntry.count(), await db.memoryLogEntry.count()];
    await listLeftBehindTriggers(db);
    expect([await triggerRows(), await db.triggerDetachment.count(), await db.appLogEntry.count(), await db.memoryLogEntry.count()]).toEqual(before);
  });
});

describe('(b) the detach', () => {
  const notices: DetachNotice[] = [];
  const opts = { actor: 'op:test', now: new Date('2026-12-29T10:00:00Z'), notifyOwners: async (n: DetachNotice) => { notices.push(n); } };
  beforeEach(() => { notices.length = 0; });

  it('switches off each listed trigger and records kind, id, prior state, entry URN, time and actor; the controls are untouched', async () => {
    const s = await seed();
    const controlsBefore = await db.agentSchedule.findMany({ where: { id: { in: Object.values(s.controls).filter((c) => 'id' in c).map((c) => (c as { id: string }).id) } }, orderBy: { id: 'asc' } });
    const report = await detachLeftBehindTriggers(db, opts);
    expect(report.detached).toHaveLength(6);
    expect(report.skipped).toEqual([]);
    for (const id of [s.byId.id, s.byUrn.id, s.both.id, s.disabled.id]) expect((await db.agentSchedule.findUniqueOrThrow({ where: { id } })).enabled).toBe(false);
    expect((await db.agentWebhook.findUniqueOrThrow({ where: { id: s.hook.id } })).enabled).toBe(false);
    expect((await db.webFetchPollBinding.findUniqueOrThrow({ where: { jobId: s.poll.jobId } })).cancelledAt).toEqual(opts.now);
    const rec = await db.triggerDetachment.findMany({ orderBy: [{ kind: 'asc' }, { triggerId: 'asc' }] });
    expect(rec).toHaveLength(6);
    const of = (kind: string, id: string) => rec.find((r) => r.kind === kind && r.triggerId === id)!;
    expect(of('schedule', s.byId.id)).toMatchObject({
      organizationId: src.id, appId: appSrc.id, memoryId: memory.id, entryNodeUrn: s.byId.entryNodeUrn, priorState: { enabled: true },
      detachedAt: opts.now, detachedBy: 'op:test', reattachedAt: null, reattachedBy: null, reattachNote: null,
    });
    expect(of('schedule', s.disabled.id).priorState).toMatchObject({ enabled: false });
    expect(of('webhook', s.hook.id).priorState).toMatchObject({ enabled: true });
    expect(of('poll', s.poll.jobId).priorState).toEqual({ cancelledAt: null });
    expect(rec.every((r) => r.transferredAt instanceof Date)).toBe(true);
    expect(await db.agentSchedule.findMany({ where: { id: { in: controlsBefore.map((c) => c.id) } }, orderBy: { id: 'asc' } })).toEqual(controlsBefore);
  });

  it('a second run changes nothing: no row, no log, no notice', async () => {
    await seed();
    await detachLeftBehindTriggers(db, opts);
    const after = [await triggerRows(), await db.triggerDetachment.findMany({ orderBy: { id: 'asc' } }), await db.appLogEntry.count()];
    notices.length = 0;
    const again = await detachLeftBehindTriggers(db, { ...opts, now: new Date('2026-12-30T10:00:00Z') });
    expect(again.detached).toEqual([]);
    expect([await triggerRows(), await db.triggerDetachment.findMany({ orderBy: { id: 'asc' } }), await db.appLogEntry.count()]).toEqual(after);
    expect(notices).toEqual([]);
  });

  it('a trigger the organization switched on again after the detach is left behind again: a new record, the stale one closed', async () => {
    const s = await seed();
    await detachLeftBehindTriggers(db, opts);
    await db.agentSchedule.update({ where: { id: s.byUrn.id }, data: { enabled: true } });
    const listed = (await listLeftBehindTriggers(db)).find((r) => r.id === s.byUrn.id);
    expect(listed).toMatchObject({ enabled: true, detached: false });
    const again = await detachLeftBehindTriggers(db, { ...opts, now: new Date('2026-12-30T10:00:00Z') });
    expect(again.detached.map((r) => r.id)).toEqual([s.byUrn.id]);
    expect((await db.agentSchedule.findUniqueOrThrow({ where: { id: s.byUrn.id } })).enabled).toBe(false);
    const recs = await db.triggerDetachment.findMany({ where: { triggerId: s.byUrn.id }, orderBy: { detachedAt: 'asc' } });
    expect(recs.map((r) => r.reattachNote)).toEqual(['superseded', null]);
    expect(recs.filter((r) => r.reattachedAt === null)).toHaveLength(1);
  });

  it('a run whose listing is older than another run\'s detach does not detach again (it decides from the locked state)', async () => {
    const s = await seed();
    const stale = await listLeftBehindTriggers(db); // what a concurrent run saw before the first one detached
    await detachLeftBehindTriggers(db, opts);
    const second = await detachLeftBehindTriggers(db, { ...opts, now: new Date('2026-12-30T10:00:00Z'), candidates: stale });
    expect(second.detached).toEqual([]);
    expect(second.skipped.map((x) => x.reason).sort()).toEqual(['already-detached', 'already-detached', 'already-detached', 'already-detached', 'already-detached', 'gone']);
    const recs = await db.triggerDetachment.findMany({ where: { triggerId: s.byUrn.id } });
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ priorState: { enabled: true }, reattachedAt: null });
    expect(await db.appLogEntry.count()).toBe(6); // one notice per detach, not two
  });

  it('a dry run lists what it would do and writes nothing', async () => {
    await seed();
    const before = [await triggerRows(), await db.triggerDetachment.count(), await db.appLogEntry.count()];
    const report = await detachLeftBehindTriggers(db, { ...opts, dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(report.detached).toHaveLength(6);
    expect([await triggerRows(), await db.triggerDetachment.count(), await db.appLogEntry.count()]).toEqual(before);
    expect(notices).toEqual([]);
  });

  it('tells the source organization\'s live owners once, with what was switched off, and nothing about the new owner or another tenant', async () => {
    const s = await seed();
    await detachLeftBehindTriggers(db, opts);
    expect(notices).toHaveLength(1);
    expect(notices[0].organizationId).toBe(src.id);
    expect([...notices[0].ownerUserIds].sort()).toEqual([ownerA.id, ownerB.id].sort()); // not the destination's owner, not a removed one
    expect(notices[0].entries).toHaveLength(6);
    const apps = await db.appLogEntry.findMany({ where: { message: { contains: 'detach' } } });
    expect(apps).toHaveLength(6);
    expect(apps.every((a) => a.appId === appSrc.id && a.level === 'WARN')).toBe(true);
    // The notice and the log are the source's own words: its own old address, never the destination's slug, id or the new URN.
    const words = JSON.stringify([notices, apps]);
    for (const leak of [DEST, dest.id, 'trg-foreign', foreign.id, ownerDest.id, 'owner-d@example.test']) expect(words, leak).not.toContain(leak);
    expect(words).toContain(s.byUrn.entryNodeUrn);
  });

  it('tells no one of an organization that is deleted or of an owner whose membership was removed', async () => {
    await seed();
    await db.organization.update({ where: { id: src.id }, data: { deletedAt: new Date() } });
    const report = await detachLeftBehindTriggers(db, opts);
    expect(report.detached).toHaveLength(6);
    expect(notices).toEqual([]);
    expect(report.orgsWithoutOwners).toEqual([src.id]);
  });

  it('a failed notice does not undo the detach, and is reported', async () => {
    await seed();
    const report = await detachLeftBehindTriggers(db, { ...opts, notifyOwners: async () => { throw new Error('mail down'); } });
    expect(report.detached).toHaveLength(6);
    expect(report.noticeFailures).toEqual([src.id]);
    expect(await db.triggerDetachment.count({ where: { reattachedAt: null } })).toBe(6);
  });

  it('the database allows one open record per trigger, and only the three kinds', async () => {
    const s = await seed();
    await detachLeftBehindTriggers(db, opts);
    const dup = { id: generateId(), kind: 'schedule', triggerId: s.byId.id, organizationId: src.id, appId: appSrc.id, memoryId: memory.id,
      entryNodeUrn: 'x', priorState: {}, transferredAt: new Date(), detachedAt: new Date(), detachedBy: 'x' };
    await expect(db.triggerDetachment.create({ data: dup })).rejects.toMatchObject({ code: 'P2002' });
    await expect(db.triggerDetachment.create({ data: { ...dup, id: generateId(), kind: 'run', triggerId: 'other' } })).rejects.toThrow();
  });
});

describe('(b) the re-attach', () => {
  const opts = { actor: 'op:test', now: new Date('2026-12-29T10:00:00Z'), notifyOwners: async () => {} };

  it('puts every trigger back as it was (a disabled one stays disabled) and closes the records', async () => {
    await seed();
    const before = await triggerRows();
    await detachLeftBehindTriggers(db, opts);
    const report = await reattachDetachedTriggers(db, { allowMemoryElsewhere: true, actor: 'op:undo', now: new Date('2026-12-31T00:00:00Z') });
    expect(report.results.map((r) => r.note)).toEqual(Array(6).fill('restored'));
    const strip = (rows: ReturnType<typeof JSON.parse>) => JSON.parse(JSON.stringify(rows, (k, v) => (k === 'updatedAt' || k === 'updatedBy' ? undefined : v)));
    expect(strip(await triggerRows())).toEqual(strip(before));
    const rec = await db.triggerDetachment.findMany();
    expect(rec.every((r) => r.reattachedBy === 'op:undo' && r.reattachNote === 'restored' && r.reattachedAt !== null)).toBe(true);
  });

  it('a second re-attach is a no-op, and a later detach opens a fresh record', async () => {
    await seed();
    await detachLeftBehindTriggers(db, opts);
    await reattachDetachedTriggers(db, { allowMemoryElsewhere: true, actor: 'op:undo' });
    const after = [await triggerRows(), await db.triggerDetachment.findMany({ orderBy: { id: 'asc' } })];
    expect((await reattachDetachedTriggers(db, { allowMemoryElsewhere: true, actor: 'op:undo' })).results).toEqual([]);
    expect([await triggerRows(), await db.triggerDetachment.findMany({ orderBy: { id: 'asc' } })]).toEqual(after);
    expect((await detachLeftBehindTriggers(db, opts)).detached).toHaveLength(6);
    expect(await db.triggerDetachment.count()).toBe(12);
  });

  it('puts back only what the detach set: a poll cancelled since, a trigger deleted since or one the organization has switched on since is left alone and the record says so', async () => {
    const s = await seed();
    await detachLeftBehindTriggers(db, opts);
    const laterCancel = new Date('2026-12-30T08:00:00Z');
    await db.webFetchPollBinding.update({ where: { jobId: s.poll.jobId }, data: { cancelledAt: laterCancel } });
    await db.agentSchedule.update({ where: { id: s.byId.id }, data: { deletedAt: new Date() } });
    await db.agentSchedule.update({ where: { id: s.disabled.id }, data: { enabled: true } }); // prior state false: not ours to change
    const report = await reattachDetachedTriggers(db, { allowMemoryElsewhere: true, actor: 'op:undo' });
    const note = (kind: string, id: string) => report.results.find((r) => r.kind === kind && r.triggerId === id)?.note;
    expect(note('poll', s.poll.jobId)).toBe('changed-since-detach');
    expect(note('schedule', s.byId.id)).toBe('trigger-gone');
    expect((await db.webFetchPollBinding.findUniqueOrThrow({ where: { jobId: s.poll.jobId } })).cancelledAt).toEqual(laterCancel);
    expect((await db.agentSchedule.findUniqueOrThrow({ where: { id: s.byId.id } })).enabled).toBe(false);
    expect(note('schedule', s.disabled.id)).toBe('changed-since-detach');
    expect((await db.agentSchedule.findUniqueOrThrow({ where: { id: s.disabled.id } })).enabled).toBe(true);
    expect(note('webhook', s.hook.id)).toBe('restored');
  });

  it('leaves a trigger the organization switched on and off again after the detach (its state reads the same, it was written)', async () => {
    const s = await seed();
    await detachLeftBehindTriggers(db, opts);
    await db.agentSchedule.update({ where: { id: s.byUrn.id }, data: { enabled: true } });
    await db.agentSchedule.update({ where: { id: s.byUrn.id }, data: { enabled: false } });
    await db.agentWebhook.update({ where: { id: s.hook.id }, data: { name: 'renamed since' } }); // any write since the detach
    const report = await reattachDetachedTriggers(db, { allowMemoryElsewhere: true, actor: 'op:undo' });
    const note = (kind: string, id: string) => report.results.find((r) => r.kind === kind && r.triggerId === id)?.note;
    expect(note('schedule', s.byUrn.id)).toBe('changed-since-detach');
    expect(note('webhook', s.hook.id)).toBe('changed-since-detach');
    expect((await db.agentSchedule.findUniqueOrThrow({ where: { id: s.byUrn.id } })).enabled).toBe(false);
    expect(note('schedule', s.byId.id)).toBe('restored');
  });

  it('by default puts nothing back while the Memory is with another organization, and does once it is back', async () => {
    const s = await seed();
    await detachLeftBehindTriggers(db, opts);
    const before = [await triggerRows(), await db.triggerDetachment.findMany({ orderBy: { id: 'asc' } })];
    const refused = await reattachDetachedTriggers(db, { actor: 'op:undo' });
    expect(refused.results.map((r) => r.note)).toEqual(Array(6).fill('memory-still-elsewhere'));
    expect([await triggerRows(), await db.triggerDetachment.findMany({ orderBy: { id: 'asc' } })]).toEqual(before); // nothing changed, records still open
    await db.agentSchedule.deleteMany({ where: { organizationId: dest.id } });
    expect((await transfer(src.id)).applied).toBe(true); // the Memory is back with the organization
    const done = await reattachDetachedTriggers(db, { actor: 'op:undo' });
    expect(done.results.map((r) => r.note)).toEqual(Array(6).fill('restored'));
    expect((await db.agentWebhook.findUniqueOrThrow({ where: { id: s.hook.id } })).enabled).toBe(true);
  });

  it('re-attaches only the records named', async () => {
    const s = await seed();
    await detachLeftBehindTriggers(db, opts);
    const one = await db.triggerDetachment.findFirstOrThrow({ where: { kind: 'webhook', triggerId: s.hook.id } });
    const report = await reattachDetachedTriggers(db, { allowMemoryElsewhere: true, actor: 'op:undo', detachmentIds: [one.id] });
    expect(report.results).toHaveLength(1);
    expect((await db.agentWebhook.findUniqueOrThrow({ where: { id: s.hook.id } })).enabled).toBe(true);
    expect((await db.agentSchedule.findUniqueOrThrow({ where: { id: s.byUrn.id } })).enabled).toBe(false);
  });
});

describe('the owner mail', () => {
  it('goes to each live owner of the source organization that has an address, and fails loud when one send or all addresses fail', async () => {
    const sent: Array<{ to: string; org: string; n: number }> = [];
    const tell = tellOwnersByEmail(db, async (to, c) => { sent.push({ to, org: c.organizationName, n: c.entries.length }); });
    const entries = [{ kind: 'schedule' as const, label: 's', entryNodeUrn: LEGACY_ENTRY }];
    await tell({ organizationId: src.id, ownerUserIds: [ownerA.id, ownerB.id], entries });
    expect(sent.map((s) => s.to).sort()).toEqual(['owner-a@example.test', 'owner-b@example.test']);
    expect(sent.every((s) => s.org === 'Trigger Source' && s.n === 1)).toBe(true);
    const noAddress = await db.user.create({ data: { id: generateId(), githubId: 920_099, githubUsername: 'trg-noaddr', handle: 'trg-noaddr', roles: ['READER'] } });
    await expect(tell({ organizationId: src.id, ownerUserIds: [noAddress.id], entries })).rejects.toThrow('no owner has an email address');
    const flaky = tellOwnersByEmail(db, async (to) => { if (to === 'owner-a@example.test') throw new Error('refused'); sent.push({ to, org: '', n: 0 }); });
    sent.length = 0;
    await expect(flaky({ organizationId: src.id, ownerUserIds: [ownerA.id, ownerB.id], entries })).rejects.toThrow('1 owner notice(s) failed');
    expect(sent.map((s) => s.to)).toEqual(['owner-b@example.test']); // the other owner was still told
  });
});

/** `db` whose first N transactions fail, as a row that cannot be written would. */
const failingFirst = (n: number) => {
  let left = n;
  return new Proxy(db, { get(target, prop, receiver) {
    if (prop === '$transaction') return (fn: never, o: never) => (left-- > 0 ? Promise.reject(new Error('boom')) : (target.$transaction as (...a: unknown[]) => unknown)(fn, o));
    return Reflect.get(target, prop, receiver);
  } }) as typeof db;
};

describe('a failing row does not stop the others', () => {
  const opts = { actor: 'op:test', now: new Date('2026-12-29T10:00:00Z') };

  it('a detach that fails on one row reports it and detaches the rest', async () => {
    await seed();
    const report = await detachLeftBehindTriggers(failingFirst(1), opts);
    expect(report.skipped).toHaveLength(1);
    expect(report.skipped[0].reason).toBe('error: boom');
    expect(report.detached).toHaveLength(5);
    expect(await db.triggerDetachment.count({ where: { reattachedAt: null } })).toBe(5);
  });

  it('a re-attach that fails on one record reports it, leaves it open, and restores the rest', async () => {
    await seed();
    await detachLeftBehindTriggers(db, opts);
    const { results } = await reattachDetachedTriggers(failingFirst(1), { actor: 'op:undo', allowMemoryElsewhere: true });
    expect(results.map((r) => r.note).sort()).toEqual(['failed', 'restored', 'restored', 'restored', 'restored', 'restored']);
    expect(results.find((r) => r.note === 'failed')?.error).toBe('boom');
    expect(await db.triggerDetachment.count({ where: { reattachedAt: null } })).toBe(1);
  });
});

describe('the script\'s logic (runDetachCli)', () => {
  const notices: DetachNotice[] = [];
  const env = { notifyOwners: async (n: DetachNotice) => { notices.push(n); } };
  const state = async () => [await triggerRows(), await db.triggerDetachment.findMany({ orderBy: { id: 'asc' } }), await db.appLogEntry.count()];
  beforeEach(() => { notices.length = 0; });

  it('detach without --apply writes nothing and says what it would do; with --apply it detaches, and a second run is a no-op', async () => {
    await seed();
    const before = await state();
    const dry = await runDetachCli(['detach', '--actor', 'op:cli'], db, env);
    expect(dry).toMatchObject({ code: 0 });
    expect(dry.err).toContain('would detach 6');
    expect(await state()).toEqual(before);
    expect(notices).toEqual([]);
    const applied = await runDetachCli(['detach', '--actor', 'op:cli', '--apply'], db, env);
    expect(applied.code).toBe(0);
    expect(applied.err).toContain('detached 6');
    expect(notices).toHaveLength(1);
    const after = await state();
    expect((await runDetachCli(['detach', '--actor', 'op:cli', '--apply'], db, env)).err).toContain('detached 0');
    expect(await state()).toEqual(after);
  });

  it('exits 2 when an owner notice did not go', async () => {
    await seed();
    const r = await runDetachCli(['detach', '--actor', 'op:cli', '--apply'], db, { notifyOwners: async () => { throw new Error('mail down'); } });
    expect(r.code).toBe(2);
    expect(r.err).toContain('owners NOT told');
  });

  it('reattach --all without --apply writes nothing and shows which records it would refuse', async () => {
    await seed();
    await runDetachCli(['detach', '--actor', 'op:cli', '--apply'], db, env);
    const before = await state();
    const dry = await runDetachCli(['reattach', '--actor', 'op:cli', '--all'], db, env);
    expect(dry.code).toBe(0);
    expect(dry.err).toContain('would re-attach 0, would refuse 6');
    expect(JSON.parse(dry.out).every((p: { memoryStillElsewhere: boolean; wouldRestore: boolean }) => p.memoryStillElsewhere && !p.wouldRestore)).toBe(true);
    expect(await state()).toEqual(before);
    const allowed = await runDetachCli(['reattach', '--actor', 'op:cli', '--all', '--allow-memory-elsewhere'], db, env);
    expect(allowed.err).toContain('would re-attach 6');
    expect(await state()).toEqual(before);
  });

  it('reattach --apply refuses a Memory still elsewhere (exit 2, nothing changed, the summary does not count refusals) and restores with --allow-memory-elsewhere', async () => {
    await seed();
    await runDetachCli(['detach', '--actor', 'op:cli', '--apply'], db, env);
    const before = await state();
    const refused = await runDetachCli(['reattach', '--actor', 'op:cli', '--all', '--apply'], db, env);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('re-attached 0 of 6, refused 6');
    expect(await state()).toEqual(before);
    const forced = await runDetachCli(['reattach', '--actor', 'op:cli', '--all', '--apply', '--allow-memory-elsewhere'], db, env);
    expect(forced.code).toBe(0);
    expect(forced.err).toContain('re-attached 6 of 6');
    expect(await db.triggerDetachment.count({ where: { reattachedAt: null } })).toBe(0);
  });

  it('exits 2 for a row that failed, in a detach and in a re-attach', async () => {
    await seed();
    const detach = await runDetachCli(['detach', '--actor', 'op:cli', '--apply'], failingFirst(1), env);
    expect(detach.code).toBe(2);
    expect(detach.err).toContain('a row failed');
    await runDetachCli(['detach', '--actor', 'op:cli', '--apply'], db, env);
    const reattach = await runDetachCli(['reattach', '--actor', 'op:cli', '--all', '--apply', '--allow-memory-elsewhere'], failingFirst(1), env);
    expect(reattach.code).toBe(2);
    expect(reattach.err).toContain('1 failed');
  });

  it('refuses a blank actor, an unknown option and a re-attach with no records named', async () => {
    expect((await runDetachCli(['detach', '--actor', '  ', '--apply'], db, env)).err).toContain('--actor <who> is required');
    expect((await runDetachCli(['reattach', '--actor', 'x', '--apply', '--ids', 'a'], db, env)).code).toBe(1);
    expect((await runDetachCli(['reattach', '--actor', 'x', '--apply'], db, env)).err).toContain('--all');
  });
});
