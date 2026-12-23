/**
 * The typed refusals of an attested write, and their MCP form: {@link TaskUsedError} (`taskUsed.ts`, cor:agt:110:02) and
 * {@link AuthoringAttestationError} (`authoringAttestation.ts`, #1329). They live apart from those two files, which load
 * the GraphQL helpers and through them much of `core` and `auth`, so the error boundary (`core/mcp/toolError.ts`, read by
 * the composition's `toolRefusals.ts`) can name them without that graph. The test setup loads the boundary before every
 * test file, so that import cost each file the graph (hadron-server#8004). Both files re-export what moved here.
 */
import { GraphQLError } from 'graphql';

export type TaskUsedRefusalCode = 'TASK_USED_NOT_IN_LIST' | 'TASK_USED_NONE_NEEDS_REASON' | 'TASK_USED_REQUIRED';

/** Fixed text: no node, memory, Agent or reason (cor:agt:110:02 item 4). */
const TASK_USED_TEXT: Record<TaskUsedRefusalCode, string> = {
  TASK_USED_NOT_IN_LIST: 'authoredWith names no role task you may record.',
  TASK_USED_NONE_NEEDS_REASON: 'authoredWith with task "none" requires a reason.',
  TASK_USED_REQUIRED: 'This write requires authoredWith: the task you followed, or task "none" with a reason.',
};

export class TaskUsedError extends GraphQLError {
  constructor(public readonly code: TaskUsedRefusalCode) {
    super(TASK_USED_TEXT[code], { extensions: { code } });
    this.name = 'TaskUsedError';
  }
}

export type AttestationRefusalCode =
  | 'AUTHORING_ATTESTATION_MISSING'
  | 'AUTHORING_ATTESTATION_WRONG_TASK'
  | 'AUTHORING_ATTESTATION_STALE'
  | 'AUTHOR_TASK_BROKEN';

/**
 * #1329 — what the refusal tells the writer about the required task. `task` is
 * null when the URN would not resolve back to the node (#697), and `taskId` is
 * then the ref to use, as in `NodeRoleRule`.
 *
 * A task the writer cannot read, a deleted task and an unrunnable task all
 * become {@link NO_RECOVERY}, one value, so the refusal is no existence oracle
 * (#1316) and no read grant. The rule itself stays manager-only (H4): a writer
 * recovers from this and never needs `Memory.config`.
 */
export interface AttestationRecovery {
  taskAccess: 'READABLE' | 'UNAVAILABLE';
  task: string | null;
  taskId: string | null;
  taskRevision: number | null;
  /** The node read on each surface, or null for a surface with no route. */
  load: { graphql: string; mcp: string | null; cli: string | null } | null;
}

export const NO_RECOVERY: AttestationRecovery = Object.freeze({
  taskAccess: 'UNAVAILABLE', task: null, taskId: null, taskRevision: null, load: null,
});

/** The surface a refusal is read on: the prose names only a route that surface has. */
export type AttestationSurface = 'graphql' | 'mcp' | 'run';

const REFUSAL_TEXT: Record<AttestationRefusalCode, (role: string) => string> = {
  AUTHORING_ATTESTATION_MISSING: (role) => `Role "${role}" requires authoredWith { task, revision }.`,
  AUTHORING_ATTESTATION_WRONG_TASK: (role) => `The authoredWith task is not the author task of role "${role}".`,
  AUTHORING_ATTESTATION_STALE: (role) => `The authoredWith revision is not the current revision of role "${role}"'s author task.`,
  AUTHOR_TASK_BROKEN: (role) => `The author task of role "${role}" is unavailable, so this write is refused until a manager of the memory repairs the rule.`,
};

function loadSentence(recovery: AttestationRecovery, surface: AttestationSurface): string {
  const { task, taskId, load } = recovery;
  if (surface === 'graphql') {
    return task ? ` Load it with \`${load!.cli}\`, or the GraphQL ${load!.graphql} query.` : ` Load it with the GraphQL ${load!.graphql} query.`;
  }
  const tool = surface === 'mcp' ? 'amalit_get_node' : 'hadron_read_node';
  if (!task) return ` ${tool} needs a URN and this task has none; read it by id over GraphQL (${taskId}).`;
  return surface === 'mcp' ? ` Load it with ${load!.mcp}.` : ` Load it with ${tool}.`;
}

/**
 * The refusal's prose. It names the claim the server compares and never says a
 * matching claim proves the procedure was followed: it does not.
 */
function refusalProse(code: AttestationRefusalCode, role: string, recovery: AttestationRecovery | null, surface: AttestationSurface): string {
  if (!recovery) return REFUSAL_TEXT[code](role);
  if (recovery.taskAccess === 'UNAVAILABLE') {
    return `The author task of role "${role}" is unreadable to you or no longer usable, so this write is refused. An owner of the memory must fix access to the task or repair the rule.`;
  }
  const where = `The author task is ${recovery.task ?? recovery.taskId}, at revision ${recovery.taskRevision}.`;
  return `${REFUSAL_TEXT[code](role)} ${where}${loadSentence(recovery, surface)}`;
}

/**
 * The typed refusal. The extensions are the same on every surface: `code`, the
 * governed `role`, and #1329's {@link AttestationRecovery} fields. A refusal with
 * no reader (a system write) discloses nothing.
 */
export class AuthoringAttestationError extends GraphQLError {
  constructor(
    public readonly code: AttestationRefusalCode,
    public readonly role: string,
    public readonly recovery: AttestationRecovery | null = null,
    surface: AttestationSurface = 'graphql',
  ) {
    super(refusalProse(code, role, recovery, surface), { extensions: { code, role, ...(recovery ?? NO_RECOVERY) } });
    this.name = 'AuthoringAttestationError';
  }

  /** The prose for a surface other than GraphQL and the CLI. */
  proseFor(surface: AttestationSurface): string {
    return refusalProse(this.code, this.role, this.recovery, surface);
  }
}

/** The MCP text for a refusal of the write's claim (`[authoring_attestation_missing] …`, `[task_used_required] …`), or null for any other error. */
export function attestationRefusalText(e: unknown): string | null {
  if (e instanceof AuthoringAttestationError) return `[${e.code.toLowerCase()}] ${e.proseFor('mcp')}`;
  if (e instanceof TaskUsedError) return `[${e.code.toLowerCase()}] ${e.message}`;
  return null;
}

/**
 * The MCP result for such a refusal, or null for any other error: the
 * text above, and the same fields as GraphQL `extensions` in the #1789 carrier.
 */
export function attestationRefusalResult(e: unknown) {
  if (!(e instanceof AuthoringAttestationError) && !(e instanceof TaskUsedError)) return null;
  const text = attestationRefusalText(e)!;
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text }],
    structuredContent: { error: { ...e.extensions, message: e instanceof TaskUsedError ? e.message : e.proseFor('mcp') } },
  };
}
