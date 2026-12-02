#!/bin/bash
set -euo pipefail
source "$(dirname "$0")/queue.sh"

if [[ $# -ne 2 || ! "$1" =~ ^[0-9a-f]{40}$ || -z "$2" ]]; then
  echo 'Usage: enqueue.sh <full merged commit SHA> <job name>' >&2
  exit 2
fi
init_queue
request=$(mktemp "$queue/.request.XXXXXX")
trap 'rm -f "$request"' EXIT
jq -n --arg sha "$1" --arg job "$2" --arg time "$(timestamp)" \
  '{sha: $sha, job: $job, time: $time}' > "$request"
destination="$queue/requests/$1.json"
if ! ln "$request" "$destination" 2>/dev/null && [[ ! -f "$destination" ]]; then
  echo "Could not enqueue $1" >&2
  exit 1
fi
gate kick
printf 'Queued %s for PPC deploy\n' "$1"
