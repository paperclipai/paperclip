import { BASELINE_LOCAL_SPAWN_ENV_KEYS } from "@paperclipai/adapter-utils/server-utils";

/**
 * A-1 (PAP-60) default-deny host env: the host environment names
 * `opencode_local` runs may inherit on top of
 * `BASELINE_LOCAL_SPAWN_ENV_KEYS` (PATH/TMPDIR/locale/terminal baseline).
 *
 * - `HOME`: OpenCode resolves its data and auth directories, the skills
 *   home, and the agent's shell tooling (git identity, npm cache, …) from
 *   the home directory. When a local process sandbox with a filesystem scope
 *   is configured, `runChildProcess` overrides `HOME` with the sandbox's
 *   managed home directory, so the inherited value is only a fallback.
 *
 * Adding a name here is a reviewed code change plus a test; the full list and
 * rationale live in `docs/deploy/secrets.md` ("Local adapter environment
 * allowlist").
 */
export const OPENCODE_LOCAL_HOST_ENV_ALLOWLIST = ["HOME"] as const;

/** Documented child env names for the integration spawn diff test. */
export const OPENCODE_LOCAL_DOCUMENTED_HOST_ENV_NAMES = [
  ...BASELINE_LOCAL_SPAWN_ENV_KEYS,
  ...OPENCODE_LOCAL_HOST_ENV_ALLOWLIST,
].sort();