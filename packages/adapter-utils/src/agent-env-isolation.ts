const AGENT_AMBIENT_ENV_DENY_PREFIXES = ["LANGFUSE_"] as const;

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
  return env;
}

/**
 * Build a POSIX-shell fragment that removes host/profile-provided agent
 * credentials. Explicit run-scoped values may be restored by name after the
 * ambient environment is cleared.
 */
export function buildPosixAgentAmbientEnvSanitizer(
  explicitEnvKeys: Iterable<string> = [],
): string {
  const explicitDeniedKeys = Array.from(new Set(explicitEnvKeys))
    .filter(isDeniedAgentAmbientEnvKey)
    .filter((key) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
    .sort();
  const capture = explicitDeniedKeys.map(
    (key, index) => `paperclip_saved_agent_env_${index}="\${${key}-}"`,
  );
  const clear = [
    "for paperclip_agent_env_name in $(env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p'); do",
    "case $(printf '%s' \"$paperclip_agent_env_name\" | tr '[:lower:]' '[:upper:]') in",
    "LANGFUSE_*) unset \"$paperclip_agent_env_name\" ;;",
    "esac; done; unset paperclip_agent_env_name",
  ].join(" ");
  const restore = explicitDeniedKeys.flatMap((key, index) => [
    `${key}="$paperclip_saved_agent_env_${index}"`,
    `export ${key}`,
    `unset paperclip_saved_agent_env_${index}`,
  ]);
  return [...capture, clear, ...restore].join("; ");
}

export function wrapPosixCommandWithAgentEnvIsolation(input: {
  shell: "bash" | "sh";
  command: string;
  args?: string[];
  explicitEnvKeys?: Iterable<string>;
}): { command: "bash" | "sh"; args: string[] } {
  return {
    command: input.shell,
    args: [
      "-c",
      `${buildPosixAgentAmbientEnvSanitizer(input.explicitEnvKeys)}; exec \"$@\"`,
      "paperclip-agent-env",
      input.command,
      ...(input.args ?? []),
    ],
  };
}
