/** Host context needed by Git, without ambient server credentials or Git overrides. */
const REPOSITORY_GIT_HOST_ENV_KEYS = [
  "PATH", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "TMPDIR", "TMP", "TEMP", "SystemRoot", "SYSTEMROOT", "WINDIR",
  "COMSPEC", "PATHEXT", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE",
  "SSL_CERT_FILE", "SSL_CERT_DIR",
] as const;

/** Credentials come only from the selected repository's authorized auth provider. */
export function buildRepositoryGitEnv(
  host: NodeJS.ProcessEnv,
  credentials: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of REPOSITORY_GIT_HOST_ENV_KEYS) {
    if (typeof host[key] === "string") env[key] = host[key];
  }
  return { ...env, ...credentials, GIT_TERMINAL_PROMPT: "0" };
}
