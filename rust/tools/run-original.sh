#!/usr/bin/env bash
# Starts the original Paperclip server for `rust-anything app record/replay --http`.
# - Port: $PORT, chosen by rust-anything (never 3100, which a real instance may hold).
# - Home: rust/scratch/home under the current directory, which is the fresh copy that
#   `--fresh rust/scratch/home` makes before every start; the real ~/.paperclip is never used.
# - No browser, no telemetry, no update check.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# CLIPPY_SOURCE runs another tree, such as the renamed export (rust/tools/rebrand.py), whose code
# reads CLIPPY_* instead of PAPERCLIP_*; both names are set below. Recording and replay leave it
# unset and run this one.
SRC="${CLIPPY_SOURCE:-$REPO}"
HOME_DIR="$PWD/rust/scratch/home"
if [ ! -d "$HOME_DIR" ] || [ "$HOME_DIR" = "$REPO/rust/scratch/home" ]; then
  # Not a recorder's fresh copy: run on the user's Clippy home (ADR-028), never on the
  # recording seed, which every replay must find unchanged.
  HOME_DIR="${CLIPPY_HOME:-$HOME/.clippy}"
  mkdir -p "$HOME_DIR"
fi
: "${PORT:?PORT must be set by the recorder}"
# config.json stores absolute paths (embedded Postgres data dir, storage, logs, keys). Point them
# at this copy, or every fresh copy would read and write the one seed database.
CONFIG="$HOME_DIR/instances/default/config.json"
if [ -f "$CONFIG" ]; then
  sed -i -E "s#\"[^\"]*/rust/scratch/[^\"/]+(/rust/scratch/home)?/instances/#\"$HOME_DIR/instances/#g" "$CONFIG"
  if grep -qE "\"/[^\"]*/instances/" "$CONFIG" && grep -E "\"/[^\"]*/instances/" "$CONFIG" | grep -qv "\"$HOME_DIR/instances/"; then
    echo "run-original.sh: config.json still points outside $HOME_DIR" >&2
    exit 1
  fi
fi
# The recorder's fresh copy does not keep modes; Postgres refuses a data dir that is not 0700.
[ -d "$HOME_DIR/instances/default/db" ] && chmod 700 "$HOME_DIR/instances/default/db"
[ -d "$HOME_DIR/instances/default/secrets" ] && chmod -R go-rwx "$HOME_DIR/instances/default/secrets"
# The front door reads the same instance's database: tell it where that instance is, and the
# role the embedded server was set up with (the renamed tree uses its own name).
if [ -n "${CLIPPY_FRONT_DOOR_HANDOFF:-}" ]; then
  DB_ROLE=paperclip
  grep -q '"name": "@clippy/server"' "$SRC/server/package.json" && DB_ROLE=clippy
  printf '{"home":"%s","config":"%s","databaseRole":"%s"}\n' "$HOME_DIR" "$CONFIG" "$DB_ROLE" \
    > "$CLIPPY_FRONT_DOOR_HANDOFF"
fi
export PAPERCLIP_HOME="$HOME_DIR" CLIPPY_HOME="$HOME_DIR"
export PAPERCLIP_NO_BROWSER=1 PAPERCLIP_OPEN_ON_LISTEN=false CLIPPY_NO_BROWSER=1 CLIPPY_OPEN_ON_LISTEN=false
# Serve the built UI (ui/dist), as Clippy ships it (ADR-003), not Vite's dev server: dev mode opens
# a second port for its websocket, which a proxy or an SSH tunnel to the one port cannot reach.
export PAPERCLIP_UI_DEV_MIDDLEWARE=false CLIPPY_UI_DEV_MIDDLEWARE=false
export PAPERCLIP_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1 PAPERCLIP_UPDATE_CHECK=0
export CLIPPY_TELEMETRY_DISABLED=1 CLIPPY_UPDATE_CHECK=0
# A home with no instance config yet is onboarded with defaults first; `onboard --yes` then
# starts the server like `run` does (a non-interactive `run` refuses to onboard).
SUBCOMMAND=(run)
[ -f "$HOME_DIR/instances/default/config.json" ] || SUBCOMMAND=(onboard --yes)
exec node "$SRC/cli/node_modules/tsx/dist/cli.mjs" "$SRC/cli/src/index.ts" "${SUBCOMMAND[@]}" "$@"
