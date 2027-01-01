/**
 * `platform`'s answer to `core`'s slot `taskCreateExtras` (#6153; `core/needs.ts`, "What a task create adds for the
 * Agent side"): the edge that lists a new task in an Agent's task list, and the skill export switched on, as
 * `taskIndexEdge.ts` computes them (#4864).
 *
 * The record imports only types at load and loads `taskIndexEdge.ts` when a member is asked, so the composition and the
 * test setup can both provide this one record without loading `platform`'s GraphQL helpers, and a test's `vi.mock` of
 * anything those import still applies. Each member is the function of the same purpose there, with nothing added.
 */
import type { TaskCreateExtras } from '../../core/needs.js';

const body = () => import('./taskIndexEdge.js');

export const agentTaskCreateExtras: TaskCreateExtras = {
  indexEdge: async (ctx, memoryId, index) => (await body()).resolveTaskIndexEdge(ctx, memoryId, index),
  withSkillExport: async (properties, skill, node) => (await body()).withClaudeSkillExport(properties, skill, node),
};
