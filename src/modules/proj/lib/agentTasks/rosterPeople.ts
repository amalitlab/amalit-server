/**
 * #7038 (cor:agt:050:14 and :15, Exceptions; Holger R5 2026-11-09, QQE and QQF 2026-12-17): the team report's people.
 *
 * One entry per PERSON who is the assignee of at least one open task of the App, with those tasks and their age. It is
 * the only place a person's late task shows, because a person-assigned task raises no stall alarm (#3775).
 *
 * - A person's task has `assignee_user_id` set; a task has one assignee at most (`chk_agent_tasks_shape`), so no worker test is needed.
 * - Open = pending or started (a backlog task has no assignee, cor:agt:050:02). A blocked task counts and says so.
 * - Age counts from when the task was assigned to that person, so a reassignment starts it again (QQE, answer A):
 *   `since` = `assigned_at`. It is never null for an assigned task: `chk_agent_tasks_shape` refuses a row with an assignee and
 *   no `assigned_at` (prisma/agent-task-invariants.sql), and the create path stamps it (a test pins both), so no open task of a
 *   person drops out or gets a null `since`. `ageSeconds` runs from `since` to the roster's `asOf`, in whole seconds, never
 *   negative.
 * - Bounds (cor:api:120:04): people oldest task first (ties by user id), at most {@link ROSTER_PEOPLE_CAP}; each person's
 *   tasks in the same order, at most {@link ROSTER_PERSON_TASKS_CAP}. A cut sets its flag and the full counts ride along.
 * - A person no longer a member of the App's organization is listed while the task is open, `formerMember: true`
 *   (QQF, answer A). A person-owned App has no organization, so nobody is a former member there.
 *
 * The CALLER decides who may read this (`mayReadAppTasks`, as for `currentTask`): this loader reads and projects, it never
 * admits. Returned fields are the person's id, handle and (behind the #384 name gate) name: never an email.
 */
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';

export const ROSTER_PEOPLE_CAP = 50;
export const ROSTER_PERSON_TASKS_CAP = 20;

export type RosterPersonTask = {
  taskId: string; handle: string | null; title: string; status: 'pending' | 'started'; blocked: boolean;
  since: Date; ageSeconds: number;
};
export type RosterPerson = {
  userId: string; handle: string | null; name: string | null; formerMember: boolean;
  openTaskCount: number; tasksTruncated: boolean; tasks: RosterPersonTask[];
};
export type RosterPeople = { people: RosterPerson[]; peopleTotal: number; peopleTruncated: boolean };

type Db = PrismaClient | Prisma.TransactionClient;
type Row = {
  userId: string; peopleTotal: bigint; openTaskCount: bigint; taskId: string; handle: string | null; title: string;
  status: 'pending' | 'started'; blocked: boolean; since: Date;
};

/** Who is shown a person's name: the caller's own #384 gate, passed in so this loader reads no request context. */
export type NameGate = (userIds: string[]) => Promise<Set<string>>;

export async function loadRosterPeople(
  db: Db,
  app: { id: string; organizationId: string | null },
  asOf: Date,
  nameVisible: NameGate,
): Promise<RosterPeople> {
  // One statement: the people (ranked by their oldest open task, cut at the cap), then their tasks (cut per person).
  const rows = await db.$queryRaw<Row[]>`
    WITH open_tasks AS (
      SELECT id, handle, title, status, blocked, assignee_user_id AS user_id, assigned_at AS since
      FROM agent_tasks
      WHERE app_id = ${app.id} AND status IN ('pending', 'started')
        AND assignee_user_id IS NOT NULL
    ), people AS (
      SELECT user_id, MIN(since) AS oldest, COUNT(*) AS open_count, COUNT(*) OVER () AS people_total
      FROM open_tasks GROUP BY user_id
      ORDER BY MIN(since), user_id
      LIMIT ${ROSTER_PEOPLE_CAP}
    ), ranked AS (
      SELECT t.*, ROW_NUMBER() OVER (PARTITION BY t.user_id ORDER BY t.since, t.id) AS rn
      FROM open_tasks t JOIN people p ON p.user_id = t.user_id
    )
    SELECT p.user_id AS "userId", p.people_total AS "peopleTotal", p.open_count AS "openTaskCount",
           r.id AS "taskId", r.handle, r.title, r.status, r.blocked, r.since
    FROM people p JOIN ranked r ON r.user_id = p.user_id AND r.rn <= ${ROSTER_PERSON_TASKS_CAP}
    ORDER BY p.oldest, p.user_id, r.since, r.id`;
  if (rows.length === 0) return { people: [], peopleTotal: 0, peopleTruncated: false };

  const userIds = [...new Set(rows.map((r) => r.userId))];
  const [users, members, names] = await Promise.all([
    db.user.findMany({ where: { id: { in: userIds }, deletedAt: null }, select: { id: true, handle: true, name: true } }),
    app.organizationId
      ? db.orgMember.findMany({ where: { organizationId: app.organizationId, userId: { in: userIds }, ...LIVE_ORG_MEMBERSHIP }, select: { userId: true } })
      : Promise.resolve(null),
    nameVisible(userIds),
  ]);
  const userOf = new Map(users.map((u) => [u.id, u]));
  const memberIds = members ? new Set(members.map((m) => m.userId)) : null;

  const people = new Map<string, RosterPerson>();
  for (const r of rows) {
    let person = people.get(r.userId);
    if (!person) {
      const u = userOf.get(r.userId);
      const open = Number(r.openTaskCount);
      person = {
        userId: r.userId, handle: u?.handle ?? null, name: u && names.has(u.id) ? (u.name || null) : null,
        formerMember: memberIds ? !memberIds.has(r.userId) : false,
        openTaskCount: open, tasksTruncated: open > ROSTER_PERSON_TASKS_CAP, tasks: [],
      };
      people.set(r.userId, person);
    }
    person.tasks.push({
      taskId: r.taskId, handle: r.handle, title: r.title, status: r.status, blocked: r.blocked, since: r.since,
      ageSeconds: Math.max(0, Math.floor((asOf.getTime() - r.since.getTime()) / 1000)),
    });
  }
  const peopleTotal = Number(rows[0]!.peopleTotal);
  return { people: [...people.values()], peopleTotal, peopleTruncated: peopleTotal > ROSTER_PEOPLE_CAP };
}
