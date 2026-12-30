import { BASELINE_LOCAL_SPAWN_ENV_KEYS } from "@paperclipai/adapter-utils/server-utils";

/**
 * A-1 (PAP-60) default-deny host env: the host environment names
 * `pi_local` runs may inherit on top of
 * `BASELINE_LOCAL_SPAWN_ENV_KEYS` (PATH/TMPDIR/locale/terminal baseline).
 *
 * - `HOME`: the Pi CLI and the agent's shell tooling resolve user-level
 *   config from the home directory. Pi's managed agent directory is set
 *   explicitly via `PI_CODING_AGENT_DIR`.
 *
 * Adding a name here is a reviewed code change plus a test; the full list and
 * rationale live in `docs/deploy/secrets.md` ("Local adapter environment
 * allowlist").
 */
export const PI_LOCAL_HOST_ENV_ALLOWLIST = ["HOME"] as const;

/** Documented child env names for the integration spawn diff test. */
export const PI_LOCAL_DOCUMENTED_HOST_ENV_NAMES = [
  ...BASELINE_LOCAL_SPAWN_ENV_KEYS,
  ...PI_LOCAL_HOST_ENV_ALLOWLIST,
].sort();