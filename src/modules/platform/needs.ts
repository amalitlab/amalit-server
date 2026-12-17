/**
 * What `platform` needs from the server as a whole (#6153, slice 15 of the remainder epic, hadron-server#6879).
 *
 * `platform` owns App runs and imports no module above it, and nothing of `src/composition`. A run's step names the
 * tools it may call, and which tools exist is a fact of the whole server: `platform` has its own, `proj` adds the
 * task and team-snapshot tools, and the composition adds the GitHub ones. So `platform` declares the question and
 * the composition answers it (`src/composition/hooks.ts`, with `resolveRunTools` of
 * `src/composition/lib/runner/tools/index.ts`).
 *
 * | Slot | What `platform` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `runTools` | Of these tool names, which are run tools of this server (with their definitions, and the tools every run has), and which are unknown? | the composition | `use` throws and the server does not start (`NeedsUnfilledError`) |
 *
 * **Why an empty slot refuses.** A run that names a tool the server does not have fails loud before any model call.
 * A server that has not said which tools it has cannot tell an unknown name from a known one, so it must not answer
 * "none": a run would then fail on every tool, or, worse, a default of "all known" would let a misspelt name through.
 *
 * **What the filler can rely on, and must keep to.** It is asked outside any transaction and reads nothing from the
 * database. It answers with a promise, so that a filler may load the tool list when it is first asked: the test
 * setup does (`src/composition/test/registerHooks.ts`), because loading every module's run tools costs a test file
 * about two seconds and most test files never start a run. The server's filler answers at once. The answer is the
 * one `resolveRunTools` gives: `tools` holds the always-on tools and each known name's definition once, in the order
 * asked; `unknown` holds the names the server does not have, in the order asked.
 *
 * A process that reads the slot without having loaded the composition is refused (`NeedsNotComposedError`);
 * `scripts/modules/check-slot-readers.mjs` names such a script before it is run.
 *
 * The ruling for this slot is the blanket one for slots that carry existing behaviour unchanged (QOS, answered by
 * Holger on 2026-12-16).
 */
import { defineNeeds } from '../../shared/lib/needs.js';
import type { RunToolDef } from './lib/runner/tools/types.js';

/** What the server answers about a list of run-tool names. */
export interface ResolvedRunTools {
  /** The tools every run has, then the definition of each known name, each once. */
  tools: RunToolDef[];
  /** The names this server has no run tool for. */
  unknown: string[];
}

export interface PlatformNeeds {
  /** Which of `names` are run tools of this server. Reads no database; see the head of this file. */
  runTools: (names: readonly string[]) => Promise<ResolvedRunTools>;
}

export const platformNeeds = defineNeeds<PlatformNeeds>('platform', {
  runTools: { required: true },
});
