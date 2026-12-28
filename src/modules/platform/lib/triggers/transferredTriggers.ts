/**
 * hadron-internal#267: the triggers a Memory transfer left on the SOURCE organization, and their repair.
 *
 * Before amalit-server#8725 the transfer did not count a trigger whose entry node URN was stored under the legacy `urn:`
 * scheme, so a Schedule, Webhook or active web-fetch poll could stay on the organization the Memory had left. At fire time
 * it still resolves (by id, or by the URN's alias) and runs under the source organization against a node the new owner holds
 * (the state `Remove or detach <kind> (n) before transfer.` exists to prevent).
 *
 * (a) {@link listLeftBehindTriggers}: read-only. A live trigger is left behind when its entry node is in a Memory that
 *     completed a transfer away from the trigger's organization (the transfer's log entry names `fromOwner`) and that
 *     organization no longer owns it. The entry node's Memory is found by `entryNodeId` (a trigger resolves by id; the URN
 *     is the display address); the URN prefix decides only where there is no id (a poll has none).
 * (b) {@link detachLeftBehindTriggers}: switches each off (Schedule/Webhook `enabled` false; a poll's `cancelledAt`, with
 *     no call to the poll sidecar, so the job itself stays) and records in `trigger_detachments` what a re-attach needs.
 *     Idempotent. The source organization's owners are told, in the App log and through `notifyOwners`.
 *     {@link reattachDetachedTriggers} puts the prior state back.
 *
 * Nothing here is reachable from an API: it is operator tooling (scripts/detach-transferred-triggers.ts), and the record
 * and the notice name the source organization's own triggers and its own address for the entry only, never the new owner.
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { escapePrismaLikePattern } from '../../../../shared/integrations/db/likePattern.js';
import { generateId } from '../../../../shared/lib/id.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { memoryEntryNodePrefixes } from '../../../core/lib/memory/entryNodePrefixes.js';
import { MEMORY_TRANSFER_LOG_PREFIX } from '../../../core/lib/memory/transferLog.js';

type Db = PrismaClient | Prisma.TransactionClient;

export type TriggerKind = 'schedule' | 'webhook' | 'poll';

export interface LeftBehindTrigger {
  kind: TriggerKind;
  /** The Schedule's or Webhook's id; a poll's `jobId`. */
  id: string;
  organizationId: string;
  appId: string;
  memoryId: string;
  /** A Schedule's or Webhook's name; a poll's URL (stored query-free). */
  label: string;
  entryNodeUrn: string;
  /** How the entry node's Memory was found: by the stored node id (authoritative), or by the URN where there is no id. */
  matchedBy: 'entryNodeId' | 'urn';
  /** A Schedule's or Webhook's `enabled`; null for a poll. */
  enabled: boolean | null;
  /** When the Memory left the organization. */
  transferredAt: Date;
  /** Already switched off by a detach that has not been re-attached. */
  detached: boolean;
}

const byKindThenId = (a: LeftBehindTrigger, b: LeftBehindTrigger) => (a.kind + a.id).localeCompare(b.kind + b.id);

/** (a) The live triggers left on an organization their entry node's Memory has left. Reads only. */
export async function listLeftBehindTriggers(db: Db): Promise<LeftBehindTrigger[]> {
  // Who each transferred Memory left, and when (the latest time it left that owner).
  const logs = await db.memoryLogEntry.findMany({
    where: { message: { startsWith: MEMORY_TRANSFER_LOG_PREFIX } },
    orderBy: { createdAt: 'asc' },
    select: { memoryId: true, createdAt: true, detail: true },
  });
  const formerOwners = new Map<string, Map<string, Date>>();
  for (const log of logs) {
    const from = (log.detail as { fromOwner?: unknown } | null)?.fromOwner;
    if (typeof from !== 'string') continue;
    const owners = formerOwners.get(log.memoryId) ?? new Map<string, Date>();
    owners.set(from, log.createdAt);
    formerOwners.set(log.memoryId, owners);
  }
  if (formerOwners.size === 0) return [];
  const memoryIds = [...formerOwners.keys()];
  const memories = await db.memory.findMany({
    where: { id: { in: memoryIds }, deletedAt: null },
    select: { id: true, urn: true, legacyUrn: true, organizationId: true },
  });
  const aliases = await db.urnAlias.findMany({
    where: { entityType: 'MEMORY', entityId: { in: memoryIds } }, select: { entityId: true, urn: true },
  });
  const open = new Set((await db.triggerDetachment.findMany({
    where: { reattachedAt: null }, select: { kind: true, triggerId: true },
  })).map((d) => `${d.kind}:${d.triggerId}`));

  const found = new Map<string, LeftBehindTrigger>();
  const put = (row: Omit<LeftBehindTrigger, 'detached'>) => {
    const key = `${row.kind}:${row.id}`;
    // Detached means switched off AND recorded: a trigger switched on again since (its open record is stale) is left behind again.
    if (!found.has(key)) found.set(key, { ...row, detached: open.has(key) && row.enabled === false });
  };
  for (const memory of memories) {
    const owners = formerOwners.get(memory.id)!;
    const sources = [...owners.keys()].filter((org) => org !== memory.organizationId);
    if (sources.length === 0) continue;
    const urns = [memory.urn, memory.legacyUrn, ...aliases.filter((a) => a.entityId === memory.id).map((a) => a.urn)]
      .filter((u): u is string => !!u);
    const urnRef = { OR: memoryEntryNodePrefixes(urns).map((p) => ({ entryNodeUrn: { startsWith: escapePrismaLikePattern(p) } })) };
    // An address the Memory used to have may be held by another live Memory now (cor:urn:030). The node resolver lets that holder
    // win only where it has a LIVE NODE at the same loc; where it has none, the address still reaches this Memory through its alias.
    // So a URN-matched trigger is dropped only when a holder has a live node at the loc its entry names.
    const holders = new Map((await db.memory.findMany({
      where: { urn: { in: urns }, id: { not: memory.id }, deletedAt: null }, select: { id: true, urn: true },
    })).map((m) => [m.urn, m.id]));
    const holderWins = async (entryNodeUrn: string): Promise<boolean> => {
      for (const [holderUrn, holderId] of holders) {
        for (const prefix of memoryEntryNodePrefixes([holderUrn])) {
          if (!entryNodeUrn.startsWith(prefix)) continue;
          const node = await db.node.findFirst({ where: { memoryId: holderId, loc: entryNodeUrn.slice(prefix.length), deletedAt: null }, select: { id: true } });
          if (node) return true;
        }
      }
      return false;
    };
    const base = (org: string, kind: TriggerKind) => ({ kind, organizationId: org, memoryId: memory.id, transferredAt: owners.get(org)! });

    type IdRow = { id: string; organizationId: string; appId: string; label: string; entryNodeUrn: string; enabled: boolean };
    // By the stored node id: the trigger's entry node is a node of this Memory, whatever its URN says now.
    const scheduleRows = await db.$queryRaw<IdRow[]>`
      SELECT s.id, s.organization_id AS "organizationId", s.app_id AS "appId", s.name AS label, s.entry_node_urn AS "entryNodeUrn", s.enabled
      FROM agent_schedules s JOIN nodes n ON n.id = s.entry_node_id
      WHERE n.memory_id = ${memory.id} AND s.organization_id = ANY(${sources}::text[]) AND s.deleted_at IS NULL`;
    for (const r of scheduleRows) put({ ...base(r.organizationId, 'schedule'), id: r.id, appId: r.appId, label: r.label, entryNodeUrn: r.entryNodeUrn, matchedBy: 'entryNodeId', enabled: r.enabled });
    const webhookRows = await db.$queryRaw<IdRow[]>`
      SELECT w.id, w.organization_id AS "organizationId", w.app_id AS "appId", w.name AS label, w.entry_node_urn AS "entryNodeUrn", w.enabled
      FROM agent_webhooks w JOIN nodes n ON n.id = w.entry_node_id
      WHERE n.memory_id = ${memory.id} AND w.organization_id = ANY(${sources}::text[]) AND w.deleted_at IS NULL`;
    for (const r of webhookRows) put({ ...base(r.organizationId, 'webhook'), id: r.id, appId: r.appId, label: r.label, entryNodeUrn: r.entryNodeUrn, matchedBy: 'entryNodeId', enabled: r.enabled });

    // By the URN, only where there is no stored id (an id that names another Memory decides against it).
    for (const r of await db.agentSchedule.findMany({ where: { ...urnRef, organizationId: { in: sources }, deletedAt: null, entryNodeId: null } })) {
      if (await holderWins(r.entryNodeUrn)) continue;
      put({ ...base(r.organizationId, 'schedule'), id: r.id, appId: r.appId, label: r.name, entryNodeUrn: r.entryNodeUrn, matchedBy: 'urn', enabled: r.enabled });
    }
    for (const r of await db.agentWebhook.findMany({ where: { ...urnRef, organizationId: { in: sources }, deletedAt: null, entryNodeId: null } })) {
      if (await holderWins(r.entryNodeUrn)) continue;
      put({ ...base(r.organizationId, 'webhook'), id: r.id, appId: r.appId, label: r.name, entryNodeUrn: r.entryNodeUrn, matchedBy: 'urn', enabled: r.enabled });
    }
    // A poll binding stores no node id: its URN is all there is.
    for (const r of await db.webFetchPollBinding.findMany({ where: { ...urnRef, organizationId: { in: sources }, cancelledAt: null } })) {
      if (await holderWins(r.entryNodeUrn)) continue;
      put({ ...base(r.organizationId, 'poll'), id: r.jobId, appId: r.appId, label: r.url, entryNodeUrn: r.entryNodeUrn, matchedBy: 'urn', enabled: null });
    }
  }
  return [...found.values()].sort(byKindThenId);
}

/** What the source organization's owners are told. Its own triggers and its own address for the entry, nothing else. */
export interface DetachNotice {
  organizationId: string;
  ownerUserIds: string[];
  entries: Array<{ kind: TriggerKind; label: string; entryNodeUrn: string }>;
}

export interface DetachOptions {
  /** Who runs it (recorded as `detachedBy`). */
  actor: string;
  dryRun?: boolean;
  now?: Date;
  /** The rows to act on instead of a fresh listing (a test seam: what a concurrent run's older listing looked like). */
  candidates?: LeftBehindTrigger[];
  /** Tells an organization's live owners; called once per organization with something newly detached. */
  notifyOwners?: (notice: DetachNotice) => Promise<void>;
}

export interface DetachReport {
  dryRun: boolean;
  detached: LeftBehindTrigger[];
  /** Listed but not detached (`gone`, `memory-is-back`, `already-detached`), each with the reason. */
  skipped: Array<{ kind: TriggerKind; id: string; reason: string }>;
  /** Organizations whose owner notice threw (the detach itself stands). */
  noticeFailures: string[];
  /** Organizations that had something detached and no live owner to tell. */
  orgsWithoutOwners: string[];
}

/** The table of a Schedule or a Webhook; anything else is a bug, not a webhook. */
function triggerTable(kind: string): 'agent_schedules' | 'agent_webhooks' {
  if (kind === 'schedule') return 'agent_schedules';
  if (kind === 'webhook') return 'agent_webhooks';
  throw new Error(`no trigger table for kind ${kind}`);
}

const isUniqueViolation = (e: unknown) => typeof e === 'object' && e !== null && (e as { code?: string }).code === 'P2002';

async function detachOne(tx: Prisma.TransactionClient, row: LeftBehindTrigger, o: Required<Pick<DetachOptions, 'actor' | 'now'>>): Promise<string | null> {
  // Lock order: the open record (if one exists), then the trigger row: the same order a re-attach takes (it claims the record,
  // then locks the trigger), so the two cannot deadlock.
  await tx.$queryRaw`SELECT id FROM trigger_detachments WHERE kind = ${row.kind} AND trigger_id = ${row.id} AND reattached_at IS NULL FOR UPDATE`;
  // Lock the trigger row, read its state under the lock, and stop if it is gone or no longer live.
  let prior: Prisma.InputJsonObject;
  let enabledNow: boolean | null = null; // the LOCKED state: the listing's snapshot may be older than a concurrent run
  if (row.kind === 'poll') {
    const r = await tx.$queryRaw<unknown[]>`SELECT job_id FROM webfetch_poll_bindings WHERE job_id = ${row.id} AND organization_id = ${row.organizationId} AND cancelled_at IS NULL FOR UPDATE`;
    if (r.length === 0) return 'gone';
    prior = { cancelledAt: null };
  } else {
    const table = triggerTable(row.kind);
    const r = await tx.$queryRawUnsafe<Array<{ enabled: boolean }>>(
      `SELECT enabled FROM ${table} WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL FOR UPDATE`, row.id, row.organizationId);
    if (r.length === 0) return 'gone';
    enabledNow = r[0].enabled;
    prior = { enabled: enabledNow };
  }
  const memory = await tx.memory.findUnique({ where: { id: row.memoryId }, select: { organizationId: true } });
  if (!memory || memory.organizationId === row.organizationId) return 'memory-is-back';
  // Read after the trigger lock: a concurrent run that detached it first has committed its record by now.
  const stale = await tx.triggerDetachment.findFirst({ where: { kind: row.kind, triggerId: row.id, reattachedAt: null }, select: { id: true } });
  if (stale) {
    // Off and recorded: nothing to do. Live with an open record: the record is stale, so it is closed and a fresh one opens.
    if (row.kind !== 'poll' && enabledNow === false) return 'already-detached';
    await tx.triggerDetachment.update({ where: { id: stale.id }, data: { reattachedAt: o.now, reattachedBy: o.actor, reattachNote: 'superseded' } });
  }
  const detachmentId = generateId();
  // Switch it off first, so the record keeps what the switch left behind (its `updatedAt`): a re-attach puts the prior state back
  // only on a trigger nobody has touched since (a trigger switched on and off again by the organization reads `enabled` false too).
  if (row.kind === 'schedule') {
    const u = await tx.agentSchedule.update({ where: { id: row.id }, data: { enabled: false, updatedBy: o.actor }, select: { updatedAt: true } });
    prior = { ...prior, appliedUpdatedAt: u.updatedAt?.toISOString() ?? null };
  } else if (row.kind === 'webhook') {
    const u = await tx.agentWebhook.update({ where: { id: row.id }, data: { enabled: false, updatedBy: o.actor }, select: { updatedAt: true } });
    prior = { ...prior, appliedUpdatedAt: u.updatedAt?.toISOString() ?? null };
  } else await tx.webFetchPollBinding.update({ where: { jobId: row.id }, data: { cancelledAt: o.now } });
  await tx.triggerDetachment.create({ data: {
    id: detachmentId, kind: row.kind, triggerId: row.id, organizationId: row.organizationId, appId: row.appId, memoryId: row.memoryId,
    entryNodeUrn: row.entryNodeUrn, priorState: prior, transferredAt: row.transferredAt, detachedAt: o.now, detachedBy: o.actor,
  } });
  await tx.appLogEntry.create({ data: {
    appId: row.appId, level: 'WARN', createdBy: o.actor,
    message: `trigger.detached: the ${row.kind} "${row.label}" was switched off, because the Memory of its entry node was transferred out of this organization.`,
    detail: { detachmentId, kind: row.kind, triggerId: row.id, entryNodeUrn: row.entryNodeUrn, transferredAt: row.transferredAt.toISOString() },
  } });
  return null;
}

/** (b) Switch off every listed trigger not already detached; record each; tell the source organization's owners. */
export async function detachLeftBehindTriggers(db: PrismaClient, options: DetachOptions): Promise<DetachReport> {
  const now = options.now ?? new Date();
  const todo = (options.candidates ?? await listLeftBehindTriggers(db)).filter((r) => !r.detached);
  const report: DetachReport = { dryRun: options.dryRun === true, detached: [], skipped: [], noticeFailures: [], orgsWithoutOwners: [] };
  if (options.dryRun) { report.detached = todo; return report; }
  for (const row of todo) {
    let reason: string | null;
    try {
      reason = await db.$transaction((tx) => detachOne(tx, row, { actor: options.actor, now }), { timeout: 30_000 });
    } catch (e) {
      // A concurrent run holds the open record (the unique index); any other failure rolled this row back and is reported, and
      // the rows after it are still tried.
      reason = isUniqueViolation(e) ? 'already-detached' : `error: ${e instanceof Error ? e.message : 'unknown'}`;
    }
    if (reason) report.skipped.push({ kind: row.kind, id: row.id, reason });
    else report.detached.push(row);
  }
  const byOrg = new Map<string, LeftBehindTrigger[]>();
  for (const r of report.detached) byOrg.set(r.organizationId, [...(byOrg.get(r.organizationId) ?? []), r]);
  for (const [organizationId, rows] of byOrg) {
    const owners = await db.orgMember.findMany({ where: { organizationId, role: 'OWNER', ...LIVE_ORG_MEMBERSHIP }, select: { userId: true } });
    if (owners.length === 0) { report.orgsWithoutOwners.push(organizationId); continue; }
    if (!options.notifyOwners) continue;
    try {
      await options.notifyOwners({
        organizationId, ownerUserIds: owners.map((m) => m.userId),
        entries: rows.map((r) => ({ kind: r.kind, label: r.label, entryNodeUrn: r.entryNodeUrn })),
      });
    } catch {
      report.noticeFailures.push(organizationId);
    }
  }
  return report;
}

export interface ReattachResult {
  detachmentId: string; kind: TriggerKind; triggerId: string;
  /** `memory-still-elsewhere`: nothing was changed and the record stays open. */
  note: 'restored' | 'trigger-gone' | 'changed-since-detach' | 'memory-still-elsewhere' | 'failed';
  /** For `failed`: what threw. The record stays open and the next record is still tried. */
  error?: string;
}

/**
 * Put the prior state back for every open detachment (or the ones named). Only where the trigger still holds what the
 * detach set: a trigger the source organization has since enabled, cancelled or deleted is left as it is and the record
 * says why. A Schedule keeps its stored next run, so an overdue one runs once, as after any pause.
 *
 * A trigger whose Memory is still with another organization is NOT put back (`memory-still-elsewhere`, the record stays open):
 * putting it back re-creates the run the detach removed. `allowMemoryElsewhere` is the operator's explicit undo of that.
 */
export async function reattachDetachedTriggers(
  db: PrismaClient,
  options: { actor: string; now?: Date; detachmentIds?: string[]; allowMemoryElsewhere?: boolean },
): Promise<{ results: ReattachResult[] }> {
  const now = options.now ?? new Date();
  const open = await db.triggerDetachment.findMany({
    where: { reattachedAt: null, ...(options.detachmentIds ? { id: { in: options.detachmentIds } } : {}) }, orderBy: { id: 'asc' },
  });
  const results: ReattachResult[] = [];
  for (const rec of open) {
    let failure: string | undefined;
    const note = await db.$transaction(async (tx): Promise<ReattachResult['note'] | null> => {
      if (!options.allowMemoryElsewhere) {
        const memory = await tx.memory.findUnique({ where: { id: rec.memoryId }, select: { organizationId: true } });
        if (!memory || memory.organizationId !== rec.organizationId) return 'memory-still-elsewhere';
      }
      // Claim the record first: a concurrent re-attach finds it closed.
      const claim = await tx.triggerDetachment.updateMany({
        where: { id: rec.id, reattachedAt: null }, data: { reattachedAt: now, reattachedBy: options.actor, reattachNote: 'pending' },
      });
      if (claim.count === 0) return null;
      const prior = rec.priorState as { enabled?: boolean; appliedUpdatedAt?: string | null };
      let outcome: ReattachResult['note'];
      if (rec.kind === 'poll') {
        const rows = await tx.$queryRaw<Array<{ cancelled_at: Date | null }>>`SELECT cancelled_at FROM webfetch_poll_bindings WHERE job_id = ${rec.triggerId} FOR UPDATE`;
        if (rows.length === 0) outcome = 'trigger-gone';
        else if (rows[0].cancelled_at === null) outcome = 'restored';
        else if (rows[0].cancelled_at.getTime() === rec.detachedAt.getTime()) {
          await tx.webFetchPollBinding.update({ where: { jobId: rec.triggerId }, data: { cancelledAt: null } });
          outcome = 'restored';
        } else outcome = 'changed-since-detach';
      } else {
        const table = triggerTable(rec.kind);
        const rows = await tx.$queryRawUnsafe<Array<{ enabled: boolean; updated_at: Date | null }>>(
          `SELECT enabled, updated_at FROM ${table} WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, rec.triggerId);
        // Untouched since the detach: switched off AND last written by it. `enabled` alone cannot tell an organization's own
        // off-on-off from the detach's state.
        const untouched = rows.length > 0 && rows[0].enabled === false && !!prior.appliedUpdatedAt
          && rows[0].updated_at?.toISOString() === prior.appliedUpdatedAt;
        if (rows.length === 0) outcome = 'trigger-gone';
        else if (rows[0].enabled === prior.enabled) outcome = 'restored';
        else if (untouched) {
          if (rec.kind === 'schedule') await tx.agentSchedule.update({ where: { id: rec.triggerId }, data: { enabled: prior.enabled, updatedBy: options.actor } });
          else await tx.agentWebhook.update({ where: { id: rec.triggerId }, data: { enabled: prior.enabled, updatedBy: options.actor } });
          outcome = 'restored';
        } else outcome = 'changed-since-detach';
      }
      await tx.triggerDetachment.update({ where: { id: rec.id }, data: { reattachNote: outcome } });
      return outcome;
    }, { timeout: 30_000 }).catch((e: unknown): ReattachResult['note'] => {
      failure = e instanceof Error ? e.message : 'unknown'; // rolled back: the record stays open
      return 'failed';
    });
    if (note) results.push({ detachmentId: rec.id, kind: rec.kind as TriggerKind, triggerId: rec.triggerId, note, ...(failure ? { error: failure } : {}) });
  }
  return { results };
}

export interface ReattachPreview { detachmentId: string; kind: TriggerKind; triggerId: string; organizationId: string; memoryStillElsewhere: boolean; wouldRestore: boolean }

/** What {@link reattachDetachedTriggers} would do with the same options, by the same Memory check; writes nothing. */
export async function previewReattach(
  db: Db,
  options: { detachmentIds?: string[]; allowMemoryElsewhere?: boolean },
): Promise<ReattachPreview[]> {
  const open = await db.triggerDetachment.findMany({
    where: { reattachedAt: null, ...(options.detachmentIds ? { id: { in: options.detachmentIds } } : {}) }, orderBy: { id: 'asc' },
  });
  const memories = await db.memory.findMany({ where: { id: { in: open.map((r) => r.memoryId) } }, select: { id: true, organizationId: true } });
  const owner = new Map(memories.map((m) => [m.id, m.organizationId]));
  return open.map((r) => {
    const elsewhere = owner.get(r.memoryId) !== r.organizationId;
    return { detachmentId: r.id, kind: r.kind as TriggerKind, triggerId: r.triggerId, organizationId: r.organizationId, memoryStillElsewhere: elsewhere, wouldRestore: !elsewhere || options.allowMemoryElsewhere === true };
  });
}
