import { secretsApi } from "../api/secrets";
import { randomUuid } from "./random-uuid";

export const PROVIDER_ENV_KEYS: Record<string, string> = {
  openrouter: "OPENROUTER_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  google: "GEMINI_API_KEY",
  xai: "XAI_API_KEY",
  groq: "GROQ_API_KEY",
  opencode: "OPENCODE_API_KEY",
};

const PROVIDER_ENV_KEY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  GEMINI_API_KEY: ["GOOGLE_GENERATIVE_AI_API_KEY"],
  GOOGLE_GENERATIVE_AI_API_KEY: ["GEMINI_API_KEY"],
};

/** New organization credentials get a distinct key; never rotate another agent's secret. */
export async function storeOrganizationApiKey(
  companyId: string,
  envKey: string,
  value: string,
) {
  const secret = await secretsApi.create(companyId, {
    name: `${envKey} · agent setup`,
    key: `${envKey}.setup.${randomUuid()}`,
    value: value.trim(),
    description: "Adapter credential supplied during agent setup.",
  });
  return {
    binding: {
      type: "secret_ref" as const,
      secretId: secret.id,
      version: "latest" as const,
    },
    remove: () => secretsApi.remove(secret.id),
  };
}

/** Store a validated key during agent creation without rotating other agents’
 * credentials. The caller removes this definition if creation fails. */
export async function storeProviderApiKey(
  companyId: string,
  envKey: string,
  value: string,
) {
  const key = `${envKey}.setup.${randomUuid()}`;
  const definition = await secretsApi.createUserSecretDefinition(companyId, {
    key,
    name: `${envKey} · agent setup`,
    description: "Model provider credential for a new agent setup.",
  });
  const remove = () =>
    secretsApi.removeUserSecretDefinition(companyId, definition.id);
  try {
    await secretsApi.createMyUserSecret(companyId, {
      definitionId: definition.id,
      definitionKey: key,
      value: value.trim(),
    });
  } catch (error) {
    await remove();
    throw error;
  }
  return {
    binding: {
      type: "user_secret_ref" as const,
      key,
      version: "latest" as const,
    },
    remove,
  };
}

export type SetupCredentialBinding =
  | { type: "secret_ref"; secretId: string; version: "latest" | number }
  | { type: "user_secret_ref"; key: string; version: "latest" | number };

/**
 * Resolve which saved secret binding (if any) applies during agent setup.
 * An explicit raw API key entered by the user always overrides any auto-selected
 * organization or personal secret so testing/saving never fails on an unused
 * or inaccessible secret ref.
 */
export function resolveSetupCredentialBinding(input: {
  adapterType: string;
  nativeCursorCloud: boolean;
  apiKey: string;
  providerBinding: SetupCredentialBinding | null;
  savedOrganizationSecretId?: string | null;
  hasSavedUserKey?: boolean;
  envKey: string;
}): SetupCredentialBinding | null {
  if (input.apiKey.trim().length > 0) return null;
  if (input.adapterType === "cursor_cloud") {
    return input.nativeCursorCloud ? input.providerBinding : null;
  }
  if (input.providerBinding) return input.providerBinding;
  if (input.savedOrganizationSecretId) {
    return {
      type: "secret_ref",
      secretId: input.savedOrganizationSecretId,
      version: "latest",
    };
  }
  if (input.hasSavedUserKey) {
    return {
      type: "user_secret_ref",
      key: input.envKey,
      version: "latest",
    };
  }
  return null;
}

/**
 * Apply or clear setup credential bindings on an adapterConfig draft.
 * When a raw API key is being tested or saved, remove any stale saved binding
 * for `envKey` (and stale other-provider bindings on multi-provider setup drafts)
 * so probe requests do not validate dead secret references.
 */
export function applySetupCredentialConfig(
  config: Record<string, unknown>,
  input: {
    adapterType: string;
    envKey: string;
    apiKey: string;
    binding: SetupCredentialBinding | null;
    multiProvider: boolean;
    isSetupDraft: boolean;
    providerEnvKeys?: Record<string, string>;
  },
): void {
  const hasRawApiKey = input.apiKey.trim().length > 0;
  const currentEnv: Record<string, unknown> =
    config.env && typeof config.env === "object" && !Array.isArray(config.env)
      ? { ...(config.env as Record<string, unknown>) }
      : {};
  let envTouched = false;

  if (input.multiProvider && input.isSetupDraft && (hasRawApiKey || input.binding)) {
    const providerKeySet = new Set(Object.values(input.providerEnvKeys ?? PROVIDER_ENV_KEYS));
    for (const key of [...providerKeySet]) {
      for (const alias of PROVIDER_ENV_KEY_ALIASES[key] ?? []) {
        providerKeySet.add(alias);
      }
    }
    for (const key of providerKeySet) {
      if (key === input.envKey) continue;
      if (key in currentEnv) {
        delete currentEnv[key];
        envTouched = true;
      }
    }
  }

  if (hasRawApiKey) {
    if (input.adapterType === "hermes_gateway") {
      delete config.apiKey;
    } else {
      for (const key of [input.envKey, ...(PROVIDER_ENV_KEY_ALIASES[input.envKey] ?? [])]) {
        if (key in currentEnv) {
          delete currentEnv[key];
          envTouched = true;
        }
      }
    }
  } else if (input.binding) {
    if (input.adapterType === "hermes_gateway") {
      config.apiKey = input.binding;
    } else {
      currentEnv[input.envKey] = input.binding;
      envTouched = true;
    }
  }

  if (envTouched) {
    if (Object.keys(currentEnv).length > 0) config.env = currentEnv;
    else delete config.env;
  }
}
