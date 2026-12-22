/**
 * `core`'s governed-kind doors over MCP: `hadron_create_task`, `hadron_update_task`, `hadron_create_review` and
 * `hadron_update_review` (#7499, PR 3 of 4: moved from the composition's MCP server), and the check of whether a generic
 * write could be replayed through one of them, which the generic node tools use in their refusals.
 *
 * Each delegates to the kind's door in `core`'s own `nodeMutations`.
 */
import { UrnNotQualifiedError, assertFullyQualifiedUrn, splitNodeUrn } from '../../../shared/lib/urn.js';
import { type AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import { type AuthContext } from '../../auth/middleware/auth.js';
import { type Context } from '../api/graphql/schema/resolvers.helpers.js';
import { nodeMutations } from '../api/graphql/schema/resolvers.mutation.node.js';
import { GOVERNED_KINDS, governedKindsOf, roleIsOrDescendsFrom, type GovernedKind } from '../lib/governedRole.js';
import { includePinWarningsFor, renderIncludePinWarnings } from '../lib/includes/plainPinWarnings.js';
import { nodeFragmentRefusal } from '../lib/splitNodeUrnTolerant.js';
import { validateLocOrThrow } from '../lib/validateLocOrThrow.js';
import { mcpDoorCtx } from './callContext.js';
import { reviewCreateArgs, reviewUpdateArgs, taskCreateArgs, taskUpdateArgs } from './coreToolShapes.js';
import { emptyNodeLocRefusal, refusalResult, toolErrorResult } from './toolError.js';
import { resolveVisibleMemoryByUrn } from './urnResolution.js';
import { GraphQLError } from 'graphql';

/**
 * #1301 — the generic node-write fields a governed MCP door tool can ALSO
 * carry (its `governedDoorArgs`), so a refusal only advertises the door when
 * the refused call could be replayed through it (@codex, PR #1305). A test
 * pins every entry to the registered door schemas, so the two cannot drift.
 */
export const GOVERNED_MCP_DOOR_FIELDS: readonly string[] = [
  'name', 'description', 'abstract', 'content', 'tags', 'nodeType', 'seq', 'properties', 'data',
];

/**
 * Whether a generic MCP node write could be replayed through `kind`'s door
 * (`op`): every field it sets is one that door carries, and it clears neither
 * `content`, `abstract` nor `data` (the doors take strings for the first two
 * and an OBJECT for data — none of the three is nullable, so a null cannot
 * replay; #3729, which became reachable when #3721 made the generic update
 * schema's `data` nullable).
 *
 * The kind SIGNALS are door-specific (@copilot + @codex, PR #1305): only the
 * task update door carries `isRunnable`, only the review update door carries
 * `role`, and the create doors carry neither: they SET their own signal. So a
 * signal is replayable only through its own kind's door, and on a create only
 * as the value that door sets. Other kinds (spec) have no MCP door, so the
 * question is moot and answered true.
 */
export function mcpDoorCanReplay(
  fields: Record<string, unknown>,
  kind: GovernedKind,
  op: 'create' | 'update',
): boolean {
  if (kind !== 'task' && kind !== 'review') return true;
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    // #937 — a revision precondition replays through governed UPDATE doors,
    // but is intentionally absent from every CREATE door.
    if (key === 'expectedRevision') {
      if (op !== 'update') return false;
      continue;
    }
    if (key === 'isRunnable') {
      if (kind !== 'task' || (op === 'create' && value !== true)) return false;
      continue;
    }
    if (key === 'role') {
      // #1345 review (@codex): the review CREATE door now sets any role in the
      // review family it is asked for (`review` or a dotted `review.*`), so a
      // generic create of `review.security` replays there.
      if (kind !== 'review' || (op === 'create' && !(typeof value === 'string' && roleIsOrDescendsFrom(value, 'review')))) {
        return false;
      }
      // The review door refuses ANOTHER governed family ("spec" and every
      // `spec.*` sub-role have their own door), while `review.*` remains owned
      // by this door (#1322). Null and ordinary open roles also replay.
      if (
        typeof value === 'string' &&
        governedKindsOf({ role: value }).some((entry) => entry.kind !== 'review')
      ) return false;
      continue;
    }
    if (!GOVERNED_MCP_DOOR_FIELDS.includes(key)) return false;
    // #3729 — a null cannot replay: content/abstract take strings on the
    // doors, and `data` takes an object (governedDoorArgs.data is optional,
    // never nullable), so a bag-clearing `data: null` has no door either.
    if ((key === 'content' || key === 'abstract' || key === 'data') && value === null) return false;
  }
  // The create doors require a non-blank name (callGovernedDoor), which the
  // generic create tool does not (@codex, PR #1305).
  if (op === 'create' && (typeof fields.name !== 'string' || fields.name.trim() === '')) return false;
  return true;
}

export function registerGovernedDoorTools(
  server: AmalitMcpServer,
  { auth }: { auth: AuthContext },
): void {
  /** The GraphQL context for a delegated door call — same shape as chatCtx below. */
  const doorCtx = (canReplay?: Context['governedCanReplay']): Context => mcpDoorCtx(auth, canReplay);

  // ── the GOVERNED-KIND doors: hadron_create_task / _review and their updates ──
  //
  // #1201. `hadron_create_node` and `hadron_update_node` REFUSE a write that
  // would produce a governed node; these are how an agent produces one
  // deliberately. They delegate to the kind's GraphQL door rather than
  // reimplementing the write, so the exemption is decided server-side per kind
  // and there is exactly one place it lives.
  //
  // WHY THESE ARE ON THE AGENT SURFACE AT ALL, since the doors were originally
  // specified as absent from it. The absence rule was written for one threat —
  // an agent reaching for the GENERIC tool by habit — and it is still exactly
  // right for `spec`, whose authoring surface is `amalit spec` in the CLI and
  // which therefore gets NO tool here. It is wrong for these two:
  //
  //   - TASK's threat is a PRINCIPAL, not a tool (#1202: a memory shared with
  //     someone who authors a runnable node that reads the owner's data when
  //     the OWNER runs it). A door no legitimate surface can reach does not
  //     mitigate that; it just removes the ability to author tasks, which is
  //     how this platform's own task corpus is written.
  //   - REVIEW is now a component of any task or run rather than a coding
  //     convenience (@Holger, 2026-09-18) — work results should be reviewed, so
  //     the agent doing the work needs to be able to author the review.
  //
  // What still protects them is unchanged: the GENERIC surface refuses, so
  // producing a governed node takes a deliberate switch of tool. These are that
  // switch. The principal check lands on the same doors in #1202.
  //
  // Named `create`/`update`, not `author`: six `create_*` tools and six
  // `update_*` tools already exist here and zero `author_*` ones, and
  // `hadron_run_task` already establishes "task" as a noun on this surface.
  // A second verb for the same act buys nothing a reader can act on.

  /** One handler shape for all four tools — the kind and the mode are the only variables. */
  async function callGovernedDoor(
    kind: 'task' | 'review',
    mode: 'create' | 'update',
    shape: Record<string, unknown>,
    args: Record<string, unknown>,
  ): Promise<{ content: { type: 'text'; text: string }[] }> {
    const entry = GOVERNED_KINDS.find((e) => e.kind === kind)!;
    const doorName = entry.doors[mode];
    const { urn: rawUrn, ...rest } = args as { urn: string } & Record<string, unknown>;
    // #1769: these doors hand `fields` to the resolver directly, so GraphQL's
    // input type never filters them. Admit only what this tool advertises, so
    // a stray key (the settlement `session`, or one that happens to match a
    // real node column) is dropped instead of written or crashing the upsert.
    const fields: Record<string, unknown> = {};
    for (const key of Object.keys(shape)) {
      if (key !== 'urn' && key !== 'session' && key in rest) fields[key] = rest[key];
    }
    // #4864: the tasks-index edge is the task CREATE door's own argument, not a field of the node input.
    let taskIndex: { agent: string; trigger: string } | undefined;
    let taskSkill: { name: string; description: string } | undefined;
    if (kind === 'task' && mode === 'create') {
      const { agent, trigger } = fields as { agent?: unknown; trigger?: unknown };
      delete fields.agent;
      delete fields.trigger;
      taskSkill = fields.skill as { name: string; description: string } | undefined;
      delete fields.skill;
      if (agent !== undefined || trigger !== undefined) {
        if (typeof agent !== 'string' || agent.trim() === '' || typeof trigger !== 'string' || trigger.trim() === '') {
          return textResult('hadron_create_task: "agent" and "trigger" go together: name the Agent whose tasks index lists this task and the trigger label for it.');
        }
        taskIndex = { agent, trigger };
      }
    }
    // #1291: the merge option is the task door's own argument, not a field of the node input.
    const mergeExports = kind === 'task' && mode === 'update' && fields.mergeExports === true;
    delete fields.mergeExports;
    let memoryUrn: string;
    let loc: string;
    let fragment: string | undefined;
    try {
      assertFullyQualifiedUrn(rawUrn, 'node');
      ({ memoryUrn, loc, fragment } = splitNodeUrn(rawUrn));
    } catch (e) {
      if (e instanceof UrnNotQualifiedError) {
        const empty = emptyNodeLocRefusal(rawUrn, 'loc');
        if (empty) return empty;
      }
      return toolErrorResult(e, () => (e as Error).message, `hadron_${mode}_${kind}:parseUrn`);
    }
    const fragRefusal = nodeFragmentRefusal(rawUrn, fragment);
    if (fragRefusal) return refusalResult(fragRefusal);
    // #1316: hidden from this caller ⇒ the missing branch. Before this the door's
    // own concealment answered instead, echoing the RESOLVED id it was handed —
    // the victim memory's internal id, to a caller who cannot read it.
    const memory = await resolveVisibleMemoryByUrn(auth, memoryUrn, 'write');
    if (!memory) return refusalResult('Memory not found.');
    try {
      validateLocOrThrow(loc, 'loc');
    } catch (e) {
      return e instanceof GraphQLError && e.extensions.code === 'BAD_USER_INPUT' ? refusalResult(e.message) : toolErrorResult(e, () => (e as Error).message, `hadron_${mode}_${kind}:validateLoc`);
    }

    // `name` is optional in the shared arg set because an UPDATE preserves it,
    // but a CREATE requires it — and these tools call the resolver directly, so
    // GraphQL's `String!` never gets a chance to say so (@copilot, PR #1203).
    // Without this the omission surfaces from somewhere deeper as a Prisma or
    // validation error that names neither the field nor the tool.
    if (mode === 'create' && (typeof fields.name !== 'string' || fields.name.trim() === '')) {
      return refusalResult(`hadron_create_${kind}: "name" is required when creating a node.`);
    }

    // On CREATE the governed signal is set BY THE DOOR, never by the caller:
    // the tool IS the statement of intent, so asking for it again would let the
    // two disagree — a node authored as one kind and labelled another.
    //
    // On UPDATE the door must NOT force it, or a governed node can never be
    // RETIRED: clearing `isRunnable` is how a task stops being runnable, and
    // that is legitimate — it just belongs to the task's own door rather than
    // to the generic surface, which is exactly what the before-union-after gate
    // now requires. Omitted still preserves, so an ordinary edit is unaffected.
    //
    // #1345 review (@codex): a role-governed kind is a FAMILY since #1322, so
    // the review create door sets the family member the caller names
    // (`review.security`) — defaulting to the base `review` — and refuses one
    // outside the family. Without this, `review.*` was governed away from the
    // generic tool with no MCP route left to author it.
    let signal: Record<string, unknown> = {};
    if (mode === 'create') {
      if (entry.signal.field === 'isRunnable') {
        signal = { isRunnable: true };
      } else {
        const asked = fields.role;
        if (asked != null && !(typeof asked === 'string' && roleIsOrDescendsFrom(asked, entry.signal.value))) {
          return textResult(
            `hadron_create_${kind}: "role" must be "${entry.signal.value}" or a dotted "${entry.signal.value}.<sub-role>" (got ${JSON.stringify(asked)}).`,
          );
        }
        signal = { role: typeof asked === 'string' ? asked : entry.signal.value };
      }
    }

    try {
      const ctx = doorCtx((k) => mcpDoorCanReplay(fields, k, mode));
      const node = await (
        nodeMutations as unknown as Record<string, (...a: unknown[]) => Promise<{ id: string }>>
      )[doorName](
        {},
        { input: { memoryRef: memory.id, loc, ...fields, ...signal }, ...(mergeExports ? { mergeExports: true } : {}), ...(taskIndex ? { index: taskIndex } : {}), ...(taskSkill ? { skill: taskSkill } : {}) },
        ctx,
      );
      return textResult(`${kind} node ${mode === 'create' ? 'created' : 'updated'}: ${rawUrn} (id: ${node.id})${taskIndex ? ` · listed in the tasks index of ${taskIndex.agent} (trigger: ${taskIndex.trigger.trim()})` : ''}${renderIncludePinWarnings(await includePinWarningsFor(ctx, node))}`);
    } catch (e) {
      return toolErrorResult(e, () => {
        const code = (e as { extensions?: { code?: string } }).extensions?.code;
        return code ? `[${String(code).toLowerCase()}] ${(e as Error).message}` : `Error: ${(e as Error).message}`;
      }, `hadron_${mode}_${kind}:resolver`);
    }
  }

  server.tool(
    'hadron_create_task',
    'Create a RUNNABLE node — a task `hadron_run_task` can execute. This is the only way to author one: `hadron_create_node` refuses a write that would produce a runnable node, because authoring something the platform will EXECUTE is not the same act as writing prose. The runnable flag is set by this tool, so you do not pass it. Use it when you are deliberately writing a procedure for an agent to run; for ordinary notes, docs or findings use hadron_create_node. To list the task on an Agent\'s task list in the same step, pass `agent` and `trigger` together: the node and one edge to the node the Agent\'s tasksIndexRef names are written in one transaction, so either both exist or neither does (the task must be created in that Agent\'s own system memory).',
    taskCreateArgs,
    async (args) => callGovernedDoor('task', 'create', taskCreateArgs, args),
  );

  server.tool(
    'hadron_update_task',
    'Edit an existing RUNNABLE node. Needed because `hadron_update_node` refuses ANY edit whose result is still a runnable node — including one that changes only prose — so that a procedure the platform executes cannot be rewritten through the generic surface. Omitted fields are preserved. Pass isRunnable: false to RETIRE the task.',
    taskUpdateArgs,
    async (args) => callGovernedDoor('task', 'update', taskUpdateArgs, args),
  );

  server.tool(
    'hadron_create_review',
    'Create a REVIEW node — a check on work performed. Reviews are not coding-specific: any work can be reviewed, and a review may be a SAFETY check, which is why removing or rewriting one is treated as an attack and why `hadron_create_node` refuses to author one. The review role is set by this tool: "review" by default, or pass a dotted review sub-role such as "review.security". Reach for this when recording what must be verified about a piece of work, not when writing up the work itself.',
    reviewCreateArgs,
    async (args) => callGovernedDoor('review', 'create', reviewCreateArgs, args),
  );

  server.tool(
    'hadron_update_review',
    'Edit an existing REVIEW node. Needed because `hadron_update_node` refuses any edit whose result is still a review node — a safety check must not be rewritable through the generic surface. Omitted fields are preserved. Pass role: null to RETIRE the node from the review kind.',
    reviewUpdateArgs,
    async (args) => callGovernedDoor('review', 'update', reviewUpdateArgs, args),
  );
}
