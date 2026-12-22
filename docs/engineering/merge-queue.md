# Merge queue (hadron-server, #4819)

Moved out of `AGENTS.md`; the short form stays there.

`main` merges through a GitHub **merge queue**, set by the `main` ruleset (id 25457960; the settings as first applied are
in #4819's PR body). The queue builds `main` plus the entry, and plus the entries ahead of it,
and runs the required checks on that merged tree through the `merge_group` event, so two PRs that are green alone and
break together fail in the queue and not on `main`.

- **Required checks:** `test` (Unit Tests), `tsc`, `no-agent-specific-code`, `no-station-refs`, `urn-rename-aliased` and
  `module-boundaries` (Module Boundaries, since #6868; read the live ruleset for the current list). Only these gate a queue
  entry. The other workflows that list `merge_group` report a result on the merged tree but do **not** block the merge, so a red
  one is a finding to act on, not a stop. `tsc` has no `paths:` filter on any trigger on purpose: a required check that a path
  filter keeps from running never reports, so it would block every PR (and every queue entry) that touches no `.ts` file.
- **A new workflow needs a decision.** `scripts/check-merge-queue-workflows.test.ts` has one entry per workflow file (in the queue
  or not, and why) and fails on a workflow that has none. It also fails if a required job is skipped, matrixed or renamed on a
  `merge_group` event (a skipped job reports as passing, a matrix renames the check), or if a required workflow could cancel a
  queue entry. It admits one job-level `if:` that reads the event: the exact draft guard on `test.yml`'s `test` job (#5765),
  which is true on every `merge_group` event. A workflow whose base logic reads `github.base_ref`, the PR's labels or `github.event.before` must get its own
  `merge_group` branch first (a queue entry has none of them); `migration-replay.yml` and `graphql-sdl-parse.yml` are left out for
  that reason today. A queued workflow also may not mention `secrets` or declare a write permission (pinned), because a queue run
  executes the merged tree in the base repository's context. A workflow with no `permissions:` block gets the repository default
  token permission, which no test can read: confirm `default_workflow_permissions` is `read` before applying the ruleset. `restore-private-cluster.yml` is off the queue too: it is advisory
  and a queue run adds nothing a PR-head run does not show.
- **`concurrency`:** a `merge_group` run has no `pull_request.number`, so its group is its own `run_id` and it is never cancelled by
  another run. Intended, and pinned by the test above.
- **When a queue entry fails,** the queue removes it and the entries behind it rebuild without it. Read the failing check and fix
  it on the PR branch. A new push means the reviewers who approved the old head must read the new one (or confirm that their
  approval still holds when only comments or tests changed), and then you enqueue the PR again.
- **No second chances for a failed test** (Holger, 2026-12-15, "No second chances for flakey tests."; the rule is
  `hrn:node:hadronmemory.com:hadron-server:conventions:no-second-chances-for-flaky-tests`). Never re-run a failed test, diagnosed
  or not, and never push an empty commit to get a new run: a diagnosis justifies the fix, not a re-run. A test that fails outside
  your change is a finding to record, and it is fixed first in its own test-only PR on `main`, which boards ahead of the PR it
  blocked. Then either take `main` into the PR, freeze the new head on green CI, bind new seats (every new head needs them: a
  verdict counts only at the head its seat was bound to) and board it, or board it at its red head under the exception below.
  Cancel a re-run already started with `gh run cancel <run>`; the cancelled attempt counts for nothing.
  - **Boarding at a red head** (Holger, 2026-12-17, standing). All of these must hold: the cause is found, in code the PR does not
    touch; the repair is already on `main`; the merge train's full suite passes on the merged tree; no job is re-run. A merge that
    is clean as text can still fail to compile, so run `tsc` on the merge result before you say yes.
  - **In a merge train** (Holger, 2026-12-17, standing, every train; same node as above). The train operator, who pushes the
    train's merged result to `main`, follows it: a failed test in the train's suite means **no push**. There is no "passed alone
    twice, so push" check. Post the failure in the team chat, and hold the train until the cause is fixed in its own test-only PR
    on `main`; then restart it. It does not override the two exceptions around it: a test failure never counts as a job that
    failed before any repository code ran, and a red PR head boards only when the train's full suite passes on the merged tree.
  - **A job that failed before any repository code ran** (Holger, 2026-12-18, question QQI, standing). One re-run of that job, once,
    and only if its log shows that no step after checkout or runner setup ran (for example a failed connection to github.com at
    `actions/checkout`). Cite the failed step, with the run and job links, on the PR before the re-run. If the same job fails
    again, or any step after checkout ran, no re-run. A test failure is never covered by this, however sure the diagnosis.
- **Unit Tests runs (#5765):** on a pull request that is ready for review (related tests, or the full suite for harness changes) and the full suite on every queue entry. A draft pull request
  skips them (a skipped `test` is not a pass: nothing ran), and marking it ready starts a run. A push to `main` starts
  none. After a merge through the queue, the queue entry's run is on the same commit, so look for `main`'s result under
  the `merge_group` event. A **direct push** to `main` (by a ruleset bypass actor, as in a local merge train) has no queue
  entry, so it gets **no Unit Tests run at all**: the only suite evidence for it is what the pusher ran.
