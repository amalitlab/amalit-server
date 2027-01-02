# The merge train: operator contract

This is the contract of `scripts/merge-train.mjs` and its two companions, `merge-train-test.mjs` and
`merge-train-push.mjs`: what each command needs, what it writes, what the next command checks, and what is left to
the operator. The operator's procedure (when to run a train, how to pick a batch, the chat line, the QA task) is the
`run-a-merge-train` task, `hrn:node:hadronmemory.com:merge-train-operator-system:tasks:run-a-merge-train`; this file
does not repeat it.

Two kinds of statement appear below. "Refuses" means the script checks it and stops. "The operator" means nothing
checks it: it is the operator's job, and a script will not notice if it is skipped. Nothing in this file adds a check.

Everything here was read from the source and the live `--help` at `main` `e25f9e2f39` (hadron-server#6044). If the
code and this file disagree, the code is right and this file needs fixing.

## The commands

```
node scripts/merge-train.mjs list --operator <worker name> [--pr <n>]... [--repo <owner/name>] [--json]
TMPDIR=<short on-disk dir> node scripts/merge-train.mjs build <n>[@<full sha>]... --operator <worker> [--repo <owner/name>] [--json]
TMPDIR=<short on-disk dir> node scripts/merge-train.mjs build <n>... --historical --base <commit> --no-push [--json]
TMPDIR=<short on-disk dir> node scripts/merge-train.mjs test --worktree <absolute path> [--operator <worker>] [--workers <1-12>] [--test-slot] [--keep-failed-clone]
node scripts/merge-train.mjs push --worktree <absolute path> --operator <worker> [--push|--no-push|--verify-only]
node scripts/merge-train.mjs record --result <path> --signature <signed operator> [--repo <owner/name>]
```

`node scripts/merge-train.mjs --help` prints the same usage and the record, origin and preflight notes. Run every
command through `merge-train.mjs`: `test` and `push` hand off to `merge-train-test.mjs` and `merge-train-push.mjs`,
which have no shebang and are not meant to be started on their own.

| Command | Does | Never does |
|---|---|---|
| `list` | Marks each open PR `ELIGIBLE` or `HELD` with every reason, and plans the next train (a P1 alone; otherwise P2, then P3, then P4, each by the arrival of its merge task, at most 6). A missing fact is a `HELD` reason. Two tasks that froze one PR are `BUILD_TASK_AMBIGUOUS`, except a `CANCELLED` or `superseded` one (#7048) and a build that finished with another outcome when exactly one other candidate is open at the same frozen head and the finished one has no open non-seat child of any kind, not only a completion child (#9948, #9989); `record` picks the build task by the same rule. | Write anything. |
| `build` | Fetches `origin/main` (or uses `--base`), makes a new worktree under `$TMPDIR`, merges each PR head with `git merge --no-ff`, drops a PR for one of the `DROP` reasons (a conflict, a moved or unreadable head, not ready, already in the batch), writes the build receipt. A NOT_READY drop names every HELD code and its detail; a PR held only for `MERGEABILITY_UNKNOWN` is read again up to 3 times, 5 s apart, before it is dropped, and drops as HEAD_MOVED if its head moved meanwhile (#6651). | Push. `build --push` is refused. |
| `test` | Installs, generates, typechecks and runs the full suite (slow tests included) in the batch worktree, inside the execution boundary (refused if it cannot be established), reruns failing files once, bisects a real failure on rebuilt subsets, writes the test result. While the suite runs it prints its progress, and a run with no new result for 15 minutes is stopped and reported as stalled (see "Progress and a stalled suite" below). | Push, or signal any process it did not start. |
| `push` | Default `--no-push`: reads and checks the build receipt and its mode flags, then the green result, then the head and clean tree; then runs the pre-push pass twice (readiness at the tested heads, the migration receipts, fresh `main` equal to the base, ancestry, the head and clean tree again, the window). So the head and clean tree are checked three times, the receipt and result once. It publishes nothing. It does not run the GitHub verification that follows a push, so a passing dry run does not show that the push or its verification will succeed. `--push`: pushes the tested head to `main` without force, then verifies it on GitHub and writes the push receipt. `--verify-only`: verifies a batch already on `main` and writes its receipt, with no push. | Force-push, hold a credential, or change the ruleset. |
| `record` | After a verified push: one comment on each merged PR, one chat line for the batch, and the `task finish` commands printed for the operator to run. A rerun posts no duplicate, and a second `record` of the same batch on the same host refuses while one runs (hadron-server#6180; see "The record lock" below). It needs each PR's merge task still open, so it cannot be rerun once the printed `task finish` commands have run. | Finish the merge tasks itself. |

`push --push` uses the operator's own git credential and the `main` ruleset's bypass. Pushing to `main` needs the
operator's row in the authorizations register (hadron-server#5906, "Depends on grant"). The script does not check
the register.

## The receipts: how one step hands to the next

Each step writes a JSON receipt in the batch worktree's own git directory (`git -C <worktree> rev-parse
--absolute-git-dir`, which is `<repo>/.git/worktrees/mt-XXXXXX/`), never in the merged tree. The next step reads it
from there and checks it again before it acts.

| File | Written by | Read and checked by |
|---|---|---|
| `merge-train-build.json` | `build`: `{repo, base, head, worktree, merged[{number, head, ref, commit}], dropped[{number, reason, detail}], historical, diagnostic, builtAt}`. A plain write, into a worktree that did not exist before, so it never replaces another build's receipt. | `test` and `push` (`readBuildState`): the shape, both mode flags present as booleans, at least one merged PR (except a diagnostic rebuild), no PR twice, and the receipt's `worktree` resolving to the `--worktree` given. |
| `merge-train-test.json` | `test`, written atomically (temporary file, then rename). Unless it refuses a retest of a pushed batch (see "Do not run `test` again" below), it writes `suite: ERROR` ("test setup in progress") before anything runs, so an interrupted run never leaves an older PASS behind. The final result carries `historical`, `diagnostic`, `maxWorkers` and `testSlot`. | `push` (`assertGreenResult`) and `record` (`recordInputs`). |
| `merge-train-push.json` | `push --push` or `--verify-only`, atomically, only after the push is verified on GitHub (`verified: true`, `status: PUSHED`). An actual push deletes the old receipt at the moment it pushes; a `--no-push` run leaves it alone. | `record`: it reads the file in the same directory as `--result`. `test`: a verified receipt for the same repository and batch head makes it refuse a retest of that batch (see "Do not run `test` again" below). A damaged one makes it refuse too, and is never treated as absent. |
| `merge-train-push-attempt.json` | `push --push` only, atomically, at the irreversible boundary: after the last pre-push check and before `git push`, in the same step that deletes the old push receipt. `{version, repo, baseMain, batchHead, pushedAt}`; `pushedAt` is the time of the attempt, not proof that a push happened. A `--no-push` run and `--verify-only` do not write it, and nothing deletes it afterwards, so it stays when the push is rejected. | `test` only: a readable marker for the same repository and batch head makes it refuse a retest of that batch (see "Do not run `test` again" below). A damaged one makes it refuse too, and is never treated as absent. |
| `merge-train-test.lock` (a directory) | `test` and `push`, each for its whole run, removed when it ends. | `test` and `push`: one already present makes them refuse, saying a run is in progress or the lock needs operator inspection. |
| `/run/lock/hadron-merge-train-record-<hash>` (a file, not in the worktree) | `record`, for its whole run, removed when it ends. It names the pid, host, repo, head and start time. | `record`: one already present for the same repo and batch head makes it refuse before any external read or write. |

What the checks prove, and what they do not:

- **`test`** re-checks, before and after every suite run, that `HEAD` is the receipt's `head` and that `git status
  --porcelain --untracked-files=normal` is empty. For a live batch it also checks that every PR is still `ELIGIBLE` at
  its pinned head. Its check covers only the run it makes.
- **`push`** does not rely on `test`'s check. It re-checks the head and the clean tree itself (after reading the
  result, and twice more), requires a result for this exact batch (repo, base, head, PRs and their heads) with
  `suite: PASS`, `historical: false`, `diagnostic: false`, `maxWorkers: 12`, `testSlot: false` and no failures, and
  then, twice (the second time after its slow reads): every PR `ELIGIBLE` at its tested head, a migration PR's
  preflight receipt present, fresh `origin/main` equal to the tested base, that base an ancestor of the head, and the
  clock outside UTC :15 to :27. It pushes `<head>:refs/heads/main` and nothing else. Afterwards it checks on GitHub
  that the head is on `main`, that each PR is merged at its tested head with its merge commit inside the batch, and
  that each closing issue is closed. `--verify-only` skips the pre-push guards but still requires the green result and the worktree at the built head with a clean tree.
- **`record`** needs no worktree: it requires the test result and the push receipt to agree (repo, base, head, PRs
  and heads), the receipt to say `verified: true`, and the result `historical: false` and `diagnostic: false`. Then,
  before it writes anything, it checks on GitHub that the head is on `main` and that each PR is merged at its head
  with its merge commit inside the batch, and that `--signature` names the bound operator.
- **What none of them proves.** Files git ignores are not attested (the `merge-train-push.mjs` header says so). The
  operator controls the receipts, the checkout and `origin`, which must name the batch repository (`--help`,
  "Operator preconditions"). A preflight receipt's `Main:` line is taken at its word (`--help`, "Residual").

### The record lock (hadron-server#6180)

`record` reads the PR comments and the team chat to see what is already published, then posts what is missing. Two
runs for the same batch at once could both see nothing and both post. So `record` takes a lock for the batch (the
repository, without case, and the batch head) before its first external read (the bound session, the worker, the
merge tasks, then GitHub and the chat), and holds it until every receipt and announcement it attempts has finished.
Only the local receipt files and the shape of `--signature` are checked before it.

- **Where, and what it covers.** The lock is a file in `/run/lock`, the host's lock directory, created with one
  atomic exclusive open. It holds the pid, host, repo, head and start time. It covers every `record` on that host: separate worktrees, separate clones, other operators and
  other OS users. **It covers one host only.** A `record` of the same batch on another host is not seen, and both
  could post. The trains run on orca1 (see "Platforms and the scratch directory"); run `record` there. A host with no
  writable `/run/lock` refuses: `record` fails closed rather than run unguarded.
- **Refuses.** A lock already present for the batch: `record` exits 1 with `batch <head> is already being recorded on
  this host, or its lock needs operator inspection: <path>`, before any external read or write. Any other failure to make the
  lock refuses the same way (`cannot take the record lock`). A lock is never judged stale or taken over.
- **Releases.** When `record` ends: after success, after a refusal partway (a failed comment or announcement) and after
  any other error, in a `finally`. A later run reads the history again and posts only what is still missing, so a
  partial first run is finished by a rerun. A run owns the lock by the file's identity (device and inode, its
  descriptor held open for the whole run), not its contents. Release checks that the file at the lock's path is that
  run's, then deletes it; the path stays occupied until then, so no other `record` can enter during a release. Any
  other file at the path is left in place and the run says `record lock ownership changed`; a missing one is reported
  (`was removed by someone else`). A release problem after a successful run is a warning
  starting `recording completed, but` and the finish commands are still printed; after a failed run it is added on
  stderr and the run's own error is kept.
- **The operator.** A lock left behind (the process was killed, or the removal failed) blocks only that batch. Check
  that no `record` for that batch is running on the host (the lock file names the pid), then remove the file and
  run `record` again.
- **Residual (ruled on hadron-server#6739, option a).** Between the release's identity check and its delete there is a
  window of two system calls. If, inside it, someone deleted the lock of the running `record` and a second `record`
  created a new one, the release would delete that new lock and a third `record` could then enter. It needs a held
  lock removed by hand while its run is still going, which the operator step above forbids. Closing the window needs an
  OS-managed lock (a lock held by the process itself, released by the kernel when it exits), a host dependency that is
  the project lead's choice.
- An uncertain POST (a comment or chat post whose exit is nonzero) is never retried by `record`: the run stops, and the
  rerun's history read decides what is missing.

## `historical` and `diagnostic`

Both are booleans in the build receipt and in the test result. `readBuildState` refuses a build receipt that lacks
either one, or holds anything but a boolean. When either is `true`, `push` refuses in all three modes (`--no-push`,
`--push`, `--verify-only`) before it reads the test result or runs any further command, and `record` refuses the result. So no command of the train
publishes or records such a batch. Nothing stops an operator from pushing it by hand or editing a receipt (see "What
none of them proves").

| | `historical` | `diagnostic` |
|---|---|---|
| What it is | A replay of an old batch on an old base, to check the script against a known result (the gate's dry run of train 3 batch 6, hadron-server#5904). | A subset of a failing batch, rebuilt on the batch's own base while `test` bisects. |
| Who sets it | `build --historical --base <commit> --no-push`. | `test`'s rebuilder (`makeDiagnosticRebuilder`), the one caller in the scripts that passes `diagnostic: true` to the exported `build`. The command-line parser has no option for it. |
| What changes in `build` | Takes the explicit `--base` instead of fresh `origin/main`; skips the readiness check; needs no `--operator`. | Takes the original base; drops nothing it was asked to merge, or `test` treats the rebuild as an error. |
| What changes in `test` | The before/after check is the head and a clean tree only, not readiness; needs no `--operator`. | Its results only steer the bisect. Only the original batch's result is written to `merge-train-test.json`. |
| `push` | Refuses the build receipt (`historical/diagnostic batches cannot be pushed`), and refuses a result with the flag set. | The same, both checks. |
| `record` | Refuses a result with the flag set. | The same. |

So `test` is the only command that accepts a historical or diagnostic build. `push` reads the receipt and refuses it;
`record` reads the result and refuses it. The pins: `scripts/merge-train5906.test.ts` (push: a historical build
receipt, and the result's flags), `scripts/merge-train5907.test.ts` (record: the result's flags) and
`scripts/merge-train6044.test.ts` (push: a historical or diagnostic build receipt with an otherwise green result,
refused in each mode before any other command runs; the gap hadron-server#6042, Bradley's audit, F2, named).

### Legacy receipts, and what `--verify-only` waits for (#5976 slice B)

- **A receipt or result written before the flags existed is refused, not read as non-diagnostic.** A build receipt without `historical`
  and `diagnostic` as booleans fails `readBuildState` (`build receipt is incomplete or invalid`); a test result without
  `diagnostic: false` fails `push` (`not a full green result`) and `record`. A missing flag is not proof that a batch is safe to
  push, and no provenance of a legacy batch can be established from the file, so the limitation is: **rebuild and retest such a
  batch; it cannot be pushed or recorded from its old files.** A push receipt that carries a `diagnostic` or `historical` key
  with any value (`true`, `"true"`, `1`, `false`, `null`) is refused by `record` too (`pushTrain` never writes either, #8001).
- **`--verify-only` keeps a valid receipt.** When `merge-train-push.json` already holds a verified receipt of exactly this repository,
  base, head and verified PRs, `--verify-only` re-verifies on GitHub and returns that receipt unchanged (its real `pushedAt`,
  `pushExitCode` and `pushWarning` stay). Any other file is replaced by the recovered receipt (`pushedAtSource:
  github-merged-at`).
- **`--verify-only` on a batch that is not on `origin/main` says so at once** (`this batch was never published`), with no wait. A
  failed fetch or ancestry read (an exit other than git's "not an ancestor") and a PR or issue GitHub has not yet updated are
  waited for, in the same bounded ladder, and never repeat a push. After our own `--push`, a head the first read cannot see is
  still waited for, because the remote may lag.

### Why `--historical` requires `--no-push`

`build` never pushes, with or without the flag. `--no-push` on a historical build is a required acknowledgement typed
on the command line: the operator states that this batch is a dry run (hadron-server#5950: "An explicit
`--historical --base <sha> --no-push` mode supports the gate's historical replay and records `historical: true`; this
slice never pushes. The #5906 push guard must reject historical or missing-mode state."). The flag itself enforces
nothing. What keeps a historical batch off `main` is `push` refusing `historical: true`, in the receipt and in the
result.

## Scratch worktrees: who owns them and how to clean up

`build` makes its worktree with `mkdtemp` under `$TMPDIR` (`mt-XXXXXX`), so it never reuses or writes into a directory
it did not create. It registers the worktree in the repository you ran it from. The same applies to `test`'s scratch.

| What | Made by | Removed by |
|---|---|---|
| The batch worktree, `$TMPDIR/mt-XXXXXX` | `build` | **The operator**, after `record` has finished, or when the batch is abandoned (main moved, rebuild). No script removes it. |
| A worktree whose `git worktree add` failed | `build` | `build` removes it only when git does not list it as a worktree and it is empty. Otherwise it keeps it and its error names the path and the command to remove it (hadron-server#5958). |
| A batch worktree left by a later `build` failure | `build` | The operator. A failed git step names the worktree path. A failure outside git (writing the receipt, an unexpected error) may not: `git worktree list` in the checkout you ran `build` from shows it. |
| Bisect worktrees (`diagnostic: true`) | `test` | `test`, when it ends, for each rebuild that finished. If a removal fails it prints `could not remove owned diagnostic worktree <path>`; the operator removes that one. A rebuild that itself fails partway (a hook stopping its merge) is not tracked and stays, with no line printed: `git worktree list` shows it, and the operator removes it. |
| The report directory, `$TMPDIR/mtr-XXXXXX` | `test` | `test`, when it ends. |
| `merge-train-test.lock` | `test`, `push` | The same command, when it ends (in a `finally`, so after an error too). A lock is left when the process was killed before that ran, or when the removal itself failed. Check that no `test` or `push` is running on that worktree, then remove the directory. |
| `/run/lock/hadron-merge-train-record-<hash>` | `record` | `record`, when it ends (in a `finally`). A lock is left when the process was killed, when the removal failed, or when its owner changed during the run. See "The record lock". |

To remove a batch worktree, first check that no `test` or `push` is running on it and that nothing in it is wanted,
then: `git -C <the checkout you ran build from> worktree remove <worktree path>`. git refuses a worktree with
modified or untracked files. Add `--force` only after you have looked at that exact worktree and decided to discard
what is in it; `--force` deletes it with no further check.

- **Receipts are deleted with it.** They live in the worktree's git directory, which `git worktree remove` deletes.
  Removing the worktree before `record` has finished loses the evidence `record` and `push --verify-only` need, and
  no command rebuilds it once the PRs are merged.
- **Do not run `test` again on a batch whose push was attempted.** `test` (`testCommand` in `scripts/merge-train-test.mjs`) refuses the retest, with "a push of this batch
  was attempted or finished", and leaves the green result untouched, so `record` and `push --verify-only` can still read
  it (hadron-server#6206). Under the `test` lock and before it writes anything, it looks (`pushEvidence`, same file) at two files in the
  batch's git directory for this exact repository and batch head: a verified push receipt (`merge-train-push.json`) and
  the push-attempt marker (`merge-train-push-attempt.json`, which `push --push` writes just before it pushes, in
  `pushTrain` in `scripts/merge-train-push.mjs`). Either one makes it refuse. So does one of the two that cannot be used as a record (unreadable, not JSON, not a JSON object, or
  carrying no repository and batch head); the message then names that file instead. Keep a copy of such a file before
  you remove or replace it, because it may be the only evidence.

  The marker does not say whether the push landed. A rejected push leaves it, and so does a push that succeeded but
  was interrupted before the receipt was written; a damaged file leaves the question open in the same way. So do not
  rebuild at once. First find out whether the batch head is on remote `main`:

  1. **Where to run it.** In the batch worktree, or in the checkout you ran `build` from: both share one object store,
     so both have the batch head. From any other clone, first `git fetch <worktree path> <full 40-character head>` so
     the head is present locally. If that fetch fails (the worktree is gone, or the head is not the one you think it
     is), the question is not answered: use the checkout you ran `build` from.
  2. **Find the batch head.** It is the `head` field at the top level of `merge-train-build.json` in the batch's git
     directory (not a `head` inside `merged[]`). If that file is missing or damaged, use the marker's `batchHead` when
     the marker is valid, otherwise the batch worktree's own `HEAD` (`git -C <worktree> rev-parse HEAD`). `push`
     refuses a worktree that is not at the built head with a clean tree, and `test` checks the same before and after
     each run, so it is the built head unless someone committed or reset in it. When you have both the marker's
     `batchHead` and the worktree's `HEAD` and they differ, the question is not answered: find out why before going on.
  3. **Check `origin`, then fetch `main` now.** The scripts refuse an `origin` that does not name the batch repository
     (hadron-server#6208), but that check runs only inside them, not in your shell. So first run
     `git remote get-url origin` and compare it with the `repo` field of the receipt (or the marker); stop if it names
     another repository, such as a fork (`amalitlab/hadron-server` and `amalitlab/amalit-server` are one repository, see
     "The repository rename"). Then `git fetch origin +refs/heads/main:refs/remotes/origin/main`, the same
     ref update `build` makes (it adds `--no-tags --quiet`). Do this just before step 4, and again just before any
     rebuild: "did not land" holds only as of the last fetch.
  4. **Ask git.** `git merge-base --is-ancestor <head> origin/main`, and read its exit code.
     - 0: the head is on `main`. Run `push --verify-only`; a push that reached `main` is recorded, never retested.
     - 1: the head is not an ancestor, so the push did not land, provided no `push` is still running. `push --push`
       writes the marker before it pushes, and holds `merge-train-test.lock` (a directory in the batch's git directory)
       for its whole run: if that directory exists, check that no `push` is running on this worktree before you trust
       the 1. Then re-fetch (step 3) and rebuild the batch instead of retesting it.
     - Any other code, or an error from the fetch: the question is not answered. 128 is the usual one (a missing
       object or a bad ref); a failed fetch is the other. Fix that and ask again. Rebuild only on a 1.
- **Remove only what you created.** The scripts never touch a worktree they did not make, and neither should the
  operator: another worker's worktree is theirs.

## Progress and a stalled suite (hadron-server#6482)

Until then a hung suite looked like a slow one: the result file is written at the end, and the suite's output came back
only when the command exited (on 2026-12-14 a retry pass sat at 0% CPU for 37 minutes with nothing to read).

- **Progress.** The Vitest reporter the runner already loads (`merge-train-unhandled-reporter.mjs`) writes
  `<run directory>/vitest.json.progress` while the suite runs: the files the run set out to do, the files finished, the
  test results so far and the files still open. `test` reads it every 5 seconds and prints one line to stderr when it
  moves, for example `merge-train test: full suite: 12 of 80 files finished, 340 test results, last result <UTC time>`.
  The pass is `full suite` or `failure rerun`. Stdout stays the one JSON result.
- **Stalled.** The clock is the operator's, not the batch's: the time of the last change of the progress record. A run
  with no change for `--stall-seconds` (default 900, that is 15 minutes; 60 to 86400) is stopped (`SIGTERM`, then `SIGKILL`
  10 seconds later; the run is returned two seconds after that even if a descendant still holds its output pipes) and the result is `ERROR` with a reason such as `suite stalled (failure rerun): no new result for 900s,
  so the run was stopped; 1 of 2 files finished, 5 test results; running: src/slow.test.ts; 3 more not started` (the running files first, then a count of the files not started). A stalled run is never
  `PASS` and nothing the batch left behind is read; no pull request is blamed, dropped or rebuilt for it; `push`
  refuses an `ERROR`. A stalled retry pass keeps its stall in the reason (`failure rerun did not complete: suite stalled ...`).
  There is no way to turn the watchdog off.
- **Before the reporter's first record** (a slow start) the run gets three times the stall time (twelve under `--test-slot`). A copy of the scripts whose reporter is older writes no record, so under it a suite longer than that is stopped: update the three scripts together. The slot wrapper may wait for a free slot (it has its own timeout, exit 75), which is why the allowance is longer; a slot run whose reporter never writes is still stopped, at that limit. Without a slot the clock starts with the command. The install,
  generate and typecheck steps are not watched.
- **Why 900 seconds (measured, #9002).** The clock runs between changes of the progress record, so the default has to beat the longest quiet gap in a healthy run, not the suite's length (about 26 minutes in trains 343 to 345). The figures come from the three trains' Vitest reports (about 3,500 files each, 12 workers, no stall); the gap is the difference between consecutive file `endTime`s. The reports were `/var/tmp/mt/state/reports/t343-run1.json` to `t345-run1.json` on the operator host, outside the repository: nothing in the train writes or prunes that directory, so they are not retained for you, and a repeat means running three trains again. The longest gap between two files finishing was 22 seconds (`periodGrantBoot5022.test.ts`, 21.7 to 22.3 s in each), then 15 s (`ticker-wake.test.ts`) and 11 s; a record also moves on each test result, so the real gap is no longer. 900 seconds is about 40 times the longest, which leaves room for a loaded host (the incident's load was about 100 on 32 cores). Lower it with `--stall-seconds` only after measuring again.
- **After a stall, nothing is left behind (checked on the host, #9002).** Only the command `test` started is signalled. Under `--test-slot` that command is `test-slot`, whose one child is the `bwrap` that owns the batch's PID namespace (`--unshare-pid --die-with-parent`): `SIGTERM` is forwarded to it, and if `test-slot` itself is killed `bwrap` dies with it and the namespace with it. Checked with the real `bwrap`: a stand-in parent killed with `SIGKILL`, and one sent `SIGTERM`, each left no process behind. In the cases checked no Vitest worker outlived a stalled result, and the slot is released (only `test-slot` holds its lock). If a run is ever suspected of leaving workers, look for them with `pgrep -af vitest` on the host. That matches every Vitest on the host, other workers' runs included, so compare the PIDs against the suspect run's start time; and run from inside a `bwrap` PID namespace (a sandboxed worker's shell) it sees only that namespace, not the host's processes, so run it from the host itself. The check is a 20-line stand-in (a `bwrap` with the same arguments around two `sleep` children, its parent killed by `SIGKILL` and by `SIGTERM`); it is described in amalit-server#9031 and was repeated by the LOCAL seat with the real `test-slot` ([the LOCAL comment on #9031](https://github.com/amalitlab/amalit-server/pull/9031#issuecomment-8129463171), delta read at [8130093723](https://github.com/amalitlab/amalit-server/pull/9031#issuecomment-8130093723)).
- **The boundary is unchanged (#5976).** The watchdog signals only the command it started (under the sandbox that is
  bubblewrap, which owns the batch's PID namespace and dies with it) and no other process. The progress file lies in the
  run directory the batch can already write; it is read through the same no-link, size-limited reader as the report
  and checked for its exact shape, names from it are shown as printable text only, and the most a forged file can do
  is keep its own run alive until the run ends or the host's other limits stop it. It can never make a result `PASS`.
- **It takes effect only once the operator's checkout is updated (pull main).** The operator runs `test` from
  their own checkout's `merge-train.mjs`, `merge-train-test.mjs` and `merge-train-unhandled-reporter.mjs`; merging this
  changes none of them. Until that checkout is pulled, a hung suite is as silent as before.
- **Not done here:** why the 2026-12-14 retry hung, the tests, the worker count and the suite's speed.

## The execution boundary (hadron-server#5976 item 4)

`test` runs the batch's own code: `pnpm install` with every lifecycle script of the lockfile, `prisma generate`, the
typecheck and Vitest, which load the batch's config, setup files and tests. None of it runs with the operator around
it. Each of those commands runs inside bubblewrap (`/usr/bin/bwrap`, the sandbox decided on 2026-12-22, decision QWM);
the slot wrappers (`tsc-slot`, `test-slot`) stay outside and start the sandbox. Inside:

| | What the batch gets |
|---|---|
| Namespaces | its own user, PID, IPC and UTS namespaces and no capabilities (`--cap-drop ALL`); it dies with `test` and cannot see or signal other processes. No seccomp filter beyond bubblewrap's own |
| `HOME` | `/home/sandbox`, an empty tmpfs: the operator's HOME is not mounted (no `~/.gitconfig` or credential helper, no gh token, no `~/.aws`, no agent account directories, no dotfiles) |
| `/run`, `/tmp` | `/run` is an empty tmpfs (no `/run/user` sockets); `/tmp` and `TMPDIR` are the run's own directory under the train's `TMPDIR`, removed with the run |
| Read-only | `/usr`, `/etc`, the Node runtime, Corepack's cache, the train scripts' directory, the repository's common git directory, and the worktree's own `.git` file, bound over the writable worktree |
| Writable | the worktree under test (not its `.git`) and the run directory, which holds the run's own pnpm store |
| Environment | an allow-list: locale and time zone from the operator, then only what the runner sets (`DATABASE_URL`, `TMPDIR`, the `AMALIT_TEST_*` settings, `NODE_OPTIONS` for the typecheck) and the fork count `test-slot` adds; no token, no `SSH_AUTH_SOCK`, no proxy or registry settings (an install that needs them fails rather than inheriting them); `GIT_CONFIG_NOSYSTEM=1` |

**The `.git` file is read-only** because every git the operator runs later in that worktree follows it: the clean-tree
check after each run, the diagnostic rebuilds and their cleanup, and `push`. A batch that could rewrite it would point
them at a git directory of its own, with a `core.fsmonitor` or `core.sshCommand` that then runs as the operator, or
with a forged result file. Every git the train itself runs also carries `core.fsmonitor=false` and
`core.untrackedCache=false` as command-line configuration, which outranks every file (the boundary's own `git rev-parse`
of the git directory included), and the clean-tree check does not enter submodules, so it refuses a tree that has a
gitlink or a `.gitmodules` (the repository uses none).

**The pnpm store is the run's own** (`<run directory>/pnpm-store`): a store the batch can write must never be one an
install outside the sandbox links from, or a lifecycle script could plant code that a later install runs as the
operator. The cost is a cold install from the registry on every run. Within one run the batch and its diagnostic
subsets share the store; those subsets are the same batch's PRs. The consequence is that a subset's result can be
skewed by what an earlier subset of the same run left in that store, so a bisect's attribution to one PR is a hint,
not a proof; rerun the suspect PR alone before you drop it. The result's `culprit.note` says so beside the PR number.

**Refuses.** Before any command of the batch runs, `test` refuses, writes an `ERROR` result with the reason (`no
execution boundary: ...`) and runs nothing when: bubblewrap is not at `/usr/bin/bwrap`; a path the sandbox binds is the
operator's HOME, a direct entry of it (such as `~/.local`), which would hand on every sibling there, or a directory that
contains HOME, or a path whose real path is the real path of a direct entry of HOME (a HOME entry that is a link out;
each bound path is judged in both spellings, as written and as its real path after symbolic links, against both
spellings of HOME, since bubblewrap binds what a link leads to); the probe does not run (user
namespaces refused) or gives no readable answer; the probe can still see an entry of the operator's HOME (other than the
directories a bind passes through), an environment variable outside the allow-list, a HOME other than the sandbox's, or
a git credential setting (a `credential.*` helper, an `http.*.extraheader`, an `http.*.proxy` or `remote.*.proxy`,
remote or `url.*` URL with userinfo, a `core.sshCommand` or `core.askPass`) in the configuration the worktree reads; the
probe cannot read that configuration at all; or `TEST_DATABASE_URL` (which becomes the batch's `DATABASE_URL`) carries a
password or a key (`password`, `sslpassword`, `passfile`, `sslkey`) or names a host other than this one, or a parameter
through which libpq could (`host`, `hostaddr`, `service`, `servicefile`), or any query parameter but
`application_name`, `connect_timeout`, `connection_limit` and `sslmode` (another one, such as `user` or `options`,
could change the role between the check and the batch), or names no role, or names a role or database that is not a
plain name (lower-case letters, digits, underscores: `psql` would read a database name holding `=` as a connection
string, and connect as another role); or that role reaches beyond the test databases (hadron-server#8028): `test`
connects as it with `psql`, from outside the sandbox and with no `PG*` variable of the operator, and refuses when it or
any role it is a member of is a superuser or has `CREATEROLE`, `REPLICATION` or `BYPASSRLS`, or when it is a member of
any role at all (the owner of the current database, `pg_database_owner`, aside), and also when it cannot connect or
read the answer; or another role that reaches as far logs in from loopback without a password, or the probe for one could not tell (hadron-server#8236, below); or the worktree is under `/tmp`, which the sandbox replaces with the run directory (set `TMPDIR` to a
directory outside `/tmp`). The batch's `DATABASE_URL` is only ever the
URL that check returned: a boundary that names none runs nothing. The reason names counts and variable names, never a
value. A host without a working bubblewrap therefore stops testing until it has one.

**Residual access.** What the batch can still reach, by design or because the boundary does not cover it:

- **The network namespace**, shared with the host: the package registry and the test Postgres need it. With it come
  every service listening on loopback, every abstract-namespace unix socket of the host (D-Bus, agents), and on a cloud
  host its instance-metadata endpoint.
- **The local Postgres, as the role in `TEST_DATABASE_URL`** (hadron-server#8028). `test` refuses that role when it,
  or a role it can become, is a superuser or has `CREATEROLE`, `REPLICATION` or `BYPASSRLS`, or is a member of any
  role (`pg_execute_server_program`, `pg_read_all_data`, `pg_signal_backend`, `pg_monitor` and the rest among them),
  or holds a grant on a server parameter beyond the host step's `SET` on `session_replication_role`. Through that role
  the batch runs no program and reads or writes no file on the server. What it keeps through it is what the role has:
  on orca1 `hadron_train` (see "The test database role"), which pg_hba admits only to `postgres` and its own
  `hadron_train_test*` databases, and which may create databases there, cloned from its own or from any database marked
  as a template (`template0`, `template1`, `hadron_train_empty`, and a template another tool left). It can still read
  what any role may read in `postgres` (the catalog: other databases' and roles' names), take connections and memory
  from the cluster, and hold a transaction open long enough to time out another suite on it.
- **The local Postgres, as any other role pg_hba admits from loopback without a password** (hadron-server#8236).
  Before the batch, `test` reads from `pg_roles`, as the train's role, every role that can log in and is a superuser,
  has `CREATEROLE`, `REPLICATION` or `BYPASSRLS`, or is a member of any role (the train's own role left out), and tries
  to log in as each one on every loopback address the URL's host stands for (`localhost` is `127.0.0.1` and `::1`: a
  `reject` on one must not hide a `trust` on the other), to `postgres` and to the URL's database: no password, no
  prompt (`-w`), five seconds to connect, 120 seconds for the whole probe, and an environment of the connection fields
  only (no `PG*` variable of the operator; the `.pgpass`, service file, TLS certificate and Kerberos sources libpq finds
  through the user's home point at nothing). It refuses when one connects, and names up to five such roles (never a part
  of the URL; a name that is not a plain identifier is counted, not shown). A role that cannot log in is not probed: the
  server refuses it whatever pg_hba says. Only a refusal passes a role (`no password supplied`, `password authentication
  failed`, `no pg_hba.conf entry`, an explicit `reject`, a role that may not log in), and an address where nothing listens
  is skipped when another answered. The role list unreadable, a timeout, the server down, no address answering, or any
  other answer (including a server that words its refusals in another language) refuses the train too. The probe is as
  wide as pg_hba at the time of the run: not a rule added later, a role created after it, or a login that works only
  from another source address or a unix socket. The batch's own login as the train's role is the one left open (it is
  bounded by the entry above). A role that has none of those attributes is not probed, so a plain login role pg_hba
  admits without a password reaches what that role owns or may connect to (a database of its own, for one): keep every
  such role off loopback `trust`, or give it a password. Nor are a role whose only reach is a grant on a server
  parameter, and a `trust` rule that names a database other than `postgres` and the URL's: pg_hba is read through the
  logins it admits, to those two databases.
- **`/etc` and `/usr`**, read-only, whole, with whatever the operator's uid can read there. On a host whose
  `/etc/resolv.conf` points into `/run` (systemd-resolved), name resolution fails inside the sandbox and the install
  fails as `pnpm install failed`; orca1's is a plain file.
- **The batch writes its own Vitest report.** `test` reads it as a regular file only (no link, no FIFO, at most 512 MB
  counted in the bytes read, not the size the file reports), but its content is the batch's word: a PASS attests the
  head, the clean tree and a report from code that could not reach the operator, not that the batch's tests are honest.
  That is what the reviews are for.
- **A preparation failure's reason is partly the batch's text.** When install, generate or the typecheck fails, the
  result's `reason` ends with the last 1000 characters of the command's output, scrubbed of credentials and escapes
  (`merge-train-diagnostic.mjs`) but otherwise as the batch printed it, and that reason goes on into the receipts. A
  batch can therefore place text there (markdown, an @mention) that appears under the train's identity: read it as
  the batch's words, not the train's.
- **The repository's git directory**, read-only: every object in it, including objects fetched from any other remote
  of that repository, and its configuration (the probe refuses only the credential settings above).
- **The other batches' worktrees under `TMPDIR` are not mounted**, but the worktree under test is writable; `test`
  still checks the head and the clean tree before and after every run.
- **`build` is outside the boundary.** It only runs git, but git runs the operator's hooks: with a relative
  `core.hooksPath` a merge hook can come from the batch's own tree (see "Git hooks and commit signing"), and it would
  run as the operator. hadron-server installs no hooks; keep `core.hooksPath` unset or absolute on a train host.
- **`push`** uses the operator's credential by design, and runs no code of the batch; the `.git` it reads is the one
  the batch could not change.

Pinned by `scripts/merge-train5976-boundary.test.ts` with synthetic sentinels only. The test that runs a batch through
the real sandbox skips, visibly, on a host where the boundary cannot be established (GitHub's runners); a train host
sets `AMALIT_REQUIRE_BOUNDARY=1` so that it fails there instead.

### The test database role (hadron-server#8028)

The batch's `DATABASE_URL` role is its whole reach into the cluster, so a train host gives it a role of its own that
reaches only the test databases. Creating it is a **host step**: it needs its own register row, and the host manager
runs it, not the operator. On orca1, as the cluster's superuser (`sudo -u postgres psql -v ON_ERROR_STOP=1`):

```sql
CREATE ROLE hadron_train LOGIN NOSUPERUSER NOCREATEROLE CREATEDB NOREPLICATION NOBYPASSRLS;
-- The suite's base database: only read; every run builds its schema templates and clones beside it (hadron_train_test_*).
CREATE DATABASE hadron_train_test OWNER hadron_train TEMPLATE template0 ENCODING 'UTF8' LOCALE 'en_US.UTF-8';
-- The empty database the schema templates are built from: pgvector is not a trusted extension, so the role cannot create it.
CREATE DATABASE hadron_train_empty TEMPLATE template0 ENCODING 'UTF8' LOCALE 'en_US.UTF-8';
\connect hadron_train_empty
CREATE EXTENSION vector;
\connect postgres
ALTER DATABASE hadron_train_empty WITH IS_TEMPLATE true ALLOW_CONNECTIONS false;
-- Tests that load fixtures with triggers off (SET session_replication_role = replica); it affects only the role's own sessions.
GRANT SET ON PARAMETER session_replication_role TO hadron_train;
```

and in `pg_hba.conf`, **above** every line that could match it (the first matching line wins), then
`SELECT pg_reload_conf();`:

```
host  postgres,hadron_train_test,"/^hadron_train_test_"  hadron_train  127.0.0.1/32  trust
host  postgres,hadron_train_test,"/^hadron_train_test_"  hadron_train  ::1/128       trust
host  all  hadron_train  all  reject
local all  hadron_train       reject
```

`trust` on loopback, because `test` refuses a password in the URL (the batch would read it); the regular expression
needs PostgreSQL 16 or later. The role needs `postgres` too: `CREATE DATABASE ... TEMPLATE` runs from a database other
than its source. Then the operator unsets any `TEST_DATABASE_URL` that names another role, so `test` uses the default
(`postgresql://hadron_train@localhost:5432/hadron_train_test`, empty template `hadron_train_empty`). `test` checks the
role on every run (see "Refuses" above) and stops the train until it holds.

What the suite needs of the role, measured on a disposable cluster (hadron-server#8028, issue comment 7993137957):
`CREATEDB` for its clones, the empty template for pgvector, and `SET session_replication_role` for the fixtures that
load with triggers off. A test that creates a database of its own names it with `scratchDbName` (`<base>_x<tag>_<hex>`,
`src/shared/test/dbWorkers.ts`), so the one pg_hba pattern admits it, and builds it from `emptyTemplate()` where it
needs pgvector; `src/shared/test/scratchDatabases8028.test.ts` fails on a file that does not. The few tests that need a
superuser or CREATEROLE skip under this role, visibly, and run in hosted CI, whose role is a superuser: they are listed
in `ROLE_SKIPS` (`src/shared/test/roleCapabilities.ts`), and the same test fails on a skip that is not listed there.

## Before you remove a lock, a receipt or a worktree: prove it is yours and that nothing is running (hadron-server#5976)

Read this before deleting anything the table above says "the operator" removes. A leftover lock blocks the batch, but a
lock removed from under a live run lets two runs write into one worktree, and a receipt removed early cannot be rebuilt.

**Where a stopped run leaves things**, in the order `test` does them (`testCommand`) and `push` (`pushTrain`):

1. **Before the lock.** `test` and `push` first read the build receipt (`readBuildState`): the worktree must be absolute,
   git must find its git directory, the receipt must be readable and valid, and it must name this worktree (compared by
   real path, so a symlinked path to the same directory is accepted and a symlink to another worktree is not). A failure
   here has written nothing and left no lock. Nothing to clean: fix the cause and run again.
2. **The lock exists, no result written yet.** `test` takes `merge-train-test.lock` in the git directory, then checks the
   push evidence, then writes `suite: ERROR`, `reason: test setup in progress` over any earlier result. The old PASS is
   gone from that moment, by design. A failure after this point (a bad `TMPDIR`, no `--operator` on a live batch) is
   caught: the lock is removed in a `finally`, and the result stays `ERROR`.
3. **A killed process.** Only a process that was killed (or lost its host) skips that `finally`. It leaves the lock, and
   possibly `test setup in progress`, a report directory `$TMPDIR/mtr-XXXXXX` and bisect worktrees. No result is ever
   half PASS: a PASS is written only at the end, atomically. **Never treat an old PASS as current:** `push` reads the
   result for this exact repository, base, head, PRs and heads, requires the head and a clean tree, and refuses
   anything else.

**Ownership, then quiescence, then remove.** All three, in this order:

- **Ownership.** The lock is an empty directory made with mode 0700; it records no pid. So establish ownership from the
  outside: the worktree must be the one in the build receipt of **your own** batch (`jq -r .worktree` of
  `merge-train-build.json` in `git -C <worktree> rev-parse --absolute-git-dir`, compared with `realpath`), and the lock's
  owner must be you (`stat -c '%U %w' <lock>` with GNU stat, as on orca1; on macOS or FreeBSD `stat -f '%Su %SB' <lock>`;
  if the birth time prints `0` or `-`, use the modification time, `%y` or `%Sm`: your OS user, and a creation time inside a
  run you started). A lock in another operator's worktree is theirs: ask them, never remove it.
- **Quiescence.** No process of the batch may still run. One rule, in two parts:
  1. **Nothing runs that you can see.** Both of these print nothing for this worktree, twice, a minute apart:
     ```
     ps -eo pid,user,args | grep -E 'merge-train(-test|-push)?\.mjs' | grep -v grep   # every user's processes; read each line for your worktree path
     n=0; for p in /proc/[0-9]*; do c=$(readlink "$p/cwd" 2>/dev/null) || { n=$((n+1)); continue; }; case "$c" in "$W"|"$W"/*) echo "${p#/proc/} $(tr '\0' ' ' < "$p/cmdline")";; esac; done; echo "unreadable processes: $n"
     ```
     (`W` is the worktree's real path.) The second command also finds the children (`pnpm`, `vitest`, `tsc`, `git`,
     `test-slot` and `tsc-slot` wrappers), which keep the worktree as their working directory. Your own shell sitting in the
     worktree shows up too: leave it first.
  2. **Nothing else could be running there.** The count of unreadable processes is other OS users' (or all of them, on a host
     that mounts `/proc` with `hidepid`), and is normally not zero on a shared host: it is not part of the rule. What
     covers them is that they cannot be inside a directory they cannot enter: `stat -c '%U %a' <worktree>` must print you as
     the owner and a mode with no group or other access (`700`, `750` with no other user in the group, ...). If the
     worktree is open to a group or to others, a process you cannot read cannot be ruled out: ask the host owner before you
     remove anything.

  If anything is running, wait for it or stop it yourself if it is yours; do not clean around a live run.
- **Remove.** `rmdir <lock>`, not `rm -r`: it deletes an empty directory and refuses a lock that holds anything. The report
  directory `$TMPDIR/mtr-XXXXXX` of a dead run is **not** empty, and since the execution boundary it is also the
  sandbox's `/tmp`: it holds `vitest.json`, `vitest.json.unhandled`, the run's own `pnpm-store/` and whatever the batch
  left in its `/tmp`, so `rmdir` refuses it and its contents cannot be listed in advance. Remove it only when it is a
  direct child of your own `TMPDIR`, named `mtr-` and six characters, owned by you (`stat -c %U`) and created during the
  run you are cleaning up after (quiescence above), with `rm -rf -- <dir>`; a directory that fails any of these is not
  the train's, so leave it. The batch may have left entries `rm` cannot remove (a directory without write permission,
  as pnpm's content-addressed store has): when `rm -rf` reports `Permission denied`, run `chmod -R u+rwX -- <dir>` on
  that same directory, which you have just checked is yours (a directory itself, not a symlink: `stat -c %U` without
  `-L`, and `[ ! -L <dir> ]`; `chmod -R` does not follow symlinks while it walks), and remove it again; never `sudo`,
  and never `chmod` or remove anything outside it. A
  bisect worktree (`git worktree list` shows `mt-XXXXXX` entries whose `merge-train-build.json` says `diagnostic: true`) is
  removed with `git -C <checkout> worktree remove <path>` without `--force`; git refuses one with modified or untracked
  files, and `--force` is for a worktree you have looked at.

Then run the step again. Do not edit or delete `merge-train-test.json`, `merge-train-push.json` or
`merge-train-push-attempt.json` to get past a refusal: the push receipts are evidence (see "Do not run `test` again on a
batch whose push was attempted"), and the test result is rewritten by the next `test`.

### A git command that waits for a person

`build`, `test` (which rebuilds subsets) and `push` run `git fetch` and, for `push --push`, `git push` against `origin`. On
a terminal, git asks for a credential it does not have (`Username for 'https://...':`) and waits for you. With no terminal
it fails at once (`could not read Username ... No such device or address`, exit 128). The scripts set nothing for this: it
is the operator's environment. To make a step fail instead of wait, start it with `GIT_TERMINAL_PROMPT=0`: git then never
asks and stops with `terminal prompts disabled` (exit 128; checked against a local HTTP server that answers 401). For ssh
remotes add `GIT_SSH_COMMAND='ssh -o BatchMode=yes'`. A credential helper or an ssh agent still supplies what it holds;
only the question is refused. The credential that `push --push` uses is the operator's own, under the grant named above.

## Git hooks and commit signing

A linked worktree shares the repository's git configuration (`commit.gpgsign` and its signing settings,
`core.hooksPath`), unless per-worktree configuration (`extensions.worktreeConfig`) sets a value for it. Which hooks
run is a second question: with no `core.hooksPath` they come from the shared `<repo>/.git/hooks`; an absolute
`core.hooksPath` names the same directory for every worktree; a relative one resolves against the directory git runs
the hook from. For `post-checkout` during `build`'s `git worktree add` that is the checkout you ran `build` from
(observed with git 2.47.3); for the merge hooks it is the batch worktree, so there it can name a different directory
(the merged tree's copy) or none. hadron-server installs no hooks (no husky, lefthook or `core.hooksPath` setting, at
`e25f9e2f39`): any hook comes from the operator's own setup.

Observed with git 2.47.3 in a scratch repository, one configuration per row, and read against the script's code paths. Other git versions and hook setups were not tried:

| Hook or setting | Runs on | Effect on the train |
|---|---|---|
| `post-checkout` | `build`'s `git worktree add` | A failing hook makes `worktree add` exit non-zero but leaves the worktree registered. `build` stops, keeps the worktree, and names the `git worktree remove` command. |
| `pre-merge-commit` or `commit-msg` failing | `build`'s `git merge` | The merge stops with `MERGE_HEAD` set and nothing unmerged. `build` stops (`git merge of #<n> failed without a conflict`) and names the worktree. It does not drop the PR as a conflict. |
| `commit-msg` or `prepare-commit-msg` rewriting the message | `build`'s `git merge` | The merge commit gets the hook's message instead of `Merge pull request #<n> from <ref>`. It still has the two expected parents, so `build` accepts it. |
| `commit.gpgsign = true`, signer works | `build`'s `git merge` | The merge commits are signed. Nothing in the train checks signatures. The `main` ruleset (25457960) requires none: its rules are deletion, non-fast-forward, pull request, required status checks and merge queue, as read with `gh api repos/hadron-memory/hadron-server/rulesets/25457960` when this was written. Re-read it before relying on this. |
| `commit.gpgsign = true`, signer fails (no agent, missing key) | `build`'s `git merge` | The same as a failing hook: `MERGE_HEAD` set, nothing unmerged, `build` stops and names the worktree. |
| A hook that leaves an untracked, non-ignored file in the worktree | any | `test` and `push` refuse, because the tree is no longer the clean built head (both errors start `worktree differs from`). |
| `pre-push` failing | `push --push` | Nothing reaches `main`. `push` checks the remote, finds the head not there, and stops with `PUSH NOT PUBLISHED` (a fresh, successful read of `origin/main` lacks the tested head; no receipt, the attempt marker stays). If that read fails, or git's ancestry answer is anything but "not an ancestor", it stops with `PUSH OUTCOME UNCONFIRMED ... do not blindly retry` instead (#5976). |

`build` drops a PR as a conflict only when its merge stopped with `MERGE_HEAD` set and git lists unmerged files
(`git diff --name-only --diff-filter=U`); any other failed merge stops the build. In the rows above a failing hook or
signer leaves no unmerged file, so it stops the build rather than dropping the PR. A batch that `build` finishes still
passes through every `push` check above. To build without the
operator's hooks or signing, make both settings effective in every git command `build` starts, which then includes
the batch worktree. Configuration set in the launching worktree alone (`git config --worktree`) does not reach the
new one. The hooks directory must be one you have just created, empty: a directory that already exists may hold
hooks. Either set them in the repository's shared configuration, with no per-worktree value overriding them:

```
d="$HOME/mt-no-hooks" && mkdir "$d" && git config core.hooksPath "$d" && git config commit.gpgsign false
```

(`mkdir` without `-p` fails if the directory exists, and then nothing is set), or pass them through the environment
of each command, which git applies to every command the script starts. That is `build`, and `test` too: on a red
batch `test` bisects by rebuilding subsets in its own process, and that rebuild sees only `test`'s environment. The
assignments go on the same line as the command, and the command runs only if a new, empty hooks directory was
created, for example:

```
mkdir -p "$HOME/mt" &&   # TMPDIR: on disk, at most 68 bytes
hooks="$(mktemp -d "$HOME/mt/no-hooks.XXXXXXXX")" &&  # a new, empty hooks directory, absolute
GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0="$hooks" \
  GIT_CONFIG_KEY_1=commit.gpgsign GIT_CONFIG_VALUE_1=false \
  TMPDIR="$HOME/mt" node scripts/merge-train.mjs build 101 102 --operator "$OPERATOR"
```

Give `test` the same `GIT_CONFIG_*` assignments, with the same `$hooks`; the shared configuration needs nothing per
command.

Set `commit.gpgsign` to `false` explicitly: leaving it out can let a value from another level apply. The scripts have
no flag for it.

## Platforms and the scratch directory

**Supported platform: Linux** (the trains run on orca1). Other platforms are not supported. The script does not
refuse them, but its limits are Linux's: macOS and FreeBSD allow 4 bytes less of socket path, and nothing checks the
scratch filesystem there.

**TMPDIR** must be an absolute, existing directory of at most **68 bytes**, both as written and after symlinks
resolve. The suite's private Postgres clusters put their socket at `<TMPDIR>/pgc-<name>-XXXXXX/.s.PGSQL.<port>`, and
Linux allows 107 bytes for a socket path (`sun_path` is 108 with the NUL). `build` and `test` refuse a longer one.

**TMPDIR must be on disk, not memory-backed.** A train holds a whole worktree and its Postgres clusters there. tmpfs
(`/tmp`, `/dev/shm` on orca1) shares its capacity and inode cap with every session. `build` and `test` refuse tmpfs
and ramfs. They cannot see memory behind a disk filesystem (zram, an overlay over tmpfs), so use a plain directory on
the disk, for example `/home/orca/mt-<you>`.

In full, `build` and `test` refuse a `TMPDIR` (`checkTmpdir`) that:

- is unset or not an absolute path, does not exist, or is not a directory;
- is longer than 68 bytes, as given or once resolved (`realpath`). The suite starts private Postgres clusters with
  sockets under `TMPDIR`, and Postgres accepts a socket path of at most 107 bytes (Linux's 108-byte `sun_path` with
  its terminating NUL). The 68 leaves room for `/pgc-<name>-XXXXXX/.s.PGSQL.<port>`;
- is on tmpfs or ramfs. **This is checked on Linux only.** On any other platform the filesystem is not checked.

The platform matrix and the filesystem property were decided in hadron-server#6043 (documentation only; the
investigation, with the macOS and FreeBSD limits, is on that issue).

## Host setup: the test database, the slots and the fork count (hadron-server#5976)

What `test` assumes of the host, read from `runBuiltSuite` in `scripts/merge-train-test.mjs` (the code is right if this
file disagrees):

| Setting | What `test` does | What it means for you |
|---|---|---|
| Test database | Every step runs with `DATABASE_URL` and `TEST_DATABASE_URL` (which `vitest.config.ts` and the harness read) set to `$TEST_DATABASE_URL`, or, when that is unset, to `postgresql://hadron_train@localhost:5432/hadron_train_test`, and with `AMALIT_TEST_EMPTY_TEMPLATE` set to `$TEST_EMPTY_TEMPLATE`, or `hadron_train_empty`. `test` refuses a role that reaches beyond the test databases (see "The test database role"). | The default is **orca1's**: the train's own role `hadron_train` on `localhost:5432`, base database `hadron_train_test`, which the host step creates. It is not portable. On another host set `TEST_DATABASE_URL` (and `TEST_EMPTY_TEMPLATE`) for `test`. The suite clones its own per-schema databases beside the base (`hadron_train_test_*`), so the train never writes into the dev database, nor into the templates other checkouts build for `hadron_test` (`vitest.config.ts` keeps `holger`'s `hadron_test` for local runs). |
| `tsc-slot` | A **full** run (no failing-file rerun) typechecks with `tsc-slot run -- pnpm tsc --noEmit`, with `--max-old-space-size=8192` added to `NODE_OPTIONS`. It does this with or without `--test-slot`. | `tsc-slot` is a host command (`~/.local/bin/tsc-slot` on orca1) that waits for one of the host's typecheck slots. It must be on `PATH`: if it is not, the step fails as `tsc-slot run failed` and names the spawn error. If no slot frees within its wait (900 s by default) it exits 75 and the step fails the same way. |
| `--test-slot` | The suite and the failing-file reruns run as `test-slot run -- pnpm vitest run ...`. The result records `testSlot: true`. | `test-slot` waits for one of the host's full-suite slots and for the host load to allow it, and clamps the fork count to 4. With `--test-slot`, `--workers` must be 1 to 4 (`workers must be 1–12, or 1–4 with test-slot`). If no slot frees in time it exits 75 with no report and `test` says `test-slot timed out; no suite ran`. |
| `--workers <1-12>` | Sets `AMALIT_TEST_MAX_WORKERS`; the default is 12. The suite also runs with `AMALIT_TEST_PARALLEL=1` and `AMALIT_TEST_SLOW=1`, so the slow tests run too. | **The 12-fork default is the merge-train operator's explicit grant for a train, not a host-wide grant.** Anyone else's full suite on orca1 uses `--workers 4 --test-slot`, and the operator confirms its current host-load grant before running 12 (the header of `merge-train.mjs`). Nothing in the script checks the grant. |
| `--keep-failed-clone` | Sets `AMALIT_TEST_KEEP_FAILED_CLONE=1` for the MAIN suite step only, not for its failing-file reruns (each rerun is a second run that could keep a second clone; nothing else sets it: the environment is an allow-list). When a test file fails, the **first** failing file's worker clone (one per run) is left in place instead of dropped, its keep note (`amalit-keep-failed-clone until=<time>`) makes the orphan sweep skip it for 24 hours, and the failing worker reads the vector state of its clone at the moment of the failure, and the teardown prints, on stderr, that state, the clone's name (as the run ended: files that ran on that pool after the failing one kept writing to it, and are listed), `SELECT vector_dims(embedding), count(*) FROM node_embeddings GROUP BY 1`, `SELECT pg_relation_size('node_embeddings_embedding_hnsw')`, the test files that ran on that pool before the failing one, and the drop command. | Turn it on for a train run you want to read after a flake (hadron-server#8502, for the vector-dimension flake of #8408). Hugo reads the clone with `psql` on the name printed; a run with no failing file keeps nothing. Drop it when done: `DROP DATABASE "<name>" WITH (FORCE)` from the `postgres` database (the sweep collects a kept clone after 24 hours only if its run is provably dead in the same scope; the scope includes the pid namespace (`computeRunScope`), and each sandboxed train run has its own, so by that rule no later run collects a train's kept clone: plan on this manual drop; not yet observed on orca1). A clone is a full test database: at most one is kept per train run (the main suite; reruns keep none). |

Which results can be pushed: `push` accepts only a result with `maxWorkers: 12` and `testSlot: false`. A run under
`--test-slot`, or with fewer workers, is a real result for the batch, but `push` refuses it. So a train that is going
to be pushed is tested at 12 forks without `--test-slot`, which is why that run needs the operator's grant.

## Filtering the suite by file (what the rerun relies on)

`test` reruns each failing file once by giving its repository-relative path to Vitest as a filter:
`pnpm vitest run src/a.test.ts`. A Vitest filter is a **substring of the test file's path**, not an exact name and not
a test name. So:

- `pnpm vitest run merge-train590` runs every test file whose path contains `merge-train590`: `scripts/merge-train5903.test.ts`,
  `5904`, `5905`, `5906`, `5907` and `5907-integration`, not only the one you had in mind. A filter such as `src/a`
  selects every file under any path that contains it.
- A rerun of `src/a.test.ts` can therefore also run another file whose path contains that string
  (`lib/src/a.test.ts`). `test` accepts such an extra file in the rerun's report and still requires a record for each
  file it asked for (see the rerun boundary in `merge-train5976a.test.ts`).
- A filter never selects by test name (`-t` is another option, and `test` does not pass it). To run one test by
  hand, give the file path and then `-t '<part of the test name>'`.

## The repository rename

`amalitlab/hadron-server` became `amalitlab/amalit-server` on 2026-12-21 (#4534). The scripts read both names, because what
was recorded before the rename keeps the old one. `scripts/merge-train-repo.mjs` holds the names.

- **Read under every name:** task references and sources, `pr.frozen` payloads, the `PR:` line of a preflight receipt,
  and the titles of merge tasks (`Merge amalit-server#<n>`).
- **`origin`** may carry either name under the same owner. `hadron-memory/hadron-server` is refused: anyone can register
  a former organization's name.
- **The default of `--repo`** is `amalitlab/amalit-server` (#7594). The old name still works, through GitHub's redirect. Use
  one `--repo` for all commands of one batch: `record` refuses a result whose `repo` differs from it. So a batch built
  under the old default is recorded with `--repo amalitlab/hadron-server`.
- **Do not create a new repository under the old name.** It would end GitHub's redirect, and `origin` and `--repo` could
  then name two different repositories.

## Where things are pinned

`scripts/merge-train5903.test.ts` (list), `5904` (build and scratch), `5905` (test and bisect), `5906` (push),
`5907` and `5907-integration` (record), `5976a` (the test step's attribution and rerun boundary), `6011` (unhandled
errors in the suite), `6179` (record's worker identity), `6180` (record's lock) and `5976c` (the diagnostics' redaction and bound, the preparation failures, the symlinked worktree and the untracked-file refusal, and this file's host-setup facts). The JSDoc on each exported function states its own
contract; `build`'s return shape and the `DROP` reasons are documented at their definitions in `merge-train.mjs`.
