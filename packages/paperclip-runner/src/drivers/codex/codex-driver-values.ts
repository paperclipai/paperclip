import { resolveClaudeEffort } from "../acpx/claude-effort.js";
import { resolveGrokEffort } from "../acpx/grok-effort.js";
import { resolveGrokDisableWebSearch } from "../acpx/grok-web-search.js";
import { resolvePiThinkingLevel } from "../acpx/pi-thinking.js";
import { isProviderMode } from "../../contracts/provider-mode.js";
import type { PersistedHarnessProviderIdentity } from "../../contracts/harness-driver.js";
import type { NativeUserMessage } from "../../contracts/types.js";
import {
  PRP_BLOCK_TOOL_DESCRIPTION,
  PRP_COMPLETION_TOOL_DESCRIPTION,
} from "../../contracts/completion-result.js";
import {
  CODEX_BLOCK_RESULT_PROVIDER_INPUT_SCHEMA,
  CODEX_BLOCK_TOOL_NAME,
  CODEX_COMPLETION_TOOL_NAME,
  CODEX_RESULT_PROVIDER_INPUT_SCHEMA,
} from "../../contracts/codex.js";
import {
  validatePrpStructuredRunResult,
  type PrpStructuredRunResult,
} from "../../protocol/replay-contract.js";
import {
  boundedCodexValue,
  isRetainableCodexPayload,
} from "./codex-boundaries.js";

export function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Marks an item reconstructed from runnerd's canonical PRP event stream.
 *
 * The symbol is intentionally process-local: a provider JSON payload cannot
 * forge it. Runnerd has already selected the authoritative semantic result,
 * so the compatibility Codex facade must preserve the item as activity
 * without trying to infer a second result from its text.
 */
// Registered by name so dependency-free modules (provider-events) can test
// it without importing the Codex driver graph.
export const RUNNERD_CANONICAL_ITEM = Symbol.for(
  "paperclip.runnerd.canonical-item",
);

export const RUNNERD_RUNTIME_ACTIVITY = Symbol("paperclip.runnerd.runtime-activity");

/**
 * Marks a `paperclip/runResult` notification reconstructed from runnerd's
 * terminal fallback synthesis (`runnerFallback: true`). Process-local so a
 * provider payload cannot forge it.
 */
export const RUNNERD_SYNTHESIZED_FALLBACK = Symbol(
  "paperclip.runnerd.synthesized-fallback",
);
export const RUNNERD_RUN_TERMINAL = Symbol("paperclip.runnerd.run-terminal");

export function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function parseProviderIdentity(
  value: unknown,
): PersistedHarnessProviderIdentity | undefined {
  const identity = record(value);
  if (identity.kind !== "acpx") return undefined;
  const requiredStrings = [
    "normalizedSessionId",
    "acpxRecordId",
    "backendSessionId",
    "agentSessionId",
    "profileDigest",
    "workspaceDigest",
    "requestedModel",
    "effectiveModel",
  ] as const;
  if (
    requiredStrings.some(
      (key) =>
        typeof identity[key] !== "string" ||
        identity[key].length === 0 ||
        identity[key].length > 240,
    )
  ) {
    throw new Error("ACPX provider identity is incomplete");
  }
  const permissionMode = identity.permissionMode;
  if (
    permissionMode !== undefined &&
    permissionMode !== "approve-all" &&
    permissionMode !== "approve-paperclip" &&
    permissionMode !== "approve-reads" &&
    permissionMode !== "deny-all"
  ) {
    throw new Error(
      "ACPX provider identity contains an invalid permission mode",
    );
  }
  const piThinkingLevel = identity.piThinkingLevel === undefined ? undefined : resolvePiThinkingLevel("pi", identity.piThinkingLevel);
  const claudeEffort = resolveClaudeEffort("claude", identity.claudeEffort);
  const grokEffort = resolveGrokEffort("grok", identity.grokEffort);
  const grokDisableWebSearch = resolveGrokDisableWebSearch("grok", identity.grokDisableWebSearch);
  const mode = identity.mode;
  if (mode !== undefined && !isProviderMode(mode)) {
    throw new Error("ACPX provider identity contains an invalid provider mode");
  }
  const fenceCandidates = identity.providerLifetimeFenceCandidates;
  if (
    !Array.isArray(fenceCandidates) ||
    fenceCandidates.length !== 3 ||
    fenceCandidates.some(
      (candidate) =>
        !Number.isInteger(candidate) ||
        candidate < 49_152 ||
        candidate > 65_535,
    ) ||
    new Set(fenceCandidates).size !== 3
  ) {
    throw new Error("ACPX provider identity contains invalid lifetime fences");
  }
  return {
    kind: "acpx",
    normalizedSessionId: identity.normalizedSessionId as string,
    acpxRecordId: identity.acpxRecordId as string,
    backendSessionId: identity.backendSessionId as string,
    agentSessionId: identity.agentSessionId as string,
    profileDigest: identity.profileDigest as string,
    workspaceDigest: identity.workspaceDigest as string,
    requestedModel: identity.requestedModel as string,
    effectiveModel: identity.effectiveModel as string,
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(mode === undefined ? {} : { mode }),
    ...(piThinkingLevel === undefined ? {} : { piThinkingLevel }),
    ...(claudeEffort === undefined ? {} : { claudeEffort }),
    ...(grokEffort === undefined ? {} : { grokEffort }),
    ...(grokDisableWebSearch === undefined ? {} : { grokDisableWebSearch }),
    providerLifetimeFenceCandidates: fenceCandidates as [
      number,
      number,
      number,
    ],
  };
}

export function boundedText(
  value: unknown,
  fallback = "unknown",
  maxCharacters = 1024,
): string {
  const candidate = text(value, fallback);
  return candidate.length <= maxCharacters
    ? candidate
    : `${candidate.slice(0, maxCharacters)}...[truncated]`;
}

export function itemFromParams(
  params: Record<string, unknown>,
): Record<string, unknown> {
  return record(params.item);
}

export function itemText(item: Record<string, unknown>): string {
  for (const key of ["text", "aggregatedOutput", "patch", "delta"]) {
    if (typeof item[key] === "string") return item[key];
  }
  // Codex reasoning items carry their provider-written summary parts in
  // `summary[]`; parts are separated the same way as the live stream.
  if (item.type === "reasoning" && Array.isArray(item.summary)) {
    return item.summary
      .map((part) => typeof part === "string" ? part : text(record(part).text))
      .filter((part) => part.length > 0)
      .join("\n\n");
  }
  return "";
}

export function userInput(message: NativeUserMessage): Record<string, unknown> {
  return { type: "text", text: message.text, text_elements: [] };
}

export function terminalState(
  status: string,
): "completed" | "failed" | "interrupted" | "cancelled" {
  if (status === "failed") return "failed";
  if (status === "interrupted") return "interrupted";
  if (status === "cancelled") return "cancelled";
  return "completed";
}

export function tryParseResult(value: unknown): PrpStructuredRunResult | null {
  let candidate = value;
  if (typeof value === "string") {
    try {
      candidate = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const validation = validatePrpStructuredRunResult(candidate);
  return validation.ok ? validation.result : null;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const object = record(value);
  if (
    Object.keys(object).length > 0 ||
    (typeof value === "object" && value !== null)
  ) {
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

export function differingJsonPaths(
  left: unknown,
  right: unknown,
  prefix = "",
  limit = 12,
): string[] {
  if (canonicalJson(left) === canonicalJson(right)) return [];
  if (limit <= 0) return [];
  if (Array.isArray(left) && Array.isArray(right)) {
    const paths: string[] = [];
    for (
      let index = 0;
      index < Math.max(left.length, right.length);
      index += 1
    ) {
      paths.push(
        ...differingJsonPaths(
          left[index],
          right[index],
          `${prefix}[${index}]`,
          limit - paths.length,
        ),
      );
      if (paths.length >= limit) break;
    }
    return paths.length > 0 ? paths : [prefix || "result"];
  }
  const leftRecord = record(left);
  const rightRecord = record(right);
  if (
    typeof left === "object" &&
    left !== null &&
    typeof right === "object" &&
    right !== null &&
    !Array.isArray(left) &&
    !Array.isArray(right)
  ) {
    const paths: string[] = [];
    const keys = [
      ...new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]),
    ].sort();
    for (const key of keys) {
      paths.push(
        ...differingJsonPaths(
          leftRecord[key],
          rightRecord[key],
          prefix ? `${prefix}.${key}` : key,
          limit - paths.length,
        ),
      );
      if (paths.length >= limit) break;
    }
    return paths.length > 0 ? paths : [prefix || "result"];
  }
  return [prefix || "result"];
}

function finishToolSpec(): Record<string, unknown> {
  return {
    name: CODEX_COMPLETION_TOOL_NAME,
    description: PRP_COMPLETION_TOOL_DESCRIPTION,
    inputSchema: CODEX_RESULT_PROVIDER_INPUT_SCHEMA,
  };
}

function blockToolSpec(): Record<string, unknown> {
  return {
    name: CODEX_BLOCK_TOOL_NAME,
    description: PRP_BLOCK_TOOL_DESCRIPTION,
    inputSchema: CODEX_BLOCK_RESULT_PROVIDER_INPUT_SCHEMA,
  };
}

export function codexSemanticToolSpecs(): readonly Readonly<
  Record<string, unknown>
>[] {
  return [finishToolSpec(), blockToolSpec()];
}

export function dynamicToolResponse(value: unknown): Record<string, unknown> {
  return {
    success: true,
    contentItems: [
      {
        type: "inputText",
        text: typeof value === "string" ? value : JSON.stringify(value),
      },
    ],
  };
}
