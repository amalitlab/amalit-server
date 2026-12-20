#!/usr/bin/env bash
# #7462: stop a job's service container and empty its log before the runner's own "Stop containers" post step.
#
# That post step prints the service container's whole log (`docker logs --details`) and then removes the container,
# with no time limit of its own. On 2026-12-20 it stalled for 40+ minutes, four times, while printing a 33 MB log
# line, and held the required check. The job's timeout-minutes did not end it.
#
# This script runs as the job's LAST step (if: always(), continue-on-error, timeout-minutes 2), after every step that
# reads the cluster. Each docker call has its own deadline, so a hung daemon call costs at most that deadline. The
# script never fails the job: it prints what it did and exits 0. If it cannot stop the container or empty the log,
# the runner's teardown is left as it was before #7462.
#
# Usage: stop-service-container.sh <container id>
set -u

id="${1:-}"
if [ -z "$id" ]; then
  echo "stop-service-container: no container id given; nothing to do"
  exit 0
fi

# Each call: TERM at its deadline, KILL a few seconds later. Worst case 30+5 + 15+5 + 15+5 = 75 s, under the step's
# 2 min. The overrides exist for serviceTeardown7462.test.mjs only.
stop_s="${STOP_SERVICE_STOP_DEADLINE_S:-30}"
call_s="${STOP_SERVICE_CALL_DEADLINE_S:-15}"
kill_s="${STOP_SERVICE_KILL_AFTER_S:-5}"
bounded() { timeout -k "$kill_s" "$@"; }

# The postgres image's stop signal is SIGINT (fast shutdown: open sessions are disconnected, not waited for).
# After the 5 s grace docker sends SIGKILL; the cluster is throwaway, so nothing is lost.
if bounded "$stop_s" docker stop --time 5 "$id" >/dev/null; then
  echo "stop-service-container: stopped $id"
else
  echo "stop-service-container: docker stop did not finish (exit $?); continuing"
fi

# Empty the log the runner would print. Its path is the json-file driver's; another driver gives none, and the
# runner then prints whatever that driver keeps.
log=$(bounded "$call_s" docker inspect --format '{{.LogPath}}' "$id" 2>/dev/null) || log=""
if [ -n "$log" ] && bounded "$call_s" sudo -n truncate -s 0 "$log"; then
  echo "stop-service-container: emptied its log ($log)"
else
  echo "stop-service-container: did not empty its log (path '${log}'); the runner prints it as it is"
fi
exit 0
