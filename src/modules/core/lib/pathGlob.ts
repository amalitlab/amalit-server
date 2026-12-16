/**
 * #589 — the path-pattern dialect of `hadron_match_paths`
 * (hrn:node:hadronmemory.com:specs:cor:api:020:01): `*` matches any run of characters within one `/` segment, `**` as a
 * whole segment matches zero or more segments, `?` matches one character other than `/`; every other character matches
 * itself, case-sensitive, over the whole path. No braces, character classes or negation.
 *
 * Hand-rolled with no regular expression: a stored pattern is written by whoever writes the memory, and a backtracking
 * regex built from it could hang the server. Both loops below only ever return to the LAST star, so a match costs at
 * most pattern length times path length, and every step is charged to the caller's budget.
 */
const GLOBSTAR = Symbol('**');

export type CompiledGlob = ReadonlyArray<typeof GLOBSTAR | readonly string[]>;
export type SplitPath = ReadonlyArray<readonly string[]>;

/** The steps left to one call; {@link matchGlob} spends them. */
export interface GlobBudget {
  steps: number;
}

export class GlobBudgetError extends Error {
  constructor() {
    super('The path patterns cost too much to match against these paths.');
    this.name = 'GlobBudgetError';
  }
}

/** Code points, so `?` takes one character and not half of one. */
export function splitPath(path: string): SplitPath {
  return path.split('/').map((segment) => [...segment]);
}

export function compileGlob(pattern: string): CompiledGlob {
  return pattern.split('/').map((segment) => (segment === '**' ? GLOBSTAR : [...segment]));
}

function spend(budget: GlobBudget): void {
  if (--budget.steps < 0) throw new GlobBudgetError();
}

function matchSegment(pattern: readonly string[], text: readonly string[], budget: GlobBudget): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let resume = 0;
  while (t < text.length) {
    spend(budget);
    if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      resume = t;
    } else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++resume;
    } else {
      return false;
    }
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

export function matchGlob(glob: CompiledGlob, path: SplitPath, budget: GlobBudget): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let resume = 0;
  while (t < path.length) {
    spend(budget);
    const segment = glob[p];
    if (segment === GLOBSTAR) {
      star = p++;
      resume = t;
    } else if (segment !== undefined && matchSegment(segment, path[t]!, budget)) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++resume;
    } else {
      return false;
    }
  }
  while (glob[p] === GLOBSTAR) p++;
  return p === glob.length;
}
