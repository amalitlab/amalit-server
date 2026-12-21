export const CLAIM_PATTERN: RegExp;
export function scanClaims(source: string): Array<{line: number; coord: string; text: string}>;
export const TYPEDEFS_PATHS: string[];
export function readTypeDefsAt(sha: string): string;
