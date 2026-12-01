import { CONFIGURED_ENVIRONMENT_KEYS, SECRET_ENVIRONMENT_KEYS, configuredEnvironment } from "../../configured-environment.js";

export function configuredOpenCodeEnvironment(source: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const environment = configuredEnvironment(source);
  for (const key of Object.keys(environment)) {
    if (/^(?:OPENCODE_|XDG_)/i.test(key)) delete environment[key];
    // The secret-name marker is runner input, not task environment.
    if (key === SECRET_ENVIRONMENT_KEYS) delete environment[key];
  }
  if (environment[CONFIGURED_ENVIRONMENT_KEYS] !== undefined) {
    environment[CONFIGURED_ENVIRONMENT_KEYS] = JSON.stringify(
      Object.keys(environment).filter(key => key !== CONFIGURED_ENVIRONMENT_KEYS).sort(),
    );
  }
  return environment;
}

export function openCodeOutputCustodySecrets(input: {
  configuredSecrets: ReadonlyArray<{ name: string; value: string }>;
  googleApiKey?: string;
  environment?: NodeJS.ProcessEnv;
}): Array<{ name: string; value: string }> {
  const secrets = [...input.configuredSecrets];
  const add = (name: string, value: string | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed || secrets.some(secret => secret.name === name && secret.value === trimmed)) return;
    secrets.push({ name, value: trimmed });
  };
  if (input.googleApiKey) {
    add("GOOGLE_GENERATIVE_AI_API_KEY", input.googleApiKey);
    add("GEMINI_API_KEY", input.environment?.GEMINI_API_KEY);
  }
  return secrets;
}
