/**
 * A RUNNING scheduled run of an App and its automation's team snapshot grant, for a test of the run arm of a team read
 * (hrn:node:hadronmemory.com:specs:cor:agt:050:23) that calls the real gate (`runMayReadTeam`) instead of replacing
 * it. The rows are the ones the gate reads: the run (RUNNING, of the App and its organization, with no user), its root
 * trigger (a live schedule of the same App) and the grant keyed on that trigger. Every row is one of platform's tables
 * (the two grant tables by ruling QPP, hadron-server#6988), so the helper lives in platform's test folder.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { generateId } from '../../../shared/lib/id.js';
import { testRunAgentId } from './runAgent.js';

export interface ScheduledRun { runId: string; appId: string; scheduleId: string }

/** A live schedule of the App and one RUNNING run it triggered. It holds no grant, so the run arm refuses it. */
export async function seedScheduledRun(db: PrismaClient, app: { id: string; organizationId: string }): Promise<ScheduledRun> {
  const entryNodeUrn = 'hrn:node:team-read-run.example:flows:report';
  const schedule = await db.agentSchedule.create({
    data: { id: generateId(), organizationId: app.organizationId, appId: app.id, name: 'Team read automation', cron: '* * * * *', entryNodeUrn },
    select: { id: true },
  });
  const run = await db.appRun.create({
    data: {
      id: generateId(), organizationId: app.organizationId, appId: app.id, agentId: await testRunAgentId(db, app.organizationId, app.id),
      userId: null, triggerKind: 'SCHEDULE', triggerId: schedule.id, entryNodeUrn, status: 'RUNNING',
    },
    select: { id: true },
  });
  return { runId: run.id, appId: app.id, scheduleId: schedule.id };
}

/** Give the run's automation the team snapshot grant, or revoke every live one it holds. `by` is the acting user's id. */
export async function setTeamSnapshotGrant(db: PrismaClient, run: ScheduledRun, granted: boolean, by: string): Promise<void> {
  if (granted) {
    await db.appAutomationTeamSnapshotGrant.create({ data: { appId: run.appId, triggerKind: 'SCHEDULE', triggerId: run.scheduleId, grantedBy: by } });
  } else {
    await db.appAutomationTeamSnapshotGrant.updateMany({
      where: { appId: run.appId, triggerKind: 'SCHEDULE', triggerId: run.scheduleId, revokedAt: null }, data: { revokedAt: new Date(), revokedBy: by },
    });
  }
}
