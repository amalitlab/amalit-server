/**
 * Save-time and evaluate-time structural validation for edge conditions.
 * A single AST walk checks: JSONLogic shape, operator allowlist, var-path
 * scope, reserved names, AST size, and nesting depth.
 */

import type { EvaluationError } from './errors.js';
import {
  V1_OPERATORS_SET,
  VALID_SCOPE_PREFIXES,
  VALID_BUILTINS,
  RESERVED_VAR_PATHS,
} from './operators.js';

const MAX_AST_SIZE_BYTES = 8192;
const MAX_AST_DEPTH = 10;

export type ValidateResult =
  | { ok: true }
  | { ok: false; error: EvaluationError };

/**
 * #6114: what a caller of the same engine allows beyond the shared shape, operator, size and depth rules. The edge
 * condition's own rules ({@link EDGE_CONDITION_RULES}) are one instance; the task-weight expression of
 * `proj/lib/agentTasks/taskWeight.ts` is another, with its own variables and no clock.
 */
export interface LogicExpressionRules {
  /** Judge one literal variable path (a `var` path, or a `missing` / `missing_some` field). */
  checkVarPath: (path: string) => ValidateResult;
  /**
   * Refuse a `var` whose path is itself an expression (`{"var": {"var": "x"}}`), so every variable the expression reads
   * is one `checkVarPath` judged. Unset keeps the edge condition's behaviour, which defers such a path to the recursion.
   */
  literalVarPathsOnly?: boolean;
}

/**
 * Validates a JSONLogic edge condition. Null/undefined is valid (means
 * the edge fires unconditionally).
 */
export function validateEdgeCondition(condition: unknown): ValidateResult {
  return validateLogicExpression(condition, EDGE_CONDITION_RULES);
}

/**
 * #6114: the edge condition's structural walk under the caller's own variable rules. Null/undefined is valid. The
 * operator allowlist (`V1_OPERATORS`), the size and the depth bounds are the engine's and hold for every caller.
 */
export function validateLogicExpression(condition: unknown, rules: LogicExpressionRules): ValidateResult {
  if (condition === null || condition === undefined) {
    return { ok: true };
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(condition);
  } catch {
    return failure('INVALID_JSON', 'condition is not JSON-serializable', {});
  }
  if (serialized === undefined) {
    // JSON.stringify can return undefined for top-level functions/symbols.
    return failure('INVALID_JSON', 'condition serializes to undefined', {});
  }
  if (serialized.length > MAX_AST_SIZE_BYTES) {
    return failure(
      'AST_TOO_LARGE',
      `condition serialized size ${serialized.length} exceeds limit ${MAX_AST_SIZE_BYTES}`,
      {},
    );
  }

  return walkAst(condition, 0, rules);
}

function walkAst(node: unknown, depth: number, rules: LogicExpressionRules): ValidateResult {
  if (depth > MAX_AST_DEPTH) {
    return failure(
      'AST_TOO_DEEP',
      `condition nesting depth exceeds limit ${MAX_AST_DEPTH}`,
      {},
    );
  }

  if (Array.isArray(node)) {
    for (const child of node) {
      const r = walkAst(child, depth + 1, rules);
      if (!r.ok) return r;
    }
    return { ok: true };
  }

  if (node === null || typeof node !== 'object') {
    return { ok: true };
  }

  const keys = Object.keys(node);
  if (keys.length === 0) {
    return { ok: true };
  }
  if (keys.length > 1) {
    return failure(
      'INVALID_JSONLOGIC',
      `JSONLogic operator nodes must have exactly one key; found ${keys.length}: ${keys.join(', ')}`,
      {},
    );
  }

  const operator = keys[0];
  if (!V1_OPERATORS_SET.has(operator)) {
    return failure(
      'DISALLOWED_OPERATOR',
      `operator '${operator}' is not in the v1 allowlist`,
      { operator },
    );
  }

  const args = (node as Record<string, unknown>)[operator];

  // var: validate the path against scope and reserved-name rules.
  if (operator === 'var') {
    const r = checkVarReference(args, rules);
    if (!r.ok) return r;
  }
  // missing / missing_some: validate each field path.
  if (operator === 'missing' || operator === 'missing_some') {
    // #6114: with literal paths only, `missing` may also name one field as a bare string (json-logic reads it), and that
    // field is judged like any other; a field list that is not literal strings is refused, as a computed var path is.
    // Edge conditions keep their slice-1 reading.
    if (rules.literalVarPathsOnly) {
      const fields = operator === 'missing' ? (typeof args === 'string' ? [args] : args) : Array.isArray(args) ? args[1] : undefined;
      if (!Array.isArray(fields) || !fields.every((f) => typeof f === 'string')) {
        return failure('INVALID_JSONLOGIC', `${operator} takes literal field names only`, {});
      }
      for (const p of fields as string[]) {
        const r = rules.checkVarPath(p);
        if (!r.ok) return r;
      }
      return walkAst(args, depth + 1, rules);
    }
    const paths = extractFieldPaths(operator, args);
    for (const p of paths) {
      const r = rules.checkVarPath(p);
      if (!r.ok) return r;
    }
  }

  return walkAst(args, depth + 1, rules);
}

function checkVarReference(args: unknown, rules: LogicExpressionRules): ValidateResult {
  // var args can be: a string path, an array [path, default], or null/empty
  // (= the entire data bag). Anything else is structurally invalid.
  if (args === null || args === undefined || (Array.isArray(args) && args.length === 0)) {
    // The whole data bag. #6114: a caller that names every variable refuses it, so nothing is read unjudged.
    return rules.literalVarPathsOnly
      ? failure('UNKNOWN_SCOPE', 'a var must name one variable; the whole data bag is not an input', {})
      : { ok: true };
  }

  let path: unknown;
  if (typeof args === 'string') {
    path = args;
  } else if (Array.isArray(args)) {
    path = args[0];
  } else if (typeof args === 'object') {
    // Nested expression — recursion in walkAst handles its operators
    // and var refs. Nothing scope-checkable here at this level.
    return rules.literalVarPathsOnly ? computedPathRefused() : { ok: true };
  } else {
    return rules.literalVarPathsOnly ? computedPathRefused() : { ok: true };
  }

  if (typeof path !== 'string') {
    // Computed path (an expression) — defer to recursion.
    return rules.literalVarPathsOnly ? computedPathRefused() : { ok: true };
  }
  return rules.checkVarPath(path);
}

function computedPathRefused(): ValidateResult {
  return failure('UNKNOWN_SCOPE', 'a var path must be a literal string naming one variable', {});
}

/** The edge condition's variable rules: a known scope or a time builtin, and never a reserved name. */
export const EDGE_CONDITION_RULES: LogicExpressionRules = { checkVarPath: checkEdgeVarPath };

function checkEdgeVarPath(path: string): ValidateResult {
  if (VALID_BUILTINS.includes(path)) return { ok: true };

  const hasScope = VALID_SCOPE_PREFIXES.some((p) => path.startsWith(p));
  if (!hasScope) {
    return failure(
      'UNKNOWN_SCOPE',
      `'${path}' does not begin with a valid scope (memory./chat./agent./message.data./app./task./channel./user.) or builtin (now()/today())`,
      { field: path },
    );
  }

  for (const reserved of RESERVED_VAR_PATHS) {
    if (
      path === reserved ||
      path.startsWith(reserved + '.') ||
      path.startsWith(reserved + '[')
    ) {
      return failure(
        'RESERVED_NAME',
        `'${path}' references reserved name '${reserved}'`,
        { field: path },
      );
    }
  }

  return { ok: true };
}

function extractFieldPaths(op: 'missing' | 'missing_some', args: unknown): string[] {
  if (op === 'missing' && Array.isArray(args)) {
    return args.filter((x): x is string => typeof x === 'string');
  }
  if (op === 'missing_some' && Array.isArray(args) && args.length === 2) {
    const fields = args[1];
    if (Array.isArray(fields)) {
      return fields.filter((x): x is string => typeof x === 'string');
    }
  }
  return [];
}

function failure(
  code: EvaluationError['code'],
  message: string,
  detail: EvaluationError['detail'],
): ValidateResult {
  return { ok: false, error: { code, message, detail } };
}
