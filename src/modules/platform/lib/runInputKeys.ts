/**
 * Keys a caller's run input may not carry at the top level.
 *
 * A key starting `__` belongs to the platform. A manual run's input (`triggerAppRun` `eventData`, `runTask` `args`,
 * `importNode` `taskArgs`), and a schedule's or webhook's stored `eventData` when it is written (createAgentSchedule,
 * updateAgentSchedule, createAgentWebhook; #8856), is refused when one of its top-level keys starts with it: RUN_INPUT_KEY_RESERVED, a typed
 * refusal (cor:api:260) whose `extensions.path` names the key and never a value. Nested keys stay data. The server adds its
 * own `__` keys after the check (`mintManualRun`, from the separate `aiConfigName` argument). `__proto__` keeps its own
 * refusal (`assertNoReservedJsonKey`, #5733), which is judged first.
 */
import { GraphQLError } from 'graphql';
import { boundReflectedPath } from '../../../shared/lib/jsonKeyReserved.js';

export const RESERVED_RUN_KEY_PREFIX = '__';

/** The refusal text, the path and nothing the caller sent as a value. */
function runInputKeyReservedMessage(path: string): string {
  return `${path}: top-level keys starting with ${RESERVED_RUN_KEY_PREFIX} are reserved. Nothing was run.`;
}

/** Throws RUN_INPUT_KEY_RESERVED when `value` has a top-level own key starting `__`; `arg` is the caller's name for it. */
export function assertNoReservedRunKey(arg: string, value: unknown): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  const key = Object.keys(value).find((k) => k.startsWith(RESERVED_RUN_KEY_PREFIX));
  if (key === undefined) return;
  const quoted = JSON.stringify(key);
  // A long key is cut in the middle; the last argument is how much of the path's tail (the quoted key and `]`) is kept.
  const path = boundReflectedPath(`${arg}[${quoted}]`, quoted.length + 1);
  throw new GraphQLError(runInputKeyReservedMessage(path), { extensions: { code: 'RUN_INPUT_KEY_RESERVED', path } });
}
