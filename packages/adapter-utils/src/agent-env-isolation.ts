const AGENT_AMBIENT_ENV_DENY_PREFIXES = ["LANGFUSE_"] as const;
const AGENT_SHELL_STARTUP_ENV_KEYS = new Set(["BASH_ENV", "ENV"]);

function trustedManagedBashEnv(env: Record<string, string | undefined>): string | null {
  const launcherDir = env.PAPERCLIP_GITHUB_LAUNCHER_DIR?.replace(/\/+$/, "");
  const bashEnv = env.BASH_ENV;
  return launcherDir && bashEnv === `${launcherDir}/.bashrc` ? bashEnv : null;
}

/** Override ambient startup carriers before the first wrapper shell reads them. */
export function isolateAgentShellStartupEnv(
  env: Record<string, string>,
): Record<string, string> {
  const trustedBashEnv = trustedManagedBashEnv(env);
  return { ...env, BASH_ENV: trustedBashEnv ?? "", ENV: "" };
}

export function trustedAgentShellStartupEnvKeys(
  env: Record<string, string | undefined>,
): string[] {
  return trustedManagedBashEnv(env) ? ["BASH_ENV"] : [];
}

export function isDeniedAgentAmbientEnvKey(key: string): boolean {
  const normalized = key.toUpperCase();
  return AGENT_AMBIENT_ENV_DENY_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function sanitizeAgentAmbientEnv(
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (isDeniedAgentAmbientEnvKey(key)) delete env[key];
  }
  // Ambient shell startup files are executable code. Controller-owned
  // launchers are restored later from explicit per-command configuration;
  // inheriting these keys from the Paperclip server process would let a local
  // workspace shell reintroduce credentials after this sanitizer returns.
  delete env.BASH_ENV;
  delete env.ENV;
  return env;
}

/**
 * Build a POSIX-shell fragment that removes host/profile-provided agent
 * credentials. Explicit run-scoped values may be restored by name after the
 * ambient environment is cleared.
 */
export function buildPosixAgentAmbientEnvSanitizer(
  explicitEnvKeys: Iterable<string> = [],
  trustedShellStartupEnvKeys: Iterable<string> = [],
): string {
  const explicitDeniedKeys = Array.from(new Set(explicitEnvKeys))
    .filter(isDeniedAgentAmbientEnvKey)
    .filter((key) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
    .sort();
  const capture = explicitDeniedKeys.map(
    (key, index) => `paperclip_saved_agent_env_${index}="\${${key}-}"`,
  );
  const trustedStartupKeys = Array.from(new Set(trustedShellStartupEnvKeys))
    .filter((key) => AGENT_SHELL_STARTUP_ENV_KEYS.has(key));
  const startupCapture = trustedStartupKeys.map(
    (key, index) => `paperclip_saved_agent_startup_env_${index}="\${${key}-}"`,
  );
  // Run each external prerequisite as the last command in its own step. POSIX
  // shells do not have portable pipefail, so the old `env | sed | grep` form
  // could report "no matches" when env or sed had actually failed and then
  // launch the child with the original credentials. Keep diagnostics fixed:
  // this path must never print an environment name or value.
  const deniedNamePatterns = AGENT_AMBIENT_ENV_DENY_PREFIXES.map((prefix) => `-e '^${prefix}'`).join(" ");
  const failClosed = "paperclip_agent_env_scrub_fail() { printf '%s\\n' '[paperclip] Agent environment isolation failed: required env/sed/grep scrub could not complete.' >&2; exit 78; }";
  const clear = [
    failClosed,
    'paperclip_agent_env_dump="$(env)" || paperclip_agent_env_scrub_fail',
    'paperclip_agent_env_names="$(printf \'%s\\n\' "$paperclip_agent_env_dump" | sed -n \'s/^\\([^=]*\\)=.*/\\1/p\')" || paperclip_agent_env_scrub_fail',
    `paperclip_agent_denied_names="$(printf '%s\\n' "$paperclip_agent_env_names" | grep -i ${deniedNamePatterns})"`,
    "paperclip_agent_env_grep_status=$?",
    'if [ "$paperclip_agent_env_grep_status" -ne 0 ] && [ "$paperclip_agent_env_grep_status" -ne 1 ]; then paperclip_agent_env_scrub_fail; fi',
    "paperclip_agent_env_old_ifs=$IFS",
    "IFS='\n'",
    "case $- in *f*) paperclip_agent_env_old_noglob=1 ;; *) paperclip_agent_env_old_noglob=0; set -f ;; esac",
    'for paperclip_agent_env_name in $paperclip_agent_denied_names; do case "$paperclip_agent_env_name" in ""|[0-9]*|*[!A-Za-z0-9_]*) paperclip_agent_env_scrub_fail ;; esac; unset "$paperclip_agent_env_name" || paperclip_agent_env_scrub_fail; done',
    'if [ "$paperclip_agent_env_old_noglob" -eq 0 ]; then set +f; fi',
    "IFS=$paperclip_agent_env_old_ifs",
    "unset paperclip_agent_env_dump paperclip_agent_env_names paperclip_agent_denied_names paperclip_agent_env_grep_status paperclip_agent_env_name paperclip_agent_env_old_ifs paperclip_agent_env_old_noglob",
    // A later shell must not source an ambient startup file after this scrub.
    // Ambient carriers are denied. The caller may restore only the
    // Paperclip-authored managed-launcher BASH_ENV after this scrub; scoped
    // tracing values themselves are restored below as well.
    "unset BASH_ENV ENV || paperclip_agent_env_scrub_fail",
  ].join("; ");
  const restore = explicitDeniedKeys.flatMap((key, index) => [
    `${key}="$paperclip_saved_agent_env_${index}"`,
    `export ${key}`,
    `unset paperclip_saved_agent_env_${index}`,
  ]);
  const startupRestore = trustedStartupKeys.flatMap((key, index) => [
    `${key}="$paperclip_saved_agent_startup_env_${index}"`,
    `export ${key}`,
    `unset paperclip_saved_agent_startup_env_${index}`,
  ]);
  return [...capture, ...startupCapture, clear, ...restore, ...startupRestore].join("; ");
}

export function wrapPosixCommandWithAgentEnvIsolation(input: {
  shell: "bash" | "sh";
  command: string;
  args?: string[];
  explicitEnvKeys?: Iterable<string>;
  trustedShellStartupEnvKeys?: Iterable<string>;
}): { command: "bash" | "sh"; args: string[] } {
  return {
    command: input.shell,
    args: [
      "-c",
      `${buildPosixAgentAmbientEnvSanitizer(input.explicitEnvKeys, input.trustedShellStartupEnvKeys)}; exec \"$@\"`,
      "paperclip-agent-env",
      input.command,
      ...(input.args ?? []),
    ],
  };
}
