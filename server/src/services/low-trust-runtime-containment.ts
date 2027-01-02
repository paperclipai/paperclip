import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { adapterSupportsRemoteManagedEnvironments } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { LOW_TRUST_EXTERNAL_PROVIDER_UNSUPPORTED_CODE } from "./low-trust-external-provider-reason.js";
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
  if (issueId === rootIssueId) return true;
  // One bounded query keeps this aligned with authorization's ancestry check
  // and avoids per-parent round trips while a caller holds the task lock.
  const rows = await db.execute(sql`
    WITH RECURSIVE ancestors(id, parent_id, depth) AS (
      SELECT id, parent_id, 0
      FROM issues
      WHERE company_id = ${companyId}
        AND id = ${issueId}
      UNION ALL
      SELECT parent.id, parent.parent_id, ancestors.depth + 1
      FROM issues parent
      JOIN ancestors ON parent.id = ancestors.parent_id
      WHERE parent.company_id = ${companyId}
        AND ancestors.depth < ${LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH - 1}
    )
    SELECT EXISTS(SELECT 1 FROM ancestors WHERE id = ${rootIssueId}) AS is_descendant
  `);
  const first = Array.isArray(rows) ? rows[0] : null;
  return Boolean(first && typeof first === "object" && (first as Record<string, unknown>).is_descendant === true);
}

async function issueIdIsPrivateDescendantOfAny(
  db: Db,
  issueId: string,
  ancestorIds: readonly string[],
  companyId: string,
) {
  const uniqueAncestorIds = [...new Set(ancestorIds.filter((id) => id && id !== issueId))];
  if (uniqueAncestorIds.length === 0) return false;
  const rows = await db.execute(sql`
    WITH RECURSIVE ancestors(id, parent_id, privacy_parent_issue_id, depth) AS (
      SELECT id, parent_id, privacy_parent_issue_id, 0
      FROM issues
      WHERE company_id = ${companyId}
        AND id = ${issueId}
        AND (visibility = 'private' OR privacy_root_issue_id IS NOT NULL)
      UNION ALL
      SELECT parent.id, parent.parent_id, parent.privacy_parent_issue_id, ancestors.depth + 1
      FROM issues parent
      JOIN ancestors
        ON parent.id = COALESCE(ancestors.privacy_parent_issue_id, ancestors.parent_id)
      WHERE parent.company_id = ${companyId}
        AND (parent.visibility = 'private' OR parent.privacy_root_issue_id IS NOT NULL)
        AND ancestors.depth < ${LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH - 1}
    )
    SELECT EXISTS(
      SELECT 1 FROM ancestors
      WHERE id = ANY(${sql.param(uniqueAncestorIds)}::uuid[])
    ) AS is_descendant
  `);
  const first = Array.isArray(rows) ? rows[0] : null;
  return Boolean(first && typeof first === "object" && (first as Record<string, unknown>).is_descendant === true);
}

/** Whether the boundary itself covers the task, without any human-directed exception. */
export async function issueWithinResolvedLowTrustBoundary(input: {
  db?: Db;
  boundary: Extract<TrustPresetResolution, { kind: "low_trust_review" }>["boundary"];
  issue: { companyId: string; id?: string | null; projectId?: string | null };
}) {
  if (isIssueWithinLowTrustBoundary(input.boundary, input.issue)) return true;
  if (!input.db || !input.issue.id) return false;
  if (input.boundary.rootIssueId) {
    if (await issueIdIsDescendantOf(input.db, input.issue.id, input.boundary.rootIssueId, input.boundary.companyId)) {
      return true;
    }
  }
  if (input.boundary.issueIds?.length) {
    if (await issueIdIsPrivateDescendantOfAny(input.db, input.issue.id, input.boundary.issueIds, input.boundary.companyId)) {
      return true;
    }
  }
  return false;
}

export function isLowTrustIsolatedEnvironmentDriver(
  driver: string | null | undefined,
  adapterType?: string | null,
): boolean {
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
  throw unprocessable("Low-trust execution requires an isolated remote sandbox execution target.", {
    code: "low_trust_requires_sandbox_environment",
  });
}

export async function assertLowTrustWorkspaceIsolation(input: {
  db?: Db;
  resolution: TrustPresetResolution;
  /**
   * The run executes on an external provider (Dot, Grok Bot, Duet, Muse or a
   * provider API placement). Paperclip only runs a controller for it and
   * cannot place the provider inside a sandbox or an isolated workspace.
   */
  externalProvider?: boolean;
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

  // Workspace selection is always off for external providers, so the
  // isolated-workspace setting cannot satisfy this run. Name the real conflict.
  if (input.externalProvider) {
    throw unprocessable(
      "Low-trust execution is not available for agents that run on an external provider. " +
        "Paperclip cannot run an external provider in a sandbox environment. Change this agent's trust preset, " +
        "or assign the task to an agent that runs in a sandbox environment.",
      { code: LOW_TRUST_EXTERNAL_PROVIDER_UNSUPPORTED_CODE },
    );
  }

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
    !(await issueWithinResolvedLowTrustBoundary({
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
    throw unprocessable("Low-trust execution requires a sandbox environment or Paperclip Runner plugin environment driver.", {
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
