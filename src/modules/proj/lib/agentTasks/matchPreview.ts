/**
 * #6431 (cor:agt:060:10, "A preview of the match, writing nothing", Proposed): who a match on request would pick for
 * one task or for a batch, and why every other candidate is out. READ-ONLY: it runs the create's own selection
 * (`judgeMatch`) on one snapshot and stops before the assignment, so it writes nothing, reserves nobody and takes no
 * lock. Since no assignment is attempted, `NO_LONGER_FREE` never appears.
 *
 * A batch is previewed as the real batch runs, in list order:
 *   - to different workers (`distinct`), every worker an item names and every earlier item's pick is out for the
 *     others, listed `TAKEN_IN_BATCH` with the position of the item that has it;
 *   - otherwise each named worker, and each earlier pick, HOLDS that item's task (and was assigned most recently) when
 *     a later item is judged, so a worker at its open-task limit reads `HOLDS_TASK` though it holds nothing yet.
 */
import type { PrismaClient, Prisma } from '../../../../generated/prisma/index.js';
import {
  MATCH_SKIP_REASONS, eligibleFor, freeFamiliesOf, judgeMatch, listCandidates, loadMatchRoster, loadRetiredCandidates, needsHostStart, taskWeightFactsOf, underOpenTaskLimit,
  type MatchFailureReason, type MatchSkipReason, type MatchSubject, type WorkerWorkState,
} from './matcher.js';
import { weighTask } from '../../../platform/lib/agentTasks/taskWeight.js';

/** One task of the previewed call: a task to match, or one that names its assignee and so only takes that worker. */
export type PreviewTask = { subject: MatchSubject; named: boolean; namedWorkerId: string | null };
export type PreviewCandidate = { workerId: string; name: string; eligible: boolean; reasons: MatchSkipReason[]; takenByPosition: number | null };
export type PreviewItem = {
  position: number; named: boolean;
  pick: { workerId: string; name: string; family: string; live: boolean; needsHostStart: boolean } | null;
  failureReason: MatchFailureReason | null;
  candidates: PreviewCandidate[];
};
export type MatchPreview = { takenAt: Date; items: PreviewItem[]; refusal: { position: number; reason: MatchFailureReason } | null };

/**
 * `w` as it would be once it also holds a task of this call, assigned at `at`. Every derived field follows from the count
 * and the load. #6113: the room test reads the WEIGHTED load first, so the new task adds its own weight to it: a task of
 * this call has no open child, so without an expression it weighs {@link WEIGHT_SCALE} (a whole task), never a waiting
 * task's reduced weight. #6114: with one, it weighs what the worker's rule gives the new pending task (its own weight 1).
 */
function holding(w: WorkerWorkState, subject: MatchSubject, at: Date): WorkerWorkState {
  const added = weighTask(taskWeightFactsOf({ id: '', status: 'pending', source: subject.source ?? null, references: subject.references ?? [], requirements: subject.requirements }, 0), w.weighing).weightHundredths;
  const closeSessionWhenDone = subject.closeSessionWhenDone;
  const room = {
    openTaskCount: w.openTaskCount + 1, openTaskLoadHundredths: w.openTaskLoadHundredths + added,
    openTaskLimit: w.openTaskLimit, holdsSessionEndingTask: w.holdsSessionEndingTask || closeSessionWhenDone,
  };
  const freeFamilies = freeFamiliesOf({ retired: false, ...room, families: w.families, availability: w.availability });
  return { ...w, ...room, freeFamilies, free: freeFamilies.length > 0, freeApartFromFamily: underOpenTaskLimit(room) && !w.availability.ownInEffect, lastAssignedAt: at };
}

export async function previewMatches(
  db: PrismaClient | Prisma.TransactionClient, appId: string, tasks: readonly PreviewTask[], distinct: boolean, now: Date,
): Promise<MatchPreview> {
  const roster = await loadMatchRoster(db, appId, now);
  const retired = await loadRetiredCandidates(db, appId, now);
  /** A distinct batch: the worker, and the position of the item that has it. */
  const taken = new Map<string, number>();
  const take = (workerId: string, position: number, subject: MatchSubject, at: Date) => {
    if (distinct) taken.set(workerId, position);
    else roster.states = roster.states.map((w) => (w.id === workerId ? holding(w, subject, at) : w));
  };
  // Named workers first, later positions included: the real call writes every task before it matches the first one.
  tasks.forEach((t, i) => { if (t.namedWorkerId) take(t.namedWorkerId, i + 1, t.subject, now); });

  const items: PreviewItem[] = [];
  let refusal: MatchPreview['refusal'] = null;
  for (const [i, t] of tasks.entries()) {
    const position = i + 1;
    if (t.named) { items.push({ position, named: true, pick: null, failureReason: null, candidates: [] }); continue; }
    const judged = await judgeMatch(db, t.subject, now, roster, taken);
    const eligible = new Map(judged.takeable.map((w) => [w.id, eligibleFor(judged.req, w, roster.groups)]));
    const first = judged.reason === null ? judged.takeable[0] : undefined;
    const pick = first ? { workerId: first.id, name: first.name, family: eligible.get(first.id)!, live: first.live, needsHostStart: needsHostStart(first) } : null;
    const failureReason = pick ? null : judged.reason ?? 'NOBODY_FREE';
    const candidates = listCandidates(judged, roster, retired).filter((c) => c.workerId !== pick?.workerId).map((c): PreviewCandidate => {
      const takenByPosition = taken.get(c.workerId) ?? null;
      return {
        ...c, takenByPosition, eligible: Boolean(eligible.get(c.workerId)),
        reasons: takenByPosition === null ? c.reasons : MATCH_SKIP_REASONS.filter((r) => r === 'TAKEN_IN_BATCH' || c.reasons.includes(r)),
      };
    });
    items.push({ position, named: false, pick, failureReason, candidates });
    // Only a different-worker batch is refused for a failed match; any other call creates the task and marks it.
    if (failureReason && distinct) refusal ??= { position, reason: failureReason };
    // Each pick is later than every assignment before it, this call's own included.
    if (pick) take(pick.workerId, position, t.subject, new Date(now.getTime() + position));
  }
  return { takenAt: now, items, refusal };
}
