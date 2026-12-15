/**
 * #6228 — an Agent's own system memory holds no specs.
 *
 * The owner's ruling (Holger, QEF, answer A): "every spec node, draft or minted: an Agent's memory holds no spec at
 * all". A snapshot restore rewrites an Agent's memory, and specs are never restored with an Agent (#6225).
 *
 * - A spec node is one tagged `spec`, or with the role `spec` or `spec.*`. Its state (draft, approved) is not asked.
 * - "An Agent's own system memory" is class `system` and not an App's install memory (Proposed, #6228).
 * - New arrivals only: a live row that is already a spec in that memory may be edited, moved inside it and retagged.
 *   A deleted row is not held, so bringing it back is an arrival.
 *
 * The doors ask after their access, authoring and role-writer gates, so a caller those refuse never learns this answer,
 * and while they hold the memory row (FOR SHARE or stronger): a promotion takes it FOR UPDATE before it looks for specs,
 * so either the promotion sees the writer's spec or the writer sees class `system`.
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

export function specNotAllowedInAgentMemoryError(): GraphQLError {
  return new GraphQLError(SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_MESSAGE, { extensions: { code: SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_CODE } });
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

/** Whether a memory is an Agent's own system memory, not an App's install memory. */
export function isAgentOwnMemory(memory: { class: string; isInstallMemory: boolean }): boolean {
  return memory.class === 'system' && !memory.isInstallMemory;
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

/** Refuse a write that brings a spec into an Agent's own system memory. Reads the memory only for an arrival. */
export async function assertSpecPlacement(tx: Pick<Prisma.TransactionClient, 'memory'>, placement: SpecPlacement): Promise<void> {
  if (!isSpecArrival(placement)) return;
  const memory = await tx.memory.findUnique({ where: { id: placement.next.memoryId }, select: { class: true, isInstallMemory: true } });
  if (memory && isAgentOwnMemory(memory)) throw specNotAllowedInAgentMemoryError();
}

/** Refuse a memory that holds a live spec: it is about to become an Agent's. The caller holds the memory row. */
export async function assertHoldsNoSpec(tx: Pick<Prisma.TransactionClient, 'node'>, memoryId: string): Promise<void> {
  const spec = await tx.node.findFirst({ where: { memoryId, deletedAt: null, ...specNodeWhere() }, select: { id: true } });
  if (spec) throw specNotAllowedInAgentMemoryError();
}

/** The MCP text of this refusal (`[spec_not_allowed_in_agent_memory] ...`), or null for any other error. */
export function specPlacementRefusalText(err: unknown): string | null {
  if (!(err instanceof GraphQLError) || err.extensions?.code !== SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_CODE) return null;
  return `[${SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_CODE.toLowerCase()}] ${SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_MESSAGE}`;
}
