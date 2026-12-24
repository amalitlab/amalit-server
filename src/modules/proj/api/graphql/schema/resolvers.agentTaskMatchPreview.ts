/**
 * #6431 (cor:agt:060:10, "A preview of the match, writing nothing", Proposed): `previewAgentTaskMatch`.
 *
 * DISCLOSURE. The answer holds facts about other workers, so the gate is the CREATE's, never a looser one: the App and
 * the actor resolve as createAgentTasks resolves them, each task is prepared and judged by the create's own functions
 * (`prepareTaskCreate`, `judgeTaskCreate`) in the create's order, and the roster is read only after every one passed.
 *
 * WRITES NOTHING. The whole read is one REPEATABLE READ, READ ONLY transaction: the database itself refuses a write or
 * a row lock, and nothing here takes an advisory lock, so it never waits for an assignment nor makes one wait. It
 * carries the team-read budget (#4455), since it reads what the roster reads.
 */
import { GraphQLError } from 'graphql';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { type Context, withoutRequestCaches, type ContextBase } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { blockerCycle } from '../../../lib/agentTasks/blockers.js';
import { previewMatches, type MatchPreview, type PreviewTask } from '../../../lib/agentTasks/matchPreview.js';
import { applyTeamReadStatementBudget, isPrismaBusyExhaustion, TEAM_READ_TX_MAX_WAIT_MS, TEAM_READ_TX_TIMEOUT_MS, TeamReadBusyError } from '../../../lib/agentTasks/teamReadBudget.js';
import { atPosition, badInput, batchPositions, judgeTaskCreate, prepareTaskCreate, requireBatchSize, requireWritable, resolveParticipatedApp, type CreateInput } from './resolvers.agentTask.js';

/** What of a create decides its match, or whether it is refused. The rest of a create (its title, tags, ...) is not asked for. */
type PreviewItemInput = Pick<CreateInput, 'parentTaskRef' | 'owner' | 'assignee' | 'requirements' | 'runSettings' | 'closeSessionWhenDone' | 'priority' | 'blockedBy'>
  & { blockedByPositions?: number[] | null };

/**
 * The links between the call's own tasks, added one at a time as the create adds them: the create's cycle refusal.
 * Only these tasks can close a cycle, because no existing task can be blocked by a task that does not exist yet.
 */
function linkChecker() {
  const blockers = new Map<number, Set<number>>();
  const reaches = (from: number, to: number, seen = new Set<number>()): boolean =>
    from === to || (!seen.has(from) && (seen.add(from), [...(blockers.get(from) ?? [])].some((n) => reaches(n, to, seen))));
  return (task: number, blocker: number) => {
    if (reaches(blocker, task)) throw blockerCycle();
    blockers.set(task, (blockers.get(task) ?? new Set()).add(blocker));
  };
}

async function judgeCall(c: ContextBase, appRef: string, tasks: PreviewItemInput[], distinct: boolean, now: Date): Promise<{ appId: string; judged: PreviewTask[] }> {
  const inApp = await resolveParticipatedApp(c, appRef);
  requireWritable(c, inApp.app);
  const tx = c.db as Prisma.TransactionClient;
  const judged: (PreviewTask & { blocked: boolean })[] = [];
  const positions: number[][] = [];
  const link = linkChecker();
  const at = async (i: number, f: () => unknown) => { try { await f(); } catch (e) { throw atPosition(e, i + 1); } };
  // Item-first, as the create judges them: each task wholly before the next, its links to earlier positions included.
  for (const [i, t] of tasks.entries()) {
    await at(i, async () => {
      if (!t || typeof t !== 'object') throw badInput('Each item names its task.');
      const { blockedByPositions, ...task } = t;
      const named = batchPositions(blockedByPositions, tasks.length);
      // A create needs a title; a preview creates nothing, so this one is never stored or shown.
      const p = await prepareTaskCreate(c, { ...task, title: 'Match preview', match: !task.assignee }, inApp);
      const facts = await judgeTaskCreate(tx, c, inApp.app, p, named.length > 0, now);
      for (const n of named) if (n <= i + 1) link(i + 1, n);
      positions.push(named);
      judged.push({
        named: facts.assignee !== null, namedWorkerId: facts.assignee?.workerId ?? null, blocked: facts.blocked || named.length > 0,
        subject: {
          appId: inApp.app.id, requirements: facts.requirements as Prisma.JsonValue | null, closeSessionWhenDone: p.closeSessionWhenDone, createdByWorkerId: facts.createdByWorkerId,
          runFamily: facts.runSettings?.family, runModel: facts.runSettings?.model, runTier: facts.runSettings?.tier, runEffort: facts.runSettings?.effort,
          // #6114: what a worker's weight expression would read of the new task once it holds it. `p.references` is the
          // TaskReference[] the create itself stores (applyTaskCreate), so it is read by `taskWeightFactsOf` as the
          // stored column is; pinned against the real batch in matcher.taskWeight6114.test.ts (blind review P2).
          source: p.source ?? null, references: p.references as unknown as Prisma.JsonValue,
        },
      });
    });
  }
  // Then the links to later positions, the blocked tasks and the repeated names, each over the whole list.
  for (const [i, named] of positions.entries()) await at(i, () => { for (const n of named) if (n > i + 1) link(i + 1, n); });
  for (const [i, t] of judged.entries()) await at(i, () => { if (!t.named && t.blocked) throw badInput('A blocked task cannot be matched now.'); });
  if (distinct) {
    const seen = new Set<string>();
    for (const [i, t] of judged.entries()) {
      await at(i, () => {
        if (!t.namedWorkerId) return;
        if (seen.has(t.namedWorkerId)) throw badInput('Distinct assignees cannot name the same worker twice.');
        seen.add(t.namedWorkerId);
      });
    }
  }
  return { appId: inApp.app.id, judged };
}

export const agentTaskMatchPreviewQueries = {
  previewAgentTaskMatch: async (
    _: unknown, { appRef, tasks, distinctAssignees }: { appRef: string; tasks: PreviewItemInput[]; distinctAssignees?: boolean | null }, ctx: Context,
  ): Promise<MatchPreview> => {
    requireBatchSize(tasks);
    const distinct = distinctAssignees === true;
    try {
      return await ctx.db.$transaction(async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await tx.$executeRaw`SET LOCAL jit = off`; // #4271: the roster's statements, as on the roster read
        await applyTeamReadStatementBudget(tx);
        const c = withoutRequestCaches(ctx, tx);
        const now = new Date();
        const { appId, judged } = await judgeCall(c, appRef, tasks, distinct, now);
        return previewMatches(tx, appId, judged, distinct, now);
      }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: TEAM_READ_TX_TIMEOUT_MS, maxWait: TEAM_READ_TX_MAX_WAIT_MS });
    } catch (e) {
      if (!(e instanceof GraphQLError) && isPrismaBusyExhaustion(e)) throw new TeamReadBusyError(e);
      throw e;
    }
  },
};
