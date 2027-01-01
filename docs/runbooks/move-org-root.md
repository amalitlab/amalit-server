# Moving the organization URN root (`scripts/rename/move-org-root.ts`)

> **Do not run it: since amalit-server#9653 the script has no move to make and refuses every invocation with exit 5**,
> before it reads an argument or the database. There is no fixed root rule on main: the root stays `hadronmemory.com` on
> every server until an organization rename with aliases (amalit-server#9654, `cor:urn:030:01`), which reuses or removes
> this script and this runbook. `us.amalit.ai`, which released command-line clients send, is read as `hadronmemory.com`
> and never written. A deploy is no longer tied to a move. The rest of this page describes the script as #8274 built it.

The script moved the organization URN root `hadronmemory.com` to `us.amalit.ai` (hadron-server#8229, `cor:urn:030:01`). The logic is in `scripts/rename/moveOrgRoot.ts`; the header of the script lists the exit codes. On a production database every step below needs its own register row; nothing here is a grant.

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
