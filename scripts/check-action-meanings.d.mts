// Types for the #9262 append-only check of platformActionMeanings.json; the logic is check-action-meanings.mjs.
export const RECORD: string;
export interface CheckResult { ok: boolean; lines: string[] }
export function evaluate(args: { baseText: string | null; headText: string | null }): CheckResult;
export function checkBetween(git: (args: string[]) => string, baseSha: string, headSha: string): CheckResult;
export function run(args: { env: Record<string, string | undefined>; payload: unknown; git: (args: string[]) => string }): CheckResult;
