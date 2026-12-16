import type { AdapterRuntimeMcpServer } from "@paperclipai/adapter-utils";
import { readProviderSetting } from "@paperclipai/adapter-utils/provider-setting";
import { isOpenRouterUrl, openRouterAttributionHeaders } from "@paperclipai/adapter-utils/openrouter-attribution";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

type PreparedPiRuntimeConfig = {
  env: Record<string, string>;
  notes: string[];
  /** The managed agent-config dir, or null when no provider config was written. */
  agentConfigDir: string | null;
  cleanup: () => Promise<void>;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Recursively replace {env:VAR} placeholders with the resolved value. Used to bake
// gateway provider secrets (e.g. an LLM-gateway virtual key) into models.json
// SERVER-SIDE, where the value is reliably present. Pi resolves a provider apiKey
// by trying it as an env var name first, then as a literal -- but the (possibly
// sandboxed) run process env plumbing is not guaranteed to carry the key, so we
// resolve it here. Unresolvable placeholders are left intact; an env var set to
// an empty string counts as unresolvable (the placeholder stays for Pi to try).
function expandEnvPlaceholders<T>(value: T, resolve: (name: string) => string | undefined): T {
  if (typeof value === "string") {
    return value.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name: string) => {
      const resolved = resolve(name);
      return resolved !== undefined && resolved.length > 0 ? resolved : match;
    }) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => expandEnvPlaceholders(entry, resolve)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = expandEnvPlaceholders(entry, resolve);
    }
    return out as unknown as T;
  }
  return value;
}

function sanitizePiMcpServerName(raw: string, taken: Set<string>): string {
  let base = raw.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^_+|_+$/g, "").slice(0, 64);
  if (base.length === 0) base = "paperclip_mcp";
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  let index = 2;
  while (taken.has(`${base}_${index}`)) index += 1;
  const name = `${base}_${index}`;
  taken.add(name);
  return name;
}

function buildRuntimeMcpSection(servers: readonly AdapterRuntimeMcpServer[]): {
  mcpServers: Record<string, unknown>;
  env: Record<string, string>;
  names: string[];
} {
  const taken = new Set<string>();
  const mcpServers: Record<string, unknown> = {};
  const env: Record<string, string> = {};
  const names: string[] = [];
  servers.forEach((server, index) => {
    if (typeof server?.url !== "string" || server.url.trim().length === 0) return;
    const name = sanitizePiMcpServerName(String(server.name ?? ""), taken);
    const tokenEnvName = `PAPERCLIP_RUNTIME_MCP_TOKEN_${index + 1}`;
    mcpServers[name] = {
      type: "http",
      url: server.url,
      headers: { Authorization: `Bearer \${${tokenEnvName}}` },
    };
    env[tokenEnvName] = String(server.token ?? "");
    names.push(name);
  });
  return { mcpServers, env, names };
}

type ParsedProviderConfig = {
  providers: Record<string, unknown> | null;
  warning: string | null;
};

function parseProviderConfig(
  raw: unknown,
  resolveEnv: (name: string) => string | undefined,
): ParsedProviderConfig {
  // Unset/empty (or an empty JSON object) is the normal "feature off" case: no warning.
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return { providers: null, warning: null };
  }
  // A SET but unusable value is a misconfiguration; surface it so the run does
  // not proceed silently unconfigured and fail later with an opaque
  // model-not-found error pointing nowhere near the env var.
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return {
        providers: null,
        warning: "PAPERCLIP_PI_PROVIDERS is set but is not a JSON object; custom providers ignored.",
      };
    }
    // Only keep provider entries that are themselves objects; surface the ones
    // we drop so a malformed entry is just as diagnosable as malformed JSON.
    const providers: Record<string, unknown> = {};
    const skipped: string[] = [];
    for (const [key, value] of Object.entries(parsed)) {
      if (isPlainObject(value)) providers[key] = expandEnvPlaceholders(value, resolveEnv);
      else skipped.push(key);
    }
    return {
      providers: Object.keys(providers).length > 0 ? providers : null,
      warning: skipped.length > 0
        ? `PAPERCLIP_PI_PROVIDERS: skipped provider(s) with non-object values: ${skipped.join(", ")}.`
        : null,
    };
  } catch {
    return {
      providers: null,
      warning: "PAPERCLIP_PI_PROVIDERS contains invalid JSON; custom providers ignored.",
    };
  }
}

// Materialize custom Pi providers supplied via PAPERCLIP_PI_PROVIDERS (a JSON
// object in Pi's models.json "providers" shape) into a managed agent-config dir.
//
// Pi has no base-url CLI flag or env var: the only mechanism for pointing it at a
// custom/OpenAI- or Anthropic-compatible endpoint is a models.json file in its
// agent config dir, which Pi resolves from $PI_CODING_AGENT_DIR (falling back to
// $HOME/.pi/agent). Pi resolves `--provider P --model M` by an exact (provider,
// model id) match against that registry, so routing a gateway model requires the
// provider entry to enumerate its models explicitly. We accept the providers as
// config (not hard-coded) so the gateway URL, key, and model list stay declarative.
//
// When PAPERCLIP_PI_PROVIDERS is set we write {"providers": ...} to a fresh temp
// dir and point PI_CODING_AGENT_DIR at it; the managed dir intentionally replaces
// the host agent dir (credentials travel inside the providers config itself, via
// a literal apiKey or a server-side-expanded {env:VAR} placeholder). For remote
// execution targets, execute.ts ships the dir to the sandbox as a runtime asset
// and repoints PI_CODING_AGENT_DIR at the in-sandbox copy.
export async function preparePiRuntimeConfig(input: {
  env: Record<string, string>;
  /** Run-scoped runtime MCP servers to mount as pi HTTP MCP entries. */
  mcpServers?: readonly AdapterRuntimeMcpServer[];
  remote?: boolean;
}): Promise<PreparedPiRuntimeConfig> {
  const { text: providerText, resolveEnv } = await readProviderSetting(input.env, "PAPERCLIP_PI_PROVIDERS");
  const { providers, warning } = parseProviderConfig(
    providerText,
    resolveEnv,
  );
  const runtimeMcp = buildRuntimeMcpSection(input.mcpServers ?? []);
  const hasRuntimeMcp = Object.keys(runtimeMcp.mcpServers).length > 0;
  if (!providers && !hasRuntimeMcp) {
    return {
      env: input.env,
      notes: warning ? [warning] : [],
      agentConfigDir: null,
      cleanup: async () => {},
    };
  }

  if (providers) {
    for (const [name, provider] of Object.entries(providers)) {
    if (!isPlainObject(provider)) continue;
    if (isOpenRouterUrl(provider.baseUrl) || (name === "openrouter" && provider.baseUrl === undefined)) {
      provider.headers = openRouterAttributionHeaders(isPlainObject(provider.headers) ? provider.headers as Record<string, string> : {});
      const models = [
        ...(Array.isArray(provider.models) ? provider.models : []),
        ...(isPlainObject(provider.modelOverrides) ? Object.values(provider.modelOverrides) : []),
      ];
      for (const model of models) {
        if (isPlainObject(model)) model.headers = openRouterAttributionHeaders(isPlainObject(model.headers) ? model.headers as Record<string, string> : {});
      }
    }
    }
  }
  const notes: string[] = [];
  const agentConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-agent-config-"));
  try {
    if (!providers && hasRuntimeMcp) {
      if (input.remote) {
        notes.push("Remote execution target: host models.json was not carried into the staged agent config dir; set PAPERCLIP_PI_PROVIDERS to provide models for remote runs.");
      } else {
        const sourceAgentDir = input.env.PI_CODING_AGENT_DIR
          ?? process.env.PI_CODING_AGENT_DIR
          ?? path.join(os.homedir(), ".pi", "agent");
        const sourceModelsJson = path.join(sourceAgentDir, "models.json");
        const sourceIsFile = await fs.stat(sourceModelsJson).then((stats) => stats.isFile()).catch(() => false);
        if (sourceIsFile) {
          await fs.copyFile(sourceModelsJson, path.join(agentConfigDir, "models.json"));
        }
      }
    }
    if (providers) {
      await fs.writeFile(
        path.join(agentConfigDir, "models.json"),
        `${JSON.stringify({ providers }, null, 2)}\n`,
        "utf8",
      );
    }
    if (hasRuntimeMcp) {
      await fs.writeFile(
        path.join(agentConfigDir, "mcp.json"),
        `${JSON.stringify({ mcpServers: runtimeMcp.mcpServers }, null, 2)}\n`,
        "utf8",
      );
    }
  } catch (err) {
    // Never leak the temp dir when the write fails (e.g. disk-full): the
    // caller only receives the cleanup handle on success.
    await fs.rm(agentConfigDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }

  return {
    env: {
      ...input.env,
      ...runtimeMcp.env,
      PI_CODING_AGENT_DIR: agentConfigDir,
    },
    notes: [
      ...notes,
      ...(warning ? [warning] : []),
      ...(providers
        ? [`Injected ${Object.keys(providers).length} custom Pi provider(s) from PAPERCLIP_PI_PROVIDERS into a managed models.json: ${Object.keys(providers).join(", ")}.`]
        : []),
      ...(hasRuntimeMcp
        ? [`Mounted ${runtimeMcp.names.length} runtime MCP server(s) into a managed mcp.json: ${runtimeMcp.names.join(", ")}.`]
        : []),
    ],
    agentConfigDir,
    cleanup: async () => {
      await fs.rm(agentConfigDir, { recursive: true, force: true });
    },
  };
}
