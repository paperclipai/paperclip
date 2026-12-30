import { BASELINE_LOCAL_SPAWN_ENV_KEYS } from "@paperclipai/adapter-utils/server-utils";

/**
 * A-1 (PAP-60) default-deny host env: the host environment names
 * `codex_local` runs may inherit on top of
 * `BASELINE_LOCAL_SPAWN_ENV_KEYS` (PATH/TMPDIR/locale/terminal baseline).
 *
 * Codex's own configuration and credentials come from `CODEX_HOME`, which
 * the adapter always sets explicitly (managed company home or a configured
 * override), so they need no host inheritance.
 *
 * - `HOME`: the agent's shell tooling inside the run (git identity, ssh,
 *   user-level config lookups) resolves from the home directory. When a
 *   local process sandbox with a filesystem scope is configured,
 *   `runChildProcess` overrides `HOME` with the sandbox's managed home
 *   directory (the managed CODEX_HOME), so the inherited value is only a
 *   fallback.
 *
 * Adding a name here is a reviewed code change plus a test; the full list and
 * rationale live in `docs/deploy/secrets.md` ("Local adapter environment
 * allowlist").
 */
export const CODEX_LOCAL_HOST_ENV_ALLOWLIST = ["HOME"] as const;

/** Documented child env names for the integration spawn diff test. */
export const CODEX_LOCAL_DOCUMENTED_HOST_ENV_NAMES = [
  ...BASELINE_LOCAL_SPAWN_ENV_KEYS,
  ...CODEX_LOCAL_HOST_ENV_ALLOWLIST,
].sort();