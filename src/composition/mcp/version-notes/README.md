# Server version notes (#8581)

`HADRON_SERVER_VERSION` is `0.<142 + the number of note files in this directory>.0` (`../versionNotes.ts`). It is no longer a
constant anyone edits, so two PRs that change the contract never conflict on one line.

**A change a caller can detect adds exactly one file here, `<its PR number>.md`**, in the same commit that makes the change:
a new or removed tool or query, a renamed or retyped field, a changed answer or refusal, a changed meaning
(`cor:api:220:01`). The note says what changed for a caller, in the words the old log used (`../deploymentInfo.ts` holds the
log up to 0.142.0). Name the file after the PR; the number of the PR is known when it is opened.

- **A note never states its own version.** The number is not known until the PR merges. Write "the version that ships this
  note", and cite another change by its PR, not its number. CI fails an added note that names a version above 0.142.0.
  `node scripts/server-version-map.mjs` prints every number from 0.143.0 with its note, commit and PR (the (N-142)th note
  brought in on `main`'s first-parent history), for docs and findings to read from.
- **A note is never deleted or renamed.** CI fails the PR (`server-version-claim`). A revert adds a new note, so the number
  moves up and never back. A note may be edited, for a correction.
- **A PR adds only its own note**, `<its PR number>.md`: CI fails a PR that adds a note named for another number, or two notes. A merge
  group is not held to this (it carries several PRs); the other rules hold for it.
- **No other file belongs here** except this README. A stray file fails the server at start and the check in CI.
- Deploy proof is still SHA ancestry (`serverInfo.commit`), never the version.
