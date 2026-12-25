#!/usr/bin/env bash
# Pre-warm and ensure the tiny `base` stage (~75 MB, with node + tini + gosu)
# in the local Docker daemon, and inspect the pushed remote OCI Entrypoint so
# the post-push PID 1 orphan-reaping probe runs in ~2-5s without pulling
# 4.12 GB of production image layers from GHCR.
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
  verify-entrypoint)
    : "${IMAGE_NAME:?IMAGE_NAME is required}"
    : "${IMAGE_DIGEST:?IMAGE_DIGEST is required}"
    : "${PLATFORM:?PLATFORM is required}"
    echo "Verifying pushed OCI entrypoint in $IMAGE_NAME@$IMAGE_DIGEST ($PLATFORM)"
    inspect_json=""
    for attempt in 1 2 3 4 5 6; do
      if inspect_output="$(docker buildx imagetools inspect "$IMAGE_NAME@$IMAGE_DIGEST" --format '{{json .Image}}' 2>&1)"; then
        inspect_json="$inspect_output"
        break
      else
        inspect_status=$?
        printf '%s\n' "$inspect_output" >&2
      fi
      if [ "$attempt" -eq 6 ] || { [[ "$inspect_output" != *"manifest unknown"* ]] && [[ "$inspect_output" != *"not found"* ]]; }; then
        exit "$inspect_status"
      fi
      echo "Published manifest is not visible yet (attempt $attempt/6); retrying in 5s." >&2
      sleep 5
    done
    printf '%s' "$inspect_json" | node -e '
      const fs = require("node:fs");
      const raw = fs.readFileSync(0, "utf8");
      const platform = process.env.PLATFORM ?? "";
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") {
        throw new Error("Empty OCI image config response");
      }
      let entry = null;
      if (platform && parsed[platform] && typeof parsed[platform] === "object") {
        entry = parsed[platform];
      } else if (typeof parsed.os === "string" && typeof parsed.architecture === "string") {
        const actual = parsed.variant ? `${parsed.os}/${parsed.architecture}/${parsed.variant}` : `${parsed.os}/${parsed.architecture}`;
        if (actual !== platform && `${parsed.os}/${parsed.architecture}` !== platform) {
          throw new Error(`OCI config platform mismatch: expected ${platform}, got ${actual}`);
        }
        entry = parsed;
      } else {
        throw new Error(`Missing OCI config entry for platform ${platform}`);
      }
      const entrypoint = entry?.config?.Entrypoint ?? entry?.Config?.Entrypoint;
      const expected = ["/usr/bin/tini", "-s", "--", "docker-entrypoint.sh"];
      if (!Array.isArray(entrypoint) || expected.some((part, index) => entrypoint[index] !== part)) {
        throw new Error(`Unexpected Entrypoint for ${platform}: ${JSON.stringify(entrypoint)}`);
      }
      console.log(`Verified ${platform} OCI Entrypoint: ${JSON.stringify(entrypoint)}`);
    '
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
    echo "Usage: $0 start | verify-entrypoint | ensure [probe_image] | stop [wait_seconds]" >&2
    exit 2
    ;;
esac
