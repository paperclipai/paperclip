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
  while IFS= read -r dist; do
    relative=${dist#"$base/"}
    [[ -d "${relative%/dist}" ]] || continue
    mkdir -p "$relative" || exit 1
    rsync -a "$dist/" "$relative/" || exit 1
  done < <(find "$base/packages" \( -name node_modules -o -name target \) -prune \
    -o -type d -name dist -print -prune)

  log "Installing locked dependencies for $sha"
  CI=true pnpm install --frozen-lockfile --prefer-offline || exit 1

  if ! git -C "$checkout" diff --quiet "$base_sha" "$sha" -- \
    packages/paperclip-runner packages/paperclip-eval-kernel patches \
    package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json; then
    log "Building changed Runner inputs for $sha"
    wait_for_tsc || exit 1
    pnpm --filter @paperclipai/paperclip-runner build:typescript || exit 1
  fi
  if ! git -C "$checkout" diff --quiet "$base_sha" "$sha" -- \
    packages/paperclip-runner/runner packages/paperclip-runner/rust-toolchain.toml \
    packages/paperclip-runner/scripts/stage-runner-binary.mjs; then
    log "Building changed native Runner for $sha"
    pnpm --filter @paperclipai/paperclip-runner build:binary || exit 1
  fi

  log "Checking plugin SDK build for $sha"
  wait_for_tsc || exit 1
  node scripts/ensure-plugin-build-deps.mjs || exit 1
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

  test -s ui/dist/index.html || exit 1
  test -x packages/paperclip-runner/dist/bin/paperclip-runnerd || exit 1
  touch .deploy-ready
)

wait_for_tsc() {
  local matches active rc
  while true; do
    matches=$(pgrep -fl tsc) || {
      rc=$?
      [[ "$rc" == 1 ]] && return 0
      return "$rc"
    }
    # pgrep -f also finds job prompts and scripts that mention the compiler.
    active=$(awk '$1 ~ /^[0-9]+$/ {
      command=$2
      if (command ~ /(^|\/)node$/) {
        i=3
        while (i <= NF && $i ~ /^-/) i++
        command=$i
      }
      if (command ~ /(^|\/)(_?tsc|tsgo)(\.(js|mjs|cjs))?$/) print $1
    }' <<< "$matches") || return 1
    [[ -z "$active" ]] && return 0
    sleep 5
  done
}
