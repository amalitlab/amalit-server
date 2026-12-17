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
 * | `usageActivity` | The usage-activity read for a dashboard widget: the `usageActivity` query as any caller reaches it, and whether a value names one of its bucket sizes. | `analytics` | `use` throws and the server does not start (`NeedsUnfilledError`) |
 *
 * **Why an empty slot refuses.** A run that names a tool the server does not have fails loud before any model call.
 * A server that has not said which tools it has cannot tell an unknown name from a known one, so it must not answer
 * "none": a run would then fail on every tool, or, worse, a default of "all known" would let a misspelt name through.
 *
 * **What the filler can rely on, and must keep to.** It is asked outside any transaction and reads nothing from the
 * database. It answers with a promise, so that a filler may load the tool list when it is first asked: the test
 * setup does (`src/composition/test/registerHooks.ts`), because loading every module's run tools costs a test file
 * about two seconds and most test files never start a run. The server's filler has the list loaded and resolves
 * without a wait. The answer is the one `resolveRunTools` gives: `tools` holds the always-on tools and each known
 * name's definition once, in the order asked; `unknown` holds the names the server does not have, in the order asked.
 *
 * **`usageActivity` (hadron-server#6873, part B).** The dashboard's `USAGE_ACTIVITY` widget shows what the
 * `usageActivity` query answers, and it calls the query itself, not the service beneath it, so that it inherits the
 * query's window defaults and its memory read gate (cor:acl:090:01): a widget configured with a memory the caller
 * cannot read shows empty buckets, as the query would. The query is `analytics`', beside `platform`, so `platform`
 * asks for it here. **The filler must run the query for the caller:** it is handed the caller's own request context
 * and passes it on unchanged, so the gate judges the caller and never `platform`. It adds no check and removes none.
 * The slot is required for the reason above: an empty one would otherwise read as "no usage", silently, on every
 * dashboard (decided when the slot was proposed, hadron-server#6873, 2026-12-17).
 *
 * A process that reads the slot without having loaded the composition is refused (`NeedsNotComposedError`);
 * `scripts/modules/check-slot-readers.mjs` names such a script before it is run.
 *
 * The ruling for both slots is the blanket one for slots that carry existing behaviour unchanged (question QOS of
 * the remainder epic hadron-server#6864, answered by Holger on 2026-12-16).
 */
import { defineNeeds } from '../../shared/lib/needs.js';
import type { RunToolDef } from './lib/runner/tools/types.js';
import type { Context } from '../core/api/graphql/schema/resolvers.helpers.js';

/** What the server answers about a list of run-tool names. */
export interface ResolvedRunTools {
  /** The tools every run has, then the definition of each known name, each once. */
  tools: RunToolDef[];
  /** The names this server has no run tool for. */
  unknown: string[];
}

/** A bucket width of the usage-activity read: the members of the GraphQL enum `UsageActivityBucketSize`. */
export type UsageActivityBucketSize = 'DAY' | 'WEEK' | 'MONTH';

/** The usage-activity read as `platform`'s dashboard asks for it. See "`usageActivity`" at the head of this file. */
export interface UsageActivityRead {
  /** The `usageActivity` query, run with the caller's own context `ctx`, which its read gate judges. */
  query: (
    args: {
      from?: string | null;
      to?: string | null;
      bucket?: UsageActivityBucketSize | null;
      memoryRefs?: string[] | null;
      timeZone?: string | null;
    },
    ctx: Context,
  ) => Promise<unknown>;
  /** Whether `v` names a bucket size, for a value that never passed GraphQL's enum validation (a widget's raw config). */
  isBucketSize: (v: unknown) => v is UsageActivityBucketSize;
}

export interface PlatformNeeds {
  /** Which of `names` are run tools of this server. Reads no database; see the head of this file. */
  runTools: (names: readonly string[]) => Promise<ResolvedRunTools>;
  /** The usage-activity read, as a record; answers at once. */
  usageActivity: () => UsageActivityRead;
}

export const platformNeeds = defineNeeds<PlatformNeeds>('platform', {
  runTools: { required: true },
  usageActivity: { required: true },
});
