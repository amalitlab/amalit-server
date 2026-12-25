#!/usr/bin/env bash
# #7462: stop a job's service container and empty its log before the runner's own "Stop containers" post step.
#
# That post step prints the service container's whole log (`docker logs --details`) and then removes the container,
# with no time limit of its own. On 2026-12-20 it stalled for 40+ minutes, four times, while printing a 33 MB log
# line, and held the required check. The job's timeout-minutes did not end it.
#
# This script runs as the job's LAST step (if: always(), continue-on-error, timeout-minutes 3), after every step that
# reads the cluster. Each docker call has its own deadline, so a hung daemon call costs at most that deadline. The
# script never fails the job: it prints what it did and exits 0. If it cannot stop the container or empty the log,
# it says so as a warning, and the runner's teardown is left as it was before #7462.
#
# Usage: stop-service-container.sh <container id> <job status: success | failure | cancelled>
set -u

id="${1:-}"
status="${2:-unknown}"
if [ -z "$id" ]; then
  echo "stop-service-container: no container id given; nothing to do"
  exit 0
fi

# Each call: TERM at its deadline, KILL a few seconds later. Worst case 15+5 + 30+5 + 30+5 + 15+5 + 15+5 = 130 s,
# under the step's 3 min. The overrides exist for serviceTeardown7462.test.mjs only.
stop_s="${STOP_SERVICE_STOP_DEADLINE_S:-30}"
call_s="${STOP_SERVICE_CALL_DEADLINE_S:-15}"
print_s="${STOP_SERVICE_PRINT_DEADLINE_S:-30}"
kill_s="${STOP_SERVICE_KILL_AFTER_S:-5}"
bounded() { timeout -k "$kill_s" "$@"; }

# The log path first, while the container is surely up: a hung stop must not also cost the path. It is the json-file
# driver's; another driver gives none, and the runner then prints whatever that driver keeps.
log=$(bounded "$call_s" docker inspect --format '{{.LogPath}}' "$id" 2>/dev/null) || log=""

# The postgres image's stop signal is SIGINT (fast shutdown: open sessions are disconnected, not waited for).
# After the 5 s grace docker sends SIGKILL; the cluster is throwaway, so nothing is lost.
if bounded "$stop_s" docker stop --time 5 "$id" >/dev/null; then
  echo "stop-service-container: stopped $id"
else
  echo "::warning::stop-service-container: docker stop did not finish (exit $?); continuing"
fi

# Emptying the log removes the runner's full copy. A green job needs none. Any other job (failed, cancelled, timed
# out, where the #6792 evidence step may not have run) keeps a bounded copy here first, taken after the stop so the
# shutdown's own lines are in it: the last 2000 lines, each cut at 4 kB, streamed as docker reads them. If docker
# cannot give it in time, the last 4 MB of the log file itself, read without the daemon.
if [ "$status" != success ]; then
  echo "::group::Service container log, last 2000 lines, each cut at 4 kB (job status: $status)"
  bounded "$print_s" bash -c 'set -o pipefail; docker logs --timestamps --tail 2000 "$1" 2>&1 | cut -c1-4096' _ "$id"
  copied=$?
  echo "::endgroup::"
  if [ "$copied" -ne 0 ]; then
    echo "::warning::stop-service-container: docker logs did not give the copy (exit $copied); reading the log file"
    echo "::group::Service container log file, last 4 MB, each line cut at 4 kB"
    if [ -z "$log" ] || ! bounded "$call_s" bash -c 'set -o pipefail; sudo -n tail -c 4194304 "$1" | cut -c1-4096' _ "$log"; then
      echo "::warning::stop-service-container: no copy of the service log could be kept (path '${log}')"
    fi
    echo "::endgroup::"
  fi
fi

if [ -n "$log" ] && bounded "$call_s" sudo -n truncate -s 0 "$log"; then
  echo "stop-service-container: emptied its log ($log)"
else
  echo "::warning::stop-service-container: did not empty its log (path '${log}'); the runner prints it as it is"
fi
exit 0
