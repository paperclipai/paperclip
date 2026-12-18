import { setImmediate } from "node:timers/promises";
import { runAttachToolCatalogBytes, runAttachToolCatalogByteLimit } from "../control-plane/durable-prp-control-plane.js";
import { codexSemanticToolSpecs } from "../drivers/codex/codex-driver-values.js";
import { admitToolInputSchema } from "../drivers/tool-input-schema.js";
import { antigravityBridgeToolListBudget } from "../drivers/tool-list-budget.js";
import {
  authorizedToolSetForProvider,
  RUNNER_AUTHORIZED_TOOL_BYTES,
  RUNNER_AUTHORIZED_TOOL_LIMIT,
  type CapabilityRunnerdCodexTransportOptions,
} from "./runnerd-codex-transport.js";

type Provider = NonNullable<CapabilityRunnerdCodexTransportOptions["provider"]>;
type Definition = Readonly<Record<string, unknown>>;

function operationLimit(provider: Provider) {
  switch (provider) {
    case "aws_agentcore": return 64;
    case "claude_managed": return 128;
    default: return RUNNER_AUTHORIZED_TOOL_LIMIT;
  }
}

function bytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function usable(tool: Definition): tool is Definition & { inputSchema: Record<string, unknown> } {
  return typeof tool.name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(tool.name)
    && typeof tool.description === "string" && tool.description.trim().length > 0
    && !tool.description.includes("\0") && Buffer.byteLength(tool.description) <= 16 * 1024
    && tool.inputSchema !== null && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema);
}

export async function selectRunnerDirectTools<T extends Definition>(input: {
  provider: Provider;
  acpxAgent?: string;
  extraMcpServerCount?: number;
  reservedRunAttachBytes?: number;
  reserved: readonly Definition[];
  authorizedCandidates(limit: number): AsyncIterable<T | null> | Iterable<T | null>;
}): Promise<T[]> {
  if (input.provider === "opencode") return [];
  const required = [...input.reserved, ...codexSemanticToolSpecs()];
  const slots = operationLimit(input.provider) - required.length;
  if (slots <= 0) return [];
  const catalogLimit = Math.min(RUNNER_AUTHORIZED_TOOL_BYTES, runAttachToolCatalogByteLimit(input.reservedRunAttachBytes));
  const catalogBytes = (tools: readonly Definition[]) =>
    runAttachToolCatalogBytes(authorizedToolSetForProvider(input.provider, tools));
  let remaining = catalogLimit - catalogBytes(required);
  if (!(remaining > 0)) return [];
  const bridge = input.provider === "acpx" && input.acpxAgent === "antigravity"
    ? antigravityBridgeToolListBudget(input.extraMcpServerCount)
    : null;
  const bridgeBytes = (tool: Definition) => bridge ? bytes(tool) + bridge.perToolOverheadBytes : 0;
  let bridgeRemaining = bridge ? bridge.maxBytes - required.reduce((n, tool) => n + bridgeBytes(tool), 0) : Infinity;
  if (bridgeRemaining <= 0) return [];
  const emptyCatalogBytes = catalogBytes([]);
  const selected: T[] = [];
  const names = new Set(required.map(tool => tool.name));
  const limit = slots + Math.min(slots, 32);
  function include(candidate: T) {
    if (names.has(candidate.name) || !usable(candidate)) return;
    let delta: number;
    let bridgeDelta: number;
    try {
      delta = catalogBytes([candidate]) - emptyCatalogBytes + 1;
      bridgeDelta = bridgeBytes(candidate);
    } catch {
      return;
    }
    if (delta > remaining || bridgeDelta > bridgeRemaining) return;
    if (!admitToolInputSchema(candidate.inputSchema, { omitSchema: true }).ok) return;
    selected.push(candidate);
    names.add(candidate.name);
    remaining -= delta;
    bridgeRemaining -= bridgeDelta;
  }
  let inspected = 0;
  let lastYield = performance.now();
  for await (const candidate of input.authorizedCandidates(limit)) {
    if (performance.now() - lastYield >= 8) {
      await setImmediate();
      lastYield = performance.now();
    }
    inspected++;
    if (candidate) include(candidate);
    if (inspected === limit || selected.length === slots) break;
  }
  return selected;
}
