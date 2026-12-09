#!/usr/bin/env bash
# Builds the renamed Clippy tree (ADR-028..033) from this worktree, ready to run:
#   rust/tools/export-clippy.sh [product-dir]          default ~/leeroy/clippy
# Then: CLIPPY_SOURCE=<product-dir> CLIPPY_HOME=<home> PORT=3300 clippy
# Local only: it never runs git in the product dir and never pushes (ADR-029).
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PRODUCT="${1:-$HOME/leeroy/clippy}"
export CARGO_TARGET_DIR="${CLIPPY_CARGO_TARGET_DIR:-/mnt/bulk/alessio/cargo-target-clippy}"

python3 "$REPO/rust/tools/rebrand.py" "$REPO" "$PRODUCT" \
  server cli packages ui skills patches scripts announcements \
  package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json tsconfig.json \
  turbo.json vitest.config.ts .npmrc .nvmrc .gitignore doc/connections/memory-tool-inventory.json

cd "$PRODUCT"
# Renamed patch files change their hashes; dependency versions stay as locked.
pnpm install --prefer-offline

# Generated files and digests cover text the rename changed: regenerate them from the renamed
# source, as the runner's own build instructs.
RUNNER=packages/clippy-runner
[ -e "$RUNNER/runner/target" ] || ln -s "$CARGO_TARGET_DIR" "$RUNNER/runner/target"
for g in generate:protocol-types generate:capability-contract generate:acpx-profiles \
         generate:semantic-contracts generate:semantic-action-catalog generate:protocol-coverage \
         generate:replay-goldens generate:protocol-manifest; do
  pnpm --dir "$RUNNER" -s run "$g"
done

pnpm build
# vite does not typecheck, so a name the rename broke would only fail in the browser. Fail on
# rename-class errors (missing name, export or module) that the original does not have too.
rename_errors() {
  (cd "$1/ui" && npx tsc --noEmit -p . 2>&1 || true) | grep -E "error TS(2304|2305|2307|2724)" \
    | sed -E 's/\([0-9,]+\)//; s/[Pp]aper[Cc]lip/Clippy/g; s/paperclip/clippy/g' | sort
}
NEW_ERRORS="$(comm -13 <(rename_errors "$REPO") <(rename_errors "$PRODUCT"))"
if [ -n "$NEW_ERRORS" ]; then
  printf '%s\n' "$NEW_ERRORS" >&2
  echo "export-clippy: the rename broke a name in the UI (above)" >&2
  exit 1
fi
echo "export-clippy: built $PRODUCT"
