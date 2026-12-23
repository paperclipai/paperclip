import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
} from "@paperclipai/adapter-utils";
import { asString, parseObject } from "@paperclipai/adapter-utils/server-utils";
import { createOpenHandsServerApi, isOpenHandsHttpError, type FetchLike } from "./api.js";
import { LLM_API_KEY_ENV, SESSION_KEY_ENV } from "./constants.js";
import { normalizeServerUrl } from "./execute.js";

export type OpenHandsServerProbe = {
  getHealth(): Promise<unknown>;
  getServerInfo(): Promise<unknown>;
};

export type TestEnvironmentDeps = {
  createServerClient?: (options: { host: string; apiKey?: string }) => OpenHandsServerProbe;
  fetch?: FetchLike;
};

function summarizeStatus(checks: AdapterEnvironmentCheck[]): AdapterEnvironmentTestResult["status"] {
  if (checks.some((check) => check.level === "error")) return "fail";
  if (checks.some((check) => check.level === "warn")) return "warn";
  return "pass";
}

function readEnvValue(env: Record<string, unknown>, key: string): string {
  const entry = env[key];
  if (typeof entry === "string") return entry.trim();
  if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
    const record = entry as Record<string, unknown>;
    if (record.type === "plain" && typeof record.value === "string") return record.value.trim();
    if (record.type === "secret_ref") return "[secret]";
  }
  return "";
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

export async function testEnvironment(
  ctx: AdapterEnvironmentTestContext,
  deps: TestEnvironmentDeps = {},
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const config = parseObject(ctx.config);
  const env = parseObject(config.env);
  const serverUrlValue = asString(config.serverUrl ?? config.url, "").trim();
  const serverUrl = serverUrlValue ? normalizeServerUrl(serverUrlValue) : null;
  const sessionApiKey = readEnvValue(env, SESSION_KEY_ENV);
  const model = asString(config.model, "").trim();
  const agentProfileId = asString(config.agentProfileId, "").trim();

  if (!serverUrlValue) {
    checks.push({
      code: "openhands_server_url_missing",
      level: "error",
      message: "serverUrl is required.",
      hint: "Start an Agent Server, for example `uvx --from openhands-agent-server agent-server --port 8000`, and set serverUrl to http://127.0.0.1:8000.",
    });
  } else if (!serverUrl) {
    checks.push({
      code: "openhands_server_url_invalid",
      level: "error",
      message: "serverUrl must be an http(s) URL without credentials.",
      detail: serverUrlValue,
    });
  } else {
    const url = new URL(serverUrl);
    if (url.protocol === "http:" && !isLoopback(url.hostname)) {
      checks.push({
        code: "openhands_server_plain_http",
        level: "warn",
        message: "serverUrl uses plain HTTP on a non-loopback host.",
        hint: "Use HTTPS or a private network. The Paperclip run token and LLM keys travel with each conversation.",
      });
    }
    if (!sessionApiKey && !isLoopback(url.hostname)) {
      checks.push({
        code: "openhands_session_key_missing",
        level: "warn",
        message: `${SESSION_KEY_ENV} is not set for a non-loopback Agent Server.`,
        hint: "Start the Agent Server with SESSION_API_KEY and bind the same value here.",
      });
    }
  }

  if (!agentProfileId && !model) {
    checks.push({
      code: "openhands_agent_config_missing",
      level: "error",
      message: "Set model or agentProfileId.",
      hint: `Use a LiteLLM model id such as anthropic/claude-sonnet-4-5 with ${LLM_API_KEY_ENV}, or an Agent Server profile id.`,
    });
  } else if (!agentProfileId && !readEnvValue(env, LLM_API_KEY_ENV)) {
    checks.push({
      code: "openhands_llm_key_missing",
      level: "warn",
      message: `${LLM_API_KEY_ENV} is not set.`,
      hint: "Most providers need a key. Local models served without a key can ignore this warning.",
    });
  }

  if (serverUrl) {
    const apiKey = sessionApiKey && sessionApiKey !== "[secret]" ? sessionApiKey : undefined;
    const client = deps.createServerClient?.({ host: serverUrl, ...(apiKey ? { apiKey } : {}) }) ??
      createOpenHandsServerApi({ host: serverUrl, ...(apiKey ? { apiKey } : {}), ...(deps.fetch ? { fetch: deps.fetch } : {}) });
    try {
      await client.getHealth();
      const info = parseObject(await client.getServerInfo());
      const version = asString(info.version, "") || asString(info.sdk_version, "");
      checks.push({
        code: "openhands_server_ok",
        level: "info",
        message: version ? `OpenHands Agent Server ${version} is reachable.` : "OpenHands Agent Server is reachable.",
      });
    } catch (err) {
      const status = isOpenHandsHttpError(err) ? err.status : null;
      const privateRefused = (err as { code?: unknown } | null)?.code === "remote_http_private_endpoint";
      checks.push({
        code: status === 401 || status === 403 ? "openhands_server_auth_failed" : "openhands_server_unreachable",
        level: "error",
        message: status === 401 || status === 403
          ? `The Agent Server rejected the session key (HTTP ${status}).`
          : `Could not reach the Agent Server: ${err instanceof Error ? err.message : String(err)}`,
        hint: status === 401 || status === 403
          ? `Bind the server's SESSION_API_KEY to ${SESSION_KEY_ENV}.`
          : privateRefused
            ? `Paperclip refuses private addresses unless the operator allows them. Add ${new URL(serverUrl).origin} to PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST on the Paperclip server.`
            : "Check that the Agent Server is running and reachable from the Paperclip host.",
      });
    }
  }

  return {
    adapterType: ctx.adapterType,
    status: summarizeStatus(checks),
    checks,
    testedAt: new Date().toISOString(),
  };
}
