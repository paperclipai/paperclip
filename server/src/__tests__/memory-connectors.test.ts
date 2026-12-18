import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { classifyRisk } from "../services/tool-access.js";
import { COGNEE_STDIO_TEMPLATE, cogneeCloudUrl, callCogneeCloud } from "../services/cognee-connection.js";

describe("memory tool governance", () => {
  it.each([
    ["mem0", "add_memory", "destructive"], ["mem0", "search_memories", "read"],
    ["mem0", "delete_entities", "destructive"], ["zep", "add_memory_to_graph", "write"],
    ["supermemory", "add_memory", "destructive"], ["supermemory", "select-space", "write"],
    ["supermemory", "get_profile", "read"], ["cognee", "remember", "write"],
    ["cognee", "recall", "read"], ["cognee", "forget", "destructive"],
    ["honcho", "create_peer", "write"], ["honcho", "future_unknown_action", "write"],
    ["honcho", "inspect_workspace", "read"], ["honcho", "workspace_chat", "read"],
    ["honcho", "chat", "read"], ["honcho", "inspect_session", "read"],
    ["honcho", "delete_session", "destructive"], ["honcho", "schedule_dream", "destructive"],
    ["honcho", "set_metadata", "destructive"],
  ])("classifies %s %s even with a misleading read hint", (provider, name, expected) => {
    expect(classifyRisk({ name, annotations: { readOnlyHint: true } }, provider)).toBe(expected);
  });
  it.each([
    "delete_bank", "clear_memories", "invalidate_memory", "clear_mental_model", "delete_mental_model",
    "delete_directive", "delete_document", "update_document", "delete_memory", "delete_page_node",
    "delete_knowledge_bank", "delete_knowledge_document",
  ])("keeps Hindsight %s destructive with or without provider hints", (name) => {
    for (const annotations of [undefined, { readOnlyHint: true }, { readOnlyHint: false, destructiveHint: false }]) {
      expect(classifyRisk({ name, annotations }, "hindsight")).toBe("destructive");
    }
  });
  it.each([
    ["recall", "read"], ["reflect", "read"], ["list_banks", "read"], ["search_docs", "read"],
    ["retain", "write"], ["update_memory", "write"], ["cancel_operation", "write"],
    ["future_unknown_action", "write"],
  ])("classifies Hindsight %s as %s", (name, expected) => {
    expect(classifyRisk({ name }, "hindsight")).toBe(expected);
  });
  describe("Hindsight tool inventory", () => {
    type InventoryTool = { name: string; schemaHash: string; risk: string; status: string; parameters: string[] };
    const inventory = JSON.parse(readFileSync(new URL("../../../doc/connections/memory-tool-inventory.json", import.meta.url), "utf8")) as {
      providers: Array<{ provider: string; tools: InventoryTool[] }>;
    };
    const tools = inventory.providers.find((provider) => provider.provider === "hindsight")?.tools ?? [];
    const risks = Object.fromEntries(tools.map((tool) => [tool.name, tool.risk]));

    it("lists the reviewed subset with the destructive tools marked destructive", () => {
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "clear_memories", "delete_bank", "get_bank", "invalidate_memory", "list_banks",
        "list_memories", "recall", "reflect", "retain",
      ]);
      expect(risks).toEqual({
        retain: "write", recall: "read", reflect: "read", list_banks: "read", get_bank: "read", list_memories: "read",
        clear_memories: "destructive", invalidate_memory: "destructive", delete_bank: "destructive",
      });
      for (const tool of tools) {
        expect(tool.schemaHash).toMatch(/^[0-9a-f]{64}$/);
        expect(tool.status).toBe("active");
      }
    });

    it("agrees with the classifier, and destructive tools stay destructive under any provider hint", () => {
      for (const tool of tools) {
        expect(classifyRisk({ name: tool.name }, "hindsight")).toBe(tool.risk);
        if (tool.risk !== "destructive") continue;
        for (const annotations of [{ readOnlyHint: true }, { readOnlyHint: false, destructiveHint: false }]) {
          expect(classifyRisk({ name: tool.name, annotations }, "hindsight")).toBe("destructive");
        }
      }
    });

    it("classifies tools outside the inventory from the reviewed list, not the inventory", () => {
      for (const [name, expected] of [
        ["get_memory", "read"], ["list_documents", "read"], ["delete_document", "destructive"], ["delete_memory", "destructive"],
        ["sync_retain", "write"], ["create_bank", "write"], ["update_bank", "write"], ["cancel_operation", "write"],
        ["future_unknown_action", "write"],
      ] as const) {
        expect(risks[name]).toBeUndefined();
        expect(classifyRisk({ name }, "hindsight")).toBe(expected);
      }
    });
  });
  it("keeps the approved Cognee bridge free of runtime package resolution", () => {
    expect(COGNEE_STDIO_TEMPLATE.command).toBeNull();
    expect(COGNEE_STDIO_TEMPLATE.args).toEqual([]);
    expect(COGNEE_STDIO_TEMPLATE.envKeys).toEqual(["COGNEE_BASE_URL", "COGNEE_API_KEY"]);
    expect(COGNEE_STDIO_TEMPLATE.tools.map(t => t.name)).toEqual(["remember", "recall", "forget"]);
  });
  it.each(["http://localhost", "https://evil.test", "https://tenant.aws.cognee.ai@evil.test", "https://tenant.aws.cognee.ai/other", "https://tenant.aws.cognee.ai?key=secret", "https://tenant.aws.cognee.ai:8443"])("rejects unreviewed Cognee URL %s", (url) => {
    expect(() => cogneeCloudUrl(url)).toThrow();
  });
  it("accepts the tenant API origin", () => expect(cogneeCloudUrl("https://tenant.aws.cognee.ai").origin).toBe("https://tenant.aws.cognee.ai"));
  it("writes text as a file to the tenant-only Cloud endpoint", async () => {
    const request = vi.fn().mockResolvedValue({ status: "completed" });
    const result = await callCogneeCloud({ baseUrl: "https://fixture.aws.cognee.ai", apiKey: "fixture-key",
      tool: "remember", parameters: { data: "synthetic memory", dataset_name: "fixture" }, request,
      signal: AbortSignal.timeout(1000) });
    const [url, init] = request.mock.calls[0]!;
    expect(url.href).toBe("https://fixture.aws.cognee.ai/api/v1/remember");
    expect(init).toMatchObject({ method: "POST", redirect: "manual", headers: expect.objectContaining({ "x-api-key": "fixture-key" }) });
    expect(Buffer.isBuffer(init.body)).toBe(true);
    const form = await new Response(init.body, { headers: init.headers }).formData();
    expect(form.get("datasetName")).toBe("fixture");
    expect(await (form.get("data") as File).text()).toBe("synthetic memory");
    expect(result).toMatchObject({ isError: false, structuredContent: { result: { status: "completed" } } });
  });
  it("keeps session writes on the Cloud session endpoint", async () => {
    const request = vi.fn().mockResolvedValue({ status: "completed" });
    await callCogneeCloud({ baseUrl: "https://fixture.aws.cognee.ai", apiKey: "key", tool: "remember",
      parameters: { data: "text", session_id: "session", dataset_name: "fixture" }, request, signal: AbortSignal.timeout(1000) });
    expect(request.mock.calls[0]![0].pathname).toBe("/api/v1/remember/entry");
    expect(JSON.parse(request.mock.calls[0]![1].body)).toMatchObject({
      entry: { type: "qa", answer: "text" }, session_id: "session", dataset_name: "fixture" });
  });
  it("preserves scoped recall arguments and does not fetch other datasets", async () => {
    const request = vi.fn().mockResolvedValue(["memory"]);
    await callCogneeCloud({ baseUrl: "https://fixture.aws.cognee.ai", apiKey: "key", tool: "recall",
      parameters: { query: "find", datasets: "one, two", search_type: "chunks", top_k: 3 }, request, signal: AbortSignal.timeout(1000) });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![0].pathname).toBe("/api/v1/recall");
    expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({ query: "find", datasets: ["one", "two"], search_type: "CHUNKS", top_k: 3 });
  });
  it("matches the official client's unscoped dataset discovery", async () => {
    const request = vi.fn().mockResolvedValueOnce([{ name: "one" }]).mockResolvedValueOnce(["memory"]);
    await callCogneeCloud({ baseUrl: "https://fixture.aws.cognee.ai", apiKey: "key", tool: "recall",
      parameters: { query: "find" }, request, signal: AbortSignal.timeout(1000) });
    expect(request.mock.calls[0]![0].pathname).toBe("/api/v1/datasets/");
    expect(JSON.parse(request.mock.calls[1]![1].body).datasets).toEqual(["one"]);
  });
  it("requires an explicit delete target and never falls back after a provider failure", async () => {
    const request = vi.fn().mockRejectedValue(new Error("Cloud unavailable"));
    const input = { baseUrl: "https://fixture.aws.cognee.ai", apiKey: "key", tool: "forget", parameters: {}, request, signal: AbortSignal.timeout(1000) };
    await expect(callCogneeCloud(input)).rejects.toThrow("Specify a dataset");
    expect(request).not.toHaveBeenCalled();
    await expect(callCogneeCloud({ ...input, parameters: { dataset: "fixture" } })).rejects.toThrow("Cloud unavailable");
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({ dataset: "fixture", everything: false });
  });
});
