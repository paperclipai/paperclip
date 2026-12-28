import { describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginPerformActionContext, ToolResult, ToolRunContext } from "@paperclipai/plugin-sdk";
import { registerWikiTools } from "../src/wiki/core.js";
import plugin from "../src/worker.js";

describe("LLM Wiki tenant and actor isolation", () => {
  it("rejects cross-tenant companyId in wiki_* tools and binds to runContext.companyId", async () => {
    const handlers = new Map<string, (params: unknown, runCtx: ToolRunContext) => Promise<ToolResult>>();
    const queriedCompanyIds: string[] = [];
    const readFolderCompanyIds: string[] = [];

    const mockCtx = {
      manifest: { tools: [] },
      tools: {
        register: (name: string, _decl: unknown, fn: (params: unknown, runCtx: ToolRunContext) => Promise<ToolResult>) => {
          handlers.set(name, fn);
        },
      },
      db: {
        namespace: "plugin_llm_wiki",
        query: vi.fn(async (sql: string, params?: unknown[]) => {
          if (Array.isArray(params) && typeof params[0] === "string") {
            queriedCompanyIds.push(params[0]);
          }
          if (sql.includes("wiki_spaces")) {
            return [{ id: "space-1", slug: "default", display_name: "Default", folder_mode: "managed_subfolder", relative_root: null, access_scope: "shared", status: "active" }];
          }
          return [];
        }),
        execute: vi.fn(async () => ({ rowCount: 1 })),
      },
      localFolders: {
        readText: vi.fn(async (companyId: string) => {
          readFolderCompanyIds.push(companyId);
          return "# Page\n";
        }),
        writeTextAtomic: vi.fn(async () => {}),
      },
    } as unknown as PluginContext;

    await registerWikiTools(mockCtx);

    const runCtx: ToolRunContext = {
      agentId: "agent-a",
      runId: "run-a",
      companyId: "company-a",
      projectId: "",
    };

    await expect(
      handlers.get("wiki_read_page")!({ companyId: "company-b", path: "wiki/overview.md" }, runCtx),
    ).rejects.toThrow(/company/i);

    await expect(
      handlers.get("wiki_search")!({ companyId: "company-b", query: "secret" }, runCtx),
    ).rejects.toThrow(/company/i);

    await expect(
      handlers.get("wiki_list_pages")!({ companyId: "company-b" }, runCtx),
    ).rejects.toThrow(/company/i);

    expect(queriedCompanyIds).not.toContain("company-b");
    expect(readFolderCompanyIds).not.toContain("company-b");

    const okResult = await handlers.get("wiki_list_pages")!({}, runCtx);
    expect((okResult.data as { companyId: string }).companyId).toBe("company-a");
  });

  it("blocks agent actors from invoking LLM Wiki worker actions", async () => {
    const actions = new Map<string, (params: Record<string, unknown>, context: PluginPerformActionContext) => Promise<unknown>>();
    const mockCtx = {
      manifest: { tools: [] },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      config: { get: vi.fn(async () => ({})) },
      events: { on: vi.fn() },
      jobs: { register: vi.fn() },
      tools: { register: vi.fn() },
      data: { register: vi.fn() },
      actions: {
        register: (key: string, fn: (params: Record<string, unknown>, context: PluginPerformActionContext) => Promise<unknown>) => {
          actions.set(key, fn);
        },
      },
      db: { namespace: "plugin_llm_wiki", query: vi.fn(async () => []), execute: vi.fn(async () => ({ rowCount: 0 })) },
      localFolders: { readText: vi.fn(), writeTextAtomic: vi.fn() },
    } as unknown as PluginContext;

    await plugin.definition.setup(mockCtx);

    const agentContext: PluginPerformActionContext = {
      companyId: "company-a",
      actor: {
        type: "agent",
        userId: null,
        agentId: "agent-a",
        runId: "run-a",
        companyId: "company-a",
      },
    };

    const writePage = actions.get("write-page");
    expect(writePage).toBeTruthy();
    await expect(
      writePage!({ companyId: "company-a", path: "wiki/p.md", contents: "x" }, agentContext),
    ).rejects.toThrow(/board user|cannot be invoked by an agent/i);

    const resetAgent = actions.get("reset-managed-agent");
    expect(resetAgent).toBeTruthy();
    await expect(
      resetAgent!({ companyId: "company-a" }, agentContext),
    ).rejects.toThrow(/board user|cannot be invoked by an agent/i);
  });
});
