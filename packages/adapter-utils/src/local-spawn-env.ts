import { SERVER_ENVIRONMENT_MARKER_KEY } from "./remote-command-environment.js";

/**
 * Default-deny host environment allowlist for local adapter spawns.
 *
 * Remediation A-1 (PAP-60, from the PAP-6 security audit): local adapter
 * children used to inherit the whole Paperclip server process environment
 * (`sanitizeInheritedPaperclipEnv(process.env)` merged under the run env), so
 * every local agent child received whatever the host shell carried — provider
 * API keys, personal access tokens, cloud credentials, `NODE_OPTIONS`-style
 * injection variables. The spawn path is now default-deny: a child receives
 * only
 *
 *  1. the reviewed safe baseline below,
 *  2. the per-adapter allowlist extras the adapter explicitly declares
 *     (`hostEnvAllowlist`), and
 *  3. the run env the adapter built itself (`buildPaperclipEnv` runtime
 *     variables, agent/project/env-config bindings, wake and workspace vars,
 *     the harness-minted `PAPERCLIP_API_KEY`).
 *
 * Adding a host variable later requires a reviewed code change to the
 * relevant adapter's allowlist constant plus a test — not a host shell edit.
 * The full list and rationale are documented in `docs/deploy/secrets.md`
 * ("Local adapter environment allowlist").
 */

/**
 * Reviewed safe baseline inherited by EVERY local adapter spawn. Deliberately
 * small: executable lookup, temp space, locale, and terminal hints. Nothing
 * here carries credentials or influences process loading (`NODE_OPTIONS`,
 * `LD_*`, `BASH_ENV` and friends stay denied).
 *
 * `HOME` is intentionally NOT part of the baseline: it is the host user's
 * home directory, and adapters that need it declare it in their own
 * per-adapter allowlist (where a local process sandbox is configured, the
 * sandbox `homeDir` overrides it with a controlled directory).
 */
export const BASELINE_LOCAL_SPAWN_ENV_KEYS = [
  "PATH",
  "TMPDIR",
  "TMP",
  "TEMP",
  "PATHEXT",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
] as const;

/**
 * Claude Code nesting-guard vars: stripped from the merged env so a spawned
 * `claude` process does not refuse to start with "cannot be launched inside
 * another session". They leak in when the Paperclip server itself was started
 * from within a Claude Code session or from a contaminated shell.
 */
const CLAUDE_CODE_NESTING_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION",
  "CLAUDE_CODE_PARENT_SESSION",
] as const;

/**
 * systemd service-manager vars: stripped so the spawned agent process cannot
 * reach the Paperclip server's own readiness/socket-activation channel
 * (`NOTIFY_SOCKET` in particular), and so `LISTEN_*` cannot be mistaken for
 * inherited descriptors.
 */
const SERVICE_MANAGER_VARS = [
  "NOTIFY_SOCKET",
  "LISTEN_FDS",
  "LISTEN_PID",
  "LISTEN_FDNAMES",
] as const;

/** Union of the baseline and a per-adapter allowlist, de-duplicated. */
export function resolveLocalSpawnHostEnvAllowlist(
  adapterExtraKeys: readonly string[] = [],
): string[] {
  return Array.from(new Set([...BASELINE_LOCAL_SPAWN_ENV_KEYS, ...adapterExtraKeys]));
}

/**
 * Default-deny filter: keeps only host environment entries whose name is in
 * `allowlist` (baseline plus the adapter's declared extras). On Windows the
 * match is case-insensitive because the Win32 environment is, and the
 * original key casing is preserved (e.g. host `Path` survives a `PATH`
 * allowlist entry).
 */
export function filterHostEnvForLocalSpawn(
  hostEnv: NodeJS.ProcessEnv,
  allowlist: readonly string[],
): NodeJS.ProcessEnv {
  const allowed = new Set(allowlist);
  const allowedLower = new Set(allowlist.map((key) => key.toLowerCase()));
  const caseInsensitive = process.platform === "win32";
  const filtered: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value === undefined) continue;
    if (allowed.has(key)) {
      filtered[key] = value;
      continue;
    }
    if (caseInsensitive && allowedLower.has(key.toLowerCase())) {
      filtered[key] = value;
    }
  }
  return filtered;
}

/**
 * The single merge point for a local spawn child environment:
 *
 *   child env = (host env filtered through the default-deny allowlist)
 *               overlaid with the adapter-built run env
 *               minus the nesting/service-manager/marker strips.
 *
 * The run env always wins: it is Paperclip-authored (runtime variables,
 * bindings, harness token). The strips run after the overlay because those
 * vars can arrive on EITHER side — the host process env or a caller-built
 * run env. Callers apply `ensurePathInEnv` and any sandbox `HOME` override
 * on the result.
 */
export function mergeLocalSpawnEnv(input: {
  hostEnv: NodeJS.ProcessEnv;
  runEnv: Record<string, string>;
  /** Baseline plus this adapter's declared extras. Omitted/undefined = baseline only. */
  hostEnvAllowlist?: readonly string[] | null;
}): NodeJS.ProcessEnv {
  const allowlist = resolveLocalSpawnHostEnvAllowlist(input.hostEnvAllowlist ?? []);
  const merged: NodeJS.ProcessEnv = {
    ...filterHostEnvForLocalSpawn(input.hostEnv, allowlist),
    ...input.runEnv,
  };
  for (const key of CLAUDE_CODE_NESTING_VARS) {
    delete merged[key];
  }
  for (const key of SERVICE_MANAGER_VARS) {
    delete merged[key];
  }
  delete merged[SERVER_ENVIRONMENT_MARKER_KEY];
  return merged;
}

/**
 * The documented, reviewable view of what a local spawn child may receive
 * from the host: the baseline plus the adapter extras, sorted. Used by the
 * integration spawn test that diffs the child's environment variable NAMES
 * against the documented allowlist.
 */
export function documentedLocalSpawnHostEnvNames(
  adapterExtraKeys: readonly string[] = [],
): string[] {
  return resolveLocalSpawnHostEnvAllowlist(adapterExtraKeys).sort();
}