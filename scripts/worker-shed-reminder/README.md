# worker-shed-reminder (#2163 part 2)

A Claude Code `UserPromptSubmit` (and, when wired, `Stop`) hook that reminds a worker to run the team's shed procedure when its context is large.
It reminds and nothing else: no terminal input, no handoff, no process stop, no session end or rebind, no settings write,
no PostToolUse or PreCompact hook. Output is one JSON object or nothing: on `UserPromptSubmit` a fixed
`hookSpecificOutput.additionalContext` object; on `Stop` a `{"decision":"block","reason":...}` object, which makes Claude
continue its turn once with the reminder (see Stop below).
Any failure is silence with exit 0.

- Source and tests: this directory. The reminder points the worker at the shed procedure, task
  `base-agent-system:tasks:reset-my-context` (installed as the skill `hadron-reset-context`). The policy numbers are set in
  this script (`THRESHOLDS`, whose comment names the source of each), not in that task: Opus 150k, Sonnet 100k, GLM 50k
  (next point), Fable 100k and Haiku 100k (#9476) reclaimable; reclaimable = occupied context minus a fixed 67k floor. After
  the first fire the reminder escalates once: GLM after 20k more, every other family after 50k more. Any other model is silent.
- **Fable and Haiku** (#9476): 100k is Holger's 2026-10-28 figure for "other models" in the shed task; a higher number needs his
  word first. Both run a 1M window that no launcher here caps. Fable auto-compacts at about 367k occupied (22 compactions on
  orca1, 2026-12-10 to 2026-12-28: `preTokens` min 366,899, median 369,685), far above its fire (167k) and escalation (217k).
  Haiku has no compaction on record (467 transcripts); the largest Haiku context seen without one is 228,655, above its
  escalation. When one is measured, re-check both numbers against it (the test holds both figures).
- **Why GLM differs** (#4518, 2026-11-19): Claude Code auto-compacts a GLM session at about 167k occupied (92 auto compactions
  measured in `~/.claude-zai` transcripts: `preTokens` min 165k, median 167k; the `claude-glm` 200k window minus its buffer). The
  team policy's 100k GLM threshold is 67k + 100k = 167k occupied, the same point, so the compaction always shed the worker first
  and the reminder never fired. GLM now fires at about 117k occupied and escalates at about 137k, both before the measured 165k
  minimum (incident `hrn:node:hadronmemory.com:hadron-dev-team-hugo:incidents:2026-11-19-glm-shed-reminder-never-fires`).
  Opus and Sonnet are unchanged. If the GLM window or the compaction point moves, re-measure and keep both numbers below it.
- **Not installed by this change.** Installation is Hugo's separately approved step: manual, per worktree, merged into the
  gitignored `.claude/settings.local.json` as one `UserPromptSubmit` hook group whose command identifies this script, plus, only
  if that install approval names it, a second group on `Stop` with the same command; JSON merge with a `.bak`, idempotent,
  rollback by removing those groups. Never the tracked `settings.json`, never Orca's managed groups, no Codex worktree.
- Install the file as an ES module (it needs the `.mjs` extension to run as one): for example
  `~/.local/bin/worker-shed-reminder.mjs`, and use that exact path as the command string.
- Environment: `CLAUDE_CONFIG_DIR` (default `~/.claude`) names the root whose `projects/` the transcript must live under;
  `AMALIT_SHED_REMINDER_STATE_DIR` (default `~/.local/state/hadron-worker-shed`) holds `reminder/<session_id>.json` state,
  `reminder.log` and per-session lock directories.
- Observed on Claude Code 2.1.306 (print mode, disposable session): `/clear` makes a new `session_id` and transcript, resume and
  `/compact` keep both, a compaction appends a `compact_boundary` line carrying `postTokens`, slash commands fire no
  `UserPromptSubmit`. Interactive TUI parity, automatic compaction parity and Codex are not established.
- **Idle gaps do not silence it** (2026-11-13, Cedric): the age of the last usage line is not checked, only that its timestamp
  parses and is not in the future. Before this the hook skipped as `stale` after 15 minutes, which is the normal gap before a
  worker's next prompt, so it almost never fired.
- **How far it reads** (#9477): the last 256 KiB of the transcript, and only when those hold no assistant usage line, earlier
  256 KiB windows up to 4 MiB in all (a tail full of large tool results or a paste hides the last usage line, most likely
  when the context is large). The windows are joined before they are split into lines, a compact boundary alone does not
  stop the read, and the elapsed time is checked before each earlier window (700 ms budget; the watchdog is a timer and
  cannot interrupt a synchronous read). Nothing new is emitted or stored. The log tells the two empty cases apart:
  `skip: no-usage:fresh` (the read reached the file's start: a session before its first reply, expected) and
  `skip: no-usage:tail` (it did not: the cap or the time budget ended it).
- **Stop (end of turn).** Wired as a second hook group on the `Stop` event with the same command, the hook shares the arm and,
  when it fires, returns `{"decision":"block","reason":...}`, so Claude continues its turn once with the reminder. `Stop` runs at
  EVERY end of turn, including mid-task and while a question awaits an answer, so the text does not claim a task boundary: it
  asks the worker to shed if it is at one, and otherwise to end its turn again. It never blocks when `stop_hook_active` is set,
  so it can delay a stop by one turn at most, and ordinary reminders fire at most twice per arm, shared with the prompt
  reminder (an arm resets as described above).
- **Task finish (#9478; needs the `Stop` group installed).** On `Stop`, if the turn that just ended holds a successful task
  finish or cancel and reclaimable is at or above the threshold, the hook blocks once with the finish reminder ("You just
  finished a task. If you have no other task in progress, run the shed procedure now …"), which names the procedure, then
  `amalit team session reset-context`, and the lifecycle manager only if the reset refuses. Below the threshold it is silent.
  The exact rule:
  - **The turn** is every transcript line after the last user-prompt line in the tail: a `user` line that is not `isMeta`
    and carries no `tool_result` block. Tool results are `user` lines too; they start no turn. With no prompt line in the
    tail, the whole tail is the turn.
  - **Bash:** a `tool_use` named `Bash` whose command runs `amalit` or the CLI's former name (optionally by path, after `VAR=value`
    assignments) with `team task finish` or `team task cancel` at the start of the command or after `;`, `&`, `|`, `(` or a
    newline, with quoted text removed first (so a chat message quoting the command is no call; an unterminated quote drops
    the rest); a command over 16k characters is not judged; both scans are linear in the command's length; AND its `tool_result` is not
    an error AND carries the CLI's own receipt line, `✓ finished task <handle> <id> (<outcome>)` or
    `✓ cancelled task <handle> <id> (CANCELLED)`, for that verb. A result that is merely not an error proves nothing: in
    `amalit team task finish … | head -1` the shell reports the last command's status, so a refused finish looks successful.
  - **Narrow on purpose:** a call behind a wrapper (`timeout`, `sudo`, `env`, `nohup`), inside `bash -c "…"` or after `if`
    is not detected; that misses a reminder, never adds one. The receipt is looked for in the whole result of the call, so
    a refused finish followed in the same command by something that prints a receipt line still counts: it can cause one
    extra reminder, nothing more.
  - **A finish whose output the worker cuts or reshapes shows no receipt, so no reminder fires** (#9636): `amalit team task finish …
    2>&1 | tail -1` keeps only the last line, `--json` prints no receipt line, `> file` hides it. Only a result that still holds
    the CLI's own receipt line counts. That misses a reminder, never adds one; run the finish plainly, or with `| head -1`
    (the receipt is the first line), and the reminder can fire.
  - **MCP:** a `tool_use` named `mcp__<server>__amalit_task_finish` or `…_cancel` (or their names before the #4534 rename) whose
    `tool_result` is not an error.
  - **A finish further back than the last window** (#9636, with the lookback of #9477): when the last 256 KiB hold no assistant
    usage line, the hook reads earlier windows, and a finish in the turn that lies further back than that last window is seen
    and can fire. The stored hash keeps it to one reminder, however many Stops follow. A Stop the hook skips (an unknown
    model, a stale or bad usage line, no transcript yet) judges nothing and stores nothing, so its finish is not consumed; it is
    lost only once a new prompt starts a later turn.
  - **Once per finish:** the state keeps a hash (the script's `sha8`) of the last successful finish's tool-use id, never the
    id; a Stop that sees the same finish again does not fire. Several finishes in one turn remind once and store the last.
  - The hook reads the tool name, command, result status and receipt only to decide; it emits, logs and stores none of them.
    The log line is `fire boundary reclaimable=<n>k`.
  - **Outside the arm (QAPH (a), Holger 2026-12-30):** the finish reminder does not count against the two ordinary fires, so
    a worker that ignored both still hears it at every finish above the threshold. The arm's counting and "never a third"
    for ordinary reminders are unchanged.
  - **An ordinary reminder due on the same Stop:** one message is sent, the finish text, and the arm is left as it was (so
    the next prompt may still bring the ordinary reminder).
  - **A finish in a turn a Stop reminder had already continued:** `stop_hook_active` keeps that Stop silent, so that finish
    gets no reminder.
  - **An Agent with `resetContextAfterTask` on:** the platform asks for the reset itself, and the extra turn this reminder
    causes counts as activity, which can end the `resetting` mark early. No host carries out those resets today, so this
    does not block; it needs an answer before one does.
  - The hook does not detect how the worker was launched: since amalit-cli#4142 `team session reset-context` resets a worker
    no host launched through its own idle Orca terminal, and refuses with a stated reason when it cannot.
- **Why a prompt got no reminder** (#9474). Every `skip:` line in `reminder.log`, the catch-all `skip: error` included, ends with `event=UserPromptSubmit` or `event=Stop`
  (in practice always one of the two: the starting value `unknown` is not reachable in a logged line) and carries a fixed reason, never the transcript path or any part of it (the path is untrusted input):
  `no-transcript-yet` (the transcript file does not exist yet and its directory resolves inside `<config>/projects`: a session's
  first prompt comes before Claude Code writes it, so no reminder was missed; a missing file whose directory is missing is
  `realpath-file`, one whose directory is outside the root is `outside-root`), `bad-transcript-path:<bad-value|realpath-root|realpath-file|outside-root|not-file|other-user>`, and
  `transcript-stat-failed`. What each reason means:
  - `bad-value`: a missing, over-long or NUL-carrying path.
  - `realpath-root`: the config root's `projects` directory does not resolve. A wrong `CLAUDE_CONFIG_DIR` shows here, and so does a
    fresh config directory whose first prompt arrives before `projects` exists: the hook cannot tell the two apart without taking
    the root from the transcript path, so it does not answer `no-transcript-yet` there. A wrong-config hint is `realpath-root` or
    `outside-root`.
  - `realpath-file`: any resolve failure of the transcript other than a missing file in a resolvable directory.
  - `outside-root`: the transcript, or the directory of a missing one, resolves outside `<config>/projects` (a sibling such as
    `<config>/projects-x` included).
  - `not-file` and `other-user`: the resolved path is not a regular file, or is owned by another user.
  - `transcript-stat-failed`: the stat of the resolved file threw.

  The path rules themselves are unchanged. A wrong config directory is fixed in the hook's environment at installation, never by taking the
  root from the transcript path.
  `skip: error` is the catch-all for an unexpected failure anywhere in the run. The skip log's format changed in #9474 (the `event=` suffix; `bad-transcript-path` split into
  the sub-reasons above); nothing outside this directory parses it (#9636: a search of this repository for `bad-transcript-path`,
  `skip: ` followed by a reason, `skip: no-usage`, `reminder.log` and `hadron-worker-shed` finds them only in the files here;
  `scripts/hostScriptsBinaryName7469.test.ts` and `src/shared/lib/renamedEnv.ts` name the script and its environment variable,
  not the log text). Other repositories and Hadron memory nodes were not searched.
- **Which model skipped** (#9476). `skip: unknown-model` carries `family=<f>`: `claude-<1 to 12 lowercase letters>` when the
  model matches `^claude-[a-z]{1,12}-[0-9]`, `gpt`, `kimi` or `gemini` when the model is that name or starts with it and
  `-`, `none` when there is no model (missing or not a string: a compaction boundary with no assistant line before it), and `other`
  for everything else. A GLM model has a threshold of its own and never reaches this line. The family is that of the very model the
  hook judged (carried on the observation), so the two cannot differ. A threshold entry matches the same way, at the family
  boundary: `claude-fablex-1` is not a Fable. This is the one place the log carries anything derived from
  the transcript; nothing else of the model string is written.
