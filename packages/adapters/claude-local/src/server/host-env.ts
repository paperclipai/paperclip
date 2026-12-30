import { BASELINE_LOCAL_SPAWN_ENV_KEYS } from "@paperclipai/adapter-utils/server-utils";

/**
 * A-1 (PAP-60) default-deny host env: the host environment names
 * `claude_local` runs may inherit on top of
 * `BASELINE_LOCAL_SPAWN_ENV_KEYS` (PATH/TMPDIR/locale/terminal baseline).
 *
 * - `HOME`: the Claude CLI discovers its config and subscription credentials
 *   under `~/.claude` unless the run binds `CLAUDE_CONFIG_DIR` explicitly,
 *   and the agent's shell tooling resolves user-level config from the home
 *   directory. When a local process sandbox with a filesystem scope is
 *   configured, the adapter sets `CLAUDE_CONFIG_DIR` to the shared config
 *   dir and `runChildProcess` overrides `HOME` with the sandbox's managed
 *   home directory, so the inherited value is only a fallback.
 *
 * Provider API keys for Claude (`ANTHROPIC_API_KEY` and friends) arrive
 * through agent/project/env-config bindings, never through host inheritance.
 *
 * Adding a name here is a reviewed code change plus a test; the full list and
 * rationale live in `docs/deploy/secrets.md` ("Local adapter environment
 * allowlist").
 */
export const CLAUDE_LOCAL_HOST_ENV_ALLOWLIST = ["HOME"] as const;

/** Documented child env names for the integration spawn diff test. */
export const CLAUDE_LOCAL_DOCUMENTED_HOST_ENV_NAMES = [
  ...BASELINE_LOCAL_SPAWN_ENV_KEYS,
  ...CLAUDE_LOCAL_HOST_ENV_ALLOWLIST,
].sort();