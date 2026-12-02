#!/bin/bash
set -euo pipefail
source "$(dirname "$0")/queue.sh"

printf 'Queue\n'
while IFS= read -r request; do
  jq -c . "$request"
done < <(pending)

for field in current last-good last-result; do
  printf '\n%s\n' "$field"
  if [[ "$field" == current ]] && ! lock_is_live; then
    echo 'Idle'
  elif [[ -s "$queue/$field" ]]; then
    cat "$queue/$field"
  else
    echo 'None'
  fi
done

if [[ -s "$queue/ALERT" ]]; then
  printf '\nLatest alert\n'
  tail -n 1 "$queue/ALERT"
fi
