/**
 * The task door's two Agent extras at `core`'s door: the ask (#6153).
 *
 * `createTaskNode(input, index, skill)` can, in the same call, list the new task in an Agent's task list (`index`) and
 * switch on its skill export (`skill`) (#4864). Both are the Agent side's, so the door asks `core`'s optional slot
 * `taskCreateExtras` (`../needs.ts`, "What a task create adds for the Agent side", where the filler's contract is);
 * `platform` fills it. With nothing filling it, a create that sends either extra is refused here with `core`'s own
 * code, `TASK_EXTRA_UNAVAILABLE`, and writes nothing (Holger, 2026-12-14, turn 205: "A").
 */
import { GraphQLError } from 'graphql';
import { coreNeeds, type TaskCreateExtras, type TaskIndexInput, type TaskSkillExportInput } from '../needs.js';

/** The refusal's code when the server has no Agent side to list or export a task. */
export const TASK_EXTRA_UNAVAILABLE = 'TASK_EXTRA_UNAVAILABLE';

const WORDS: Record<'index' | 'skill', string> = {
  index: 'Listing a task in an Agent\'s task list is not available on this server: it has no Agents. Create the task without it.',
  skill: 'Switching on a task\'s skill export is not available on this server: it has no Agents. Create the task without it.',
};

function extras(field: 'index' | 'skill'): TaskCreateExtras {
  const filled = coreNeeds.use('taskCreateExtras')();
  if (!filled) throw new GraphQLError(WORDS[field], { extensions: { code: TASK_EXTRA_UNAVAILABLE, field } });
  return filled;
}

/**
 * The inline edge that lists a task created in `memoryId` in the Agent's task list. Called inside the writer, after the
 * memory's gates.
 *
 * @throws `TASK_EXTRA_UNAVAILABLE` when nothing fills the slot; else what the filler throws.
 */
export async function taskIndexEdge(ctx: Parameters<TaskCreateExtras['indexEdge']>[0], memoryId: string, index: TaskIndexInput): Promise<{ targetId: string; name: string }> {
  return extras('index').indexEdge(ctx, memoryId, index);
}

/**
 * The properties a task create stores once its skill export is switched on. Called by the door before the write.
 *
 * @throws `TASK_EXTRA_UNAVAILABLE` when nothing fills the slot; else what the filler throws.
 */
export async function withTaskSkillExport(properties: unknown, skill: TaskSkillExportInput, node: { loc: string; content: string }): Promise<Record<string, unknown>> {
  return extras('skill').withSkillExport(properties, skill, node);
}
