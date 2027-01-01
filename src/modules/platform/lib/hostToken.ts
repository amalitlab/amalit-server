/**
 * A host-operation name argument (a repository, a branch, a model): letters, digits and `. _ / @ + -`, starting with a
 * letter or digit, no `..`, no `//` and no trailing `/`. The format is `platform`'s since hadron-server#6882: the run
 * settings a launcher reports (`lib/agentTasks/runSettings.ts`) are judged by it, and `team`'s host operations use it
 * for every name argument (`team/lib/hostOperations/types.ts` re-exports both).
 */

/** A name argument. Same shape as `host_operation_token_ok` in prisma/agent-task-matching-invariants.sql. */
export const HOST_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@+-]{0,255}$/;

export function isHostToken(v: unknown): v is string {
  return typeof v === 'string' && HOST_TOKEN_PATTERN.test(v) && !v.includes('..') && !v.includes('//') && !v.endsWith('/');
}
