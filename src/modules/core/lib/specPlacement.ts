/**
 * Which memories take no specs: an Agent's own system memory (#6228), a memory that is part of an App, and a personal or
 * private memory (#6248). {@link specRefusalFor} is the one place that says which rule covers a memory.
 *
 * - #6228 (Holger, QEF, answer A): "every spec node, draft or minted: an Agent's memory holds no spec at all". A snapshot
 *   restore rewrites an Agent's memory, and specs are never restored with an Agent (#6225). "An Agent's own system
 *   memory" is class `system` and not an App's install memory (Proposed).
 * - #6248 (Holger, 2026-12-07): "No specs in app and personal memories", for "every memory that is part of an App, and
 *   every personal or private memory". Part of an App is `app_id` set: an App's install memory is, and so is a memory
 *   attached before #5258, whose row kept the App. A memory attached since then has only a link (`AppMemoryLink`) and is
 *   not covered. No memory is under both rules: an Agent's own has no App (`chk_memory_class_app_id`).
 * - A spec node is one tagged `spec`, or with the role `spec` or `spec.*`. Its state (draft, approved) is not asked.
 * - New arrivals only: a live row that is already a spec in that memory may be edited, moved inside it and retagged.
 *   A deleted row is not held, so bringing it back is an arrival.
 *
 * The doors ask after their access, authoring and role-writer gates, so a caller those refuse never learns this answer,
 * and while they hold the memory row (FOR SHARE or stronger): a promotion, and a transfer that changes the class, take it
 * FOR UPDATE before they look for specs, so either they see the writer's spec or the writer sees the new class.
 */
import { GraphQLError } from 'graphql';
import type { Prisma } from '../../../generated/prisma/index.js';
import { deserializeTags } from '../../../shared/integrations/db/provider.js';
import { roleIsOrDescendsFrom } from './governedRole.js';

/** The tag, and the base of the role family, that mark a spec. */
const SPEC_MARKER = 'spec';

export const SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_CODE = 'SPEC_NOT_ALLOWED_IN_AGENT_MEMORY';
/** Fixed text: it names no node and gives no count. */
export const SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_MESSAGE =
  'An Agent\'s system memory cannot hold specs (a node tagged spec, or with the role spec or spec.*): keep them in a knowledge memory.';

/** The code and the wording: Holger, question QNV, answer A (2026-12-16). */
export const SPEC_NOT_ALLOWED_IN_MEMORY_CODE = 'SPEC_NOT_ALLOWED_IN_MEMORY';
/** Fixed text: it names no node and gives no count. */
export const SPEC_NOT_ALLOWED_IN_MEMORY_MESSAGE =
  'This memory can\'t hold specs: it is part of an App, or it is a personal or private memory. Keep specs in a knowledge or group memory that is not part of an App.';

export type SpecPlacementCode = typeof SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_CODE | typeof SPEC_NOT_ALLOWED_IN_MEMORY_CODE;
/** One rule's refusal: its code and its fixed text. */
export interface SpecPlacementRefusal { code: SpecPlacementCode; message: string }

const AGENT_MEMORY_REFUSAL: SpecPlacementRefusal = { code: SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_CODE, message: SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_MESSAGE };
const APP_OR_PERSONAL_REFUSAL: SpecPlacementRefusal = { code: SPEC_NOT_ALLOWED_IN_MEMORY_CODE, message: SPEC_NOT_ALLOWED_IN_MEMORY_MESSAGE };

export function specPlacementError(refusal: SpecPlacementRefusal): GraphQLError {
  return new GraphQLError(refusal.message, { extensions: { code: refusal.code } });
}

/** The fields that make a node a spec, as a row or an input holds them. */
export interface SpecMarkerFields {
  role?: string | null;
  tags?: string[] | string | null;
}

/** Whether a node is a spec: the `spec` tag, or a role in the `spec` family. In step with {@link specNodeWhere}. */
export function isSpecNode(node: SpecMarkerFields): boolean {
  return roleIsOrDescendsFrom(node.role, SPEC_MARKER) || (node.tags != null && deserializeTags(node.tags).includes(SPEC_MARKER));
}

/** {@link isSpecNode} for a query. */
export function specNodeWhere(): Prisma.NodeWhereInput {
  return { OR: [{ tags: { has: SPEC_MARKER } }, { role: SPEC_MARKER }, { role: { startsWith: `${SPEC_MARKER}.` } }] };
}

/** The columns that decide whether a memory takes specs. */
export interface SpecMemoryShape { class: string; isInstallMemory: boolean; appId: string | null }

/** The refusal a spec gets in this memory, or null when the memory takes specs. */
export function specRefusalFor(memory: SpecMemoryShape): SpecPlacementRefusal | null {
  if (memory.class === 'system' && !memory.isInstallMemory) return AGENT_MEMORY_REFUSAL;
  if (memory.appId !== null || memory.class === 'personal' || memory.class === 'private') return APP_OR_PERSONAL_REFUSAL;
  return null;
}

export interface SpecPlacement {
  /** The row before the write, or null for a new node. */
  prior: (SpecMarkerFields & { memoryId: string; deletedAt?: Date | null }) | null;
  /** The row the write leaves. */
  next: SpecMarkerFields & { memoryId: string };
}

/** Whether the write brings a spec into `next.memoryId` that the memory does not hold now. */
export function isSpecArrival({ prior, next }: SpecPlacement): boolean {
  if (!isSpecNode(next)) return false;
  return !(prior && !prior.deletedAt && prior.memoryId === next.memoryId && isSpecNode(prior));
}

/** Refuse a write that brings a spec into a memory that takes none. Reads the memory only for an arrival. */
export async function assertSpecPlacement(tx: Pick<Prisma.TransactionClient, 'memory'>, placement: SpecPlacement): Promise<void> {
  if (!isSpecArrival(placement)) return;
  const memory = await tx.memory.findUnique({ where: { id: placement.next.memoryId }, select: { class: true, isInstallMemory: true, appId: true } });
  const refusal = memory && specRefusalFor(memory);
  if (refusal) throw specPlacementError(refusal);
}

/** {@link assertSpecPlacement} for rows that all move into `memoryId` from another memory: one read of that memory. */
export async function assertSpecsMayEnter(
  tx: Pick<Prisma.TransactionClient, 'memory'>, memoryId: string, rows: readonly SpecMarkerFields[],
): Promise<void> {
  const spec = rows.find(isSpecNode);
  if (spec) await assertSpecPlacement(tx, { prior: null, next: { role: spec.role, tags: spec.tags, memoryId } });
}

/** Refuse to copy `nodes` into a NEW memory of this shape when one of them is a spec: every copy is an arrival. */
export function assertCopiesNoSpec(into: SpecMemoryShape, nodes: readonly SpecMarkerFields[]): void {
  const refusal = specRefusalFor(into);
  if (refusal && nodes.some(isSpecNode)) throw specPlacementError(refusal);
}

/**
 * The refusal for a memory that is about to become `becomes` while it holds a live spec, or null. The caller holds the
 * memory row FOR UPDATE where the answer decides a write.
 */
export async function heldSpecRefusal(
  tx: Pick<Prisma.TransactionClient, 'node'>, memoryId: string, becomes: SpecMemoryShape,
): Promise<SpecPlacementRefusal | null> {
  const refusal = specRefusalFor(becomes);
  if (!refusal) return null;
  const spec = await tx.node.findFirst({ where: { memoryId, deletedAt: null, ...specNodeWhere() }, select: { id: true } });
  return spec ? refusal : null;
}

/** Refuse a memory that holds a live spec: it is about to become an Agent's. The caller holds the memory row. */
export async function assertHoldsNoSpec(tx: Pick<Prisma.TransactionClient, 'node'>, memoryId: string): Promise<void> {
  const refusal = await heldSpecRefusal(tx, memoryId, { class: 'system', isInstallMemory: false, appId: null });
  if (refusal) throw specPlacementError(refusal);
}

/** The MCP text of either refusal (`[spec_not_allowed_in_memory] ...`), or null for any other error. */
export function specPlacementRefusalText(err: unknown): string | null {
  if (!(err instanceof GraphQLError)) return null;
  const refusal = [AGENT_MEMORY_REFUSAL, APP_OR_PERSONAL_REFUSAL].find((r) => r.code === err.extensions?.code);
  return refusal ? `[${refusal.code.toLowerCase()}] ${refusal.message}` : null;
}
