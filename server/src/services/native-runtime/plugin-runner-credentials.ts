import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { copyBackCodexAuth } from "@paperclipai/adapter-codex-local/server";
import { hasUsableGrokAuthValue, parseGrokAuthPayload } from "@paperclipai/adapter-grok-local/server";
import {
  ENVIRONMENT_TASK_PROVIDER_CREDENTIAL_KEY_SETS, environmentTaskCredentialSchema,
  type PluginEnvironmentTaskCredential, type PluginEnvironmentTaskCredentialProvider,
} from "@paperclipai/plugin-sdk";
import { unprocessable } from "../../errors.js";
import { readLocalAiCredentialFile } from "../local-ai-credential-file.js";
import {
  GENERATED_ANTIGRAVITY_SWARM_CREDENTIAL_FACTS_FIELD,
  readGeneratedAntigravitySwarmCredentialFacts,
  sanitizeAntigravityCredential,
} from "../../vendor/paperclip-runner/index.js";
import { readAntigravityUsePaidCredits } from "./antigravity-runner-credentials.js";

const ANTIGRAVITY_SIGN_IN_ENV = "PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET";

interface PreparedPluginRunnerCredentials {
  githubBroker?: { url: string; token: string };
  accountIdentity?: string;
  credential?: PluginEnvironmentTaskCredential;
  writeback?: { mode: "live" | "on_stop"; requiresGoogleGeneration?: true };
  onCredentials?: (snapshot: PluginEnvironmentTaskCredential) => Promise<void>;
}

export async function readPluginRunnerCodexAuthFile(home: string | undefined): Promise<{ hostAuthPath: string; authJson: string }> {
  if (!home) throw new Error("Plugin Runner selected credential home unavailable");
  try {
    const hostAuthPath = join(await realpath(home), "auth.json");
    const authJson = await readLocalAiCredentialFile(hostAuthPath);
    return { hostAuthPath, authJson };
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      throw unprocessable(
        "The selected AI connection does not provide Codex credentials (auth.json is missing). Connect an OpenAI or Codex account, then retry.",
        { code: "codex_auth_required" },
      );
    }
    throw error;
  }
}

/** Transfer only the selected account. Provider configuration stays at the dedicated provider boundary. */
export async function preparePluginRunnerCredentials(input: {
  provider: string;
  identity?: string;
  accountIdentity?: string;
  home?: string;
  environment: NodeJS.ProcessEnv;
}): Promise<PreparedPluginRunnerCredentials> {
  const github = input.environment.PAPERCLIP_GITHUB_BROKER_TOKEN ? { githubBroker: {
    url: input.environment.PAPERCLIP_GITHUB_BROKER_URL ?? "",
    token: input.environment.PAPERCLIP_GITHUB_BROKER_TOKEN,
  } } : {};
  const genericAiProxyUrl = input.environment.PAPERCLIP_AI_PROXY_BASE_URL?.trim() || "";
  const genericAiProxyToken = input.environment.PAPERCLIP_AI_PROXY_TOKEN?.trim() || "";
  const legacyOpenRouterProxyUrl = input.environment.PAPERCLIP_OPENROUTER_PROXY_URL?.trim() || "";
  const legacyOpenRouterProxyToken = input.environment.PAPERCLIP_OPENROUTER_PROXY_TOKEN?.trim() || "";
  const hasGenericAiProxy = Boolean(genericAiProxyUrl) && Boolean(genericAiProxyToken);
  const hasLegacyOpenRouterProxy = Boolean(legacyOpenRouterProxyUrl) && Boolean(legacyOpenRouterProxyToken);
  const hasCloudTrialOpenRouterProxy =
    (input.provider === "opencode" || input.provider === "pi") && (hasGenericAiProxy || hasLegacyOpenRouterProxy);
  const envBoundKeys: string[] =
    input.provider === "cursor" || input.provider === "kimi" || input.provider === "pi"
      ? [...new Set<string>(ENVIRONMENT_TASK_PROVIDER_CREDENTIAL_KEY_SETS[input.provider].flat())].filter(
          (key) => Boolean(input.environment[key]),
        )
      : [];
  const hasEnvBoundCredential = !input.identity && !hasCloudTrialOpenRouterProxy && envBoundKeys.length > 0;
  if (!input.identity && !hasCloudTrialOpenRouterProxy && !hasEnvBoundCredential) return github;
  const accountIdentity =
    input.accountIdentity ??
    input.identity ??
    (hasCloudTrialOpenRouterProxy
      ? "cloud-trial"
      : `env:${input.provider}:${createHash("sha256")
          .update(
            `${input.provider}\0${envBoundKeys
              .sort()
              .map((key) => `${key}=${input.environment[key]}`)
              .join("\n")}`,
          )
          .digest("hex")
          .slice(0, 16)}`);
  if (input.provider === "codex") {
    const { hostAuthPath, authJson } = await readPluginRunnerCodexAuthFile(input.home);
    const parsed = JSON.parse(authJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Plugin Runner selected credential invalid");
    const credential = environmentTaskCredentialSchema.parse({ type: "auth-file", provider: "codex", content: authJson });
    return { ...github, accountIdentity, credential, writeback: parsed.tokens ? { mode: "live" } : undefined,
      onCredentials: async (snapshot: PluginEnvironmentTaskCredential) => {
        if (snapshot.type !== "auth-file" || snapshot.provider !== "codex") throw new Error("Plugin Runner credential provider mismatch");
        await copyBackCodexAuth({ hostAuthPath, readSandboxAuth: async () => Buffer.from(snapshot.content), log: () => {} });
      },
    };
  }
  if (input.provider === "grok" && !input.environment.XAI_API_KEY) {
    if (input.environment.XAI_BASE_URL) throw new Error("Plugin Runner does not support the selected provider routing");
    if (!input.home) throw new Error("Plugin Runner selected credential home unavailable");
    const content = await readLocalAiCredentialFile(join(await realpath(input.home), "auth.json"));
    let usable = false;
    try {
      const parsed = parseGrokAuthPayload(JSON.parse(content));
      usable = parsed !== null && hasUsableGrokAuthValue(parsed.value);
    } catch { /* Do not expose credential bytes through JSON parser errors. */ }
    if (!usable) throw new Error("Plugin Runner selected credential invalid");
    return { ...github, accountIdentity, writeback: { mode: "live" },
      credential: environmentTaskCredentialSchema.parse({ type: "auth-file", provider: "grok", content }) };
  }
  if (input.provider === "claude") {
    if (input.environment.ANTHROPIC_BASE_URL || input.environment.ANTHROPIC_AUTH_TOKEN) {
      throw new Error("Plugin Runner does not support the selected provider routing");
    }
    const environment = Object.fromEntries(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]
      .flatMap(key => input.environment[key] ? [[key, input.environment[key]]] : []));
    return { ...github, accountIdentity, credential: environmentTaskCredentialSchema.parse({ type: "claude-env", environment }) };
  }
  if (
    input.provider === "grok" ||
    input.provider === "copilot" ||
    input.provider === "opencode" ||
    input.provider === "antigravity" ||
    input.provider === "pi" ||
    input.provider === "cursor" ||
    input.provider === "kimi"
  ) {
    const provider: PluginEnvironmentTaskCredentialProvider = input.provider;
    if (provider === "grok") {
      if (input.environment.XAI_BASE_URL) throw new Error("Plugin Runner does not support the selected provider routing");
    }
    if (provider === "antigravity") {
      if (input.environment[ANTIGRAVITY_SIGN_IN_ENV]?.trim()) throw new Error("Plugin Runner selected credential unavailable");
      if (!input.environment.GEMINI_API_KEY?.trim()) {
        if (!input.home) throw new Error("Google Antigravity needs a Gemini API key or a saved Google sign-in.");
        const realHome = await realpath(input.home);
        let authJson: string;
        try {
          authJson = sanitizeAntigravityCredential(await readLocalAiCredentialFile(join(realHome, "antigravity-acp", "acp_token.json")));
        } catch {
          throw new Error("The selected Google Antigravity account is unavailable. Reconnect the Google account, then retry.");
        }
        const usePaidCredits = await readAntigravityUsePaidCredits(realHome);
        let content = authJson;
        if (usePaidCredits === false) {
          const facts = readGeneratedAntigravitySwarmCredentialFacts({ usePaidCredits: false });
          if (!facts) throw new Error("Antigravity credential facts do not match the sidecar contract");
          content = JSON.stringify({ ...JSON.parse(authJson) as Record<string, unknown>, [GENERATED_ANTIGRAVITY_SWARM_CREDENTIAL_FACTS_FIELD]: facts });
        }
        const credential = environmentTaskCredentialSchema.parse({ type: "auth-file", provider, content });
        return { ...github, accountIdentity, credential, writeback: { mode: "live", requiresGoogleGeneration: true } };
      }
    }
    const names = new Set(provider === "antigravity" ? ["GEMINI_API_KEY"] : ENVIRONMENT_TASK_PROVIDER_CREDENTIAL_KEY_SETS[provider].flat());
    const environment = Object.fromEntries([...names]
      .flatMap(key => input.environment[key] ? [[key, input.environment[key]]] : []));
    if (
      (provider === "opencode" || provider === "pi") &&
      hasGenericAiProxy &&
      hasLegacyOpenRouterProxy &&
      environment.PAPERCLIP_AI_PROXY_BASE_URL === environment.PAPERCLIP_OPENROUTER_PROXY_URL &&
      environment.PAPERCLIP_AI_PROXY_TOKEN === environment.PAPERCLIP_OPENROUTER_PROXY_TOKEN
    ) {
      delete environment.PAPERCLIP_AI_PROXY_BASE_URL;
      delete environment.PAPERCLIP_AI_PROXY_TOKEN;
    }
    const credential = environmentTaskCredentialSchema.safeParse({ type: "provider-env", provider, environment });
    if (!credential.success) throw new Error("Plugin Runner selected credential unavailable");
    return { ...github, accountIdentity, credential: credential.data };
  }
  throw new Error("Plugin Runner does not support the selected credential provider");
}
