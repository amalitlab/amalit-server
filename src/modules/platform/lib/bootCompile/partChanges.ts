/**
 * amalit-server#9117 (cor:agt:040:12) — which parts of each compiled boot prompt a compile run now would take another
 * revision for. It compares the last compile's recorded provenance with the live graph; it compiles nothing.
 *
 * A part changes when its own node would give another revision (the recorded tag's settings, chosen by the compile's
 * own `selectIncludeRevision`), or when its address now names another node: the target's source moved between the
 * App's and the Agent's, an install node now overrides an inherited one, a base chain changed, a node was retired.
 * So each include's tag is read again from the revision of its includer that the compile used, and its address is
 * looked up the way `assembleBootPrompt` looks it up.
 *
 * Every lookup is a set read over the whole list, so the query count does not grow with the number of prompts. The one
 * exception is a part whose tag asks for an approved or signed revision (or whose pinned revision is gone): that
 * choice is the compile's own, one per distinct node and settings.
 *
 * No text leaves this module. A part the caller cannot read is UNKNOWN, as is one whose address cannot be checked.
 */
import { locateIncludeTags, IncludeSyntaxError, type IncludeTag } from '../../../core/lib/includes/parseIncludeTags.js';
import {
  effectiveIncludeSettings, IncludeReadMemo, selectIncludeRevision, type IncludeDb,
} from '../../../core/lib/includes/spliceIncludes.js';
import { includeUrnTarget } from '../../../core/lib/includes/includeUrnTarget.js';
import { splitNodeUrn } from '../../../../shared/lib/urn.js';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { agentBaseChains } from '../agentBase.js';
import { isBootPromptItselfRole, isBootPromptSourceRole, isCompiledBootPrompt } from '../bootPrompt.js';
import {
  CompiledRevisionIntegrityError, parseCompiledProvenance, sha256Hex, type CompiledOccurrence,
} from './provenance.js';

export type PartChange = 'CHANGED' | 'UNCHANGED' | 'UNKNOWN';

export interface PromptPartChange {
  order: number;
  parent: number | null;
  kind: CompiledOccurrence['kind'];
  nodeId: string;
  revNo: number;
  change: PartChange;
}

export interface PromptPartChanges {
  nodeId: string;
  /** The compiled revision compared: the last one with a compile record; null when there is none. */
  revNo: number | null;
  change: PartChange;
  parts: PromptPartChange[];
}

/** The most prompts one call takes, and the most recorded parts they may hold between them. */
export const MAX_PART_CHANGE_PROMPTS = 50;
export const MAX_PART_CHANGE_PARTS = 5000;

export class PartChangesTooLarge extends Error {}

const nodeSelect = {
  id: true, memoryId: true, loc: true, role: true, content: true, revSeq: true, deletedAt: true,
  memory: { select: { isEncrypted: true, deletedAt: true } },
} satisfies Prisma.NodeSelect;
type NodeRow = Prisma.NodeGetPayload<{ select: typeof nodeSelect }>;

const address = (memoryId: string, loc: string) => `${memoryId} ${loc}`;
const at = (nodeId: string, revNo: number) => `${nodeId} ${revNo}`;

function tagAt(text: string, position: { line: number; column: number }): IncludeTag | null {
  let tags: Array<IncludeTag & { index: number }>;
  try {
    tags = locateIncludeTags(text);
  } catch (e) {
    if (e instanceof IncludeSyntaxError) return null;
    throw e;
  }
  return tags.find((tag) => {
    const before = text.slice(0, tag.index);
    return before.split('\n').length === position.line && tag.index - before.lastIndexOf('\n') === position.column;
  }) ?? null;
}

/** Where a tag's address leads now: a node, nothing, or not checkable. */
type Resolved = { node: NodeRow } | 'none' | 'unverifiable';

export async function compiledPromptPartChanges(
  tx: IncludeDb & Prisma.TransactionClient,
  nodeIds: readonly string[],
  canReadMemory: (memoryId: string) => boolean,
): Promise<PromptPartChanges[]> {
  const asked = [...new Set(nodeIds)];
  if (asked.length === 0) return [];

  // The prompts the caller may read. Anything else is left out, whatever the reason.
  const compiled = (await tx.node.findMany({ where: { id: { in: asked }, deletedAt: null }, select: nodeSelect }))
    .filter((n) => !n.memory.deletedAt && canReadMemory(n.memoryId) && isCompiledBootPrompt(n));
  if (compiled.length === 0) return [];
  const latest = await tx.compiledPromptRevision.groupBy({
    by: ['compiledNodeId'], where: { compiledNodeId: { in: compiled.map((n) => n.id) } }, _max: { compiledRevNo: true },
  });
  const pairs = latest.map((l) => ({ compiledNodeId: l.compiledNodeId, compiledRevNo: l._max.compiledRevNo! }));
  // Sized before any record is read, so a list over the maximum computes nothing.
  const sizes = pairs.length === 0 ? [] : await tx.compiledPromptRevision.findMany({ where: { OR: pairs }, select: { occurrenceCount: true } });
  if (sizes.reduce((sum, row) => sum + row.occurrenceCount, 0) > MAX_PART_CHANGE_PARTS) throw new PartChangesTooLarge();
  const records = pairs.length === 0 ? [] : await tx.compiledPromptRevision.findMany({ where: { OR: pairs } });
  // A compiled revision captured while the node lived in a memory the caller cannot read is not theirs (#602).
  const snapshots = pairs.length === 0 ? [] : await tx.nodeRevision.findMany({
    where: { OR: pairs.map((p) => ({ nodeId: p.compiledNodeId, revNo: p.compiledRevNo })) }, select: { nodeId: true, memoryId: true },
  });
  const hidden = new Set(snapshots.filter((s) => !s.memoryId || !canReadMemory(s.memoryId)).map((s) => s.nodeId));
  const prompts = compiled.filter((n) => !hidden.has(n.id));

  const recordOf = new Map(records.map((r) => [r.compiledNodeId, r]));
  const occurrencesOf = new Map<string, CompiledOccurrence[]>();
  for (const record of records) {
    if (hidden.has(record.compiledNodeId)) continue;
    try {
      // The parser holds each occurrence to its own index, a parent before its child and at least one occurrence.
      const { occurrences } = parseCompiledProvenance(record.provenance, record.compiledNodeId, record.compiledRevNo);
      // A count that disagrees is damage, as `readCompiledRevision` judges it; the parts maximum is measured on the count.
      if (occurrences.length === record.occurrenceCount) occurrencesOf.set(record.compiledNodeId, occurrences);
    } catch (e) {
      // One damaged record makes that prompt UNKNOWN; it does not fail the others.
      if (!(e instanceof CompiledRevisionIntegrityError)) throw e;
    }
  }
  const all = [...occurrencesOf.values()].flat();

  const partRows = new Map((all.length === 0 ? [] : await tx.node.findMany({
    where: { id: { in: [...new Set(all.map((o) => o.nodeId))] } }, select: nodeSelect,
  })).map((n) => [n.id, n]));
  const history = new Map((all.length === 0 ? [] : await tx.nodeRevision.findMany({
    where: { OR: [...new Map(all.map((o) => [at(o.nodeId, o.revNo), { nodeId: o.nodeId, revNo: o.revNo }])).values()] },
    select: { nodeId: true, revNo: true, memoryId: true, content: true },
  })).map((h) => [at(h.nodeId, h.revNo!), h]));

  const readablePart = (o: CompiledOccurrence): boolean => {
    const node = partRows.get(o.nodeId);
    if (!node || node.memory.deletedAt || !canReadMemory(node.memoryId)) return false;
    const snapshot = history.get(at(o.nodeId, o.revNo));
    return !snapshot || node.revSeq === o.revNo || (!!snapshot.memoryId && canReadMemory(snapshot.memoryId));
  };
  /** The text the compile read at this part, or null when it is no longer stored. */
  const recordedText = (o: CompiledOccurrence): string | null => {
    const node = partRows.get(o.nodeId);
    const text = node?.revSeq === o.revNo ? node.content ?? '' : history.get(at(o.nodeId, o.revNo))?.content;
    return text != null && sha256Hex(text) === o.hash ? text : null;
  };

  // ── The targets: their Agents, base chains and install memories ──
  const targets = prompts.flatMap((p) => (occurrencesOf.has(p.id) ? [recordOf.get(p.id)!] : []));
  const includerMemories = new Set<string>();
  for (const occurrences of occurrencesOf.values()) {
    for (const o of occurrences) {
      const parent = o.parent === null ? undefined : partRows.get(occurrences[o.parent]!.nodeId);
      if (parent) includerMemories.add(parent.memoryId);
    }
  }
  const targetAgentIds = [...new Set(targets.map((t) => t.targetAgentId))];
  const includerAgents = includerMemories.size === 0 ? [] : await tx.agent.findMany({
    where: { systemMemoryId: { in: [...includerMemories] } }, select: { id: true, systemMemoryId: true },
  });
  const chainRoots = [...new Set([...targetAgentIds, ...includerAgents.map((a) => a.id)])];
  const chains = await agentBaseChains(tx, chainRoots);
  const chainAgentIds = [...new Set([...chainRoots, ...[...chains.values()].flat()])];
  const systemMemory = new Map((chainAgentIds.length === 0 ? [] : await tx.agent.findMany({
    where: { id: { in: chainAgentIds } }, select: { id: true, systemMemoryId: true },
  })).map((a) => [a.id, a.systemMemoryId]));
  const agentChain = (agentId: string): string[] =>
    [agentId, ...(chains.get(agentId) ?? [])].map((id) => systemMemory.get(id)).filter((m): m is string => !!m);
  const agentOfMemory = new Map(includerAgents.map((a) => [a.systemMemoryId!, a.id]));
  const appIds = [...new Set(targets.map((t) => t.targetAppId).filter((id): id is string => !!id))];
  const installs = new Map((appIds.length === 0 ? [] : await tx.memory.findMany({
    where: { class: 'system', isInstallMemory: true, appId: { in: appIds }, installOfAgentId: { in: targetAgentIds }, deletedAt: null },
    select: { id: true, appId: true, installOfAgentId: true },
  })).map((m) => [`${m.appId} ${m.installOfAgentId}`, m.id]));

  // ── What each recorded part's address is, then one read of every address ──
  type Ask =
    | { kind: 'source'; memories: Array<{ memoryId: string; loc: string }> }
    | { kind: 'loc'; memories: string[]; loc: string; installFirst: boolean }
    | { kind: 'urn'; urn: string; memoryUrn: string; loc: string };
  const asks = new Map<string, Ask | null>();
  const askKey = (promptId: string, order: number) => `${promptId} ${order}`;
  for (const prompt of prompts) {
    const occurrences = occurrencesOf.get(prompt.id);
    if (!occurrences) continue;
    const record = recordOf.get(prompt.id)!;
    const install = record.targetAppId ? installs.get(`${record.targetAppId} ${record.targetAgentId}`) ?? null : null;
    const targetChain = agentChain(record.targetAgentId);
    for (const o of occurrences) {
      if (o.parent === null) {
        const agentMemory = systemMemory.get(record.targetAgentId);
        const own = install ? [{ memoryId: install, loc: record.targetKind === 'WORKER' ? `boot:workers:${record.targetWorkerId}:source` : 'boot:source' }] : [];
        asks.set(askKey(prompt.id, o.order), {
          kind: 'source',
          memories: record.targetKind === 'WORKER' ? own
            : [...(record.targetKind === 'APP_AGENT' ? own : []), ...(agentMemory ? [{ memoryId: agentMemory, loc: 'boot:source' }] : [])],
        });
        continue;
      }
      const includer = occurrences[o.parent]!;
      const includerNode = partRows.get(includer.nodeId);
      const text = recordedText(includer);
      const tag = includerNode && text !== null && o.position ? tagAt(text, o.position) : null;
      if (!includerNode || !tag) { asks.set(askKey(prompt.id, o.order), null); continue; }
      if (tag.kind === 'urn') {
        try {
          asks.set(askKey(prompt.id, o.order), { kind: 'urn', urn: tag.target, ...splitNodeUrn(tag.target) });
        } catch {
          asks.set(askKey(prompt.id, o.order), null);
        }
        continue;
      }
      const inTargetScope = includerNode.memoryId === install || targetChain.includes(includerNode.memoryId);
      const own = agentOfMemory.get(includerNode.memoryId);
      asks.set(askKey(prompt.id, o.order), {
        kind: 'loc', loc: tag.target, installFirst: inTargetScope && !!install,
        memories: inTargetScope ? [...(install ? [install] : []), ...targetChain] : own ? agentChain(own) : [includerNode.memoryId],
      });
    }
  }

  const urnMemoryUrns = [...new Set([...asks.values()].flatMap((a) => (a?.kind === 'urn' ? [a.memoryUrn] : [])))];
  const memoryByUrn = new Map((urnMemoryUrns.length === 0 ? [] : await tx.memory.findMany({
    where: { urn: { in: urnMemoryUrns } }, select: { id: true, urn: true },
  })).map((m) => [m.urn, m.id]));
  const lookupMemories = new Set<string>();
  const lookupLocs = new Set<string>();
  for (const ask of asks.values()) {
    if (!ask) continue;
    if (ask.kind === 'source') for (const m of ask.memories) { lookupMemories.add(m.memoryId); lookupLocs.add(m.loc); }
    else {
      for (const m of ask.kind === 'loc' ? ask.memories : [memoryByUrn.get(ask.memoryUrn)]) if (m) lookupMemories.add(m);
      lookupLocs.add(ask.loc);
    }
  }
  const live = new Map((lookupMemories.size === 0 ? [] : await tx.node.findMany({
    where: { memoryId: { in: [...lookupMemories] }, loc: { in: [...lookupLocs] }, deletedAt: null, memory: { deletedAt: null } },
    select: nodeSelect,
  })).map((n) => [address(n.memoryId, n.loc), n]));

  const aliases = new Map<string, Promise<Resolved>>();
  const resolve = async (ask: Ask): Promise<Resolved> => {
    if (ask.kind === 'source') {
      const node = ask.memories.map((m) => live.get(address(m.memoryId, m.loc))).find((n) => !!n);
      // A source whose role no longer qualifies refuses the compile, so it is not the recorded one any more.
      return node && isBootPromptSourceRole(node.role) ? { node } : 'none';
    }
    if (ask.kind === 'loc') {
      for (const [i, memoryId] of ask.memories.entries()) {
        const node = live.get(address(memoryId, ask.loc));
        // A base's own boot prompt is never inherited (R8).
        if (!node || ((ask.installFirst ? i >= 2 : i >= 1) && isBootPromptItselfRole(node.role))) continue;
        return { node };
      }
      return 'none';
    }
    const direct = live.get(address(memoryByUrn.get(ask.memoryUrn) ?? '', ask.loc));
    if (direct) return { node: direct };
    // A renamed memory or a moved node: the shared alias rules, once per URN.
    let hit = aliases.get(ask.urn);
    if (!hit) {
      hit = includeUrnTarget(tx, ask.urn).then(async (found): Promise<Resolved> => {
        const node = found ? await tx.node.findUnique({ where: { id: found.id }, select: nodeSelect }) : null;
        return node ? { node } : 'none';
      });
      aliases.set(ask.urn, hit);
    }
    return hit;
  };

  // ── Would the same node give the same revision? ──
  const memo = new IncludeReadMemo();
  const selections = new Map<string, Promise<number | null>>();
  const revisionNow = (node: NodeRow, o: CompiledOccurrence): Promise<number | null> => {
    const settings = effectiveIncludeSettings({
      ...(o.selection.rev === null ? {} : { rev: o.selection.rev }),
      ...(o.selection.approved ? { approved: true } : {}),
      ...(o.selection.signed ? { signed: true } : {}),
    });
    if (settings.rev !== undefined && settings.rev > node.revSeq) return Promise.resolve(null);
    if (!settings.approved && !settings.signed) {
      if (settings.rev === undefined) return Promise.resolve(node.revSeq);
      // A pin whose revision is still stored gives that revision, however many newer ones there are. Stored as the
      // compile's lookup reads it: a snapshot with its text, captured in the node's own memory; else the live revision.
      const snapshot = history.get(at(node.id, o.revNo));
      const stored = snapshot
        ? (snapshot.memoryId === null || snapshot.memoryId === node.memoryId) && snapshot.content !== null
        : node.revSeq === o.revNo;
      if (settings.rev === o.revNo && stored) return Promise.resolve(o.revNo);
    }
    const key = `${node.id} ${settings.rev ?? ''} ${!!settings.approved} ${!!settings.signed}`;
    let hit = selections.get(key);
    if (!hit) {
      hit = selectIncludeRevision(tx, memo, {
        id: node.id, memoryId: node.memoryId, content: node.content, revSeq: node.revSeq,
        memory: { id: node.memoryId, isEncrypted: node.memory.isEncrypted },
      }, settings).then((selected) => selected?.revNo ?? null);
      selections.set(key, hit);
    }
    return hit;
  };

  const changeOf = async (promptId: string, o: CompiledOccurrence): Promise<PartChange> => {
    if (!readablePart(o)) return 'UNKNOWN';
    const node = partRows.get(o.nodeId)!;
    // A compile never takes a retired node, nor anything from an encrypted memory (`assembleBootPrompt`).
    if (node.deletedAt || node.memory.isEncrypted) return 'CHANGED';
    const ask = asks.get(askKey(promptId, o.order));
    const resolved = ask ? await resolve(ask) : 'unverifiable';
    if (resolved === 'none') return 'CHANGED';
    if (resolved !== 'unverifiable' && resolved.node.id !== node.id) {
      return canReadMemory(resolved.node.memoryId) ? 'CHANGED' : 'UNKNOWN';
    }
    if (await revisionNow(node, o) !== o.revNo) return 'CHANGED';
    return resolved === 'unverifiable' ? 'UNKNOWN' : 'UNCHANGED';
  };

  const byId = new Map(prompts.map((p) => [p.id, p]));
  const out: PromptPartChanges[] = [];
  for (const nodeId of asked) {
    if (!byId.has(nodeId)) continue;
    const occurrences = occurrencesOf.get(nodeId);
    const revNo = recordOf.get(nodeId)?.compiledRevNo ?? null;
    if (!occurrences) { out.push({ nodeId, revNo, change: 'UNKNOWN', parts: [] }); continue; }
    const parts: PromptPartChange[] = [];
    // In order, one at a time: the parts share one transaction's connection.
    for (const o of occurrences) {
      parts.push({ order: o.order, parent: o.parent, kind: o.kind, nodeId: o.nodeId, revNo: o.revNo, change: await changeOf(nodeId, o) });
    }
    const change: PartChange = parts.some((p) => p.change === 'CHANGED') ? 'CHANGED'
      : parts.some((p) => p.change === 'UNKNOWN') ? 'UNKNOWN' : 'UNCHANGED';
    out.push({ nodeId, revNo, change, parts });
  }
  return out;
}
