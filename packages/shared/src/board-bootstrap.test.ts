import { describe, expect, it } from "vitest";
import { readBoardBootstrap } from "./board-bootstrap.js";

function makeCompanyPayload(overrides: Record<string, unknown> = {}) {
  return {
    id: "company-1",
    name: "Acme Co",
    description: null,
    status: "active",
    pauseReason: null,
    pausedAt: null,
    issuePrefix: "ACM",
    issueCounter: 1,
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    defaultResponsibleUserId: null,
    defaultDecisionOwnerUserId: null,
    budgetOwnerUserId: null,
    requireBoardApprovalForNewAgents: false,
    interactionResolverGovernance: {},
    feedbackDataSharingEnabled: false,
    feedbackDataSharingConsentAt: null,
    feedbackDataSharingConsentByUserId: null,
    feedbackDataSharingTermsVersion: null,
    logoAssetId: null,
    logoUrl: null,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    ...overrides,
  };
}

describe("readBoardBootstrap", () => {
  it("preserves aiBillingPolicy, stopReason, and stoppedAt on bootstrapped companies", () => {
    const stoppedAt = "2026-12-28T12:34:56.000Z";
    const parsed = readBoardBootstrap(
      {
        userId: "user-1",
        companies: [
          makeCompanyPayload({
            aiBillingPolicy: "subscription_only",
            stopReason: "Runaway loop",
            stoppedAt,
          }),
        ],
        boardAccess: {
          userId: "user-1",
          isInstanceAdmin: false,
          companyIds: ["company-1"],
        },
      },
      "user-1",
    );

    expect(parsed).toBeDefined();
    expect(parsed?.companies[0]?.aiBillingPolicy).toBe("subscription_only");
    expect(parsed?.companies[0]?.stopReason).toBe("Runaway loop");
    expect(parsed?.companies[0]?.stoppedAt).toEqual(new Date(stoppedAt));
  });

  it("preserves null stop fields and allow_paid policy when explicitly present", () => {
    const parsed = readBoardBootstrap(
      {
        userId: "user-1",
        companies: [
          makeCompanyPayload({
            aiBillingPolicy: "allow_paid",
            stopReason: null,
            stoppedAt: null,
          }),
        ],
        boardAccess: {
          userId: "user-1",
          isInstanceAdmin: false,
          companyIds: ["company-1"],
        },
      },
      "user-1",
    );

    expect(parsed?.companies[0]?.aiBillingPolicy).toBe("allow_paid");
    expect(parsed?.companies[0]?.stopReason).toBeNull();
    expect(parsed?.companies[0]?.stoppedAt).toBeNull();
  });

  it("still accepts bootstrap company snapshots when optional policy and stop fields are absent", () => {
    const parsed = readBoardBootstrap(
      {
        userId: "user-1",
        companies: [makeCompanyPayload()],
        boardAccess: {
          userId: "user-1",
          isInstanceAdmin: false,
          companyIds: ["company-1"],
        },
      },
      "user-1",
    );

    expect(parsed).toBeDefined();
    expect(parsed?.companies[0]?.id).toBe("company-1");
    expect(parsed?.companies[0]?.aiBillingPolicy).toBeUndefined();
  });
});
