#!/usr/bin/env bash
set -eu

usage() {
  printf 'Usage: %s {start "<spec file>"|wait <task>|diff <task>|list}\n' "${0##*/}" >&2
  exit 2
}

command=${1:-}
case "$command" in
  start) [[ $# -eq 2 && -n "$2" ]] || usage ;;
  wait|diff) [[ $# -eq 2 && -n "$2" && "$2" != -* ]] || usage ;;
  list) [[ $# -eq 1 ]] || usage ;;
  *) usage ;;
esac

if [[ -z "${CODEX_CLOUD_ENV_ID:-}" ]]; then
  printf 'The Codex Cloud environment is not set up yet.\n' >&2
  exit 1
fi

case "$command" in
  start)
    if [[ ! -f "$2" || ! -r "$2" || ! -s "$2" ]]; then
      printf 'Expected a readable, nonempty spec file: %s\n' "$2" >&2
      exit 2
    fi
    # Codex CLI prints the task URL and accepts "-" to read the spec verbatim.
    task_url=$(codex cloud exec --env "$CODEX_CLOUD_ENV_ID" -- - < "$2")
    task_id=${task_url##*/}
    if [[ "$task_url" != https://*/* || ! "$task_id" =~ ^[[:alnum:]_-]+$ ]]; then
      printf 'Codex Cloud returned an unexpected task URL: %s\n' "$task_url" >&2
      exit 1
    fi
    printf '%s\n' "$task_id"
    ;;
  wait)
    deadline=$((SECONDS + 7200))
    status=
    while (( SECONDS < deadline )); do
      # Codex CLI exits 1 for PENDING, APPLIED and ERROR. Read the status label.
      cli_status=0
      status=$(NO_COLOR=1 codex cloud status "$2") || cli_status=$?
      case "${status%%$'\n'*}" in
        '[READY] '*|'[APPLIED] '*) printf '%s\n' "$status"; exit 0 ;;
        '[ERROR] '*) printf '%s\n' "$status"; exit 1 ;;
        '[PENDING] '*) ;;
        *)
          printf 'Could not read Codex Cloud task status for %s.\n' "$2" >&2
          [[ -z "$status" ]] || printf '%s\n' "$status" >&2
          exit "$((cli_status == 0 ? 1 : cli_status))"
          ;;
      esac
      remaining=$((deadline - SECONDS))
      if (( remaining > 0 )); then
        sleep "$((remaining < 60 ? remaining : 60))"
      fi
    done
    printf '%s\n' "$status"
    printf 'Timed out after 2 hours waiting for Codex Cloud task %s.\n' "$2" >&2
    exit 124
    ;;
  diff) exec codex cloud diff "$2" ;;
  list) exec codex cloud list --env "$CODEX_CLOUD_ENV_ID" ;;
esac
