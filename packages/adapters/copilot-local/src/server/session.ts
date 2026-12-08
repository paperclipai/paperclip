import type { AdapterSessionCodec } from "@paperclipai/adapter-utils";
import { parseObject } from "@paperclipai/adapter-utils/server-utils";
import { workspaceSessionCodec } from "@paperclipai/adapter-utils/workspace-session-codec";
import { readSavedCopilotUsage, type CopilotUsageReport } from "./usage.js";

export interface CopilotSessionScope {
  cwd: string;
  workspaceId: string | null;
  repoUrl: string | null;
  repoRef: string | null;
  remoteExecution: Record<string, unknown> | null;
}

const USAGE_TOTALS_KEY = "usageTotals";

export function copilotSessionParams(
  sessionId: string,
  scope: CopilotSessionScope,
  usageTotals: CopilotUsageReport | null,
): Record<string, unknown> {
  return {
    sessionId,
    cwd: scope.cwd,
    ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
    ...(scope.repoUrl ? { repoUrl: scope.repoUrl } : {}),
    ...(scope.repoRef ? { repoRef: scope.repoRef } : {}),
    ...(scope.remoteExecution ? { remoteExecution: scope.remoteExecution } : {}),
    ...(usageTotals ? { [USAGE_TOTALS_KEY]: usageTotals } : {}),
  };
}

export function savedSessionUsage(sessionParams: unknown): CopilotUsageReport | null {
  return readSavedCopilotUsage(parseObject(sessionParams)[USAGE_TOTALS_KEY]);
}

function keepSavedUsage(normalized: Record<string, unknown> | null, source: unknown): Record<string, unknown> | null {
  const usageTotals = savedSessionUsage(source);
  return normalized && usageTotals ? { ...normalized, [USAGE_TOTALS_KEY]: usageTotals } : normalized;
}

export const copilotSessionCodec: AdapterSessionCodec = {
  deserialize: (raw) => keepSavedUsage(workspaceSessionCodec.deserialize(raw), raw),
  serialize: (params) => keepSavedUsage(workspaceSessionCodec.serialize(params), params),
  getDisplayId: (params) => workspaceSessionCodec.getDisplayId?.(params) ?? null,
};
