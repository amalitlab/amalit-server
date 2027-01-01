/**
 * A per-request budget for URN text (hadron-internal#115, ruling QGK = A): a request-size limit beside the query-size limits of
 * `admission.ts`. Every URN the request hands to the URN door's readers (`urn.ts`) is counted, in UTF-16 code units, against one
 * budget, and the read that would pass it is refused BEFORE the text is looked at.
 *
 * It is a limit on the request, not a rule of the grammar: no URN is refused for its own length (cor:urn:010:01, :02), and
 * the parsers and libraries carry no length check. A single URN longer than the whole budget is the one case a valid URN is
 * refused, and the budget is an operator setting that sits at megabytes. Counting costs one addition, never a scan.
 *
 * The scope is an `AsyncLocalStorage` opened per `/graphql` request and per `/mcp` call. A read outside a scope (a script,
 * a job, a test that opens none) is not counted.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { GraphQLError } from 'graphql';

/** The code a refused request answers with: the existing too-complex refusal, not a new one (QGK). */
export const URN_TEXT_REFUSAL_CODE = 'QUERY_TOO_COMPLEX';
/** The `limit` its extensions name. */
export const URN_TEXT_REFUSAL_LIMIT = 'urn-text';

/** 8 MiB of UTF-16 code units: far above any real request (a 20 KB node URN is the longest valid one on record). */
export const DEFAULT_URN_TEXT_BUDGET = 8 * 1024 * 1024;
export const URN_TEXT_BUDGET_ENV = 'REQUEST_MAX_URN_TEXT_CHARS';

/**
 * The budget, from the environment. An unset variable takes the default; a set one must be a positive integer, and anything
 * else refuses boot (no zero or "off": an operator raises the number), like the other admission limits. Never echoes the value.
 */
export function readUrnTextBudget(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[URN_TEXT_BUDGET_ENV];
  if (raw === undefined) return DEFAULT_URN_TEXT_BUDGET;
  if (!/^[1-9][0-9]{0,14}$/.test(raw)) throw new Error(`${URN_TEXT_BUDGET_ENV} must be a positive integer; refusing to boot.`);
  return Number(raw);
}

/** The refusal. Fixed text: it never echoes the URN or the request. */
export class UrnTextBudgetError extends GraphQLError {
  constructor(public readonly max: number) {
    super('The request carries too much URN text.', {
      extensions: { code: URN_TEXT_REFUSAL_CODE, limit: URN_TEXT_REFUSAL_LIMIT, max, http: { status: 400 } },
    });
    this.name = 'UrnTextBudgetError';
  }
}

interface Budget { readonly max: number; used: number }

const scope = new AsyncLocalStorage<Budget>();

/** The code units the current scope has been charged so far; undefined outside a scope. Read-only, for the margin test (#250). */
export function urnTextUsed(): number | undefined {
  return scope.getStore()?.used;
}

/** Runs `fn` (and everything it starts) with a fresh budget of `max` code units. */
export function withUrnTextBudget<T>(max: number, fn: () => T): T {
  return scope.run({ max, used: 0 }, fn);
}

/**
 * Counts `text` against the current request's budget, and throws the refusal when it would pass it. Called before the text
 * is read. Not a string (a caller that passed something else): nothing to count, the reader refuses it as it always did.
 */
export function chargeUrnText(text: unknown): void {
  if (typeof text !== 'string') return;
  const budget = scope.getStore();
  if (budget === undefined) return;
  // The count stays where it passed, so every later read of the same request is refused too, whatever its size.
  if (budget.used + text.length > budget.max) {
    budget.used = budget.max + 1;
    throw new UrnTextBudgetError(budget.max);
  }
  budget.used += text.length;
}
