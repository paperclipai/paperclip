import { describe, expect, it } from "vitest";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import {
  resolveCoordinatedTaskCreateTrustFields,
  type CoordinatedTaskTrustContext,
} from "../services/coordination/task-trust.js";

describe("resolveCoordinatedTaskCreateTrustFields", () => {
  it("intersects creator run-bound project and target project trust boundaries so neither widens the other", () => {
    const companyId = "00000000-0000-4000-8000-000000000001";
    const agentId = "00000000-0000-4000-8000-000000000002";
    const otherAgentId = "00000000-0000-4000-8000-000000000003";
    const runId = "00000000-0000-4000-8000-000000000004";
    const creatorProjectId = "00000000-0000-4000-8000-000000000010";
    const targetProjectId = "00000000-0000-4000-8000-000000000020";
    const extraProjectId = "00000000-0000-4000-8000-000000000030";

    const context: CoordinatedTaskTrustContext = {
      companyId,
      agentId,
      runId,
      actorTrustPreset: undefined,
      agent: { companyId, permissions: {} },
      run: { companyId, executionPolicy: null },
      runBoundIssue: {
        companyId,
        projectId: creatorProjectId,
        executionPolicy: null,
      },
      projectPolicyById: new Map([
        [
          creatorProjectId,
          {
            id: creatorProjectId,
            companyId,
            executionWorkspacePolicy: {
              authorizationPolicy: {
                trustPreset: LOW_TRUST_REVIEW_PRESET,
                trustBoundary: {
                  mode: LOW_TRUST_REVIEW_PRESET,
                  companyId,
                  projectIds: [creatorProjectId, targetProjectId],
                  allowedAgentIds: [agentId],
                },
              },
            },
          },
        ],
        [
          targetProjectId,
          {
            id: targetProjectId,
            companyId,
            executionWorkspacePolicy: {
              authorizationPolicy: {
                trustPreset: LOW_TRUST_REVIEW_PRESET,
                trustBoundary: {
                  mode: LOW_TRUST_REVIEW_PRESET,
                  companyId,
                  projectIds: [targetProjectId, extraProjectId],
                  allowedAgentIds: [agentId, otherAgentId],
                },
              },
            },
          },
        ],
      ]),
    };

    const result = resolveCoordinatedTaskCreateTrustFields(context, targetProjectId);
    expect(result).toBeDefined();
    expect(result?.sourceTrust.disposition).toBe("quarantined");
    const authPolicy = (
      result?.executionPolicy as {
        authorizationPolicy?: {
          trustPreset?: string;
          trustBoundary?: { projectIds?: string[]; allowedAgentIds?: string[] };
        };
      }
    )?.authorizationPolicy;
    expect(authPolicy?.trustPreset).toBe(LOW_TRUST_REVIEW_PRESET);
    expect(authPolicy?.trustBoundary?.projectIds).toEqual([targetProjectId]);
    expect(authPolicy?.trustBoundary?.allowedAgentIds).toEqual([agentId]);
  });
});
