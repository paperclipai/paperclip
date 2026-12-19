#!/usr/bin/env bash

if [ -z "${REPO_ROOT:-}" ]; then
  REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fi

release_info() {
  echo "$@"
}

release_warn() {
  echo "Warning: $*" >&2
}

release_fail() {
  echo "Error: $*" >&2
  exit 1
}

git_remote_exists() {
  git -C "$REPO_ROOT" remote get-url "$1" >/dev/null 2>&1
}

github_repo_from_remote() {
  local remote_url

  remote_url="$(git -C "$REPO_ROOT" remote get-url "$1" 2>/dev/null || true)"
  [ -n "$remote_url" ] || return 1

  remote_url="${remote_url%.git}"
  remote_url="${remote_url#ssh://}"

  node - "$remote_url" <<'NODE'
const remoteUrl = process.argv[2];

const patterns = [
  /^https?:\/\/github\.com\/([^/]+\/[^/]+)$/,
  /^git@github\.com:([^/]+\/[^/]+)$/,
  /^[^:]+:([^/]+\/[^/]+)$/
];

for (const pattern of patterns) {
  const match = remoteUrl.match(pattern);
  if (!match) continue;
  process.stdout.write(match[1]);
  process.exit(0);
}

process.exit(1);
NODE
}

resolve_release_remote() {
  local remote="${RELEASE_REMOTE:-${PUBLISH_REMOTE:-}}"

  if [ -n "$remote" ]; then
    git_remote_exists "$remote" || release_fail "git remote '$remote' does not exist."
    printf '%s\n' "$remote"
    return
  fi

  if git_remote_exists public-gh; then
    printf 'public-gh\n'
    return
  fi

  if git_remote_exists public; then
    printf 'public\n'
    return
  fi

  if git_remote_exists origin; then
    printf 'origin\n'
    return
  fi

  release_fail "no git remote found. Configure RELEASE_REMOTE or PUBLISH_REMOTE."
}

fetch_release_remote() {
  git -C "$REPO_ROOT" fetch "$1" --prune --tags
}

git_current_branch() {
  git -C "$REPO_ROOT" symbolic-ref --quiet --short HEAD 2>/dev/null || true
}

git_local_tag_exists() {
  git -C "$REPO_ROOT" show-ref --verify --quiet "refs/tags/$1"
}

git_remote_tag_exists() {
  git -C "$REPO_ROOT" ls-remote --exit-code --tags "$2" "refs/tags/$1" >/dev/null 2>&1
}

get_last_stable_tag() {
  git -C "$REPO_ROOT" tag --list 'v*' --sort=-version:refname | head -1
}

get_current_stable_version() {
  local tag
  tag="$(get_last_stable_tag)"
  if [ -z "$tag" ]; then
    printf '0.0.0\n'
  else
    printf '%s\n' "${tag#v}"
  fi
}

stable_version_slot_for_date() {
  node - "${1:-}" <<'NODE'
const input = process.argv[2];

const date = input ? new Date(`${input}T00:00:00Z`) : new Date();
if (Number.isNaN(date.getTime())) {
  console.error(`invalid date: ${input}`);
  process.exit(1);
}

const month = String(date.getUTCMonth() + 1);
const day = String(date.getUTCDate()).padStart(2, '0');

process.stdout.write(`${date.getUTCFullYear()}.${month}${day}`);
NODE
}

utc_date_iso() {
  node <<'NODE'
const date = new Date();
const y = date.getUTCFullYear();
const m = String(date.getUTCMonth() + 1).padStart(2, '0');
const d = String(date.getUTCDate()).padStart(2, '0');
process.stdout.write(`${y}-${m}-${d}`);
NODE
}

next_stable_version() {
  local release_date="$1"
  shift

  node - "$release_date" "$@" <<'NODE'
const input = process.argv[2];
const packageNames = process.argv.slice(3);
const { execSync } = require("node:child_process");
const { readFileSync } = require("node:fs");

const date = input ? new Date(`${input}T00:00:00Z`) : new Date();
if (Number.isNaN(date.getTime())) {
  console.error(`invalid date: ${input}`);
  process.exit(1);
}

// Optional pre-fetched version data (see release-registry-versions.mjs).
// Avoids one serial `npm view` round-trip per package.
let versionsCache = null;
if (process.env.RELEASE_PACKAGE_VERSIONS_FILE) {
  try {
    versionsCache = JSON.parse(readFileSync(process.env.RELEASE_PACKAGE_VERSIONS_FILE, "utf8"));
  } catch {
    versionsCache = null;
  }
}

const stableSlot = `${date.getUTCFullYear()}.${date.getUTCMonth() + 1}${String(date.getUTCDate()).padStart(2, "0")}`;
const pattern = new RegExp(`^${stableSlot.replace(/\./g, '\\.')}\.(\\d+)$`);
let max = -1;

for (const packageName of packageNames) {
  let versions = [];

  if (versionsCache && Array.isArray(versionsCache[packageName])) {
    versions = versionsCache[packageName];
  } else {
    try {
      const raw = execSync(`npm view ${JSON.stringify(packageName)} versions --json`, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();

      if (raw) {
        const parsed = JSON.parse(raw);
        versions = Array.isArray(parsed) ? parsed : [parsed];
      }
    } catch {
      versions = [];
    }
  }

  for (const version of versions) {
    const match = version.match(pattern);
    if (!match) continue;
    max = Math.max(max, Number(match[1]));
  }
}

process.stdout.write(`${stableSlot}.${max + 1}`);
NODE
}

require_prerelease_channel() {
  case "$1" in
    canary|nightly|beta) ;;
    *) release_fail "unknown prerelease channel: $1" ;;
  esac
}

next_prerelease_version() {
  local channel="$1"
  local stable_version="$2"
  shift 2

  require_prerelease_channel "$channel"

  node - "$channel" "$stable_version" "$@" <<'NODE'
const channel = process.argv[2];
const stable = process.argv[3];
const packageNames = process.argv.slice(4);
const { execSync } = require("node:child_process");
const { readFileSync } = require("node:fs");

// Optional pre-fetched version data (see release-registry-versions.mjs).
// Avoids one serial `npm view` round-trip per package.
let versionsCache = null;
if (process.env.RELEASE_PACKAGE_VERSIONS_FILE) {
  try {
    versionsCache = JSON.parse(readFileSync(process.env.RELEASE_PACKAGE_VERSIONS_FILE, "utf8"));
  } catch {
    versionsCache = null;
  }
}

const pattern = new RegExp(`^${stable.replace(/\./g, '\\.')}-${channel}\\.(\\d+)$`);
let max = -1;

for (const packageName of packageNames) {
  let versions = [];

  if (versionsCache && Array.isArray(versionsCache[packageName])) {
    versions = versionsCache[packageName];
  } else {
    try {
      const raw = execSync(`npm view ${JSON.stringify(packageName)} versions --json`, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();

      if (raw) {
        const parsed = JSON.parse(raw);
        versions = Array.isArray(parsed) ? parsed : [parsed];
      }
    } catch {
      versions = [];
    }
  }

  for (const version of versions) {
    const match = version.match(pattern);
    if (!match) continue;
    max = Math.max(max, Number(match[1]));
  }
}

process.stdout.write(`${stable}-${channel}.${max + 1}`);
NODE
}

next_canary_version() {
  local stable_version="$1"
  shift
  next_prerelease_version canary "$stable_version" "$@"
}

canary_source_position() {
  local repo_root="$1"
  if [ "$(git -C "$repo_root" rev-parse --is-shallow-repository)" = "true" ]; then
    return 1
  fi
  git -C "$repo_root" rev-list --count HEAD
}

next_canary_version_from_source() {
  local repo_root="$1"
  local allow_registry_fallback="$2"
  local stable_version="$3"
  local run_attempt="$4"
  shift 4
  local position

  if ! [[ "$run_attempt" =~ ^[1-9][0-9]?$ ]]; then
    release_fail "canary numbering needs a run attempt from 1 to 99, got '${run_attempt}'."
  fi
  if ! position="$(canary_source_position "$repo_root")"; then
    if [ "$allow_registry_fallback" = true ]; then
      release_warn "shallow checkout: canary number falls back to the next registry number."
      next_prerelease_version canary "$stable_version" "$@"
      printf '\n'
      return 0
    fi
    release_fail "canary numbering needs the full master history; this checkout is shallow."
  fi
  local candidate=$((position * 100 + run_attempt - 1))
  local range_end=$((position * 100 + 99))
  local published
  published="$(node -e '
    const [file, stable, low, high] = process.argv.slice(1);
    let cache = {};
    try { cache = JSON.parse(require("node:fs").readFileSync(file, "utf8")); } catch {}
    const pattern = new RegExp(`^${stable.replace(/\./g, "\\.")}-canary\\.(\\d+)$`);
    const numbers = new Set();
    for (const versions of Object.values(cache)) for (const version of Array.isArray(versions) ? versions : []) {
      const number = Number(pattern.exec(version)?.[1]);
      if (number >= Number(low) && number <= Number(high)) numbers.add(number);
    }
    process.stdout.write([...numbers].join(" "));
  ' "${RELEASE_PACKAGE_VERSIONS_FILE:-}" "$stable_version" "$candidate" "$range_end")"
  while [[ " $published " == *" $candidate "* ]]; do
    candidate=$((candidate + 1))
  done
  [ "$candidate" -le "$range_end" ] || release_fail "every canary number for master position ${position} is already published."
  printf '%s-canary.%s\n' "$stable_version" "$candidate"
}

require_canary_number_from_master_commit() {
  local version="$1"
  local source_sha="$2"
  local master_ref="${3:-origin/master}"
  local number="${version##*-canary.}"
  local position

  git -C "$REPO_ROOT" merge-base --is-ancestor "$source_sha" "$master_ref" \
    || release_fail "${source_sha} is not on ${master_ref}"
  position="$(canary_source_position "$REPO_ROOT")" || release_fail "canary confirmation needs the full master history; this checkout is shallow."
  [ "$((number / 100))" = "$position" ] \
    || release_fail "${version} was not numbered from ${source_sha} (master position ${position})"
  release_info "  ✓ ${version} was numbered from ${source_sha} (master position ${position})"
}

push_release_tag_at() {
  local remote="$1"
  local tag_name="$2"
  local source_sha="$3"
  local existing_sha

  existing_sha="$(git -C "$REPO_ROOT" ls-remote --tags "$remote" "refs/tags/${tag_name}^{}" | awk '{print $1}')"
  [ -n "$existing_sha" ] || existing_sha="$(git -C "$REPO_ROOT" ls-remote --tags "$remote" "refs/tags/${tag_name}" | awk '{print $1}')"
  if [ -n "$existing_sha" ]; then
    [ "$existing_sha" = "$source_sha" ] || release_fail "tag ${tag_name} already exists on ${existing_sha}, not ${source_sha}"
    release_info "  ✓ ${tag_name} already points at ${source_sha}"
    return 0
  fi
  git -C "$REPO_ROOT" tag "$tag_name" "$source_sha"
  git -C "$REPO_ROOT" push "$remote" "refs/tags/${tag_name}"
  release_info "  ✓ Pushed ${tag_name} at ${source_sha}"
}

release_notes_file() {
  printf '%s/releases/v%s.md\n' "$REPO_ROOT" "$1"
}

stable_tag_name() {
  printf 'v%s\n' "$1"
}

prerelease_tag_name() {
  require_prerelease_channel "$1"
  printf '%s/v%s\n' "$1" "$2"
}

canary_tag_name() {
  prerelease_tag_name canary "$1"
}

npm_package_version_exists() {
  local package_name="$1"
  local version="$2"
  local resolved

  resolved="$(npm view "${package_name}@${version}" version 2>/dev/null || true)"
  [ "$resolved" = "$version" ]
}

wait_for_npm_package_version() {
  local package_name="$1"
  local version="$2"
  local attempts="${3:-12}"
  local delay_seconds="${4:-5}"
  local attempt=1

  while [ "$attempt" -le "$attempts" ]; do
    if npm_package_version_exists "$package_name" "$version"; then
      return 0
    fi

    if [ "$attempt" -lt "$attempts" ]; then
      sleep "$delay_seconds"
    fi
    attempt=$((attempt + 1))
  done

  return 1
}

is_npm_tlog_duplicate_error() {
  local output="$1"

  grep -q "TLOG_CREATE_ENTRY_ERROR" <<< "$output" &&
    grep -q "equivalent entry already exists in the transparency log" <<< "$output"
}

is_npm_tlog_transient_error() {
  local output="$1"

  grep -q "TLOG_CREATE_ENTRY_ERROR" <<< "$output" || return 1
  if is_npm_tlog_duplicate_error "$output"; then
    return 1
  fi
  grep -Eq 'error creating tlog entry - \(5[0-9]{2}\)|rekor\.sigstore\.dev/.*failed with 5[0-9]{2}|(ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket hang up|fetch failed)' <<< "$output"
}

package_publish_tool() {
  node -e '
    const pkg = require(process.cwd() + "/package.json");
    const bundled = pkg.bundleDependencies ?? pkg.bundledDependencies ?? [];
    process.stdout.write(bundled.length > 0 ? "npm" : "pnpm");
  '
}

BUNDLED_NPM_PACK_VERSION="10.9.7"
BUNDLED_NPM_PUBLISH_VERSION="11.18.0"

run_bundled_npm_pack() {
  npx --yes "npm@$BUNDLED_NPM_PACK_VERSION" "$@" --ignore-scripts
}

run_bundled_npm_publish() {
  npx --yes "npm@$BUNDLED_NPM_PUBLISH_VERSION" "$@" --ignore-scripts --loglevel verbose
}

run_package_publish() {
  local publish_tool="$1"
  local dist_tag="$2"
  local disable_provenance="${3:-false}"

  if [ "$publish_tool" = "npm" ]; then
    if [ "$disable_provenance" = "true" ]; then
      run_bundled_npm_publish publish --tag "$dist_tag" --access public --provenance=false
    else
      run_bundled_npm_publish publish --tag "$dist_tag" --access public
    fi
    return
  fi

  if [ "$disable_provenance" = "true" ]; then
    pnpm publish --no-git-checks --tag "$dist_tag" --access public --provenance=false
  else
    pnpm publish --no-git-checks --tag "$dist_tag" --access public
  fi
}

publish_package_to_npm() {
  local dist_tag="$1"
  local package_name="$2"
  local package_version="$3"
  local publish_tool="${4:-pnpm}"
  local tlog_retry_attempts="${NPM_PUBLISH_TLOG_RETRY_ATTEMPTS:-3}"
  local tlog_retry_delay_seconds="${NPM_PUBLISH_TLOG_RETRY_DELAY_SECONDS:-15}"
  local publish_log
  local publish_output=""
  local attempt=0
  local sleep_seconds=0
  local fallback_reason=""

  publish_log="$(mktemp "${TMPDIR:-/tmp}/paperclip-npm-publish.XXXXXX")"

  while true; do
    : > "$publish_log"
    if (set -o pipefail; run_package_publish "$publish_tool" "$dist_tag" false 2>&1 | tee "$publish_log"); then
      rm -f "$publish_log"
      return 0
    fi

    publish_output="$(cat "$publish_log")"

    if is_npm_tlog_duplicate_error "$publish_output"; then
      fallback_reason="duplicate"
      break
    fi

    if is_npm_tlog_transient_error "$publish_output"; then
      if [ "$attempt" -lt "$tlog_retry_attempts" ]; then
        attempt=$((attempt + 1))
        sleep_seconds=$((tlog_retry_delay_seconds * attempt))
        release_warn "npm publish hit a transient Sigstore transparency-log error for ${package_name}@${package_version}; retrying with provenance (${attempt}/${tlog_retry_attempts}) after ${sleep_seconds}s."
        if [ "$sleep_seconds" -gt 0 ]; then
          sleep "$sleep_seconds"
        fi
        continue
      fi
      fallback_reason="transient"
      break
    fi

    rm -f "$publish_log"
    return 1
  done

  if [ "$fallback_reason" = "duplicate" ]; then
    release_warn "npm publish hit a duplicate Sigstore transparency-log entry for ${package_name}@${package_version}."
  else
    release_warn "npm publish hit repeated transient Sigstore transparency-log errors for ${package_name}@${package_version}."
  fi

  if npm_package_version_exists "$package_name" "$package_version"; then
    release_warn "npm already exposes ${package_name}@${package_version}; continuing to registry verification."
    rm -f "$publish_log"
    return 0
  fi

  case "$dist_tag" in
    canary|nightly) ;;
    *)
      release_warn "Not retrying ${package_name}@${package_version} without provenance for dist-tag ${dist_tag}."
      rm -f "$publish_log"
      return 1
      ;;
  esac

  release_warn "Retrying ${package_name}@${package_version} once with npm provenance disabled."
  if run_package_publish "$publish_tool" "$dist_tag" true; then
    rm -f "$publish_log"
    return 0
  fi

  rm -f "$publish_log"
  return 1
}

# Wait for every already-published package to become registry-visible,
# polling all of them concurrently. npm accepts a publish in seconds, but
# packument propagation through the registry CDN can lag minutes per package;
# waiting on each package before publishing the next made the total wait the
# SUM of every package's lag (~2 hours on a bad day for the full set). Every
# publish has already been accepted by the time this runs, so the polls can
# race: the wall-clock cost becomes the single slowest package's lag. Each
# package keeps its own attempts x delay budget, and a package that never
# becomes visible still fails the release, naming every straggler.
#
# $3 is the list_public_package_info tuple list (pkg_dir<TAB>name<TAB>version
# lines); the directory field is ignored.
wait_for_npm_package_versions() {
  local attempts="${1:-12}"
  local delay_seconds="${2:-5}"
  local package_info="$3"

  # The polling phase runs in a subshell that owns its own EXIT trap: a
  # cancelled or signalled release reaps every in-flight poller and the
  # scratch directory instead of leaking one npm poll per package for the
  # rest of its budget. The subshell also keeps this trap from clobbering
  # the caller's cleanup trap.
  (
    cd "${REPO_ROOT:-/tmp}"
    local status_dir
    local pids=()
    local specs=()
    local failures=()
    local index=0
    local pkg_name
    local pkg_version
    local i

    status_dir="$(mktemp -d "${TMPDIR:-/tmp}/paperclip-release-visibility.XXXXXX")"

    # shellcheck disable=SC2329 # invoked via the trap below
    reap_visibility_pollers() {
      local pid
      for pid in ${pids[@]+"${pids[@]}"}; do
        kill "$pid" 2>/dev/null || true
      done
      rm -rf "$status_dir"
    }
    trap reap_visibility_pollers EXIT INT TERM

    while IFS=$'\t' read -r _pkg_dir pkg_name pkg_version; do
      [ -z "$pkg_name" ] && continue
      (
        if wait_for_npm_package_version "$pkg_name" "$pkg_version" "$attempts" "$delay_seconds"; then
          : > "$status_dir/$index.ok"
        fi
      ) &
      pids+=("$!")
      specs+=("${pkg_name}@${pkg_version}")
      index=$((index + 1))
    done <<< "$package_info"

    if [ "${#pids[@]}" -gt 0 ]; then
      for i in "${!pids[@]}"; do
        wait "${pids[$i]}" || true
        if [ -e "$status_dir/$i.ok" ]; then
          release_info "    ✓ ${specs[$i]} is registry-visible"
        else
          failures+=("${specs[$i]}")
        fi
      done
    fi

    if [ "${#failures[@]}" -gt 0 ]; then
      release_warn "npm accepted every publish, but these versions did not become registry-visible: ${failures[*]}"
      exit 1
    fi

    exit 0
  )
}

verify_npm_installable() {
  local package_spec="$1"
  local expected_version="$2"
  local install_timeout_seconds="${3:-}"
  local install_dir
  local installed_version
  local install=(npm install --prefix "" "$package_spec" --no-audit --no-fund)

  install_dir="$(mktemp -d "${TMPDIR:-/tmp}/paperclip-release-install.XXXXXX")"
  install[3]="$install_dir"
  if [ -n "$install_timeout_seconds" ] && command -v timeout >/dev/null 2>&1; then
    install=(timeout --kill-after=10 "$install_timeout_seconds" "${install[@]}")
  fi

  if ! "${install[@]}"; then
    rm -rf "$install_dir"
    return 1
  fi

  installed_version="$(node -e "console.log(require(process.argv[1]).version)" "$install_dir/node_modules/paperclipai/package.json")"
  rm -rf "$install_dir"

  [ "$installed_version" = "$expected_version" ]
}

wait_for_npm_installable() {
  local package_spec="$1"
  local expected_version="$2"
  local deadline_seconds="${3:-1200}"
  local delay_seconds="${4:-30}"
  local deadline=$(( $(date +%s) + deadline_seconds ))
  local attempt=1
  local remaining

  while :; do
    remaining=$(( deadline - $(date +%s) ))
    [ "$remaining" -gt 0 ] || return 1
    if verify_npm_installable "$package_spec" "$expected_version" "$remaining"; then
      return 0
    fi
    remaining=$(( deadline - $(date +%s) ))
    [ "$remaining" -gt 0 ] || return 1
    release_warn "${package_spec} did not install yet (attempt ${attempt}, ${remaining}s left); a large tarball can lag its metadata. Retrying in $(( delay_seconds < remaining ? delay_seconds : remaining ))s."
    sleep $(( delay_seconds < remaining ? delay_seconds : remaining ))
    attempt=$((attempt + 1))
  done
}

wait_for_release_registry_state() {
  local attempts="${1:-12}"
  local delay_seconds="${2:-5}"
  shift 2
  local attempt=1
  local output
  local status

  while [ "$attempt" -le "$attempts" ]; do
    if output="$(node "$REPO_ROOT/scripts/verify-release-registry-state.mjs" "$@" 2>&1)"; then
      [ -n "$output" ] && printf '%s\n' "$output"
      return 0
    fi
    status=$?

    printf '%s\n' "$output" >&2

    if [ "$status" -eq 2 ]; then
      return "$status"
    fi

    if [ "$attempt" -lt "$attempts" ]; then
      release_warn "npm registry metadata has not converged yet (attempt ${attempt}/${attempts}); retrying in ${delay_seconds}s."
      sleep "$delay_seconds"
    fi

    attempt=$((attempt + 1))
  done

  return "${status:-1}"
}

require_clean_worktree() {
  if [ -n "$(git -C "$REPO_ROOT" status --porcelain)" ]; then
    release_fail "working tree is not clean. Commit, stash, or remove changes before releasing."
  fi
}

require_runner_lockfile_current() {
  if ! node "$REPO_ROOT/scripts/check-release-runner-lockfile.mjs"; then
    release_fail "a beta or stable release needs a pnpm-lock.yaml that matches the Runner's manifests at HEAD."
  fi
}

require_on_master_branch() {
  local current_branch
  current_branch="$(git_current_branch)"
  if [ "$current_branch" != "master" ]; then
    release_fail "this release step must run from branch master, but current branch is ${current_branch:-<detached>}."
  fi
}

# Promotion channels only republish commits that already shipped on the
# previous lane, so the source commit must carry that lane's release tag.
require_channel_tag_at_head() {
  local channel="$1"

  require_prerelease_channel "$channel"

  if ! git -C "$REPO_ROOT" tag --points-at HEAD | grep -q "^${channel}/v"; then
    release_fail "HEAD has no ${channel}/v* tag; this channel only publishes commits that already shipped a ${channel} release."
  fi
}

# The inverse guard: a commit ships on a promotion channel at most once, so
# concurrent or repeated runs cannot double-publish it. Delete the lane tag
# first if a republish is genuinely intended.
require_channel_tag_absent_at_head() {
  local channel="$1"
  local existing

  require_prerelease_channel "$channel"

  existing="$(git -C "$REPO_ROOT" tag --points-at HEAD | grep "^${channel}/v" | head -1 || true)"
  if [ -n "$existing" ]; then
    release_fail "HEAD already shipped as ${existing}; delete that tag first if you really want to republish this commit on the ${channel} channel."
  fi
}

require_npm_publish_auth() {
  local dry_run="$1"

  if [ "$dry_run" = true ]; then
    return
  fi

  if npm whoami >/dev/null 2>&1; then
    release_info "  ✓ Logged in to npm as $(npm whoami)"
    return
  fi

  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
    release_info "  ✓ npm publish auth will be provided by GitHub Actions trusted publishing"
    return
  fi

  release_fail "npm publish auth is not available. Use 'npm login' locally or run from GitHub Actions with trusted publishing."
}

list_public_package_info() {
  node "$REPO_ROOT/scripts/release-package-map.mjs" list
}

set_public_package_version() {
  node "$REPO_ROOT/scripts/release-package-map.mjs" set-version "$1"
}
