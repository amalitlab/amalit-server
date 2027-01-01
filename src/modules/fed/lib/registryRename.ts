/**
 * amalit-server#8930 (S6, QAMM) — the server's operator renames the root of an account whose name the registry refuses, LOCALLY ONLY: it reserves, confirms and
 * reports nothing. It is the one exception to QJV (an administrator does not change someone's handle) and it covers only a name the preflight lists.
 *
 * It checks the owner's current name the way the preflight does (one `names/check` call, or the `tmp-` rule) and refuses unless that name would be listed. The
 * person is told their new handle by the mail S3b sends when a root is replaced (`sendRootNotice`); for an organization, its owners with an address. With no
 * address nothing is sent. A principal that has a receipt is refused: its rename is a normal rename (S4).
 */
import { randomBytes } from 'node:crypto';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';
import { handleCandidates, normalizeHandleOrNull, userUrn } from '../../auth/lib/userHandle.js';
import { isTmpRoot } from '../../auth/lib/principal/mintPrincipal.js';
import { renameOrganizationRootInTx } from '../../auth/lib/org/renameOrganizationRoot.js';
import { renameUserHandleInTx } from '../../auth/lib/user/renameUserHandle.js';
import { checkNamesPaced, type PreflightDeps } from './registryPreflight.js';
import { ownerEmails, tell } from './reportOpenClaim.js';

export type RenameRefusal = 'island' | 'not-found' | 'has-receipt' | 'open-claim' | 'not-listed' | 'new-name-refused' | 'no-name';

export class RegistryRenameRefused extends Error {
  constructor(readonly why: RenameRefusal) {
    super(`The rename is refused: ${why}.`);
    this.name = 'RegistryRenameRefused';
  }
}

export type RenameTarget = { principalId: string } | { userId: string } | { orgId: string };

export interface Renamed {
  kind: 'user' | 'org';
  oldName: string;
  newName: string;
}

interface Resolved {
  kind: 'user' | 'org';
  ownerId: string;
  principalId: string | null;
  /** The name as the preflight reads it: the principal's, else the stored handle or urn lower-cased. */
  name: string;
  /** False when a stored handle is not URN-legal: such an account is not refused, it gets a generated handle. */
  nameLegal: boolean;
}

async function resolve(db: PrismaClient, target: RenameTarget): Promise<Resolved> {
  if ('principalId' in target) {
    const principal = await db.principal.findUnique({ where: { id: target.principalId }, select: { id: true, name: true, kind: true, status: true } });
    if (!principal || principal.status !== 'active' || (principal.kind !== 'user' && principal.kind !== 'org')) throw new RegistryRenameRefused('not-found');
    if (principal.kind === 'user') {
      const user = await db.user.findFirst({ where: { principalId: principal.id, deletedAt: null }, select: { id: true } });
      if (!user) throw new RegistryRenameRefused('not-found');
      return { kind: 'user', ownerId: user.id, principalId: principal.id, name: principal.name, nameLegal: true };
    }
    const org = await db.organization.findFirst({ where: { principalId: principal.id, deletedAt: null }, select: { id: true } });
    if (!org) throw new RegistryRenameRefused('not-found');
    return { kind: 'org', ownerId: org.id, principalId: principal.id, name: principal.name, nameLegal: true };
  }
  if ('userId' in target) {
    const user = await db.user.findFirst({ where: { id: target.userId, deletedAt: null }, select: { id: true, handle: true, principalId: true, principal: { select: { name: true } } } });
    if (!user) throw new RegistryRenameRefused('not-found');
    return { kind: 'user', ownerId: user.id, principalId: user.principalId, name: user.principal?.name ?? user.handle.toLowerCase(), nameLegal: user.principalId ? true : userUrn(user.handle) !== null };
  }
  const org = await db.organization.findFirst({ where: { id: target.orgId, deletedAt: null }, select: { id: true, urn: true, principalId: true, principal: { select: { name: true } } } });
  if (!org) throw new RegistryRenameRefused('not-found');
  return { kind: 'org', ownerId: org.id, principalId: org.principalId, name: org.principal?.name ?? org.urn.toLowerCase(), nameLegal: true };
}

/** No receipt and no open claim: run before the checks, and again in the transaction that holds the owner's row (a claim or a receipt can land in between). */
async function assertNoReceiptOrClaim(db: Pick<PrismaClient, 'registryReceipt' | 'registryClaim'>, principalId: string | null): Promise<void> {
  if (!principalId) return;
  if (await db.registryReceipt.findUnique({ where: { principalId }, select: { principalId: true } })) throw new RegistryRenameRefused('has-receipt');
  if (await db.registryClaim.findFirst({ where: { OR: [{ principalId }, { previousPrincipalId: principalId }] }, select: { id: true } })) throw new RegistryRenameRefused('open-claim');
}

async function newNameFor(db: PrismaClient, who: Resolved, to: string | undefined, deps: PreflightDeps): Promise<string> {
  const free = async (name: string) => (await checkNamesPaced([name], deps)).get(name) === null;
  if (to !== undefined) {
    const name = to.trim().toLowerCase();
    if (!name || !(await free(name))) throw new RegistryRenameRefused('new-name-refused');
    return name;
  }
  const seed = who.name.replace(/^(tmp-)+/, '');
  if (who.kind === 'user') {
    for await (const candidate of handleCandidates(db, { seeds: [seed] })) {
      if (await free(candidate)) return candidate;
    }
    throw new RegistryRenameRefused('no-name');
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = `${(seed || 'org').slice(0, 40)}-${randomBytes(4).toString('hex')}`;
    if (!isTmpRoot(candidate) && (await db.principal.findUnique({ where: { name: candidate }, select: { id: true } })) === null && (await free(candidate))) return candidate;
  }
  throw new RegistryRenameRefused('no-name');
}

export async function renameRefusedRoot(db: PrismaClient, target: RenameTarget, opts: PreflightDeps & { to?: string; /** A seam for a test: runs after the checks, before the transaction. */ beforeRename?: () => Promise<void> } = {}): Promise<Renamed> {
  if (!activeRegistryConfig()) throw new RegistryRenameRefused('island');
  const who = await resolve(db, target);
  await assertNoReceiptOrClaim(db, who.principalId);
  // The preflight's own check, again, so that this changes only a name the preflight would list.
  if (!who.nameLegal) throw new RegistryRenameRefused('not-listed');
  if (!(await checkNamesPaced([who.name], opts)).get(who.name)) throw new RegistryRenameRefused('not-listed');

  const newName = await newNameFor(db, who, opts.to, opts);
  await opts.beforeRename?.();
  if (who.kind === 'user') {
    const user = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${who.ownerId} FOR UPDATE`;
      const row = await tx.user.findFirst({ where: { id: who.ownerId, deletedAt: null }, select: { handle: true, principalId: true, email: true } });
      if (!row || row.principalId !== who.principalId) throw new RegistryRenameRefused('not-found');
      await assertNoReceiptOrClaim(tx, who.principalId);
      await renameUserHandleInTx(tx, { userId: who.ownerId, oldHandle: normalizeHandleOrNull(row.handle), oldPrincipalId: row.principalId, newHandle: newName });
      return row;
    });
    await tell(user.email ? [user.email] : [], { kind: 'replaced', of: 'handle', oldName: who.name, newName });
    return { kind: 'user', oldName: who.name, newName };
  }
  const org = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${who.ownerId} FOR UPDATE`;
    const row = await tx.organization.findFirst({ where: { id: who.ownerId, deletedAt: null }, select: { urn: true, name: true, principalId: true } });
    if (!row || row.principalId !== who.principalId) throw new RegistryRenameRefused('not-found');
    await assertNoReceiptOrClaim(tx, who.principalId);
    await renameOrganizationRootInTx(tx, { organizationId: who.ownerId, oldUrn: row.urn, oldPrincipalId: row.principalId, newUrn: newName, data: { urn: newName }, actor: null });
    return row;
  });
  await tell(await ownerEmails(db, who.ownerId), { kind: 'replaced', of: 'organization', oldName: who.name, newName, organizationName: org.name });
  return { kind: 'org', oldName: who.name, newName };
}
