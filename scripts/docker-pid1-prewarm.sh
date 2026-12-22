#!/usr/bin/env bash
# Pre-warm and ensure the tiny `base` stage (~75 MB, with node + tini + gosu)
# in the local Docker daemon so the post-push PID 1 orphan-reaping probe runs
# in ~2-5s without pulling 4.12 GB of production image layers from GHCR.
set -euo pipefail

is_docker_pid() {
  local pid="$1"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  local args
  args="$(ps -p "$pid" -o args= 2>/dev/null || true)"
  printf '%s\n' "$args" | grep -Eq '(^|[[:space:]/])docker(-buildx|[[:space:]]+(pull|buildx|build))([[:space:]]|$)'
}

resolve_probe_image() {
  local explicit="${1:-}"
  if [ -n "$explicit" ]; then
    printf '%s\n' "$explicit"
  elif [ -n "${PROBE_IMAGE:-}" ]; then
    printf '%s\n' "$PROBE_IMAGE"
  else
    printf 'paperclip-pid1-probe:%s\n' "${PLATFORM//\//-}"
  fi
}

resolve_cache_ref() {
  if [ -n "${CACHE_REF:-}" ]; then
    printf '%s\n' "$CACHE_REF"
  elif [ -n "${IMAGE_NAME:-}" ] && [[ "${PLATFORM:-}" == linux/* ]]; then
    printf '%s:buildcache-%s\n' "$IMAGE_NAME" "${PLATFORM#linux/}"
  fi
}

case "${1:-}" in
  start)
    : "${PLATFORM:?PLATFORM is required}"
    : "${PID_FILE:?PID_FILE is required}"
    : "${LOG_FILE:?LOG_FILE is required}"
    probe_image="$(resolve_probe_image)"
    cache_ref="$(resolve_cache_ref || true)"
    cache_args=()
    if [ -n "$cache_ref" ]; then
      cache_args=(--cache-from "type=registry,ref=${cache_ref}")
    fi
    echo "Pre-warming $PLATFORM PID 1 base probe image ($probe_image) in background"
    nohup docker buildx build --quiet --platform "$PLATFORM" --target base "${cache_args[@]}" --load --tag "$probe_image" . >"$LOG_FILE" 2>&1 </dev/null &
    echo "$!" > "$PID_FILE"
    ;;
  ensure)
    : "${PLATFORM:?PLATFORM is required}"
    probe_image="$(resolve_probe_image "${2:-}")"
    existing_platform="$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$probe_image" 2>/dev/null || true)"
    if [ "$existing_platform" = "$PLATFORM" ]; then
      echo "Using pre-warmed PID 1 base probe image $probe_image ($PLATFORM)"
      exit 0
    fi
    cache_ref="${CACHE_REF:-}"
    cache_args=()
    if [ -n "$cache_ref" ]; then
      cache_args=(--cache-from "type=registry,ref=${cache_ref}")
    fi
    echo "Building local PID 1 base probe image $probe_image ($PLATFORM)"
    docker buildx build --quiet --platform "$PLATFORM" --target base "${cache_args[@]}" --load --tag "$probe_image" .
    ;;
  stop)
    : "${PID_FILE:?PID_FILE is required}"
    wait_seconds="${2:-0}"
    [[ "$wait_seconds" =~ ^[0-9]+$ ]] || { echo "Invalid wait_seconds: $wait_seconds" >&2; exit 2; }
    if [ -f "$PID_FILE" ]; then
      pid="$(cat "$PID_FILE" 2>/dev/null || true)"
      if is_docker_pid "$pid"; then
        if [ "$wait_seconds" -gt 0 ]; then
          echo "Waiting up to ${wait_seconds}s for background base-layer pre-warm (pid $pid)..."
          elapsed=0
          while [ "$elapsed" -lt "$wait_seconds" ] && is_docker_pid "$pid"; do
            sleep 1
            elapsed=$((elapsed + 1))
          done
        fi
        if is_docker_pid "$pid"; then
          echo "Stopping still-running base-layer pre-warm (pid $pid)."
          kill "$pid" 2>/dev/null || true
        fi
      fi
      rm -f "$PID_FILE"
    fi
    ;;
  *)
    echo "Usage: $0 start | ensure [probe_image] | stop [wait_seconds]" >&2
    exit 2
    ;;
esac
