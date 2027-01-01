import type { AuthContext } from '../../../auth/middleware/auth.js';
import { isPureAppKeyShape } from '../../../auth/lib/auth/pureAppKeyShape.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { listAppInstallations } from '../appInstallations.js';
import { liveShareWhere } from '../../../core/lib/memoryShareEnd.js';
import { memoryIdFilter, type OnlyMemoryIds } from '../../../core/lib/auth/memoryIdScope.js';
import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';
import { isSuspendedHere } from '../../../auth/lib/registry/credentialSuspension.js';

/**
 * #6055 / QCT A: an unbound user-owned App key reads the owner's personal reach within its selected App. #9906: the App key that
 * reads private memory (`hdr_appr_`, `AppKey.readsPrivateMemory`) reads, in addition, the owner's private memory of the same scope
 * while its conditions hold. The one rule the gate asks (`personalKeyReach`): the row gate, the readable sets and the lists all read
 * it here, so no surface has a branch of its own.
 */
export async function personalAppKeyReadIds(db: DbClient, auth: AuthContext, onlyId?: OnlyMemoryIds): Promise<string[]> {
  const personal = await personalOnlyReadIds(db, auth, onlyId);
  const priv = await privateAppKeyReadIds(db, auth, onlyId);
  return priv.length ? [...personal, ...priv] : personal;
}

/**
 * amalit-server#9906 (cor:dmo:060:20, Xabat's rulings 3 to 6 and Riana's F1, F4, F5): the owner's private memory that the
 * private-reading App key reads, read from the database on every call (nothing is taken from the context a transport keeps open,
 * and nothing is kept past the request). It is empty unless ALL hold:
 * - the caller is a pure App key (no person, no bound session, no run, no impersonation) and its row is live, not revoked, and is of
 *   this flavour;
 * - the App is a person's own (not an organization's), not deleted or uninstalled, and the key was made by that person: a key whose
 *   creator is not the App's owner (an App handed on, a legacy row with no creator) reads nothing;
 * - the owner is live (not deleted, not suspended here);
 * - the owner is the App's only member: a row of any other person ends it, and a removed member leaves no row, so it returns.
 * What it names is narrower than the personal reach: the owner's OWN rows of class `private`, not encrypted (the key holder has no
 * key to one), made in this App or outside any App (the #6121 rule for personal memory); never another App's, never a share.
 */
export async function privateAppKeyReadIds(db: DbClient, auth: AuthContext, onlyId?: OnlyMemoryIds): Promise<string[]> {
  // The context may only SKIP the read, never grant: a key's flavour is fixed when it is made (nothing writes the column), so a context
  // that does not say `readOnlyKey` is of an ordinary key and costs the ordinary key, the host poller's above all, no query. What the
  // key reads is still judged from its row below (Riana F1), and the row must say the flavour.
  if (auth.readOnlyKey !== true) return [];
  if (!auth.appId || !auth.appKeyId || !isPureAppKeyShape(auth) || isRunPrincipal(auth) || auth.requestSession?.refused || auth.requestSession?.sessionId) return [];
  const key = await db.appKey.findFirst({
    where: { id: auth.appKeyId, appId: auth.appId, revokedAt: null, readsPrivateMemory: true },
    select: { createdBy: true, app: { select: { ownerUserId: true, organizationId: true, deletedAt: true, uninstalledAt: true } } },
  });
  const owner = key?.app.ownerUserId;
  if (!key || !owner || key.app.organizationId !== null /* redundant with !owner (chk_app_owner_xor); kept so the rule names what it means */ || key.app.deletedAt || key.app.uninstalledAt || key.createdBy !== owner) return [];
  const [person, others] = await Promise.all([
    db.user.findFirst({ where: { id: owner, deletedAt: null }, select: { registrySuspendedAt: true, localSuspendedAt: true } }),
    db.appMember.count({ where: { appId: auth.appId, userId: { not: owner } } }),
  ]);
  if (!person || isSuspendedHere(person) || others > 0) return [];
  const installations = await listAppInstallations(db, auth.appId);
  const rows = await db.memory.findMany({
    where: {
      ...(onlyId ? { id: memoryIdFilter(onlyId) } : {}),
      class: 'private', userId: owner, deletedAt: null, isEncrypted: false,
      OR: [
        { appId: auth.appId },
        { appId: null, userMemoryOfAgentId: null },
        { appId: null, userMemoryOfAgentId: { in: installations.map(row => row.agentId) } },
      ],
    },
    select: { id: true },
  });
  return rows.map(r => r.id);
}

async function personalOnlyReadIds(db: DbClient, auth: AuthContext, onlyId?: OnlyMemoryIds): Promise<string[]> {
  if (!auth.appId || !auth.appKeyId || !isPureAppKeyShape(auth) || isRunPrincipal(auth) || auth.requestSession?.refused || auth.requestSession?.sessionId) return [];
  const appId = auth.appId;
  const app = await db.app.findFirst({ where: { id: appId, deletedAt: null, uninstalledAt: null, organizationId: null, ownerUserId: { not: null } }, select: { ownerUserId: true } });
  const owner = app?.ownerUserId;
  if (!owner) return [];
  const installations = await listAppInstallations(db, appId);
  const scope = {
    ...(onlyId ? { id: memoryIdFilter(onlyId) } : {}),
    OR: [
      { appId },
      { appId: null, userMemoryOfAgentId: null },
      { appId: null, userMemoryOfAgentId: { in: installations.map(row => row.agentId) } },
    ],
  };
  const liveShare = await liveShareWhere(db); // #6561: a share past its end time reaches nothing
  const [owned, shares, memberships] = await Promise.all([
    db.memory.findMany({ where: { ...scope, class: 'personal', userId: owner, deletedAt: null }, select: { id: true } }),
    db.memoryShare.findMany({ where: { granteeId: owner, ...liveShare, memory: { ...scope, class: 'personal', deletedAt: null } }, select: { memory: { select: { id: true, organizationId: true } } } }),
    db.orgMember.findMany({ where: { userId: owner, ...LIVE_ORG_MEMBERSHIP }, select: { organizationId: true } }),
  ]);
  const orgs = new Set(memberships.map(m => m.organizationId));
  return [...new Set([...owned.map(m => m.id), ...shares.filter(s => s.memory.organizationId === null || orgs.has(s.memory.organizationId)).map(s => s.memory.id)])];
}
