/**
 * #9675 (cor:dmo:140:01, :05; Holger's QARK, answer a, 2026-12-30): who the App's FIRST default deciders are, when the first
 * question asked by App makes the log "Questions" and the App has no list yet. ONE function, so the rule changes in one place.
 *
 *   - an App a person owns: that person;
 *   - an organization's App: its members with the owner role (the same rows that manage the App), at most 20, earliest first;
 *     when there are none, the person who created the App, if they are still a live member of the organization.
 *
 * The caller keeps only those who can write the log's memory (a decider is a user who can), and refuses the ask when none is left.
 * The asker has no say here: the list is read from the App's own rows, never from the ask, because default deciders also decide a
 * question that grants an authorization (QAQW a).
 */
import type { Prisma } from '../../../../generated/prisma/index.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { ownerRolesOfApp } from '../auth/appManagement.js';
import { MAX_APP_DECIDERS } from './appDeciders.js';

type Reader = Pick<Prisma.TransactionClient, 'appMember' | 'orgMember' | 'user'>;

export interface FirstDeciderApp {
  id: string;
  organizationId: string | null;
  ownerUserId: string | null;
  createdBy: string | null;
}

/**
 * The candidates in order, each a live user, before the write check. `canDecide` is that check (a decider is a user who can write
 * the log's memory); the first {@link MAX_APP_DECIDERS} who pass are the list, in the order below. Empty when nobody qualifies.
 */
export async function firstDeciders(
  db: Reader,
  app: FirstDeciderApp,
  canDecide: (userId: string) => Promise<boolean>,
): Promise<string[]> {
  const live = (userId: string) => db.user.findFirst({ where: { id: userId, deletedAt: null }, select: { id: true } });
  const keep = async (ids: readonly string[]): Promise<string[]> => {
    const out: string[] = [];
    for (const id of ids) {
      if (out.length === MAX_APP_DECIDERS) break;
      if ((await live(id)) && (await canDecide(id))) out.push(id);
    }
    return out;
  };
  if (app.ownerUserId !== null) return keep([app.ownerUserId]);
  const owners = await db.appMember.findMany({
    where: ownerRolesOfApp(app),
    orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
    select: { userId: true },
  });
  const fromOwners = await keep([...new Set(owners.map((o) => o.userId))]);
  if (fromOwners.length > 0 || app.organizationId === null || app.createdBy === null) return fromOwners;
  const creator = await db.orgMember.findFirst({
    where: { organizationId: app.organizationId, userId: app.createdBy, ...LIVE_ORG_MEMBERSHIP },
    select: { userId: true },
  });
  return creator ? keep([creator.userId]) : [];
}
