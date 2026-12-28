import { describe, expect, it } from "vitest";
import {
  instanceExperimentalSettingsSchema,
  patchInstanceExperimentalSettingsSchema,
  instanceExperimentalSettingsWithManagedSchema,
  instanceGeneralSettingsSchema,
  patchInstanceGeneralSettingsSchema,
} from "./instance.js";

describe("instance general settings validators", () => {
  it("defaults the remote MCP response size limit to 1,000,000 bytes", () => {
    expect(instanceGeneralSettingsSchema.parse({}).maxRemoteMcpResponseBytes).toBe(1_000_000);
    expect(patchInstanceGeneralSettingsSchema.parse({})).not.toHaveProperty("maxRemoteMcpResponseBytes");
  });

  it("accepts a remote MCP response size limit from 262,144 to 10,000,000 bytes", () => {
    for (const value of [262_144, 1_000_000, 2_500_000, 10_000_000]) {
      expect(patchInstanceGeneralSettingsSchema.parse({ maxRemoteMcpResponseBytes: value })).toEqual({ maxRemoteMcpResponseBytes: value });
    }
  });

  it("rejects a remote MCP response size limit out of range or not a whole number", () => {
    for (const value of [262_143, 10_000_001, 0, -1, 1_000_000.5, "1000000", null, Number.NaN]) {
      expect(patchInstanceGeneralSettingsSchema.safeParse({ maxRemoteMcpResponseBytes: value }).success).toBe(false);
    }
  });
});

describe("instance experimental settings validators", () => {
  it("defaults legacy composer submission off and accepts only explicit boolean patches", () => {
    expect(instanceExperimentalSettingsSchema.parse({}).enableLegacyComposerSubmit).toBe(false);
    expect(patchInstanceExperimentalSettingsSchema.parse({})).not.toHaveProperty("enableLegacyComposerSubmit");
    for (const enabled of [true, false]) {
      expect(patchInstanceExperimentalSettingsSchema.parse({ enableLegacyComposerSubmit: enabled })).toEqual({ enableLegacyComposerSubmit: enabled });
    }
    expect(patchInstanceExperimentalSettingsSchema.safeParse({ enableLegacyComposerSubmit: "true" }).success).toBe(false);
  });
  it("keeps Notebook disabled by default and accepts only explicit boolean rollout values", () => {
    expect(instanceExperimentalSettingsSchema.parse({ enableApps: true }).enablePaperclipNotebook).toBe(false);
    expect(patchInstanceExperimentalSettingsSchema.parse({})).toEqual({});
    for (const enabled of [true, false]) {
      expect(patchInstanceExperimentalSettingsSchema.parse({ enablePaperclipNotebook: enabled })).toEqual({ enablePaperclipNotebook: enabled });
      expect(instanceExperimentalSettingsWithManagedSchema.parse({ enablePaperclipNotebook: enabled,
        managedKeys: { enablePaperclipNotebook: { managed: true, managedBy: "paperclip-cloud" } },
      }).enablePaperclipNotebook).toBe(enabled);
    }
    expect(patchInstanceExperimentalSettingsSchema.safeParse({ enablePaperclipNotebook: "true" }).success).toBe(false);
  });
  it("strips retired compatibility flags from experimental settings patches", () => {
    expect(
      patchInstanceExperimentalSettingsSchema.parse({
        enableGitHubReviewBots: false,
        enableMemoryConnectors: false,
        enableDreamdataConnector: false,
        enableSummaries: true,
        enableDecisions: true,
      }),
    ).toEqual({});
  });
  it("defaults chat connectors off independently of Apps and accepts only explicit boolean patches", () => {
    expect(instanceExperimentalSettingsSchema.parse({}).enableChatConnectors).toBe(false);
    expect(instanceExperimentalSettingsSchema.parse({ enableApps: true }).enableChatConnectors).toBe(false);
    expect(patchInstanceExperimentalSettingsSchema.parse({ enableChatConnectors: true }))
      .toEqual({ enableChatConnectors: true });
    expect(patchInstanceExperimentalSettingsSchema.parse({ enableChatConnectors: false }))
      .toEqual({ enableChatConnectors: false });
    expect(patchInstanceExperimentalSettingsSchema.safeParse({ enableChatConnectors: "true" }).success).toBe(false);
  });
  it("defaults Microsoft Teams Bot off independently of Chat connectors and accepts only explicit boolean patches", () => {
    expect(instanceExperimentalSettingsSchema.parse({}).enableMicrosoftTeamsBot).toBe(false);
    expect(instanceExperimentalSettingsSchema.parse({ enableChatConnectors: true }).enableMicrosoftTeamsBot).toBe(false);
    expect(patchInstanceExperimentalSettingsSchema.parse({})).not.toHaveProperty("enableMicrosoftTeamsBot");
    expect(patchInstanceExperimentalSettingsSchema.parse({ enableMicrosoftTeamsBot: true }))
      .toEqual({ enableMicrosoftTeamsBot: true });
    expect(patchInstanceExperimentalSettingsSchema.parse({ enableMicrosoftTeamsBot: false }))
      .toEqual({ enableMicrosoftTeamsBot: false });
    expect(patchInstanceExperimentalSettingsSchema.safeParse({ enableMicrosoftTeamsBot: "true" }).success).toBe(false);
  });
  it("defaults the retired streamlined UI compatibility key on and accepts explicit patches", () => {
    expect(instanceExperimentalSettingsSchema.parse({}).enableStreamlinedUi).toBe(true);
    expect(
      patchInstanceExperimentalSettingsSchema.parse({ enableStreamlinedUi: false }),
    ).toEqual({ enableStreamlinedUi: false });
    expect(
      patchInstanceExperimentalSettingsSchema.parse({ enableStreamlinedUi: true }),
    ).toEqual({ enableStreamlinedUi: true });
  });

  it("defaults the server info debug view off", () => {
    const settings = instanceExperimentalSettingsSchema.parse({});

    expect(settings.enableServerInfoDebugView).toBe(false);
  });

  it("defaults Paperclip developer mode off and accepts explicit patches", () => {
    expect(instanceExperimentalSettingsSchema.parse({}).enablePaperclipDeveloperMode).toBe(false);
    expect(
      patchInstanceExperimentalSettingsSchema.parse({ enablePaperclipDeveloperMode: true }),
    ).toEqual({ enablePaperclipDeveloperMode: true });
  });

  it("strips retired watchdog and liveness auto-recovery settings", () => {
    expect(
      patchInstanceExperimentalSettingsSchema.parse({
        enableTaskWatchdogs: false,
        enableIssueGraphLivenessAutoRecovery: true,
        issueGraphLivenessAutoRecoveryLookbackHours: 24,
        enableFirstTaskPlanProposal: true,
      }),
    ).toEqual({});
  });

  it("defaults workspace branch repair settings on", () => {
    const settings = instanceExperimentalSettingsSchema.parse({});

    expect(settings.enableWorkspaceBranchReconcileForward).toBe(true);
    expect(settings.enableWorkspaceDirtyQuarantineRepair).toBe(true);
  });

  it("defaults the goals sidebar link off", () => {
    const settings = instanceExperimentalSettingsSchema.parse({});

    expect(settings.enableGoalsSidebarLink).toBe(false);
  });

  it("defaults the sandbox duplex bridge kill switch off", () => {
    const settings = instanceExperimentalSettingsSchema.parse({});

    expect(settings.enableSandboxDuplexBridge).toBe(false);
  });

  it("accepts an explicit sandbox duplex bridge kill switch value", () => {
    expect(
      instanceExperimentalSettingsSchema.parse({ enableSandboxDuplexBridge: true })
        .enableSandboxDuplexBridge,
    ).toBe(true);
    expect(
      instanceExperimentalSettingsSchema.parse({ enableSandboxDuplexBridge: false })
        .enableSandboxDuplexBridge,
    ).toBe(false);
  });

  it("accepts the sandbox duplex bridge kill switch in a patch", () => {
    expect(
      patchInstanceExperimentalSettingsSchema.parse({ enableSandboxDuplexBridge: true }),
    ).toEqual({ enableSandboxDuplexBridge: true });
  });

  it("defaults worktree run execution off", () => {
    const settings = instanceExperimentalSettingsSchema.parse({});

    expect(settings.enableWorktreeRunExecution).toBe(false);
    expect(settings.worktreeRunExecutionActivatedAt).toBeNull();
    expect(settings.worktreeRunExecutionActivationInstanceId).toBeNull();
  });

  it("strips server-managed worktree run execution fields from patches", () => {
    expect(
      patchInstanceExperimentalSettingsSchema.parse({
        enableWorktreeRunExecution: true,
        worktreeRunExecutionActivatedAt: "2026-07-10T12:00:00.000Z",
        worktreeRunExecutionActivationInstanceId: "copied-instance",
      }),
    ).toEqual({
      enableWorktreeRunExecution: true,
    });
  });

  it("defaults built-in agents off", () => {
    const settings = instanceExperimentalSettingsSchema.parse({});

    expect(settings.enableBuiltInAgents).toBe(false);
  });

  it("defaults beta skills off", () => {
    const settings = instanceExperimentalSettingsSchema.parse({});

    expect(settings.enableBetaSkills).toBe(false);
  });

  it("defaults the retired Apps compatibility key on", () => {
    const settings = instanceExperimentalSettingsSchema.parse({});

    expect(settings.enableApps).toBe(true);
  });

  it("accepts worktree run execution patches", () => {
    expect(
      patchInstanceExperimentalSettingsSchema.parse({
        enableWorktreeRunExecution: true,
      }),
    ).toEqual({
      enableWorktreeRunExecution: true,
    });
  });

  it("defaults the three-column inbox off", () => {
    const settings = instanceExperimentalSettingsSchema.parse({});

    expect(settings.enableThreeColumnDecisionInbox).toBe(false);
    expect(patchInstanceExperimentalSettingsSchema.parse({ enableThreeColumnDecisionInbox: true }))
      .toEqual({ enableThreeColumnDecisionInbox: true });
  });

  it("accepts employee access only in the settings response", () => {
    const grant = { canUseThreeColumnDecisionInbox: true };
    expect(instanceExperimentalSettingsWithManagedSchema.parse(grant)).toMatchObject(grant);
    expect(patchInstanceExperimentalSettingsSchema.parse(grant)).toEqual({});
    expect(instanceExperimentalSettingsSchema.safeParse(grant).success).toBe(false);
  });

  it("accepts server info debug view patches", () => {
    expect(
      patchInstanceExperimentalSettingsSchema.parse({
        enableServerInfoDebugView: true,
      }),
    ).toEqual({
      enableServerInfoDebugView: true,
    });
  });

  it("accepts workspace branch forward reconciliation patches", () => {
    expect(
      patchInstanceExperimentalSettingsSchema.parse({
        enableWorkspaceBranchReconcileForward: false,
        enableWorkspaceDirtyQuarantineRepair: false,
      }),
    ).toEqual({
      enableWorkspaceBranchReconcileForward: false,
      enableWorkspaceDirtyQuarantineRepair: false,
    });
  });

  it("accepts goals sidebar link patches", () => {
    expect(
      patchInstanceExperimentalSettingsSchema.parse({
        enableGoalsSidebarLink: true,
      }),
    ).toEqual({
      enableGoalsSidebarLink: true,
    });
  });

  it("accepts built-in agents patches", () => {
    expect(
      patchInstanceExperimentalSettingsSchema.parse({
        enableBuiltInAgents: true,
      }),
    ).toEqual({
      enableBuiltInAgents: true,
    });
  });

  it("accepts apps patches", () => {
    expect(
      patchInstanceExperimentalSettingsSchema.parse({
        enableApps: true,
      }),
    ).toEqual({
      enableApps: true,
    });
  });

  it("defaults Code Mode off and accepts explicit boolean patches", () => {
    expect(instanceExperimentalSettingsSchema.parse({}).enableCodeMode).toBe(false);
    expect(patchInstanceExperimentalSettingsSchema.parse({})).not.toHaveProperty("enableCodeMode");
    expect(patchInstanceExperimentalSettingsSchema.parse({ enableCodeMode: true })).toEqual({
      enableCodeMode: true,
    });
    expect(patchInstanceExperimentalSettingsSchema.parse({ enableCodeMode: false })).toEqual({
      enableCodeMode: false,
    });
    expect(patchInstanceExperimentalSettingsSchema.safeParse({ enableCodeMode: "true" }).success).toBe(false);
  });

  it("defaults Dotta's Right Task off and accepts explicit boolean patches", () => {
    expect(instanceExperimentalSettingsSchema.parse({}).enableDottasRightTask).toBe(false);
    expect(patchInstanceExperimentalSettingsSchema.parse({})).not.toHaveProperty("enableDottasRightTask");
    expect(patchInstanceExperimentalSettingsSchema.parse({ enableDottasRightTask: true })).toEqual({
      enableDottasRightTask: true,
    });
    expect(patchInstanceExperimentalSettingsSchema.parse({ enableDottasRightTask: false })).toEqual({
      enableDottasRightTask: false,
    });
    expect(patchInstanceExperimentalSettingsSchema.safeParse({ enableDottasRightTask: "true" }).success).toBe(false);
  });

  it("defaults Teams off and accepts explicit boolean patches", () => {
    expect(instanceExperimentalSettingsSchema.parse({}).enableTeams).toBe(false);
    expect(patchInstanceExperimentalSettingsSchema.parse({})).not.toHaveProperty("enableTeams");
    expect(patchInstanceExperimentalSettingsSchema.parse({ enableTeams: true })).toEqual({
      enableTeams: true,
    });
    expect(patchInstanceExperimentalSettingsSchema.parse({ enableTeams: false })).toEqual({
      enableTeams: false,
    });
    expect(patchInstanceExperimentalSettingsSchema.safeParse({ enableTeams: "true" }).success).toBe(false);
  });
});
