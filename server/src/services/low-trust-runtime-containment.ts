import { existsSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issues } from "@paperclipai/db";
import { adapterSupportsRemoteManagedEnvironments } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import type { TrustPresetResolution } from "./trust-preset-resolver.js";
import {
  LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH,
  isIssueWithinLowTrustBoundary,
} from "./trust-preset-resolver.js";

export const LOW_TRUST_RUNTIME_MANAGEMENT_TOOL_CLASS = "runtime.manage";

export function isLowTrustRuntimeManagementAllowed(resolution: TrustPresetResolution) {
  return resolution.kind === "low_trust_review" &&
    (resolution.boundary.allowedToolClasses ?? []).includes(LOW_TRUST_RUNTIME_MANAGEMENT_TOOL_CLASS);
}

async function issueIdIsDescendantOf(db: Db, issueId: string, rootIssueId: string, companyId: string) {
  let cursor: string | null = issueId;
  // Keep the runtime preflight aligned with authorization while bounding DB work.
  for (let depth = 0; cursor && depth < LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH; depth += 1) {
    if (cursor === rootIssueId) return true;
    const row: { id: string; companyId: string; parentId: string | null } | null = await db
      .select({ id: issues.id, companyId: issues.companyId, parentId: issues.parentId })
      .from(issues)
      .where(eq(issues.id, cursor))
      .then((rows) => rows[0] ?? null);
    if (!row || row.companyId !== companyId) return false;
    cursor = row.parentId;
  }
  return false;
}

async function workspaceIssueWithinLowTrustBoundary(input: {
  db?: Db;
  boundary: Extract<TrustPresetResolution, { kind: "low_trust_review" }>["boundary"];
  issue: { companyId: string; id?: string | null; projectId?: string | null };
}) {
  if (isIssueWithinLowTrustBoundary(input.boundary, input.issue)) return true;
  if (!input.db || !input.issue.id || !input.boundary.rootIssueId) return false;
  return issueIdIsDescendantOf(input.db, input.issue.id, input.boundary.rootIssueId, input.boundary.companyId);
}

export function lowTrustLocalSandboxAvailable(adapterType: string | null | undefined): boolean {
  return adapterType === "paperclip_runner" && process.platform === "linux" && existsSync("/usr/bin/bwrap");
}

export function assertLowTrustLocalSandboxSupported(config: Record<string, unknown>, env: Record<string, unknown>) {
  const baseUrl = typeof env.ANTHROPIC_BASE_URL === "string" ? env.ANTHROPIC_BASE_URL.trim().replace(/\/+$/, "")
    : env.ANTHROPIC_BASE_URL === undefined ? "" : "bound";
  const unsupported = [
    ...(config.provider === "acpx" && (config.acpxAgent ?? "claude") === "claude" ? [] : ["a provider other than Claude"]),
    ...(config.homeMode === "preconfigured" ? ["homeMode preconfigured"] : []),
    ...(baseUrl && baseUrl !== "https://api.anthropic.com" ? ["a custom ANTHROPIC_BASE_URL"] : []),
    ...(["", "0", "false"].includes(String(env.CLAUDE_CODE_USE_BEDROCK ?? "").trim().toLowerCase()) ? [] : ["Bedrock"]),
  ];
  if (unsupported.length) {
    throw unprocessable(`A low-trust Paperclip Runner run on this host cannot use ${unsupported.join(", ")}.`, {
      code: "low_trust_local_sandbox_unsupported",
    });
  }
}

export function isLowTrustIsolatedEnvironmentDriver(
  driver: string | null | undefined,
  adapterType?: string | null,
): boolean {
  if (driver === "local") return lowTrustLocalSandboxAvailable(adapterType);
  if (driver === "sandbox") {
    return adapterType ? adapterSupportsRemoteManagedEnvironments(adapterType) : true;
  }
  if (driver === "plugin") {
    return adapterType === "paperclip_runner";
  }
  return false;
}

export function assertLowTrustExecutionTarget(input: {
  resolution: TrustPresetResolution;
  executionTarget: { kind: string; transport?: string } | null | undefined;
  adapterType?: string | null;
}) {
  if (input.resolution.kind === "denied") {
    throw unprocessable(input.resolution.detail, {
      code: input.resolution.reason,
      source: input.resolution.source,
    });
  }
  if (input.resolution.kind !== "low_trust_review") return;
  if (input.executionTarget?.kind === "remote" && input.executionTarget.transport === "sandbox") {
    return;
  }
  if ((input.executionTarget ?? { kind: "local" }).kind === "local" && lowTrustLocalSandboxAvailable(input.adapterType)) {
    return;
  }
  throw unprocessable("Low-trust execution requires an isolated remote sandbox execution target, or a Paperclip Runner on a Linux host with bubblewrap.", {
    code: "low_trust_requires_sandbox_environment",
  });
}

export async function assertLowTrustWorkspaceIsolation(input: {
  db?: Db;
  resolution: TrustPresetResolution;
  isolatedWorkspacesEnabled: boolean;
  effectiveExecutionWorkspaceMode: string | null | undefined;
  selectedEnvironmentDriver: string | null | undefined;
  adapterType?: string | null;
  issue: { companyId: string; id?: string | null; projectId?: string | null } | null;
}) {
  if (input.resolution.kind === "denied") {
    throw unprocessable(input.resolution.detail, {
      code: input.resolution.reason,
      source: input.resolution.source,
    });
  }
  if (input.resolution.kind !== "low_trust_review") return;

  if (!input.isolatedWorkspacesEnabled) {
    throw unprocessable("Low-trust execution requires isolated workspaces to be enabled.", {
      code: "low_trust_isolation_unavailable",
    });
  }
  if (input.effectiveExecutionWorkspaceMode !== "isolated_workspace") {
    throw unprocessable("Low-trust execution requires an isolated execution workspace.", {
      code: "low_trust_requires_isolated_workspace",
    });
  }
  if (
    !input.issue ||
    !(input.resolution.humanDirectedIssueId && input.issue.companyId === input.resolution.boundary.companyId &&
      input.issue.id === input.resolution.humanDirectedIssueId) &&
    !(await workspaceIssueWithinLowTrustBoundary({
      db: input.db,
      boundary: input.resolution.boundary,
      issue: input.issue,
    }))
  ) {
    throw unprocessable("Low-trust execution issue is outside the active trust boundary.", {
      code: "low_trust_boundary_mismatch",
    });
  }
  if (!isLowTrustIsolatedEnvironmentDriver(input.selectedEnvironmentDriver, input.adapterType)) {
    throw unprocessable("Low-trust execution requires a sandbox environment, a Paperclip Runner plugin environment driver, or a Paperclip Runner on a Linux host with bubblewrap.", {
      code: "low_trust_requires_sandbox_environment",
    });
  }
}

export function assertLowTrustRuntimeServicesAllowed(input: {
  resolution: TrustPresetResolution;
  runtimeServiceCount: number;
}) {
  if (input.resolution.kind === "denied") {
    throw unprocessable(input.resolution.detail, {
      code: input.resolution.reason,
      source: input.resolution.source,
    });
  }
  if (input.resolution.kind !== "low_trust_review") return;
  if (input.runtimeServiceCount === 0) return;
  if (isLowTrustRuntimeManagementAllowed(input.resolution)) return;
  throw unprocessable("Low-trust execution cannot start runtime services unless the boundary grants runtime.manage.", {
    code: "low_trust_runtime_services_denied",
  });
}
