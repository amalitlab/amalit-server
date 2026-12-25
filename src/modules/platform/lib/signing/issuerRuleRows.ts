/**
 * #8417 item 2 (hrn:node:hadronmemory.com:specs:cor:acl:140:04, :07; Holger QAAX = all): the rows the issuer rule reads that the
 * signing COMPLETION holds, beside the signer's App and organization memberships (`lockAppManagerMemberships`, #8365).
 *
 * The issuer rule (`mayIssue` -> `requireActionIssuer`, `grants/issuers.ts`) is judged under the completion's locks, so every row
 * it reads is held, or a change to it that commits after the judgement but before the activation lets a signer who stopped being
 * the issuer activate the grant. What each rule reads (the grant's stored values name the rest):
 *
 *   rule                                   reads                                                              held here
 *   APP_MANAGER, APP_MANAGER_OWN_RIGHT     the App; its owner-role app_members row; the org ADMIN/OWNER       #8365 (App anchor, both
 *                                          row of the App's organization                                      membership rows)
 *                                          `sourceNode`: each node, its memory and, for an Agent's system
 *                                          memory, the Agent and the signer's org_members row in the Agent's  nodes, memories, agents,
 *                                          organization (`managesGrantMemory`)                                that org_members row
 *   MEMORY_READ_APPROVER (form b),         `memory`: each named memory and, as above, its Agent; for any      memories, agents, the
 *   MEMORY_WRITE_APPROVER                  other class the signer's org_members row in the memory's           org_members row of the
 *                                          organization (`requireMemoryManageAccess`)                         memory's / Agent's org
 *   MEMORY_READ_APPROVER (form a)          the signer's org_members row in the App's organization             #8365
 *   SECRET_READ_CLIENT                     the secret row, its newest version and its events (written under   the secret row, as the
 *                                          the secret row's lock), the App and the signer's participant       reveal path always held it
 *                                          rows                                                               (now `secret.use` too)
 *   APP_SCHEDULE_ADMIN, APP_WEBHOOK_ADMIN  the App and the org ADMIN row                                      #8365
 *
 * The signer's `users` row and the App's, its organization's and (a user-owned App's) owner's rows are the authority anchors
 * `withAuthorizedTx` holds shared. An organization other than the App's that a named memory or Agent belongs to is anchored too
 * (`issuerRuleOrgs`, called before the transaction opens), so a door that DELETES a membership there takes that anchor
 * exclusive first, as it does for the App's own; a role CHANGE takes it shared and is ordered by the row lock below.
 *
 * Lock order, after the anchors: memories, agents, nodes (each ascending id), the signer's org_members rows ascending by
 * organization, then the grant. The memory rows come before the node rows, as in every node writer (A -> C -> P -> M -> N,
 * nodeSubtreeMove.ts, #1777): a node is named, so its memory is read unlocked first, the memory is locked, then the node is
 * locked and read again; a node that has moved to another memory meanwhile is not covered, and the ceremony is refused. A decline holds none of these (QAAV = A: it activates nothing, so an unlocked decline cannot
 * grant authority); the selection decline keeps only what its shared `lockPrefix` holds for both.
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { PLATFORM_ACTIONS, type IssuerRuleKey } from '../grants/actions.js';

/** The two fields of a grant row the issuer rule's inputs are named from. */
export interface IssuerRuleGrant { action: string; action_values: unknown }

/** What the grants' stored values name, by what the rule reads. Empty for a rule that reads only the App and its memberships. */
export interface IssuerRuleNames { nodeIds: string[]; memoryIds: string[]; secretIds: string[] }

const MANAGER_RULES: ReadonlySet<IssuerRuleKey> = new Set<IssuerRuleKey>(['APP_MANAGER', 'APP_MANAGER_OWN_RIGHT']);
const MEMORY_RULES: ReadonlySet<IssuerRuleKey> = new Set<IssuerRuleKey>(['MEMORY_READ_APPROVER', 'MEMORY_WRITE_APPROVER']);

const strings = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string' && x !== '*');
const valueOf = (values: unknown, name: string): unknown =>
  values && typeof values === 'object' && !Array.isArray(values) ? (values as Record<string, unknown>)[name] : undefined;

/** The issuer rule key of an action, or undefined for an unknown one (it has no issuer: nothing to hold). */
export const issuerRuleOf = (action: string): IssuerRuleKey | undefined => PLATFORM_ACTIONS.find((a) => a.name === action)?.issuerRule;

/** Is this a grant whose issuer rule reads a secret (the read-client rule)? */
export const readsSecret = (action: string): boolean => issuerRuleOf(action) === 'SECRET_READ_CLIENT';

/** The ids the grants' stored values name for their issuer rules. Pure. */
export function issuerRuleNames(grants: readonly IssuerRuleGrant[]): IssuerRuleNames {
  const nodeIds = new Set<string>(); const memoryIds = new Set<string>(); const secretIds = new Set<string>();
  for (const g of grants) {
    const rule = issuerRuleOf(g.action);
    if (!rule) continue;
    if (MANAGER_RULES.has(rule)) for (const id of strings(valueOf(g.action_values, 'sourceNode'))) nodeIds.add(id);
    if (MEMORY_RULES.has(rule)) for (const id of strings(valueOf(g.action_values, 'memory'))) memoryIds.add(id);
    if (rule === 'SECRET_READ_CLIENT') for (const id of strings(valueOf(g.action_values, 'secret'))) secretIds.add(id);
  }
  return { nodeIds: [...nodeIds].sort(), memoryIds: [...memoryIds].sort(), secretIds: [...secretIds].sort() };
}

/** True when two grant rows name the same issuer-rule inputs: the locks taken for one cover the other. */
export function sameIssuerInputs(a: IssuerRuleGrant, b: IssuerRuleGrant): boolean {
  return a.action === b.action && JSON.stringify(issuerRuleNames([a])) === JSON.stringify(issuerRuleNames([b]));
}

type Reader = Pick<PrismaClient, '$queryRawUnsafe'> | Pick<Prisma.TransactionClient, '$queryRawUnsafe'>;
type NodeRow = { id: string; memory_id: string };
type MemoryRow = { id: string; class: string; organization_id: string | null };
type AgentRow = { id: string; organization_id: string | null };

/**
 * The organizations the named nodes' and memories' rows lead to: the memory's own, and its Agent's when it is a system memory.
 * With `lock`, the rows are held in the order memories, agents, nodes; `moved` is true when a named node is no longer in the
 * memory it was named from, so the rows held do not cover it.
 */
async function orgsOf(db: Reader, names: IssuerRuleNames, lock: boolean): Promise<{ orgIds: string[]; moved: boolean }> {
  const share = lock ? 'FOR SHARE' : '';
  const orgs = new Set<string>();
  const memoryIds = new Set(names.memoryIds);
  const nodeMemory = new Map<string, string>();
  if (names.nodeIds.length > 0) {
    // Unlocked: it only NAMES the memories to lock first. A lock on the node comes after them.
    const nodes = await db.$queryRawUnsafe<NodeRow[]>(`SELECT id, memory_id FROM nodes WHERE id = ANY($1::text[]) ORDER BY id`, names.nodeIds);
    for (const n of nodes) { memoryIds.add(n.memory_id); nodeMemory.set(n.id, n.memory_id); }
  }
  if (memoryIds.size === 0) return { orgIds: [], moved: false };
  const sorted = [...memoryIds].sort();
  const memories = await db.$queryRawUnsafe<MemoryRow[]>(
    `SELECT id, class, organization_id FROM memories WHERE id = ANY($1::text[]) ORDER BY id ${share}`, sorted);
  for (const m of memories) if (m.organization_id) orgs.add(m.organization_id);
  const systemIds = memories.filter((m) => m.class === 'system').map((m) => m.id);
  if (systemIds.length > 0) {
    const agents = await db.$queryRawUnsafe<AgentRow[]>(
      `SELECT id, organization_id FROM agents WHERE system_memory_id = ANY($1::text[]) AND deleted_at IS NULL ORDER BY id ${share}`, systemIds);
    for (const a of agents) if (a.organization_id) orgs.add(a.organization_id);
  }
  let moved = false;
  if (lock && nodeMemory.size > 0) {
    const held = await db.$queryRawUnsafe<NodeRow[]>(`SELECT id, memory_id FROM nodes WHERE id = ANY($1::text[]) ORDER BY id FOR SHARE`, names.nodeIds);
    moved = held.some((n) => nodeMemory.get(n.id) !== n.memory_id) || held.length !== nodeMemory.size;
  }
  return { orgIds: [...orgs].sort(), moved };
}

/**
 * Unlocked, before the transaction opens: the organizations of the nodes' and memories' rows the grants name, other than the
 * App's own and only the live ones, as authority anchors to take with the App's. It authorizes nothing; everything is read again
 * under the locks ({@link lockIssuerRuleRows} refuses a row that has since led to an organization nobody anchored).
 */
export async function issuerRuleOrgs(db: PrismaClient, grants: readonly IssuerRuleGrant[], appOrgId: string | null): Promise<string[]> {
  const { orgIds } = await orgsOf(db, issuerRuleNames(grants), false);
  const other = orgIds.filter((id) => id !== appOrgId);
  if (other.length === 0) return [];
  const live = await db.organization.findMany({ where: { id: { in: other }, deletedAt: null }, select: { id: true } });
  return live.map((o) => o.id).sort();
}

/**
 * Under the completion's locks, after the App and org membership rows and before the grant: hold the rows the grants' issuer
 * rules read beyond them (see the table above). `anchoredOrgIds` are the organizations `issuerRuleOrgs` named; a live
 * organization these rows now lead to that is not among them (a memory moved, an Agent re-homed since the unlocked read), or a
 * named node that is no longer in the memory it was named from, returns false, and the caller refuses the ceremony rather than judge on rows it does not hold.
 */
export async function lockIssuerRuleRows(
  tx: Prisma.TransactionClient, signerId: string, grants: readonly IssuerRuleGrant[], appOrgId: string | null, anchoredOrgIds: readonly string[],
): Promise<boolean> {
  const names = issuerRuleNames(grants);
  const { orgIds, moved } = await orgsOf(tx, names, true);
  if (moved) return false;
  const others = orgIds.filter((id) => id !== appOrgId);
  if (others.length === 0) return true;
  const live = (await tx.organization.findMany({ where: { id: { in: others }, deletedAt: null }, select: { id: true } })).map((o) => o.id).sort();
  if (live.some((id) => !anchoredOrgIds.includes(id))) return false;
  if (live.length > 0) {
    await tx.$queryRaw`SELECT user_id FROM org_members WHERE user_id = ${signerId} AND organization_id = ANY(${live}::text[]) ORDER BY organization_id FOR SHARE`;
  }
  return true;
}
