/**
 * #6114 (slice 2 of #6106): how much ONE open task counts toward its worker's open-task limit (cor:agt:060:05).
 *
 * Draft rule, Proposed and unminted (hrn:node:hadronmemory.com:hadron-dev-team-shared:spec-drafts:agt:task-weight-and-worker-limit):
 *   - an Agent may carry a weight expression, judged by the platform's logic-expression engine (the JSONLogic engine of
 *     edge conditions, `core/lib/edge-conditions`, with its operator allowlist, size and depth bounds) against ONLY the
 *     platform's own facts of the task ({@link TASK_WEIGHT_INPUTS}) and the task's own weight. Never `properties`
 *     (Holger, QWX answer A, 2026-12-22; cor:agt:050:28 stands): there is no variable that reaches them.
 *   - no expression: slice 1's rule (#6113): a waiting task weighs the Agent's waiting-task weight, every other 1.
 *   - an expression that fails, or reads an input the task does not have (null), gives weight 1. It does no I/O and reads
 *     no clock: there is no `now()` / `today()` here, so a match decision is reproducible.
 *   - every result is held to the floor (0.1) and the ceiling (100).
 *
 * Everything here is pure and synchronous. Weights are integers in HUNDREDTHS (100 = 1.00), as slice 1 stores them, so a
 * sum compares exactly with `openTaskLimit * 100`.
 */
// Default import, NOT `* as` (see core/lib/edge-conditions/evaluator.ts: under real Node ESM the namespace form has no `.apply`).
import jsonLogic from 'json-logic-js';
import { REFERENCE_KIND_TO_GQL } from './references.js';
import { validateLogicExpression, type ValidateResult } from '../../../core/lib/edge-conditions/index.js';

/** #6113: one weight unit in hundredths. */
export const WEIGHT_SCALE = 100;
/** The floor and the ceiling every weight is held to, in hundredths (0.1 and 100); `chk_agent_tasks_weight_hundredths`. */
export const TASK_WEIGHT_MIN_HUNDREDTHS = 10;
export const TASK_WEIGHT_MAX_HUNDREDTHS = 10_000;
/** The longest weight expression an Agent stores, in characters (`chk_agents_weight_expression_length`). */
export const WEIGHT_EXPRESSION_MAX_LENGTH = 2_000;

/**
 * The only variables a weight expression may read: the platform's own facts of the task. Each is named in full; a
 * `var` naming anything else, a computed path, or the whole data bag is refused when the expression is written.
 */
export const TASK_WEIGHT_INPUTS = [
  /** The task's status as the API spells it: PENDING or STARTED (only open tasks are weighed). */
  'task.status',
  /** How many of its children are pending or started (cor:agt:050:04). */
  'task.openChildren',
  /** The task's source, raw, as written (null when it has none). Test it with plain string operators (`in`, `==`). */
  'task.source',
  /** The kinds of its references, in order, as the API spells them (`["ISSUE", "PULL_REQUEST"]`); an empty list when it has none. */
  'task.referenceKinds',
  /** The targets of its references, raw, in order; an empty list when it has none. */
  'task.referenceUrls',
  /** The role its requirements name (null when they name none). */
  'task.requiredRole',
  /** The task's own weight, `AgentTask.weight` (1 unless its assignee set it). */
  'task.weight',
] as const;
export type TaskWeightInput = typeof TASK_WEIGHT_INPUTS[number];
const INPUT_SET: ReadonlySet<string> = new Set(TASK_WEIGHT_INPUTS);

const WEIGHT_EXPRESSION_RULES = {
  literalVarPathsOnly: true,
  checkVarPath: (path: string): ValidateResult => INPUT_SET.has(path)
    ? { ok: true }
    : { ok: false, error: { code: 'UNKNOWN_SCOPE', message: `'${path}' is not an input of a weight expression; the inputs are ${TASK_WEIGHT_INPUTS.join(', ')}`, detail: { field: path } } },
};

/** A stored expression, parsed once: the JSONLogic tree and the inputs it reads. */
export type ParsedWeightExpression = { logic: unknown; reads: TaskWeightInput[] };

/**
 * Parse and judge an expression's text. Returns the parsed form, or the reason it is refused (the writer's
 * BAD_USER_INPUT message). The same judgement runs on every read of a stored text, so a text stored before a rule
 * tightened weighs 1 rather than evaluating outside the rules.
 */
export function parseWeightExpression(text: string): { ok: true; parsed: ParsedWeightExpression } | { ok: false; message: string } {
  if (text.length > WEIGHT_EXPRESSION_MAX_LENGTH) return { ok: false, message: `is longer than ${WEIGHT_EXPRESSION_MAX_LENGTH} characters` };
  let logic: unknown;
  try {
    logic = JSON.parse(text);
  } catch {
    return { ok: false, message: 'is not JSON (a JSONLogic expression)' };
  }
  if (logic === null || typeof logic !== 'object') return { ok: false, message: 'is not a JSONLogic expression (an object or a list)' };
  const valid = validateLogicExpression(logic, WEIGHT_EXPRESSION_RULES);
  if (!valid.ok) return { ok: false, message: valid.error.message };
  return { ok: true, parsed: { logic, reads: readsOf(logic) } };
}

/** The inputs an expression names, in the order of {@link TASK_WEIGHT_INPUTS}. Only literal paths exist (validated). */
function readsOf(logic: unknown): TaskWeightInput[] {
  const found = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node === null || typeof node !== 'object') return;
    for (const [op, args] of Object.entries(node)) {
      if (op === 'var') {
        const path = Array.isArray(args) ? args[0] : args;
        if (typeof path === 'string') found.add(path);
      }
      if (op === 'missing' && typeof args === 'string') found.add(args);
      if ((op === 'missing' || op === 'missing_some') && Array.isArray(args)) {
        const fields = op === 'missing' ? args : args[1];
        if (Array.isArray(fields)) for (const f of fields) if (typeof f === 'string') found.add(f);
      }
      walk(args);
    }
  };
  walk(logic);
  return TASK_WEIGHT_INPUTS.filter((i) => found.has(i));
}

/** The facts of one open task a weight is judged on. Nothing here comes from `properties`. */
export type TaskWeightFacts = {
  /** As stored: 'pending' | 'started'. */
  status: string;
  openChildren: number;
  source: string | null;
  references: { kind: string; target: string }[];
  requiredRole: string | null;
  /** `AgentTask.weight`, in hundredths. */
  weightHundredths: number;
};

/** The weighing rule of the Agent a worker is matched under. */
export type WeighingRule = { waitingTaskWeightHundredths: number; expression: ParsedWeightExpression | null; expressionInvalid?: boolean };

/** Why a task weighs what it does: which rule gave it, and what the expression read. */
export type TaskWeighing = {
  weightHundredths: number;
  /** EXPRESSION: the Agent's expression gave it. FALLBACK: the expression failed or lacked an input (weight 1). WAITING / DEFAULT: slice 1's rule. */
  basis: 'EXPRESSION' | 'FALLBACK' | 'WAITING' | 'DEFAULT';
  /** The expression's raw result as a number before the floor and the ceiling, when it gave one. */
  expressionResult: number | null;
  /** The inputs the expression read, each with the value it was given (only on EXPRESSION and FALLBACK). */
  inputs: { name: TaskWeightInput; value: unknown }[];
  /** Why the expression gave no weight (FALLBACK only). Never the expression text or a task's title. */
  fallbackReason: string | null;
};

/** The variable bag one task is judged on, keyed as the expression names it. */
function bagOf(f: TaskWeightFacts): Record<TaskWeightInput, unknown> {
  return {
    'task.status': f.status.toUpperCase(),
    'task.openChildren': f.openChildren,
    'task.source': f.source,
    // The API's spelling of a kind (ISSUE, PULL_REQUEST, NODE, TASK, URL), as a reader of the task sees it.
    'task.referenceKinds': f.references.map((r) => REFERENCE_KIND_TO_GQL[r.kind as keyof typeof REFERENCE_KIND_TO_GQL] ?? r.kind.toUpperCase()),
    'task.referenceUrls': f.references.map((r) => r.target),
    'task.requiredRole': f.requiredRole,
    'task.weight': f.weightHundredths / WEIGHT_SCALE,
  };
}

const clampHundredths = (h: number): number => Math.min(TASK_WEIGHT_MAX_HUNDREDTHS, Math.max(TASK_WEIGHT_MIN_HUNDREDTHS, h));

/** One task's weight under the rule. Pure; never throws. */
export function weighTask(f: TaskWeightFacts, rule: WeighingRule): TaskWeighing {
  if (rule.expressionInvalid) {
    return { weightHundredths: WEIGHT_SCALE, basis: 'FALLBACK', expressionResult: null, inputs: [], fallbackReason: 'the stored expression is not valid' };
  }
  if (!rule.expression) {
    // Slice 1 (#6113, cor:agt:050:04): a task WAITS when it is started and has an open child; a pending one never does.
    const waiting = f.status === 'started' && f.openChildren > 0;
    return { weightHundredths: waiting ? rule.waitingTaskWeightHundredths : WEIGHT_SCALE, basis: waiting ? 'WAITING' : 'DEFAULT', expressionResult: null, inputs: [], fallbackReason: null };
  }
  const bag = bagOf(f);
  const inputs = rule.expression.reads.map((name) => ({ name, value: bag[name] }));
  const fallback = (fallbackReason: string): TaskWeighing => ({ weightHundredths: WEIGHT_SCALE, basis: 'FALLBACK', expressionResult: null, inputs, fallbackReason });
  const missing = inputs.find((i) => i.value === null || i.value === undefined);
  if (missing) return fallback(`missing input ${missing.name}`);
  // The engine reads nested paths, so the bag is nested the same way (`task.source` is bag.task.source).
  const data = { task: Object.fromEntries(Object.entries(bag).map(([k, v]) => [k.slice('task.'.length), v])) };
  let result: unknown;
  try {
    result = jsonLogic.apply(rule.expression.logic as never, data);
  } catch {
    return fallback('the expression failed');
  }
  if (typeof result !== 'number' || !Number.isFinite(result)) return fallback('the expression gave no number');
  return { weightHundredths: clampHundredths(Math.round(result * WEIGHT_SCALE)), basis: 'EXPRESSION', expressionResult: result, inputs, fallbackReason: null };
}

/**
 * The rule an Agent row states. A stored text that no longer parses weighs every task 1 (fail closed), never slice 1's
 * lighter waiting weight. Parsed texts are cached by text: one Agent's expression is read for every worker it places.
 */
const parsedCache = new Map<string, ParsedWeightExpression | null>();
export function weighingRuleOf(agent: { waitingTaskWeightHundredths: number; weightExpression: string | null }): WeighingRule {
  if (agent.weightExpression == null) return { waitingTaskWeightHundredths: agent.waitingTaskWeightHundredths, expression: null };
  let parsed = parsedCache.get(agent.weightExpression);
  if (parsed === undefined) {
    const r = parseWeightExpression(agent.weightExpression);
    parsed = r.ok ? r.parsed : null;
    if (parsedCache.size > 500) parsedCache.clear();
    parsedCache.set(agent.weightExpression, parsed);
  }
  return parsed
    ? { waitingTaskWeightHundredths: agent.waitingTaskWeightHundredths, expression: parsed }
    : { waitingTaskWeightHundredths: agent.waitingTaskWeightHundredths, expression: null, expressionInvalid: true };
}

/** #6114: whether the rule's expression reads `task.openChildren`, so a pending task's open children must be counted too. */
export function ruleReadsOpenChildren(rule: WeighingRule): boolean {
  return rule.expression?.reads.includes('task.openChildren') ?? false;
}

/**
 * A task weight as a caller sends it (`setAgentTaskWeight`): 0.1 to 100 with at most two decimal places. Returns
 * hundredths, or null when it is out of range or finer than a hundredth (nothing is rounded into range).
 */
export function parseTaskWeight(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const hundredths = Math.round(v * WEIGHT_SCALE);
  if (hundredths / WEIGHT_SCALE !== v) return null;
  return hundredths >= TASK_WEIGHT_MIN_HUNDREDTHS && hundredths <= TASK_WEIGHT_MAX_HUNDREDTHS ? hundredths : null;
}
