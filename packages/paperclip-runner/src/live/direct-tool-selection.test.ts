import { expect, it, vi } from "vitest";
import { runAttachToolCatalogByteLimit } from "../control-plane/durable-prp-control-plane.js";
import { codexSemanticToolSpecs } from "../drivers/codex/codex-driver-values.js";
import { antigravityBridgeToolListBudget } from "../drivers/tool-list-budget.js";
import { selectRunnerDirectTools } from "./direct-tool-selection.js";
import { authorizedToolSetForProvider, runnerCodexDynamicToolsFit } from "./runnerd-codex-transport.js";

function definition(name: string, description = "Read a fixture", inputSchema: Record<string, unknown> = { type: "object" }) {
  return { name, description, inputSchema };
}
const reserved = ["get_identity", "paperclip_search_assigned_tools", "paperclip_call_assigned_tool"].map(name => definition(name));
const catalog = Array.from({ length: 1000 }, (_, i) => definition(`candidate_${i}`));
const lifecycle = codexSemanticToolSpecs();
function encoded(definitions: typeof reserved) {
  return Buffer.byteLength(JSON.stringify(authorizedToolSetForProvider("codex", [...definitions, ...lifecycle])));
}

it.each([
  ["codex", 256], ["acpx", 256], ["cursor_cloud", 256], ["claude_managed", 128], ["aws_agentcore", 64],
] as const)("stops at the %s operation limit without pulling overflow definitions", async (provider, count) => {
  const slots = count - reserved.length - lifecycle.length;
  let yielded = 0;
  const direct = await selectRunnerDirectTools({
    provider, reserved,
    async *authorizedCandidates() {
      for (const candidate of catalog) {
        yielded++;
        yield candidate;
      }
    },
  });
  expect(yielded).toBe(slots);
  expect(direct).toEqual(catalog.slice(0, slots));
  expect(runnerCodexDynamicToolsFit([...reserved, ...direct])).toBe(true);
});

it("does no candidate work for deferred delivery, inherited-only, or exhausted budgets", async () => {
  const authorizedCandidates = vi.fn(() => []);
  const input = { reserved, authorizedCandidates };
  expect(await selectRunnerDirectTools({ ...input, provider: "opencode" })).toEqual([]);
  expect(await selectRunnerDirectTools({ ...input, provider: "aws_agentcore", reserved: catalog.slice(0, 62) })).toEqual([]);
  expect(await selectRunnerDirectTools({ ...input, provider: "codex", reservedRunAttachBytes: runAttachToolCatalogByteLimit() })).toEqual([]);
  expect(authorizedCandidates).not.toHaveBeenCalled();
  expect(await selectRunnerDirectTools({ ...input, provider: "codex" })).toEqual([]);
  expect(authorizedCandidates).toHaveBeenCalledOnce();
});

it("matches run.attach UTF-8 bytes exactly with completion tool projection and context reservations", async () => {
  const candidates = [definition("emoji", "🙂".repeat(3000)), definition("smaller")];
  const reserve = runAttachToolCatalogByteLimit() - encoded([...reserved, ...candidates]);
  const select = (reservedRunAttachBytes: number) => selectRunnerDirectTools({
    provider: "codex", reserved, reservedRunAttachBytes, authorizedCandidates: () => candidates,
  });
  expect(await select(reserve)).toEqual(candidates);
  expect(await select(reserve + 1)).toEqual(candidates.slice(0, 1));
  expect(await select(reserve + 3000)).toEqual(candidates.slice(1));
  expect(runnerCodexDynamicToolsFit([...reserved, ...candidates], reserve + 1)).toBe(false);
});

it("keeps higher priority tools despite an oversized entry or invalid schema in between", async () => {
  let nested: Record<string, unknown> = {};
  for (let i = 0; i < 80; i++) nested = { nested };
  const candidates = [
    null, ...reserved, ...lifecycle, catalog[0]!, catalog[0]!,
    definition("overlong", "🙂".repeat(4097)), definition("empty", "  "),
    definition("invalid name"), definition("bad", "invalid", { type: "impossible" }),
    definition("deep", "deep", nested),
    definition("oversized", "oversized", { title: "a".repeat(500 * 1024) }),
    catalog[1]!,
  ];
  expect(await selectRunnerDirectTools({ provider: "codex", reserved, authorizedCandidates: () => candidates }))
    .toEqual(catalog.slice(0, 2));
});

it("rejects schemas at the extra depth introduced by the authorized tools envelope", async () => {
  let schema: Record<string, unknown> = {};
  for (let depth = 0; depth < 61; depth++) schema = { nested: schema };
  const tooDeep = definition("threshold", "Threshold", { nested: schema });
  expect(() => authorizedToolSetForProvider("codex", [tooDeep])).not.toThrow();
  expect(runnerCodexDynamicToolsFit([...reserved, tooDeep])).toBe(false);
  const fits = definition("fits", "Fits", schema);
  expect(runnerCodexDynamicToolsFit([...reserved, fits])).toBe(true);
  expect(await selectRunnerDirectTools({ provider: "codex", reserved, authorizedCandidates: () => [tooDeep, fits] }))
    .toEqual([fits]);
});

it("keeps a valid dense controller catalog past 10,000 nodes", async () => {
  const candidates = Array.from({ length: 110 }, (_, i) => definition(`dense_${i}`, "Dense", {
    type: "object", properties: { id: { type: "integer", enum: Array.from({ length: 100 }, (_, v) => v) } },
  }));
  const selected = await selectRunnerDirectTools({ provider: "codex", reserved, authorizedCandidates: () => candidates });
  expect(selected).toHaveLength(candidates.length);
  expect(runnerCodexDynamicToolsFit([...reserved, ...selected])).toBe(true);
});

it("bounds work on a long sequence of denied candidates and propagates authorization errors", async () => {
  let visited = 0;
  const candidates = function* (limit: number) {
    expect(limit).toBeLessThan(catalog.length);
    for (let index = 0; index < limit; index++) {
      visited++;
      yield null;
    }
    throw new Error("overread");
  };
  const input = { provider: "codex" as const, reserved };
  expect(await selectRunnerDirectTools({ ...input, authorizedCandidates: candidates })).toEqual([]);
  expect(visited).toBeGreaterThan(0);
  await expect(selectRunnerDirectTools({ ...input, authorizedCandidates: () => { throw new Error("policy unavailable"); } }))
    .rejects.toThrow("policy unavailable");
});

it("leaves room for other MCP servers and mandatory tools under the Antigravity bridge budget", async () => {
  const input = { provider: "acpx" as const, acpxAgent: "antigravity", reserved, authorizedCandidates: () => catalog };
  const all = await selectRunnerDirectTools(input);
  const narrowed = await selectRunnerDirectTools({ ...input, extraMcpServerCount: 2 });
  expect(narrowed.length).toBeGreaterThan(0);
  expect(narrowed.length).toBeLessThan(all.length);
  const budget = antigravityBridgeToolListBudget(2);
  const cost = (tools: typeof catalog) => [...reserved, ...lifecycle, ...tools].reduce(
    (n, tool) => n + Buffer.byteLength(JSON.stringify(tool)) + budget.perToolOverheadBytes, 0);
  expect(cost(narrowed)).toBeLessThanOrEqual(budget.maxBytes);
  expect(cost(catalog.slice(0, narrowed.length + 1))).toBeGreaterThan(budget.maxBytes);
});
