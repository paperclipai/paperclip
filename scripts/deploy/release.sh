#!/bin/bash
# Source-based release preparation for the PPC launchd service.
prepare_release() (
  set -e
  local sha=$1 base=$2 base_sha=$3 release="$releases/$1" dist relative
  if [[ -f "$release/.deploy-ready" ]]; then return; fi
  # An incomplete export has never been selected by the launcher.
  if [[ -e "$release" ]]; then
    local incomplete
    incomplete=$(mktemp -d "$releases/.incomplete.XXXXXX") || exit 1
    mv "$release" "$incomplete/release" || exit 1
  fi
  mkdir "$release" || exit 1
  git -C "$checkout" archive "$sha" | tar -xf - -C "$release" || exit 1
  printf '%s\n' "$sha" > "$release/.paperclip-build-commit" || exit 1
  cd "$release" || exit 1
  log "Installing locked dependencies for $sha"
  CI=true pnpm install --frozen-lockfile || exit 1

  while IFS= read -r dist; do
    relative=${dist#"$base/"}
    [[ -d "${relative%/dist}" ]] || continue
    mkdir -p "$relative" || exit 1
    rsync -a "$dist/" "$relative/" || exit 1
  done < <(find "$base/packages" \( -name node_modules -o -name target \) -prune \
    -o -type d -name dist -print -prune)

  if ! git -C "$checkout" diff --quiet "$base_sha" "$sha" -- packages pnpm-lock.yaml pnpm-workspace.yaml patches package.json; then
    log "Building changed runtime packages for $sha"
    wait_for_tsc || exit 1
    node scripts/agent-preflight.mjs --skip-rust-debug || exit 1
    # A cached Runner dist can replace the tree without its native executable.
    mkdir -p packages/paperclip-runner/dist/bin || exit 1
    cp -p "$base/packages/paperclip-runner/dist/bin/paperclip-runnerd" \
      packages/paperclip-runner/dist/bin/paperclip-runnerd || exit 1
  fi
  if ! git -C "$checkout" diff --quiet "$base_sha" "$sha" -- packages/paperclip-runner/runner; then
    log "Building changed native Runner for $sha"
    pnpm --filter @paperclipai/paperclip-runner build:binary || exit 1
  fi

  if git -C "$checkout" diff --quiet "$base_sha" "$sha" -- ui packages/shared pnpm-lock.yaml pnpm-workspace.yaml patches package.json &&
     [[ -s "$base/ui/dist/index.html" ]]; then
    mkdir -p ui/dist || exit 1
    rsync -a "$base/ui/dist/" ui/dist/ || exit 1
    log "Reused unchanged UI build for $sha"
  else
    log "Building UI for $sha"
    pnpm --filter @paperclipai/ui build || exit 1
    if [[ -d "$base/ui/dist/assets" ]]; then
      rsync -a --ignore-existing "$base/ui/dist/assets/" ui/dist/assets/ || exit 1
    fi
  fi

  log "Checking plugin SDK build for $sha"
  wait_for_tsc || exit 1
  node scripts/ensure-plugin-build-deps.mjs || exit 1
  test -s ui/dist/index.html || exit 1
  test -x packages/paperclip-runner/dist/bin/paperclip-runnerd || exit 1
  touch .deploy-ready
)

wait_for_tsc() {
  local matches rc
  while true; do
    matches=$(pgrep -fl tsc) || {
      rc=$?
      [[ "$rc" == 1 ]] && return 0
      return "$rc"
    }
    # pgrep -f also finds job prompts and scripts that mention the compiler.
    if ! awk '$1 ~ /^[0-9]+$/ && (
      $2 ~ /(^|\/)(_?tsc|tsgo)(\.(js|mjs|cjs))?$/ ||
      $2 ~ /(^|\/)node$/
    ) {
      if ($2 !~ /(^|\/)node$/) found=1
      else {
        i=3
        while (i <= NF && $i ~ /^-/) i++
        if ($i ~ /(^|\/)(_?tsc|tsgo)(\.(js|mjs|cjs))?$/) found=1
      }
    } END { exit !found }' <<< "$matches"; then
      return 0
    fi
    sleep 5
  done
}
