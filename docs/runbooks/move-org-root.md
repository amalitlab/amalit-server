# Moving the organization URN root (`scripts/rename/move-org-root.ts`)

The script moves the organization URN root `hadronmemory.com` to `us.amalit.ai` (hadron-server#8229, `cor:urn:030:01`). The logic is in `scripts/rename/moveOrgRoot.ts`; the header of the script lists the exit codes. On a production database every step below needs its own register row; nothing here is a grant.

## Run it

Always `pnpm -s tsx` (or `node_modules/.bin/tsx`), never a bare `pnpm tsx`: pnpm can print a banner (`Already up to date`, `Done in ...`) to stdout ahead of the JSON, and `--expect` then stops on a parse error.

```
pnpm -s tsx scripts/rename/move-org-root.ts > plan.json                  # the dry run: read-only report
pnpm -s tsx scripts/rename/move-org-root.ts --apply --expect plan.json   # the move
pnpm -s tsx scripts/rename/move-org-root.ts --resume --expect plan2.json # finish a stopped or partial move; take a fresh dry run first
```

Check that `plan.json` starts with `{` before `--apply`.

## Where the output goes

Never paste `--apply` or `--resume` output (or the dry run's) into CI logs, an issue, a PR or any public place. The `lossyJson` list names real memories and locs. Keep it with the operator and the register row.
