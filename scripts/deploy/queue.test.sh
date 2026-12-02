#!/bin/bash
set -euo pipefail
source "$(dirname "$0")/queue.sh"

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export PPC_DEPLOY_QUEUE_DIR="$scratch/queue"
queue=$PPC_DEPLOY_QUEUE_DIR
lock="$queue/worker.lock"
export PATH="$scratch/bin:$PATH"
mkdir "$scratch/bin"
# Record launch requests without touching any real screen session.
cat > "$scratch/bin/screen" <<'MOCK'
#!/bin/bash
printf '%s\n' "$*" >> "$PPC_DEPLOY_QUEUE_DIR/test-screen"
MOCK
chmod +x "$scratch/bin/screen"

init_queue
gate acquire "$$"
sha=0123456789012345678901234567890123456789
"$scripts/enqueue.sh" "$sha" 'job "one"' &
one=$!
"$scripts/enqueue.sh" "$sha" 'job two' &
two=$!
wait "$one"
wait "$two"
[[ "$(pending | wc -l | tr -d ' ')" == 1 ]]
jq -e --arg sha "$sha" '
  .sha == $sha and (.job == "job \"one\"" or .job == "job two")
  and (.time | fromdateiso8601 | numbers)
' "$queue/requests/$sha.json" >/dev/null
[[ ! -e "$queue/test-screen" ]]
if gate acquire "$$"; then echo "Acquired an owned lock" >&2; exit 1; fi
if gate idle "$$"; then echo "Released a worker with pending requests" >&2; exit 1; fi

# Simulate a dead (or reused) PID without starting a process or sleeping.
printf '%s %s\n' "$$" 'stale process start time' > "$lock/owner"
gate acquire "$$"
lock_is_live
touch "$queue/done/$sha.json"
gate idle "$$"
[[ ! -e "$lock" && -z "$(pending)" ]]

"$scripts/enqueue.sh" "$sha" 'repeated after deployment'
[[ ! -e "$queue/test-screen" && -z "$(pending)" ]]
"$scripts/enqueue.sh" fedcba9876543210fedcba9876543210fedcba98 'new job'
[[ "$(wc -l < "$queue/test-screen" | tr -d ' ')" == 1 ]]
echo "deploy queue enqueue and lock checks passed"

# The worker must never classify transport errors, malformed or partial data as drained.
source "$scripts/deployer.sh"
for response in 'err' '{}' '{"activeRuns":0}'; do
  if drain_status_valid <<< "$response" || drain_is_empty <<< "$response"; then
    echo "An invalid response passed the task drain check" >&2
    exit 1
  fi
done
idle='{"draining":true,"quiescent":true,"activeRuns":0,"pendingWakes":0,
  "upgradeReadiness":{"draining":true,"activeRuns":0,"pendingWakes":0,
    "handoff":{"unsavedWakes":0},"truncated":false}}'
drain_status_valid <<< "$idle"
drain_is_empty <<< "$idle"
if jq '.upgradeReadiness.activeRuns=1' <<< "$idle" | drain_is_empty; then
  echo "A persisted live run passed the task drain check" >&2
  exit 1
fi
restartable=$(jq '.upgradeReadiness.activeRuns=1 | .upgradeReadiness.handoff.restartableRuns=1' <<< "$idle")
drain_needs_recovery <<< "$restartable"
if drain_is_empty <<< "$restartable" ||
   jq '.activeRuns=1 | .quiescent=false' <<< "$restartable" | drain_needs_recovery; then
  echo "Preparation recovery accepted an unsafe drain state" >&2
  exit 1
fi
echo "deploy queue drain response checks passed"

# Use real macOS awk with deterministic pgrep and sleep responses.
(
  pgrep() {
    if [[ "$*" != "-fl tsc" ]]; then return 2; fi
    if [[ ! -e "$scratch/compiler-waited" ]]; then
      echo "1234 /opt/homebrew/bin/node --max-old-space-size=4096 /repo/typescript/bin/tsc -p ."
    else
      echo "4321 /bin/bash /tmp/job/typecheck.sh mentioning tsc"
    fi
  }
  sleep() { touch "$scratch/compiler-waited"; }
  wait_for_tsc
  test -f "$scratch/compiler-waited"
  pgrep() { return 2; }
  if wait_for_tsc; then echo "Compiler probe failed open" >&2; exit 1; fi
)
echo "deploy queue compiler wait checks passed"

# A normal cold start has no listener yet and must never invoke the ERR trap.
(
  lsof() { return 1; }
  trap 'touch "$scratch/unexpected-probe-error"' ERR
  [[ -z "$(find_listener)" ]]
  test ! -e "$scratch/unexpected-probe-error"
  lsof() { printf '%s\n' 123 123 456; }
  [[ "$(find_listener)" == $'123\n456' ]]
)
echo "deploy queue listener discovery checks passed"
