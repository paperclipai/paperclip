import { describe, expect, it } from "vitest";
import {
  agentPermissionsSchema,
  type LowTrustBoundary,
  LOW_TRUST_REVIEW_RAW_OUTPUT_DISPOSITION,
  LOW_TRUST_REVIEW_PRESET,
} from "@paperclipai/shared";
import { normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { NON_RETRYABLE_PREFLIGHT_FAILURE_CODES } from "../services/heartbeat/run-lifecycle.js";
import { PERMANENT_FAILURE_CODES } from "../services/continuation-cause.js";
import {
  isIssueWithinLowTrustBoundary,
  isRoutineTriggerableForTrust,
  resolveCoreTrustPreset,
} from "../services/trust-preset-resolver.js";

const companyId = "11111111-1111-4111-8111-111111111111";
const otherCompanyId = "22222222-2222-4222-8222-222222222222";
const projectA = "33333333-3333-4333-8333-333333333333";
const projectB = "44444444-4444-4444-8444-444444444444";
const projectC = "55555555-5555-4555-8555-555555555555";
const rootIssueId = "66666666-6666-4666-8666-666666666666";
const issueA = "77777777-7777-4777-8777-777777777777";
const issueB = "88888888-8888-4888-8888-888888888888";
const issueC = "99999999-9999-4999-8999-999999999999";
const agentA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const agentB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function lowTrustBoundary(input: Partial<Omit<LowTrustBoundary, "mode">>): LowTrustBoundary {
  return {
    mode: LOW_TRUST_REVIEW_PRESET,
    companyId,
    ...input,
  };
}

function boundaryPolicy(boundary: ReturnType<typeof lowTrustBoundary>) {
  return {
    authorizationPolicy: {
      trustBoundary: boundary,
    },
  };
}

describe("resolveCoreTrustPreset", () => {
  it("defaults to standard with no boundary", () => {
    const result = resolveCoreTrustPreset({
      companyId,
      agent: { companyId, permissions: { canCreateAgents: false } },
    });

    expect(result).toMatchObject({
      kind: "standard",
      preset: "standard",
      boundary: null,
    });
  });

  it("intersects organizational and workspace-source project restrictions", () => {
    const organization = { companyId, executionWorkspacePolicy: boundaryPolicy(lowTrustBoundary({ projectIds: [projectA, projectB], allowedToolClasses: ["git.read", "tests.local"] })) };
    const source = { companyId, executionWorkspacePolicy: boundaryPolicy(lowTrustBoundary({ projectIds: [projectB, projectC], allowedToolClasses: ["git.read"] })) };
    expect(resolveCoreTrustPreset({ companyId, project: organization })).toMatchObject({ kind: "low_trust_review" });
    expect(resolveCoreTrustPreset({ companyId, workspaceSourceProject: source })).toMatchObject({ kind: "low_trust_review" });
    expect(resolveCoreTrustPreset({ companyId, project: organization, workspaceSourceProject: source })).toMatchObject({
      kind: "low_trust_review", boundary: { projectIds: [projectB], allowedToolClasses: ["git.read"] },
    });
    expect(resolveCoreTrustPreset({ companyId, project: organization,
      workspaceSourceProject: { companyId, executionWorkspacePolicy: boundaryPolicy(lowTrustBoundary({ projectIds: [projectC] })) },
    })).toMatchObject({ kind: "denied", reason: "missing_low_trust_boundary_scope" });
  });

  it("intersects low-trust agent, project, and issue policy boundaries", () => {
    const result = resolveCoreTrustPreset({
      companyId,
      agent: {
        companyId,
        permissions: {
          trustPreset: LOW_TRUST_REVIEW_PRESET,
          authorizationPolicy: {
            managedBy: "core-trust-preset",
            trustBoundary: lowTrustBoundary({
              projectIds: [projectA, projectB],
              rootIssueId,
              issueIds: [issueA, issueB],
              allowedAgentIds: [agentA, agentB],
              allowedToolClasses: ["git.read", "tests.local"],
            }),
          },
        },
      },
      project: {
        companyId,
        executionWorkspacePolicy: boundaryPolicy(lowTrustBoundary({
          projectIds: [projectB, projectC],
          issueIds: [issueB, issueC],
          allowedAgentIds: [agentB],
          allowedToolClasses: ["git.read"],
        })),
      },
      issue: {
        companyId,
        executionPolicy: {
          authorizationPolicy: {
            trustBoundary: lowTrustBoundary({
              issueIds: [issueB],
              allowedToolClasses: ["git.read", "github.pr.read"],
            }),
          },
        },
      },
    });

    expect(result.kind).toBe("low_trust_review");
    if (result.kind !== "low_trust_review") throw new Error("expected low-trust result");
    expect(result.boundary).toMatchObject({
      companyId,
      mode: LOW_TRUST_REVIEW_PRESET,
      rootIssueId,
      projectIds: [projectB],
      issueIds: [issueB],
      allowedAgentIds: [agentB],
      allowedToolClasses: ["git.read"],
    });
    expect(isIssueWithinLowTrustBoundary(result.boundary, { companyId, id: issueB, projectId: projectB })).toBe(true);
    expect(isIssueWithinLowTrustBoundary(result.boundary, { companyId, id: issueC, projectId: projectC })).toBe(false);
  });

  it("fails closed for unknown presets", () => {
    const result = resolveCoreTrustPreset({
      companyId,
      agent: {
        companyId,
        permissions: {
          trustPreset: "trusted_but_weird",
        },
      },
    });

    expect(result).toMatchObject({
      kind: "denied",
      reason: "unsupported_trust_preset",
      source: "agent",
    });
  });

  it("fails closed when low-trust has no concrete project or issue scope", () => {
    const result = resolveCoreTrustPreset({
      companyId,
      agent: {
        companyId,
        permissions: {
          trustPreset: LOW_TRUST_REVIEW_PRESET,
          authorizationPolicy: {
            trustBoundary: lowTrustBoundary({ allowedToolClasses: ["git.read"] }),
          },
        },
      },
    });

    expect(result).toMatchObject({
      kind: "denied",
      reason: "missing_low_trust_boundary_scope",
    });
  });

  it("denies cross-company policy sources and boundaries", () => {
    const sourceMismatch = resolveCoreTrustPreset({
      companyId,
      project: {
        companyId: otherCompanyId,
        executionWorkspacePolicy: boundaryPolicy(lowTrustBoundary({ projectIds: [projectA] })),
      },
    });
    expect(sourceMismatch).toMatchObject({
      kind: "denied",
      reason: "cross_company_boundary",
      source: "project",
    });

    const boundaryMismatch = resolveCoreTrustPreset({
      companyId,
      issue: {
        companyId,
        executionPolicy: {
          authorizationPolicy: {
            trustBoundary: {
              mode: LOW_TRUST_REVIEW_PRESET,
              companyId: otherCompanyId,
              rootIssueId,
            },
          },
        },
      },
    });
    expect(boundaryMismatch).toMatchObject({
      kind: "denied",
      reason: "cross_company_boundary",
      source: "issue",
    });
  });

  it("normalizes and preserves trust policy JSON alongside existing policy data", () => {
    const permissions = agentPermissionsSchema.parse({
      canCreateAgents: false,
      trustPreset: LOW_TRUST_REVIEW_PRESET,
      authorizationPolicy: {
        managedBy: "ee-permissions",
        customEeField: { mode: "visualized" },
        trustBoundary: lowTrustBoundary({ rootIssueId }),
      },
    });
    expect(permissions.authorizationPolicy?.customEeField).toEqual({ mode: "visualized" });

    const executionPolicy = normalizeIssueExecutionPolicy({
      reviewPreset: {
        id: LOW_TRUST_REVIEW_PRESET,
        version: 1,
        rawOutputDisposition: LOW_TRUST_REVIEW_RAW_OUTPUT_DISPOSITION,
      },
      authorizationPolicy: {
        managedBy: "core-trust-preset",
        trustBoundary: lowTrustBoundary({ rootIssueId }),
      },
    });

    expect(executionPolicy).toMatchObject({
      stages: [],
      reviewPreset: {
        id: LOW_TRUST_REVIEW_PRESET,
        rawOutputDisposition: LOW_TRUST_REVIEW_RAW_OUTPUT_DISPOSITION,
      },
      authorizationPolicy: {
        managedBy: "core-trust-preset",
        trustBoundary: { rootIssueId },
      },
    });
  });

  it("classifies missing_low_trust_boundary_scope as a non-retryable preflight and permanent failure", () => {
    expect(NON_RETRYABLE_PREFLIGHT_FAILURE_CODES.has("missing_low_trust_boundary_scope")).toBe(true);
    expect((PERMANENT_FAILURE_CODES as readonly string[]).includes("missing_low_trust_boundary_scope")).toBe(true);
  });

  it("allows low-trust agents to trigger a routine iff they are already assigned and have boundary project access", () => {
    const otherAgent = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const standard = resolveCoreTrustPreset({ companyId });
    const lowTrust = resolveCoreTrustPreset({
      companyId,
      agent: {
        companyId,
        permissions: boundaryPolicy(lowTrustBoundary({ projectIds: [projectA] })),
      },
    });
    const denied = resolveCoreTrustPreset({
      companyId,
      agent: { companyId, permissions: { trustPreset: LOW_TRUST_REVIEW_PRESET } },
    });

    expect(isRoutineTriggerableForTrust(standard, agentA, { assigneeAgentId: otherAgent, projectId: null })).toBe(true);
    expect(isRoutineTriggerableForTrust(denied, agentA, { assigneeAgentId: agentA, projectId: projectA })).toBe(false);
    expect(isRoutineTriggerableForTrust(lowTrust, null, { assigneeAgentId: agentA, projectId: projectA })).toBe(false);

    // Own routine with allowed project: allowed.
    expect(isRoutineTriggerableForTrust(lowTrust, agentA, { assigneeAgentId: agentA, projectId: projectA })).toBe(true);
    expect(
      isRoutineTriggerableForTrust(
        lowTrust,
        agentA,
        { assigneeAgentId: agentA, projectId: projectA },
        { assigneeAgentId: agentA, projectId: projectA },
      ),
    ).toBe(true);

    // Own routine without project access or with null project: denied.
    expect(isRoutineTriggerableForTrust(lowTrust, agentA, { assigneeAgentId: agentA, projectId: projectB })).toBe(false);
    expect(isRoutineTriggerableForTrust(lowTrust, agentA, { assigneeAgentId: agentA, projectId: null })).toBe(false);
    expect(
      isRoutineTriggerableForTrust(
        lowTrust,
        agentA,
        { assigneeAgentId: agentA, projectId: null },
        { projectId: projectA },
      ),
    ).toBe(false);

    // Another agent's routine even with allowed project: denied.
    expect(isRoutineTriggerableForTrust(lowTrust, agentA, { assigneeAgentId: otherAgent, projectId: projectA })).toBe(false);
    expect(isRoutineTriggerableForTrust(lowTrust, agentA, { assigneeAgentId: null, projectId: projectA })).toBe(false);

    // Overriding assignee or project outside allowed scope: denied.
    expect(
      isRoutineTriggerableForTrust(
        lowTrust,
        agentA,
        { assigneeAgentId: agentA, projectId: projectA },
        { assigneeAgentId: otherAgent },
      ),
    ).toBe(false);
    expect(
      isRoutineTriggerableForTrust(
        lowTrust,
        agentA,
        { assigneeAgentId: agentA, projectId: projectA },
        { projectId: projectB },
      ),
    ).toBe(false);

    // Workspace overrides are rejected for low-trust callers (prevents cross-project workspace/branch leaks).
    expect(
      isRoutineTriggerableForTrust(
        lowTrust,
        agentA,
        { assigneeAgentId: agentA, projectId: projectA },
        { executionWorkspaceId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
      ),
    ).toBe(false);
    expect(
      isRoutineTriggerableForTrust(
        lowTrust,
        agentA,
        { assigneeAgentId: agentA, projectId: projectA },
        { projectWorkspaceId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" },
      ),
    ).toBe(false);
    expect(
      isRoutineTriggerableForTrust(
        lowTrust,
        agentA,
        { assigneeAgentId: agentA, projectId: projectA },
        { executionWorkspacePreference: "shared_workspace" },
      ),
    ).toBe(false);
    expect(
      isRoutineTriggerableForTrust(
        lowTrust,
        agentA,
        { assigneeAgentId: agentA, projectId: projectA },
        { executionWorkspaceSettings: { mode: "isolated_workspace" } },
      ),
    ).toBe(false);
    expect(
      isRoutineTriggerableForTrust(
        standard,
        agentA,
        { assigneeAgentId: agentA, projectId: projectA },
        { executionWorkspaceId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
      ),
    ).toBe(true);
  });
});
