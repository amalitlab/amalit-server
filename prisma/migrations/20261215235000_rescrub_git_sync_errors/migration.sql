-- #2808 (QIF = B, Holger 2026-12-15; cor:api:260:01): a stored Git-sync error written before the server stored only
-- fixed texts may still carry server detail (a host, a port, a path). Replace every stored sync error that is not one
-- of the server's fixed texts with the 2026-10-01 scrub's text (20261001000000_scrub_git_sync_errors).
--
-- Kept, exactly: the texts the server writes with no variable part, and `sync failed (internal)` with the code
-- suffix #4731 writes only after checking its shape (/^\w{1,32}$/). A text with a loc, a count, a file name or a
-- validator message is replaced, typed or not: a replaced typed text costs one retry, a kept raw one leaks until the
-- next sync. The list is pinned against the constants the server writes from (scrubSyncErrors2808.test.ts).
--
-- Data only: no schema change, `sync_status` untouched, NULL stays NULL, and a second run changes nothing.
-- Production needs its own register grant before this runs.
UPDATE "memories"
SET "sync_error" = 'A previous sync failed. Retry to see the current error.'
WHERE "sync_error" IS NOT NULL
  AND "sync_error" NOT IN (
    -- the earlier scrub's own text
    'A previous sync failed. Retry to see the current error.',
    -- INTERNAL_SYNC_FAILURE (#4731)
    'sync failed (internal)',
    -- OWNER_LIMIT_NO_NUMBER_MESSAGE (#5015)
    'The owner of this memory has reached a limit of their account.',
    -- GitCommandError (#1578)
    'Git command failed. Check the repository and branch, then retry.',
    -- ENCRYPTED_GIT_SYNC_MESSAGE
    'Git sync cannot read or write an encrypted memory, with or without its data key.',
    -- SYNC_REFUSAL_TEXT (#2808)
    'Git sync Read branch changed while syncing; retry with the current Memory config.',
    'Git root README memory was renamed while syncing; retry with the current memory.',
    'Git root README must carry the existing live root id before migration; add its id to frontmatter.',
    'Git root README slug is occupied by an API node; an authorized operator must move it or delete it if redundant before sync.',
    'Git sync could not resolve the remote default branch; set readBranch explicitly.',
    -- INVALID_ROOT_MEMORY_TEXT (#1228)
    'Git root README requires a single-atom memory slug.',
    'Git sync has more than one root page.',
    'Git root README slug is occupied by another repository file; move that file before sync.',
    -- EncryptedMemoryFenceError
    'ENCRYPTED_GIT_SYNC_UNAVAILABLE'
  )
  AND "sync_error" !~ '^sync failed \(internal\) \([A-Za-z0-9_]{1,32}\)$';
