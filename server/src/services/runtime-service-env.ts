import { sanitizeAgentAmbientEnv } from "@paperclipai/adapter-utils/agent-env-isolation";

export function sanitizeRuntimeServiceBaseEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Ambient server credentials (LANGFUSE_*) never cross into workspace
  // commands, runtime services or cleanup commands. Callers layer explicit
  // run-scoped values on top of this base afterwards.
  const env: NodeJS.ProcessEnv = sanitizeAgentAmbientEnv(baseEnv);
  for (const key of Object.keys(env)) {
    if (key.startsWith("PAPERCLIP_")) {
      delete env[key];
    }
  }
  delete env.BETTER_AUTH_URL;
  delete env.BETTER_AUTH_BASE_URL;
  delete env.DATABASE_URL;
  delete env.npm_config_tailscale_auth;
  delete env.npm_config_authenticated_private;
  return env;
}
