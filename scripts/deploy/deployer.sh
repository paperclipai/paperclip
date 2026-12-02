#!/bin/bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/queue.sh"
source "$scripts/release.sh"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.cargo/bin:$HOME/.local/bin:$PATH"

data=${PPC_DEPLOY_DATA_DIR:-"$HOME/Library/Application Support/PPC"}
releases="$data/deploy-releases"
pointer="$data/deploy-source"
local_url=http://127.0.0.1:3200
public_url=https://paperclip.tryveto.dev
service="gui/$(id -u)/com.tryveto.ppc"
auth_store="${PAPERCLIP_AUTH_STORE:-"$HOME/.paperclip/auth.json"}"
drain_started=
drain_pid=
listener=
wrapper=
target=
restart_pid=
failure_reported=false

log() { printf '%s %s\n' "$(timestamp)" "$*"; }
result() {
  log "$*"
  store last-result "$(timestamp) $*"
}
alert() { printf '%s %s\n' "$(timestamp)" "$*" >> "$queue/ALERT"; }
block() {
  failure_reported=true
  result "BLOCKED $*"
  alert "BLOCKED $*"
  exit 1
}

drain_api() {
  # Pass the credential on stdin rather than in command arguments or logs.
  jq -er --arg url "$local_url" '.credentials[$url].token | "Authorization: Bearer \(.)"' "$auth_store" |
    curl -fsS --max-time 15 -H @- "$@" "$local_url/api/instance/task-drain${drain_query:-}"
}

find_listener() {
  local pids status=0
  # lsof returns 1 when the port has no listener during an ordinary restart.
  pids=$(lsof -nP -t -iTCP:3200 -sTCP:LISTEN) || status=$?
  if (( status > 1 )); then return "$status"; fi
  if [[ -n "$pids" ]]; then sort -u <<< "$pids"; fi
}

release_drain() {
  local status
  [[ -n "$drain_started" ]] || return 0
  if [[ "$(find_listener)" == "$drain_pid" ]]; then
    status=$(drain_api) || return 1
    if jq -e --arg started "$drain_started" '.draining and .startedAt == $started and (.ownerId == null)' <<< "$status" >/dev/null; then
      drain_api -X DELETE >/dev/null || return 1
    fi
  fi
  drain_started=
  rm -f "$queue/drain"
}

cleanup() {
  local rc=$?
  trap - EXIT
  if [[ "$rc" != 0 && "$failure_reported" == false ]]; then
    result "BLOCKED deployer command failed with exit $rc"
    alert "BLOCKED deployer command failed with exit $rc"
  fi
  if [[ "$rc" != 0 && -n "$drain_started" ]] && ! release_drain; then
    alert "Could not release task drain. Inspect $queue/drain"
  fi
  if lock_is_live; then gate release "$$"; fi
  exit "$rc"
}
drain_status_valid() {
  jq -e '
    type == "object" and (.draining | type == "boolean")
    and (.activeRuns | type == "number") and (.pendingWakes | type == "number")
    and (.upgradeReadiness |
      (.draining | type == "boolean") and (.activeRuns | type == "number")
      and (.pendingWakes | type == "number") and (.truncated | type == "boolean")
      and (.handoff.unsavedWakes | type == "number"))
  ' >/dev/null 2>&1
}

drain_is_empty() {
  jq -e '
    .quiescent == true and .activeRuns == 0 and .pendingWakes == 0 and
    (.upgradeReadiness | .draining == true and .activeRuns == 0 and .pendingWakes == 0
      and .handoff.unsavedWakes == 0 and .truncated == false)
  ' >/dev/null 2>&1
}

drain_needs_recovery() {
  # A preparation Paperclip marked restartable has yet to dispatch an agent.
  # Its recovery worker needs ordinary admission open. Still require zero
  # persisted runs and the database check before the eventual SIGTERM.
  jq -e '
    .quiescent == true and .activeRuns == 0 and .pendingWakes == 0 and
    (.upgradeReadiness | .activeRuns > 0 and .truncated == false
      and .pendingWakes == 0 and .handoff.unsavedWakes == 0
      and .handoff.restartableRuns == .activeRuns)
  ' >/dev/null 2>&1
}

wait_for_idle() {
  local status last= remaining owned errors_since= waiting_since= error_alerted= wait_alerted=
  drain_pid=$listener
  # Recover a drain from an interrupted worker only on the same server and start time.
  if [[ -s "$queue/drain" ]]; then read -r drain_pid drain_started < "$queue/drain"; fi
  if [[ "$drain_pid" != "$listener" ]]; then
    drain_started=
    drain_pid=$listener
    rm -f "$queue/drain"
  fi
  while true; do
    [[ "$(find_listener)" == "$listener" ]] || block "listener changed during drain"
    if ! status=$(drain_query='?upgradeReadiness=1' drain_api) || ! drain_status_valid <<< "$status"; then
      log "Live run check failed or returned invalid data. Retrying"
      : "${errors_since:=$SECONDS}"
      if [[ -z "$error_alerted" ]] && (( SECONDS - errors_since >= 1200 )); then
        alert "PPC live run checks have failed for 20 minutes. Check local health and CLI admin authentication"
        error_alerted=1
      fi
      sleep 5
      continue
    fi
    errors_since=
    error_alerted=
    owned=false
    if jq -e --arg started "$drain_started" '.draining and .startedAt == $started and (.ownerId == null)' <<< "$status" >/dev/null; then
      owned=true
    elif ! jq -e '.draining == false' <<< "$status" >/dev/null; then
      block "another task drain is active"
    fi
    if drain_needs_recovery <<< "$status"; then
      if [[ "$owned" == true ]]; then
        release_drain || block "could not release task drain for preparation recovery"
      fi
      remaining="Waiting for Paperclip to recover restartable preparations with admission open"
    elif [[ "$owned" == false ]]; then
      status=$(drain_api -X POST -H 'Content-Type: application/json' -d '{"ttlMs":86400000}') ||
        block "could not close new run admission"
      drain_started=$(jq -er '.startedAt | strings' <<< "$status") || block "task drain returned no start time"
      store drain "$listener $drain_started"
      log "Closed run admission on PID $listener"
      continue
    elif drain_is_empty <<< "$status"; then
      log "Task drain has zero active runs and pending wakes"
      return
    else
      remaining="Waiting for $(jq -c '{activeRuns: .upgradeReadiness.activeRuns, pendingWakes, unsavedWakes: .upgradeReadiness.handoff.unsavedWakes}' <<< "$status")"
    fi
    if [[ "$remaining" != "$last" ]]; then log "$remaining"; last=$remaining; fi
    : "${waiting_since:=$SECONDS}"
    if [[ -z "$wait_alerted" ]] && (( SECONDS - waiting_since >= 3600 )); then
      alert "PPC has been waiting an hour for live runs and wake work to drain"
      wait_alerted=1
    fi
    sleep 5
  done
}

probe() {
  curl -fsS --max-time 5 -H 'Cache-Control: no-cache' "$1/api/health"
}

healthy() {
  local url=$1 sha=$2
  probe "$url" | jq -e --arg sha "$sha" '
    .status == "ok" and .bootstrapStatus == "ready" and .commit == $sha
  ' >/dev/null
}

wait_for_listener() {
  local started=$SECONDS pid
  # A cold source-mode boot can take time before binding the socket. If it is
  # still booting, let it reach the listener before starting the health window.
  log "Waiting for the launchd listener"
  while (( SECONDS - started < 300 )); do
    if [[ -n "$(find_listener)" ]]; then return 0; fi
    if (( SECONDS - started >= 20 )); then
      pid=$(cat "$data/ppc.pid" 2>/dev/null) || return 0
      [[ "$pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid" 2>/dev/null || return 0
    fi
    sleep 3
  done
  return 0
}

verify_release() {
  local sha=$1 previous=$2 next until
  wait_for_listener
  until=$((SECONDS + 120))
  log "Checking local and public health for $sha"
  while (( SECONDS < until )); do
    if healthy "$local_url" "$sha" 2>/dev/null && healthy "$public_url" "$sha" 2>/dev/null &&
       curl -fsS --max-time 5 -o /dev/null "$public_url/" 2>/dev/null; then
      if [[ -z "$previous" ]]; then return; fi
      next=$(find_listener) || return 1
      if jq -e --arg old "$previous" --arg new "$next" '
        (.previousServerPid | tostring) == $old and (.newServerPid | tostring) == $new
        and .previousServerPid != .newServerPid and .drainRequired == true
        and .lostRunIds == [] and .skippedRunIds == []
      ' "$data/instances/default/hot-restart-report.json" >/dev/null 2>&1; then
        log "Verified drained restart PID $previous -> $next with zero lost runs"
        return
      fi
    fi
    sleep 3
  done
  return 1
}

identify_server() {
  local cwd
  listener=$(find_listener) || listener=
  wrapper=$(cat "$data/ppc.pid" 2>/dev/null) || wrapper=
  if [[ -z "$listener" ]]; then
    if [[ "$wrapper" =~ ^[1-9][0-9]*$ ]] && kill -0 "$wrapper" 2>/dev/null; then
      block "PPC wrapper is alive without a listener. Cannot prove an idle shutdown"
    fi
    return 0
  fi
  [[ "$listener" =~ ^[1-9][0-9]*$ && "$wrapper" =~ ^[1-9][0-9]*$ &&
     "$(ps -p "$listener" -o ppid= | tr -d ' ')" == "$wrapper" ]] ||
    block "port 3200 is not owned by the expected PPC wrapper"
  cwd=$(lsof -a -p "$listener" -d cwd -Fn | sed -n 's/^n//p') ||
    block "could not verify the PPC listener's source directory"
  [[ "$cwd" == "$checkout" || "$cwd" == "$releases/"* ]] ||
    block "PPC listener is executing from an unexpected directory"
}

arm_restart() {
  local rc
  identify_server
  if [[ -z "$listener" ]]; then return; fi
  while true; do
    wait_for_idle
    if (
      cd "$checkout"
      unset DATABASE_URL PAPERCLIP_API_KEY PAPERCLIP_RUN_ID
      PAPERCLIP_HOME="$data" PAPERCLIP_CONFIG="$data/instances/default/config.json" \
        PAPERCLIP_INSTANCE_ID=default PAPERCLIP_API_URL="$local_url" \
        PPC_DEPLOYER=1 node cli/node_modules/tsx/dist/cli.mjs \
        "$scripts/../request-hot-restart.ts" --server-pid "$listener" --drain-required
    ); then
      break
    else
      rc=$?
      [[ "$rc" == 75 ]] || block "could not write drained hot-restart intent"
      sleep 5
    fi
  done
}

start_release() {
  local sha=$1 marker
  restart_pid=$listener
  if [[ -n "$listener" ]]; then
    [[ "$(find_listener)" == "$listener" ]] || block "listener changed before SIGTERM"
    log "Sending SIGTERM to PPC listener $listener"
    kill -TERM "$listener" || block "SIGTERM failed for PPC listener $listener"
    log "Waiting for listener $listener and wrapper $wrapper to exit"
    while kill -0 "$listener" 2>/dev/null || kill -0 "$wrapper" 2>/dev/null; do sleep 1; done
    release_drain || block "could not clear saved drain state"
  fi
  marker=$(mktemp "$data/.deploy-source.XXXXXX") || block "could not prepare release pointer"
  printf '%s\n' "$releases/$sha" > "$marker" || block "could not write release pointer"
  mv -f "$marker" "$pointer" || block "could not publish release pointer"
  log "Starting PPC at $sha through launchd. Startup applies pending migrations"
  launchctl kickstart "$service"
}

check_checkout() {
  [[ "$(git -C "$checkout" branch --show-current)" == master ]] || block "PPC checkout is not on master"
  git -C "$checkout" merge-base --is-ancestor HEAD "$target" ||
    block "PPC master cannot fast-forward to $target"
}

acknowledge() {
  local request sha
  while IFS= read -r request; do
    sha=${request##*/}
    if git -C "$checkout" merge-base --is-ancestor "${sha%.json}" "$1" 2>/dev/null; then
      touch "$queue/done/$sha"
    fi
  done < <(pending)
}

deploy_batch() {
  local request sha good live ff
  log "Fetching origin/master"
  git -C "$checkout" fetch origin refs/heads/master:refs/remotes/origin/master ||
    block "cannot fetch origin/master"
  target=$(git -C "$checkout" rev-parse refs/remotes/origin/master)
  store current "$target"
  if [[ -f "$queue/bad/$target" ]]; then
    log "Skipping previously failed $target until origin/master advances"
    exit 0
  fi
  while IFS= read -r request; do
    sha=${request##*/}
    git -C "$checkout" merge-base --is-ancestor "${sha%.json}" "$target" ||
      block "queued SHA ${sha%.json} is not included in fetched origin/master"
  done < <(pending)
  check_checkout

  [[ -x "$launcher" ]] && grep -qF '/deploy-source' "$launcher" ||
    block "ppc launcher does not read $pointer; see doc/deploy-queue.md"
  if [[ ! -s "$queue/last-good" ]]; then
    live=$(probe "$local_url" | jq -er 'select(.status == "ok" and .bootstrapStatus == "ready") | .commit')
    [[ "$live" =~ ^[0-9a-f]{40}$ && "$live" == "$(cat "$checkout/.paperclip-build-commit")" &&
       "$live" == "$(git -C "$checkout" rev-parse HEAD)" ]] ||
      block "cannot seed last good from the current PPC build"
    healthy "$public_url" "$live" || block "public health does not confirm the current PPC build"
    log "Preparing initial rollback release $live"
    prepare_release "$live" "$checkout" "$live" || block "initial rollback build failed for $live"
    store last-good "$live"
  fi
  good=$(cat "$queue/last-good")
  [[ "$good" =~ ^[0-9a-f]{40}$ && -f "$releases/$good/.deploy-ready" ]] ||
    block "last-good release $good is missing or invalid"

  log "Preparing $target from last good $good"
  prepare_release "$target" "$releases/$good" "$good" || block "build failed for $target"
  if [[ "$target" == "$good" ]] && healthy "$local_url" "$target" && healthy "$public_url" "$target"; then
    acknowledge "$target"
    result "HEALTHY $target already running"
    return
  fi

  identify_server
  if [[ -n "$listener" ]]; then wait_for_idle; fi
  check_checkout
  log "Fast-forwarding PPC master to $target"
  if ! ff=$(git -C "$checkout" -c merge.autostash=false merge --ff-only "$target" 2>&1); then
    log "$ff"
    block "git refused to fast-forward PPC master: $(head -n 1 <<< "$ff")"
  fi
  log "$ff"
  arm_restart
  start_release "$target" || log "Launch attempt failed for $target"
  if verify_release "$target" "$restart_pid"; then
    store last-good "$target"
    acknowledge "$target"
    result "HEALTHY $target"
    return
  fi

  touch "$queue/bad/$target"
  alert "UNHEALTHY $target. Rolling back to $good"
  log "Rolling back $target to verified build $good"
  # The immutable last-good build was prepared before cutover and already has
  # its own dependencies and build outputs. Reuse it even if master is dirty.
  arm_restart
  start_release "$good" || block "rollback launch failed for $good"
  verify_release "$good" "$restart_pid" || block "rollback health failed for $good"
  result "ROLLED-BACK $target to $good"
  exit 0
}

main() {
  init_queue
  gate acquire "$$" || exit 0
  exec >> "$queue/deployer.log" 2>&1
  trap cleanup EXIT
  trap 'block "deployer interrupted"' HUP INT TERM
  trap 'block "unexpected command failure at line $LINENO"' ERR

  launcher=$(command -v ppc) || block "ppc launcher is missing"
  mkdir -p "$releases"
  log "Deployer started (PID $$)"
  while true; do
    # Recheck the queue while releasing ownership so enqueue cannot miss the exit.
    if gate idle "$$"; then
      log "Queue empty"
      exit 0
    fi
    deploy_batch
  done
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main; fi
