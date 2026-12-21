/**
 * A RUNNING scheduled run of an App and its automation's team snapshot grant, for a test of the run arm of a team read
 * (hrn:node:hadronmemory.com:specs:cor:agt:050:23) that calls the real gate (`runMayReadTeam`) instead of replacing
 * it. The rows are the ones the gate reads: the run (RUNNING, of the App and its organization, with no user), its root
 * trigger (a live schedule of the same App) and the grant keyed on that trigger. Every row is one of platform's tables
 * (the two grant tables by ruling QPP, amalit-server#6988), so the helper lives in platform's test folder.
 */
import type { App, PrismaClient } from '../../../generated/prisma/index.js';
import { generateId } from '../../../shared/lib/id.js';
import { testRunAgentId } from './runAgent.js';

export interface ScheduledRun { runId: string; appId: string; scheduleId: string }

/**
 * A live schedule of the App, disabled so no scheduler can claim it (the gate asks only that it is not deleted), and one
 * RUNNING run it triggered. It holds no grant, so the run arm refuses it.
 */
export async function seedScheduledRun(db: PrismaClient, app: Pick<App, 'id' | 'organizationId'>): Promise<ScheduledRun> {
  const { id: appId, organizationId } = app;
  if (!organizationId) throw new Error('seedScheduledRun seeds an organization App');
  const entryNodeUrn = 'hrn:node:team-read-run.example:flows:report';
  const schedule = await db.agentSchedule.create({
    data: { id: generateId(), organizationId, appId, name: 'Team read automation', cron: '* * * * *', enabled: false, entryNodeUrn },
    select: { id: true },
  });
  const run = await db.appRun.create({
    data: {
      id: generateId(), organizationId, appId, agentId: await testRunAgentId(db, organizationId, appId),
      userId: null, triggerKind: 'SCHEDULE', triggerId: schedule.id, entryNodeUrn, status: 'RUNNING',
    },
    select: { id: true },
  });
  return { runId: run.id, appId, scheduleId: schedule.id };
}

const liveGrants = (run: ScheduledRun) => ({ appId: run.appId, triggerKind: 'SCHEDULE', triggerId: run.scheduleId, revokedAt: null });

/**
 * Give the run's automation the team snapshot grant; a second call changes nothing. This writes the grant row directly: it
 * does not go through the grant resolvers and writes no `AppAutomationTeamSnapshotGrantEvent`, so a test of those cannot
 * use it.
 */
export async function grantTeamSnapshot(db: PrismaClient, run: ScheduledRun, grantedByUserId: string): Promise<void> {
  if (await db.appAutomationTeamSnapshotGrant.findFirst({ where: liveGrants(run), select: { id: true } })) return;
  await db.appAutomationTeamSnapshotGrant.create({ data: { appId: run.appId, triggerKind: 'SCHEDULE', triggerId: run.scheduleId, grantedBy: grantedByUserId } });
}

/** Revoke every live grant of the run's automation. Like {@link grantTeamSnapshot}, it writes no grant event. */
export async function revokeTeamSnapshot(db: PrismaClient, run: ScheduledRun, revokedByUserId: string): Promise<void> {
  await db.appAutomationTeamSnapshotGrant.updateMany({ where: liveGrants(run), data: { revokedAt: new Date(), revokedBy: revokedByUserId } });
}
