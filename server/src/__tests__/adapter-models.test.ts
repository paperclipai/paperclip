import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { models as claudeFallbackModels } from "@paperclipai/adapter-claude-local";
import { resetClaudeModelsCacheForTests } from "@paperclipai/adapter-claude-local/server";
import { models as codexFallbackModels } from "@paperclipai/adapter-codex-local";
import { models as cursorFallbackModels } from "@paperclipai/adapter-cursor-local";
import { models as opencodeFallbackModels } from "@paperclipai/adapter-opencode-local";
import { resetOpenCodeModelsCacheForTests } from "@paperclipai/adapter-opencode-local/server";
import { listAdapterModels, listServerAdapters, refreshAdapterModels, registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { resetCodexModelsCacheForTests } from "../adapters/codex-models.js";
import { resetCursorModelsCacheForTests, setCursorModelsRunnerForTests } from "../adapters/cursor-models.js";

vi.mock("acpx/runtime", () => ({
  createAcpRuntime: vi.fn(),
  createAgentRegistry: vi.fn(),
  createRuntimeStore: vi.fn(),
  isAcpRuntimeError: vi.fn(() => false),
}));

function writeManagedCodexCache(root: string, slugs: string[]): void {
  const dir = path.join(
    root, "paperclip", "instances", "default", "companies", "company-1",
    "codex-home", "skill-runtimes", "agent-1", "digest-1",
  );
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "models_cache.json"),
    JSON.stringify({ models: slugs.map((slug) => ({ slug, display_name: slug, visibility: "list" })) }),
  );
}

describe("adapter model listing", () => {
  let codexEnvRoot: string;
  const originalCodexHome = process.env.CODEX_HOME;
  const originalPaperclipHome = process.env.PAPERCLIP_HOME;
  const originalPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;

  beforeEach(() => {
    codexEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-adapter-models-"));
    process.env.CODEX_HOME = path.join(codexEnvRoot, "codex");
    process.env.PAPERCLIP_HOME = path.join(codexEnvRoot, "paperclip");
    delete process.env.PAPERCLIP_INSTANCE_ID;
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_BEDROCK_BASE_URL;
    delete process.env.CLAUDE_CODE_USE_BEDROCK;
    delete process.env.PAPERCLIP_OPENCODE_COMMAND;
    resetClaudeModelsCacheForTests();
    resetCodexModelsCacheForTests();
    resetCursorModelsCacheForTests();
    setCursorModelsRunnerForTests(null);
    resetOpenCodeModelsCacheForTests();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    fs.rmSync(codexEnvRoot, { recursive: true, force: true });
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    if (originalPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = originalPaperclipHome;
    if (originalPaperclipInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = originalPaperclipInstanceId;
  });

  it("returns an empty list for unknown adapters", async () => {
    const models = await listAdapterModels("unknown_adapter");
    expect(models).toEqual([]);
  });

  it("does not expose models for the retired acpx_local tombstone", () => {
    const adapter = listServerAdapters().find((candidate) => candidate.type === "acpx_local");

    expect(adapter?.models).toEqual([]);
  });

  it("returns codex fallback models when no OpenAI key is available", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const models = await listAdapterModels("codex_local");

    expect(models).toEqual(codexFallbackModels);
    // The bare gpt-5.6 alias is intentionally not advertised (Codex has no metadata for it).
    expect(models.some((model) => model.id === "gpt-5.6")).toBe(false);
    expect(models.some((model) => model.id === "gpt-6.1-sol")).toBe(true);
    expect(models.some((model) => model.id === "gpt-5.6-sol")).toBe(true);
    expect(models.some((model) => model.id === "gpt-5.6-terra")).toBe(true);
    expect(models.some((model) => model.id === "gpt-5.6-luna")).toBe(true);
    expect(models.some((model) => model.id === "gpt-5.3-codex-spark")).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns claude fallback models including the latest Opus alias when no Anthropic key is available", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const models = await listAdapterModels("claude_local");

    expect(models).toEqual(claudeFallbackModels);
    expect(models.some((model) => model.id === "claude-opus-4-8")).toBe(true);
    // Newest release of the most capable family leads the list (#14877).
    expect(models[0]?.id).toBe("claude-fable-5-2");
    expect(models.some((model) => model.id === "claude-sonnet-5")).toBe(true);
    expect(models.some((model) => model.id === "claude-opus-4-5")).toBe(true);
    expect(models.some((model) => model.id === "claude-fable-5-1")).toBe(true);
    expect(models.some((model) => model.id === "claude-fable-5-2")).toBe(true);
    expect(models.some((model) => model.id === "claude-fable-5")).toBe(true);
    expect(models.some((model) => model.id === "claude-mythos-5")).toBe(true);
    // Opus 5 is a current GA flagship and must be offered even when live discovery is unavailable.
    expect(models.some((model) => model.id === "claude-opus-5")).toBe(true);
    expect(models).toContainEqual({ id: "claude-opus-5-5", label: "Claude Opus 5.5" });
    expect(models).toContainEqual({ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" });
    expect(models).toContainEqual({ id: "claude-haiku-5-5", label: "Claude Haiku 5.5" });
    const haikuIndex = models.findIndex((model) => model.id === "claude-haiku-5-5");
    const olderHaikuIndex = models.findIndex((model) => model.id === "claude-haiku-4-5");
    expect(models).toContainEqual({ id: "claude-opus-5-6", label: "Claude Opus 5.6" });
    expect(models).toContainEqual({ id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6" });
    // The newest release of each family comes first, so Haiku 5.5 follows Sonnet 5.6 and precedes the older 5.5 releases.
    expect(haikuIndex).toBeGreaterThan(models.findIndex((model) => model.id === "claude-sonnet-5-6"));
    expect(haikuIndex).toBeLessThan(models.findIndex((model) => model.id === "claude-sonnet-5-5"));
    expect(olderHaikuIndex).toBeGreaterThan(haikuIndex);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("loads claude models dynamically and merges fallback options", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { id: "claude-sonnet-4-20250514", display_name: "Claude Sonnet 4" },
          { id: "claude-opus-4-8-20260529", display_name: "Claude Opus 4.8" },
        ],
      }),
    } as Response);

    const first = await listAdapterModels("claude_local");
    const second = await listAdapterModels("claude_local");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(first).toEqual(second);
    expect(first.some((model) => model.id === "claude-opus-4-8-20260529")).toBe(true);
    expect(first.some((model) => model.id === "claude-opus-4-8")).toBe(true);
    expect(first.some((model) => model.id === "claude-opus-5-5")).toBe(true);
    expect(first.some((model) => model.id === "claude-sonnet-5-5")).toBe(true);
    // Discovered models take the curated order too: the API's order is not shown as-is.
    const firstIds = first.map((model) => model.id);
    expect(firstIds[0]).toBe("claude-fable-5-2");
    expect(firstIds.indexOf("claude-opus-5-5")).toBeLessThan(firstIds.indexOf("claude-opus-4-8"));
    expect(firstIds.indexOf("claude-opus-4-8")).toBeLessThan(firstIds.indexOf("claude-opus-4-8-20260529"));
  });

  it("refreshes cached claude models on demand", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [{ id: "claude-sonnet-4-20250514", display_name: "Claude Sonnet 4" }],
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [{ id: "claude-opus-4-8-20260529", display_name: "Claude Opus 4.8" }],
        }),
      } as Response);

    const initial = await listAdapterModels("claude_local");
    const refreshed = await refreshAdapterModels("claude_local");

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(initial.some((model) => model.id === "claude-sonnet-4-20250514")).toBe(true);
    expect(refreshed.some((model) => model.id === "claude-opus-4-8-20260529")).toBe(true);
  });

  it("falls back to static claude models when Anthropic model discovery fails", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({}),
    } as Response);

    const models = await listAdapterModels("claude_local");
    expect(models).toEqual(claudeFallbackModels);
  });

  it.each([
    ["claude-fable-5-2", "Claude Fable 5.2"],
    ["claude-opus-5-6", "Claude Opus 5.6"],
    ["claude-sonnet-5-6", "Claude Sonnet 5.6"],
    ["claude-fable-5-1", "Claude Fable 5.1"],
    ["claude-opus-5-5", "Claude Opus 5.5"],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
    ["claude-haiku-5-5", "Claude Haiku 5.5"],
  ])("does not duplicate %s when discovery returns the identical ID", async (id, displayName) => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ id, display_name: displayName }],
      }),
    } as Response);

    const models = await listAdapterModels("claude_local");

    expect(models.filter((model) => model.id === id)).toEqual([{ id, label: displayName }]);
    // Curated fallbacks discovery did not return are still merged in.
    expect(models.some((model) => model.id === "claude-fable-5")).toBe(true);
    expect(models.some((model) => model.id === "claude-opus-4-8")).toBe(true);
  });

  it("exposes Bedrock-native Fable IDs (never the direct IDs) in Bedrock mode", async () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = "1";
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const models = await listAdapterModels("claude_local");

    // Fable 5.2 leads here too; Anthropic documents only its global inference profile ID.
    expect(models[0]?.id).toBe("global.anthropic.claude-fable-5-2");
    expect(models.map((model) => model.id)).toEqual(expect.arrayContaining([
      "global.anthropic.claude-opus-5-6", "global.anthropic.claude-sonnet-5-6",
      "us.anthropic.claude-opus-5-5", "us.anthropic.claude-opus-5", "us.anthropic.claude-sonnet-5-5",
      "us.anthropic.claude-haiku-5-5", "us.anthropic.claude-sonnet-5", "us.anthropic.claude-fable-5-1",
      "us.anthropic.claude-opus-4-7", "us.anthropic.claude-sonnet-4-6",
      "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    ]));
    expect(models).toContainEqual({ id: "us.anthropic.claude-haiku-5-5", label: "Bedrock Haiku 5.5" });
    expect(models.some((model) => model.id === "claude-sonnet-5-5")).toBe(false);
    expect(models.some((model) => model.id === "claude-opus-5-6" || model.id === "claude-sonnet-5-6")).toBe(false);
    expect(models.some((model) => model.id === "claude-haiku-5-5")).toBe(false);
    expect(models.map((model) => model.id)).not.toEqual(expect.arrayContaining(["us.anthropic.claude-opus-4-8-v1"]));
    expect(models.some((model) => model.id === "claude-fable-5-1" || model.id === "claude-fable-5-2")).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["gemini_local", ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3-flash-preview"]],
    ["grok_local", ["grok-build", "grok-4.7", "grok-4.6", "grok-4.5"]],
    ["kimi_local", ["kimi-code/kimi-for-coding", "kimi-code/k3", "kimi-code/k3-256k"]],
  ])("lists current %s models without a provider login", async (adapter, expectedIds) => {
    const models = await listAdapterModels(adapter as string);
    expect(models.map((model) => model.id)).toEqual(expect.arrayContaining(expectedIds as string[]));
    expect(new Set(models.map((model) => model.id)).size).toBe(models.length);
    if (adapter === "gemini_local") {
      expect(models.some((model) => model.id.startsWith("gemini-2.0-"))).toBe(false);
    }
    if (adapter === "kimi_local") {
      expect(models).toContainEqual({ id: "kimi-code/kimi-for-coding", label: "K2.8 Preview" });
    }
  });

  it("includes current Cursor fallbacks when runtime discovery is unavailable", async () => {
    setCursorModelsRunnerForTests(() => ({ status: 1, stdout: "", stderr: "", hasError: true }));
    const models = await listAdapterModels("cursor");
    expect(models.map((model) => model.id)).toEqual(expect.arrayContaining([
      "composer-2.5", "claude-opus-5-5", "claude-fable-5-1", "claude-sonnet-5",
      "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "grok-4.7", "gemini-3.8-flash", "muse-spark-1.3",
    ]));
  });

  it("keeps general OpenAI API models out of the Codex catalog", async () => {
    process.env.OPENAI_API_KEY = "sk-test";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { id: "gpt-image-1" },
          { id: "text-embedding-3-large" },
        ],
      }),
    } as Response);

    const first = await listAdapterModels("codex_local");
    const second = await listAdapterModels("codex_local");

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(first).toEqual(codexFallbackModels);
    expect(second).toEqual(codexFallbackModels);
  });

  it("keeps the curated Codex list when refreshing with an OpenAI key", async () => {
    process.env.OPENAI_API_KEY = "sk-test";
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const initial = await listAdapterModels("codex_local");
    const refreshed = await refreshAdapterModels("codex_local");

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(initial).toEqual(codexFallbackModels);
    expect(refreshed).toEqual(codexFallbackModels);
  });

  it("uses static Codex models without calling OpenAI model discovery", async () => {
    process.env.OPENAI_API_KEY = "sk-test";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({}),
    } as Response);

    const models = await listAdapterModels("codex_local");
    expect(models).toEqual(codexFallbackModels);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("lists the Codex CLI catalog from a Paperclip-managed home without OpenAI discovery", async () => {
    process.env.OPENAI_API_KEY = "sk-test";
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    writeManagedCodexCache(codexEnvRoot, ["gpt-cli-only"]);

    const models = await listAdapterModels("codex_local", { companyId: "company-1" });

    expect(models.map((model) => model.id)).toEqual([
      "gpt-cli-only",
      ...codexFallbackModels.map((model) => model.id),
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("re-reads the Codex CLI catalog when refreshing", async () => {
    writeManagedCodexCache(codexEnvRoot, ["gpt-cli-first"]);
    const options = { companyId: "company-1" };
    expect((await listAdapterModels("codex_local", options)).map((model) => model.id)).toContain("gpt-cli-first");

    writeManagedCodexCache(codexEnvRoot, ["gpt-cli-second"]);
    expect((await listAdapterModels("codex_local", options)).map((model) => model.id)).not.toContain("gpt-cli-second");
    expect((await refreshAdapterModels("codex_local", options)).map((model) => model.id)).toContain("gpt-cli-second");
  });

  it("does not show another company's Codex CLI catalog", async () => {
    writeManagedCodexCache(codexEnvRoot, ["gpt-company-one"]);

    expect((await listAdapterModels("codex_local", { companyId: "company-2" })).map((model) => model.id))
      .not.toContain("gpt-company-one");
    expect((await listAdapterModels("codex_local")).map((model) => model.id)).not.toContain("gpt-company-one");
  });

  it("uses a custom Codex adapter's model and refresh hooks", async () => {
    const builtin = listServerAdapters().find((adapter) => adapter.type === "codex_local")!;
    const customModels = [{ id: "plugin-codex", label: "Plugin Codex" }];
    const listModels = vi.fn(async () => customModels);
    const refreshModels = vi.fn(async () => customModels);
    registerServerAdapter({ ...builtin, models: [], listModels, refreshModels });
    try {
      await expect(listAdapterModels("codex_local")).resolves.toEqual(customModels);
      await expect(refreshAdapterModels("codex_local")).resolves.toEqual(customModels);
      expect(listModels).toHaveBeenCalledOnce();
      expect(refreshModels).toHaveBeenCalledOnce();

      process.env.PAPERCLIP_ADAPTER_MODELS = JSON.stringify({
        codex_local: [{ id: "declared-codex", label: "Declared Codex" }],
      });
      const declared = [{ id: "declared-codex", label: "Declared Codex" }];
      await expect(listAdapterModels("codex_local")).resolves.toEqual(declared);
      await expect(refreshAdapterModels("codex_local")).resolves.toEqual(declared);
      expect(listModels).toHaveBeenCalledOnce();
      expect(refreshModels).toHaveBeenCalledOnce();
    } finally {
      delete process.env.PAPERCLIP_ADAPTER_MODELS;
      unregisterServerAdapter("codex_local");
    }
  });


  it("returns cursor fallback models when CLI discovery is unavailable", async () => {
    setCursorModelsRunnerForTests(() => ({
      status: null,
      stdout: "",
      stderr: "",
      hasError: true,
    }));

    const models = await listAdapterModels("cursor");
    expect(models).toEqual(cursorFallbackModels);
  });

  it("returns current provider-qualified OpenCode models when discovery is unavailable", async () => {
    process.env.PAPERCLIP_OPENCODE_COMMAND = "__paperclip_missing_opencode_command__";

    const models = await listAdapterModels("opencode_local");

    expect(models).toEqual(opencodeFallbackModels);
    expect(models.map((model) => model.id)).toEqual(expect.arrayContaining(["openai/gpt-6-astra", "openai/gpt-6.1-sol", "openai/gpt-6-sol", "openai/gpt-6-luna", "openai/gpt-5.6-sol", "openai/gpt-5.6-terra", "openai/gpt-5.6-luna", "anthropic/claude-opus-5-5", "anthropic/claude-opus-5", "anthropic/claude-fable-5-1", "anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5", "google/gemini-3.8-flash", "xai/grok-4.7"]));
  });

  it("loads cursor models dynamically and caches them", async () => {
    const runner = vi.fn(() => ({
      status: 0,
      stdout: "Available models: auto, composer-1.5, gpt-5.3-codex-high, sonnet-4.6",
      stderr: "",
      hasError: false,
    }));
    setCursorModelsRunnerForTests(runner);

    const first = await listAdapterModels("cursor");
    const second = await listAdapterModels("cursor");

    expect(runner).toHaveBeenCalledTimes(1);
    expect(first).toEqual(second);
    expect(first.some((model) => model.id === "auto")).toBe(true);
    expect(first.some((model) => model.id === "gpt-5.3-codex-high")).toBe(true);
    expect(first.some((model) => model.id === "composer-1")).toBe(true);
  });

  it("caches fallback cursor models when discovery fails so repeated requests do not re-run the CLI", async () => {
    const runner = vi.fn(async () => ({
      status: null,
      stdout: "",
      stderr: "",
      hasError: true,
    }));
    setCursorModelsRunnerForTests(runner);

    const first = await listAdapterModels("cursor");
    const second = await listAdapterModels("cursor");

    expect(runner).toHaveBeenCalledTimes(1);
    expect(first).toEqual(cursorFallbackModels);
    expect(second).toEqual(cursorFallbackModels);
  });

  it("deduplicates concurrent async cursor model discovery calls", async () => {
    let resolveRunner!: (value: { status: number | null; stdout: string; stderr: string; hasError: boolean }) => void;
    const runner = vi.fn(
      () =>
        new Promise<{ status: number | null; stdout: string; stderr: string; hasError: boolean }>((resolve) => {
          resolveRunner = resolve;
        }),
    );
    setCursorModelsRunnerForTests(runner);

    const firstPromise = listAdapterModels("cursor");
    const secondPromise = listAdapterModels("cursor");
    resolveRunner({
      status: 0,
      stdout: "Available models: auto, composer-2.5",
      stderr: "",
      hasError: false,
    });

    const [first, second] = await Promise.all([firstPromise, secondPromise]);

    expect(runner).toHaveBeenCalledTimes(1);
    expect(first).toEqual(second);
    expect(first.some((model) => model.id === "composer-2.5")).toBe(true);
  });

  describe("PAPERCLIP_ADAPTER_MODELS declared models", () => {
    afterEach(() => {
      delete process.env.PAPERCLIP_ADAPTER_MODELS;
    });

    it("prefers declared env models over adapter discovery", async () => {
      process.env.PAPERCLIP_ADAPTER_MODELS = JSON.stringify({
        opencode_local: [
          { id: "tensorix/deepseek/deepseek-chat-v3.1", label: "DeepSeek v3.1" },
          { id: "tensorix/z-ai/glm-4.7" },
        ],
      });

      const models = await listAdapterModels("opencode_local");

      expect(models).toEqual([
        { id: "tensorix/deepseek/deepseek-chat-v3.1", label: "DeepSeek v3.1" },
        { id: "tensorix/z-ai/glm-4.7", label: "tensorix/z-ai/glm-4.7" },
      ]);
    });

    it("uses declared Codex models for both listing and refresh", async () => {
      process.env.PAPERCLIP_ADAPTER_MODELS = JSON.stringify({
        codex_local: [{ id: "private-codex", label: "Private Codex" }],
      });
      const declared = [{ id: "private-codex", label: "Private Codex" }];

      await expect(listAdapterModels("codex_local")).resolves.toEqual(declared);
      await expect(refreshAdapterModels("codex_local")).resolves.toEqual(declared);
    });

    it("observes env changes between calls (memo keyed by raw env value)", async () => {
      process.env.PAPERCLIP_ADAPTER_MODELS = JSON.stringify({
        opencode_local: [{ id: "model-a" }],
      });
      expect(await listAdapterModels("opencode_local")).toEqual([
        { id: "model-a", label: "model-a" },
      ]);

      process.env.PAPERCLIP_ADAPTER_MODELS = JSON.stringify({
        opencode_local: [{ id: "model-b" }],
      });
      expect(await listAdapterModels("opencode_local")).toEqual([
        { id: "model-b", label: "model-b" },
      ]);
    });

    it("fails soft on malformed values: falls back to adapter models instead of throwing", async () => {
      process.env.PAPERCLIP_ADAPTER_MODELS = "{not json";
      process.env.PAPERCLIP_OPENCODE_COMMAND = "__paperclip_missing_opencode_command__";
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const models = await listAdapterModels("opencode_local");
      expect(models).toEqual(opencodeFallbackModels);

      // Parsing is memoized per raw value: a second call must not re-log.
      const callsAfterFirst = errorSpy.mock.calls.length;
      expect(callsAfterFirst).toBeGreaterThan(0);
      await listAdapterModels("opencode_local");
      expect(errorSpy.mock.calls.length).toBe(callsAfterFirst);
    });

    it("ignores declared models for adapters not in the map", async () => {
      process.env.PAPERCLIP_ADAPTER_MODELS = JSON.stringify({
        opencode_local: [{ id: "model-a" }],
      });
      const models = await listAdapterModels("codex_local");
      expect(models).toEqual(codexFallbackModels);
    });
  });
});
