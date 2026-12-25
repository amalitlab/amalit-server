/**
 * #589 — the path-pattern dialect of `amalit_match_paths`
 * (hrn:node:hadronmemory.com:specs:cor:api:020:01): `*` matches any run of characters within one `/` segment, `**` as a
 * whole segment matches zero or more segments, `?` matches one character other than `/`; every other character matches
 * itself, case-sensitive, over the whole path. No braces, character classes or negation.
 *
 * Hand-rolled with no regular expression: a stored pattern is written by whoever writes the memory, and a backtracking
 * regex built from it could hang the server. Both loops below only ever return to the LAST star, so a match costs at
 * most pattern length times path length. The caller's budget bounds the work: compiling a pattern is charged its
 * length plus {@link SEGMENT_STEPS} for each segment, each loop step is charged, and compiling keeps one star of a run so the loops after them cannot walk one free.
 */
const GLOBSTAR = Symbol('**');
/**
 * What compiling charges for each `/`-separated segment, on top of the pattern's length: a segment costs an array and a
 * match loop of its own, which the length alone does not show (a pattern of slashes is cheap by length, dear to match).
 */
const SEGMENT_STEPS = 8;

export type CompiledGlob = ReadonlyArray<typeof GLOBSTAR | readonly string[]>;
export type SplitPath = ReadonlyArray<readonly string[]>;

/** The steps left to one call, and the mark below which {@link matchingPatterns} next pauses. */
export interface GlobBudget {
  steps: number;
  pauseBelow?: number;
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

export function compileGlob(pattern: string, budget?: GlobBudget): CompiledGlob {
  const segments = pattern.split('/');
  if (budget) spend(budget, pattern.length + SEGMENT_STEPS * segments.length);
  const compiled: Array<typeof GLOBSTAR | readonly string[]> = [];
  for (const segment of segments) {
    if (segment !== '**') compiled.push([...segment.replace(/\*{2,}/g, '*')]);
    else if (compiled[compiled.length - 1] !== GLOBSTAR) compiled.push(GLOBSTAR);
  }
  return compiled;
}

function spend(budget: GlobBudget, steps = 1): void {
  budget.steps -= steps;
  if (budget.steps < 0) throw new GlobBudgetError();
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * The patterns that match at least one of the paths, in the order given. Hands the event loop back about every
 * `slice` steps, inside one list of patterns too.
 */
export async function matchingPatterns(
  patterns: readonly string[],
  paths: readonly SplitPath[],
  budget: GlobBudget,
  slice: number,
  pause: () => Promise<void> = nextTurn,
): Promise<string[]> {
  budget.pauseBelow ??= budget.steps - slice;
  const found: string[] = [];
  for (const pattern of patterns) {
    const glob = compileGlob(pattern, budget);
    for (const path of paths) {
      const hit = matchGlob(glob, path, budget);
      if (budget.steps < budget.pauseBelow) {
        budget.pauseBelow = budget.steps - slice;
        await pause();
      }
      if (hit) {
        found.push(pattern);
        break;
      }
    }
  }
  return found;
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
