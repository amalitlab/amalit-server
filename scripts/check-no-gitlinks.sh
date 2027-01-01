#!/usr/bin/env bash
# CI gate: the tree has no gitlink (a mode-160000 entry, a submodule pointer). The repository uses no submodules,
# and the merge train's verifyBuiltHead refuses a tree that holds one (amalit-server#8136, from the BLIND seat on #8112),
# so a PR that adds one would only fail at the train. This fails it at the PR.
#
# usage: check-no-gitlinks.sh   (from anywhere inside the work tree)
# Exit 0: no gitlink in the index.
# Exit 1: at least one, each printed as a path on stderr.
# Exit 2: the gate could not judge (not a git work tree, git failed). It never passes by default.
set -euo pipefail
export LC_ALL=C

root=$(git rev-parse --show-toplevel) || {
  echo "check-no-gitlinks: not inside a git work tree, so nothing was judged" >&2
  exit 2
}
cd "$root"

listing=$(git -c core.quotePath=false ls-files -s) || {
  echo "check-no-gitlinks: git ls-files failed, so nothing was judged" >&2
  exit 2
}

# Each line is "<mode> <object> <stage>\t<path>"; a gitlink has mode 160000.
hits=$(printf '%s\n' "$listing" | awk -F'\t' '$1 ~ /^160000 / { print $2 }')

if [ -z "$hits" ]; then
  echo "check-no-gitlinks: no gitlink (mode 160000) in the tree."
  exit 0
fi

printf '%s\n' "$hits" >&2
echo "check-no-gitlinks: gitlink(s) above (amalit-server#8136). This repository uses no submodules; remove the entry." >&2
exit 1
