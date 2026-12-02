#!/bin/bash
# Shared queue state, used by enqueue, status and the worker.
queue=${PPC_DEPLOY_QUEUE_DIR:-"$HOME/.paperclip/deploy-queue"}
checkout=${PPC_DEPLOY_CHECKOUT:-"$HOME/code/PPC"}
scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
lock="$queue/worker.lock"

init_queue() {
  umask 077
  mkdir -p "$queue/requests" "$queue/done" "$queue/bad"
}

timestamp() { date -u +%Y-%m-%dT%H:%M:%SZ; }

store() {
  printf '%s\n' "$2" > "$queue/.$1.$$"
  mv -f "$queue/.$1.$$" "$queue/$1"
}

pending() {
  local request
  for request in "$queue"/requests/*.json; do
    if [[ -f "$request" && ! -f "$queue/done/${request##*/}" ]]; then
      printf '%s\n' "$request"
    fi
  done
}

lock_is_live() {
  local pid started
  [[ -r "$lock/owner" ]] && read -r pid started < "$lock/owner" &&
    [[ "$pid" =~ ^[1-9][0-9]*$ && -n "$started" ]] &&
    [[ "$(ps -p "$pid" -o lstart= | sed 's/^ *//; s/ *$//')" == "$started" ]]
}

# lockf keeps acquisition, stale reclamation, and the empty-queue handoff atomic.
# The worker holds its mkdir lock for the long-running deployment only.
gate() { lockf -k "$queue/queue.guard" /bin/bash "$scripts/queue.sh" "$@"; }

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -eu
  case "$1" in
    kick)
      if ! lock_is_live && [[ -n "$(pending)" ]]; then
        screen -dmS ppc-deploy-queue /bin/bash "$scripts/deployer.sh"
      fi
      ;;
    acquire)
      if lock_is_live; then exit 1; fi
      if [[ -d "$lock" ]]; then
        rm -f "$lock/owner"
        rmdir "$lock"
      fi
      mkdir "$lock"
      printf '%s %s\n' "$2" "$(ps -p "$2" -o lstart= | sed 's/^ *//; s/ *$//')" > "$lock/owner"
      ;;
    idle|release)
      if [[ "$1" == idle && -n "$(pending)" ]]; then exit 1; fi
      read -r owner _ < "$lock/owner"
      if [[ "$owner" == "$2" ]]; then
        rm "$lock/owner"
        rmdir "$lock"
      fi
      ;;
    *) exit 2 ;;
  esac
fi
