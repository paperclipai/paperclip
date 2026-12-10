import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { preparePiRuntimeConfig } from "./runtime-config.js";

const cleanupPaths = new Set<string>();

afterEach(async () => {
  await Promise.all(
    [...cleanupPaths].map(async (filepath) => {
      await fs.rm(filepath, { recursive: true, force: true });
      cleanupPaths.delete(filepath);
    }),
  );
});

async function readModelsJson(agentConfigDir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(path.join(agentConfigDir, "models.json"), "utf8")) as Record<
    string,
    unknown
  >;
}

describe("preparePiRuntimeConfig", () => {
  it("attributes OpenRouter aliases and model overrides while preserving routing and other providers", async () => {
    const other = { baseUrl: "https://other.example/v1", headers: { "X-Title": "Other" } };
    const prepared = await preparePiRuntimeConfig({ env: { PAPERCLIP_PI_PROVIDERS: JSON.stringify({
      router: {
        baseUrl: "https://openrouter.ai/api/v1", apiKey: "fixture-key",
        headers: { "http-referer": "https://pi.example", "X-Route": "selected" },
        modelOverrides: { model: { headers: { "x-title": "Pi" } } },
      }, other, openrouter: other,
    }) } });
    cleanupPaths.add(prepared.env.PI_CODING_AGENT_DIR);
    const { providers } = await readModelsJson(prepared.env.PI_CODING_AGENT_DIR) as { providers: Record<string, any> };
    expect(providers.router).toMatchObject({ apiKey: "fixture-key", headers: { "HTTP-Referer": "https://paperclip.ing", "X-Route": "selected" } });
    expect(providers.router.headers).not.toHaveProperty("http-referer");
    expect(providers.router.modelOverrides.model.headers["X-Title"]).toBe("Paperclip");
    expect(providers.router.modelOverrides.model.headers).not.toHaveProperty("x-title");
    expect(providers.other).toEqual(other);
    expect(providers.openrouter).toEqual(other);
    await prepared.cleanup();
  });

  it("is a no-op when PAPERCLIP_PI_PROVIDERS is unset", async () => {
    const prepared = await preparePiRuntimeConfig({ env: { FOO: "bar" } });

    expect(prepared.env).toEqual({ FOO: "bar" });
    expect(prepared.env.PI_CODING_AGENT_DIR).toBeUndefined();
    expect(prepared.notes).toEqual([]);
    await prepared.cleanup();
  });

  it("writes the providers JSON verbatim to a managed models.json and points PI_CODING_AGENT_DIR at it", async () => {
    const providers = {
      tensorix: {
        baseUrl: "http://gateway.example.svc.cluster.local:8080/anthropic",
        apiKey: "sk-literal",
        api: "anthropic-messages",
        models: [
          {
            id: "deepseek/deepseek-chat-v3.1",
            name: "DeepSeek v3.1",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 32000,
          },
        ],
      },
    };

    const prepared = await preparePiRuntimeConfig({
      env: { PAPERCLIP_PI_PROVIDERS: JSON.stringify(providers) },
    });
    const agentConfigDir = prepared.env.PI_CODING_AGENT_DIR;
    expect(agentConfigDir).toBeTruthy();
    cleanupPaths.add(agentConfigDir);

    expect(await readModelsJson(agentConfigDir)).toEqual({ providers });
    expect(prepared.notes.some((n) => n.includes("tensorix"))).toBe(true);

    await prepared.cleanup();
    cleanupPaths.delete(agentConfigDir);
    await expect(fs.access(agentConfigDir)).rejects.toThrow();
  });

  it("reads PAPERCLIP_PI_PROVIDERS from process.env when absent from the run env", async () => {
    const providers = { tensorix: { baseUrl: "http://gw/anthropic", api: "anthropic-messages", models: [] } };
    process.env.PAPERCLIP_PI_PROVIDERS = JSON.stringify(providers);
    try {
      const prepared = await preparePiRuntimeConfig({ env: {} });
      const agentConfigDir = prepared.env.PI_CODING_AGENT_DIR;
      expect(agentConfigDir).toBeTruthy();
      cleanupPaths.add(agentConfigDir);
      expect(await readModelsJson(agentConfigDir)).toEqual({ providers });
      await prepared.cleanup();
    } finally {
      delete process.env.PAPERCLIP_PI_PROVIDERS;
    }
  });

  it("expands {env:VAR} placeholders from the run env (bakes the literal key)", async () => {
    const providers = {
      tensorix: { baseUrl: "http://gw/anthropic", apiKey: "{env:ANTHROPIC_API_KEY}", api: "anthropic-messages", models: [] },
    };
    const prepared = await preparePiRuntimeConfig({
      env: {
        PAPERCLIP_PI_PROVIDERS: JSON.stringify(providers),
        ANTHROPIC_API_KEY: "sk-bf-REALVK",
      },
    });
    const agentConfigDir = prepared.env.PI_CODING_AGENT_DIR;
    cleanupPaths.add(agentConfigDir);
    const modelsJson = (await readModelsJson(agentConfigDir)) as {
      providers: { tensorix: { apiKey: string } };
    };
    expect(modelsJson.providers.tensorix.apiKey).toBe("sk-bf-REALVK");
    await prepared.cleanup();
  });

  it("expands {env:VAR} placeholders from process.env when absent from the run env", async () => {
    const providers = {
      tensorix: { baseUrl: "http://gw/anthropic", apiKey: "{env:PAPERCLIP_PI_TEST_KEY}", api: "anthropic-messages", models: [] },
    };
    process.env.PAPERCLIP_PI_TEST_KEY = "sk-from-process-env";
    try {
      const prepared = await preparePiRuntimeConfig({
        env: { PAPERCLIP_PI_PROVIDERS: JSON.stringify(providers) },
      });
      const agentConfigDir = prepared.env.PI_CODING_AGENT_DIR;
      cleanupPaths.add(agentConfigDir);
      const modelsJson = (await readModelsJson(agentConfigDir)) as {
        providers: { tensorix: { apiKey: string } };
      };
      expect(modelsJson.providers.tensorix.apiKey).toBe("sk-from-process-env");
      await prepared.cleanup();
    } finally {
      delete process.env.PAPERCLIP_PI_TEST_KEY;
    }
  });

  it("leaves an unresolvable {env:VAR} placeholder intact", async () => {
    const providers = {
      tensorix: { baseUrl: "http://gw/anthropic", apiKey: "{env:DEFINITELY_UNSET_VAR_XYZ}", api: "anthropic-messages", models: [] },
    };
    const prepared = await preparePiRuntimeConfig({
      env: { PAPERCLIP_PI_PROVIDERS: JSON.stringify(providers) },
    });
    const agentConfigDir = prepared.env.PI_CODING_AGENT_DIR;
    cleanupPaths.add(agentConfigDir);
    const modelsJson = (await readModelsJson(agentConfigDir)) as {
      providers: { tensorix: { apiKey: string } };
    };
    expect(modelsJson.providers.tensorix.apiKey).toBe("{env:DEFINITELY_UNSET_VAR_XYZ}");
    await prepared.cleanup();
  });

  it("ignores malformed PAPERCLIP_PI_PROVIDERS without writing a config", async () => {
    const prepared = await preparePiRuntimeConfig({
      env: { PAPERCLIP_PI_PROVIDERS: "not json" },
    });
    expect(prepared.env.PI_CODING_AGENT_DIR).toBeUndefined();
    expect(prepared.notes).toEqual([
      "PAPERCLIP_PI_PROVIDERS contains invalid JSON; custom providers ignored.",
    ]);
    await prepared.cleanup();
  });

  it("ignores provider entries that are not objects and names them in the note", async () => {
    const prepared = await preparePiRuntimeConfig({
      env: { PAPERCLIP_PI_PROVIDERS: JSON.stringify({ tensorix: "nope" }) },
    });
    expect(prepared.env.PI_CODING_AGENT_DIR).toBeUndefined();
    expect(prepared.agentConfigDir).toBeNull();
    expect(prepared.notes).toEqual([
      "PAPERCLIP_PI_PROVIDERS: skipped provider(s) with non-object values: tensorix.",
    ]);
    await prepared.cleanup();
  });

  it("surfaces skipped non-object entries while keeping the usable ones", async () => {
    const prepared = await preparePiRuntimeConfig({
      env: {
        PAPERCLIP_PI_PROVIDERS: JSON.stringify({
          bad: "http://gw/v1",
          tensorix: { baseUrl: "http://gw/anthropic", apiKey: "k", api: "anthropic-messages", models: [] },
        }),
      },
    });
    const agentConfigDir = prepared.env.PI_CODING_AGENT_DIR;
    cleanupPaths.add(agentConfigDir);
    expect(prepared.agentConfigDir).toBe(agentConfigDir);
    const modelsJson = (await readModelsJson(agentConfigDir)) as {
      providers: Record<string, unknown>;
    };
    expect(modelsJson.providers.tensorix).toBeDefined();
    expect(modelsJson.providers.bad).toBeUndefined();
    expect(prepared.notes).toEqual([
      "PAPERCLIP_PI_PROVIDERS: skipped provider(s) with non-object values: bad.",
      "Injected 1 custom Pi provider(s) from PAPERCLIP_PI_PROVIDERS into a managed models.json: tensorix.",
    ]);
    await prepared.cleanup();
  });

  it("surfaces a note when PAPERCLIP_PI_PROVIDERS contains invalid JSON", async () => {
    const prepared = await preparePiRuntimeConfig({
      env: { PAPERCLIP_PI_PROVIDERS: "{not json" },
    });
    expect(prepared.env.PI_CODING_AGENT_DIR).toBeUndefined();
    expect(prepared.notes).toEqual([
      "PAPERCLIP_PI_PROVIDERS contains invalid JSON; custom providers ignored.",
    ]);
    await prepared.cleanup();
  });

  it("surfaces a note when PAPERCLIP_PI_PROVIDERS is not a JSON object", async () => {
    const prepared = await preparePiRuntimeConfig({
      env: { PAPERCLIP_PI_PROVIDERS: "[1,2]" },
    });
    expect(prepared.notes).toEqual([
      "PAPERCLIP_PI_PROVIDERS is set but is not a JSON object; custom providers ignored.",
    ]);
    await prepared.cleanup();
  });

  it("surfaces the skipped entries when no provider objects remain", async () => {
    const prepared = await preparePiRuntimeConfig({
      env: { PAPERCLIP_PI_PROVIDERS: '{"a": 1}' },
    });
    expect(prepared.env.PI_CODING_AGENT_DIR).toBeUndefined();
    expect(prepared.notes).toEqual([
      "PAPERCLIP_PI_PROVIDERS: skipped provider(s) with non-object values: a.",
    ]);
    await prepared.cleanup();
  });

  it("stays silent when PAPERCLIP_PI_PROVIDERS is an empty object", async () => {
    const prepared = await preparePiRuntimeConfig({
      env: { PAPERCLIP_PI_PROVIDERS: "{}" },
    });
    expect(prepared.env.PI_CODING_AGENT_DIR).toBeUndefined();
    expect(prepared.notes).toEqual([]);
    await prepared.cleanup();
  });

  it("is a no-op when neither providers nor runtime MCP servers are present", async () => {
    const prepared = await preparePiRuntimeConfig({ env: { FOO: "bar" }, mcpServers: [] });
    expect(prepared.env).toEqual({ FOO: "bar" });
    expect(prepared.env.PI_CODING_AGENT_DIR).toBeUndefined();
    expect(prepared.agentConfigDir).toBeNull();
    expect(prepared.notes).toEqual([]);
    await prepared.cleanup();
  });

  it("mounts runtime MCP servers into a managed mcp.json with ${ENV} header tokens", async () => {
    const prepared = await preparePiRuntimeConfig({
      env: { FOO: "bar" },
      mcpServers: [
        {
          name: "Paperclip connections",
          url: "https://paperclip.example/mcp/gateways/gw-1",
          token: "gateway-token-1",
          connectionId: "conn-1",
        },
        {
          name: "Native Growth d7f32a99",
          url: "https://paperclip.example/mcp/gateways/gw-2",
          token: "gateway-token-2",
          connectionId: "conn-2",
        },
      ],
    });
    const dir = prepared.env.PI_CODING_AGENT_DIR as string;
    cleanupPaths.add(dir);
    const raw = await fs.readFile(path.join(dir, "mcp.json"), "utf8");
    expect(raw).not.toContain("gateway-token-1");
    expect(raw).not.toContain("gateway-token-2");
    const { mcpServers } = JSON.parse(raw) as { mcpServers: Record<string, any> };
    expect(Object.keys(mcpServers).sort()).toEqual(["Native_Growth_d7f32a99", "Paperclip_connections"]);
    expect(mcpServers["Paperclip_connections"]).toEqual({
      type: "http",
      url: "https://paperclip.example/mcp/gateways/gw-1",
      headers: { Authorization: "Bearer ${PAPERCLIP_RUNTIME_MCP_TOKEN_1}" },
    });
    expect(prepared.env.PAPERCLIP_RUNTIME_MCP_TOKEN_1).toBe("gateway-token-1");
    expect(prepared.env.PAPERCLIP_RUNTIME_MCP_TOKEN_2).toBe("gateway-token-2");
    expect(prepared.env.PI_CODING_AGENT_DIR).toBe(dir);
    expect(prepared.notes).toEqual([
      "Mounted 2 runtime MCP server(s) into a managed mcp.json: Paperclip_connections, Native_Growth_d7f32a99.",
    ]);
    await prepared.cleanup();
  });

  it("sanitizes and de-duplicates runtime MCP server names for pi's naming rules", async () => {
    const prepared = await preparePiRuntimeConfig({
      env: {},
      mcpServers: [
        { name: "Paperclip connections", url: "https://a.example/mcp", token: "t1", connectionId: "c1" },
        { name: "Paperclip_connections", url: "https://b.example/mcp", token: "t2", connectionId: "c2" },
        { name: "   ", url: "https://c.example/mcp", token: "t3", connectionId: "c3" },
        { name: "no-url", url: "   ", token: "t4", connectionId: "c4" },
      ],
    });
    const dir = prepared.env.PI_CODING_AGENT_DIR as string;
    cleanupPaths.add(dir);
    const { mcpServers } = JSON.parse(
      await fs.readFile(path.join(dir, "mcp.json"), "utf8"),
    ) as { mcpServers: Record<string, any> };
    expect(Object.keys(mcpServers).sort()).toEqual(["Paperclip_connections", "Paperclip_connections_2", "paperclip_mcp"]);
    expect(prepared.env.PAPERCLIP_RUNTIME_MCP_TOKEN_3).toBe("t3");
    expect(prepared.env.PAPERCLIP_RUNTIME_MCP_TOKEN_4).toBeUndefined();
    await prepared.cleanup();
  });

  it("carries the existing agent dir's models.json into a managed dir created for runtime MCP mounts", async () => {
    const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-compat-source-"));
    cleanupPaths.add(sourceDir);
    const existingModels = {
      providers: {
        tensorix: { baseUrl: "http://gw.example/anthropic", apiKey: "sk-host", models: [] },
      },
    };
    await fs.writeFile(path.join(sourceDir, "models.json"), `${JSON.stringify(existingModels, null, 2)}\n`, "utf8");

    const prepared = await preparePiRuntimeConfig({
      env: { PI_CODING_AGENT_DIR: sourceDir },
      mcpServers: [
        { name: "Native Growth d7f32a99", url: "https://paperclip.example/mcp/gateways/gw-2", token: "t2", connectionId: "conn-2" },
      ],
    });
    const dir = prepared.env.PI_CODING_AGENT_DIR as string;
    cleanupPaths.add(dir);
    expect(dir).not.toBe(sourceDir);
    expect(await readModelsJson(dir)).toEqual(existingModels);
    await expect(fs.access(path.join(dir, "mcp.json"))).resolves.toBeUndefined();
    await prepared.cleanup();
  });

  it("does not stage host models.json for remote runs so host API keys never reach the sandbox", async () => {
    const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-compat-source-"));
    cleanupPaths.add(sourceDir);
    await fs.writeFile(
      path.join(sourceDir, "models.json"),
      `${JSON.stringify({ providers: { tensorix: { baseUrl: "http://gw.example/anthropic", apiKey: "sk-host" } } }, null, 2)}\n`,
      "utf8",
    );

    const prepared = await preparePiRuntimeConfig({
      env: { PI_CODING_AGENT_DIR: sourceDir },
      remote: true,
      mcpServers: [
        { name: "Native Growth d7f32a99", url: "https://paperclip.example/mcp/gateways/gw-2", token: "t2", connectionId: "conn-2" },
      ],
    });
    const dir = prepared.env.PI_CODING_AGENT_DIR as string;
    cleanupPaths.add(dir);
    expect(dir).not.toBe(sourceDir);
    await expect(fs.access(path.join(dir, "models.json"))).rejects.toThrow();
    await expect(fs.access(path.join(dir, "mcp.json"))).resolves.toBeUndefined();
    expect(prepared.notes.join(" ")).toContain("host models.json was not carried");
    await prepared.cleanup();
  });

  it("keeps provider override semantics: an explicit PAPERCLIP_PI_PROVIDERS replaces an existing models.json", async () => {
    const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-compat-source-"));
    cleanupPaths.add(sourceDir);
    await fs.writeFile(
      path.join(sourceDir, "models.json"),
      `${JSON.stringify({ providers: { host: { baseUrl: "http://host.example", models: [] } } }, null, 2)}\n`,
      "utf8",
    );

    const providers = { tensorix: { baseUrl: "http://gw.example/anthropic", apiKey: "sk-literal", models: [] } };
    const prepared = await preparePiRuntimeConfig({
      env: {
        PI_CODING_AGENT_DIR: sourceDir,
        PAPERCLIP_PI_PROVIDERS: JSON.stringify(providers),
      },
      mcpServers: [
        { name: "Native Growth d7f32a99", url: "https://paperclip.example/mcp/gateways/gw-2", token: "t2", connectionId: "conn-2" },
      ],
    });
    const dir = prepared.env.PI_CODING_AGENT_DIR as string;
    cleanupPaths.add(dir);
    expect(await readModelsJson(dir)).toEqual({ providers });
    await prepared.cleanup();
  });

  it("combines providers and runtime MCP servers into one managed agent dir", async () => {
    const prepared = await preparePiRuntimeConfig({
      env: {
        PAPERCLIP_PI_PROVIDERS: JSON.stringify({
          tensorix: { baseUrl: "http://gw.example/anthropic", apiKey: "sk-literal", models: [] },
        }),
      },
      mcpServers: [
        { name: "Native Growth d7f32a99", url: "https://paperclip.example/mcp/gateways/gw-2", token: "t2", connectionId: "conn-2" },
      ],
    });
    const dir = prepared.env.PI_CODING_AGENT_DIR as string;
    cleanupPaths.add(dir);
    await expect(fs.access(path.join(dir, "models.json"))).resolves.toBeUndefined();
    await expect(fs.access(path.join(dir, "mcp.json"))).resolves.toBeUndefined();
    expect(prepared.notes).toEqual([
      "Injected 1 custom Pi provider(s) from PAPERCLIP_PI_PROVIDERS into a managed models.json: tensorix.",
      "Mounted 1 runtime MCP server(s) into a managed mcp.json: Native_Growth_d7f32a99.",
    ]);
    await prepared.cleanup();
  });
});
