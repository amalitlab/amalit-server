/** Types for the #2163 part 2 reminder hook, so its decision logic is unit-tested from TypeScript without a build. */
export const FLOOR_TOKENS: number;
export const THRESHOLDS: ReadonlyArray<readonly [string, number] | readonly [string, number, number]>;
export const ESCALATION_TOKENS: number;
export const HYSTERESIS_TOKENS: number;
export const MAX_FIRES: number;
export const FUTURE_SKEW_MS: number;
export const TAIL_BYTES: number;
export const LOOKBACK_MAX_BYTES: number;
export const LOOKBACK_BUDGET_MS: number;
export const STDIN_MAX_BYTES: number;
export const STATE_MAX_AGE_MS: number;
export const STATE_MAX_FILES: number;
export const LOG_MAX_BYTES: number;
export const LOCK_WAIT_MS: number;
export const LOCK_STALE_MS: number;
export const STOP_REMINDER_TEXT: (reclaimableK: number, thresholdK: number) => string;
export const FINISH_REMINDER_TEXT: (reclaimableK: number, thresholdK: number) => string;
export const REMINDER_TEXT: (reclaimableK: number, thresholdK: number) => string;
export function thresholdFor(model: unknown): number | null;
export function escalationFor(model: unknown): number;
export const OTHER_FAMILIES: ReadonlyArray<string>;
export function modelFamily(model: unknown): string;
export interface Arm {
  fires: number;
  atReclaimable: number | null;
  firedThreshold: number | null;
  lastBoundary: string | null;
  lastFinish: string | null;
  lastReclaimable: number;
  updatedAt: number;
}
export function scanTail(text: string, startedAtBeginning: boolean): {
  assistant: { idx: number; ts: unknown; model: unknown; input: unknown; read: unknown; create: unknown } | null;
  boundary: { idx: number; ts: unknown; uuid: unknown; postTokens: unknown } | null;
  finish: string | null;
};
export const COMMAND_MAX: number;
export function stripQuotes(command: string): string;
export function cliFinishVerbs(command: unknown): Set<'finish' | 'cancel'>;
export function observe(scan: ReturnType<typeof scanTail>, now: number, startedAtBeginning?: boolean):
  | { skip: 'unknown-model'; model: unknown }
  | { skip: string }
  | { occupied: number; model: string; boundaryId: string | null; skip?: undefined };
export function decide(state: Partial<Arm> | null, obs: { occupied: number; model: string; boundaryId: string | null }, now: number, finish?: string | null):
  { next: Arm; fire: boolean; kind: 'arm' | 'finish' | null; reclaimable: number; threshold: number };
export function vetTranscriptWhy(path: unknown, env: Record<string, string | undefined>, uid?: number, stat?: (p: string) => { isFile(): boolean; uid: number }): { path: string; why?: undefined } | { why: string; path?: undefined };
export function vetTranscript(path: unknown, env: Record<string, string | undefined>, uid?: number): string | null;
export function run(stdin: unknown, env: Record<string, string | undefined>, opts?: { now?: number; uid?: number; nowMs?: () => number; stat?: (p: string) => { isFile(): boolean; uid: number } }): string | null;
export function withLock<T>(dir: string, sid: string, fn: () => T, nowMs?: () => number, hooks?: { beforeTakeover?: (lock: string) => void }): T | undefined;
