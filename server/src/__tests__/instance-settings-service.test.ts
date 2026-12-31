import { describe, expect, it, vi } from "vitest";
import { INSTANCE_FEATURE_CATALOG, instanceExperimentalSettingsSchema, patchInstanceExperimentalSettingsSchema, type InstanceExperimentalSettings } from "@paperclipai/shared";
import {
  applyExperimentalSettingsPatch,
  applyCloudCatalogDefaults,
  applyManagedExperimentalOverlay,
  normalizeExperimentalSettings,
  resolveWorktreeRunExecutionActivationState,
} from "../services/instance-settings.js";
import type { ManagedInstanceConfig } from "../services/managed-config.js";

describe("instance settings service", () => {
  it("keeps the three-column inbox opt-in independent from sidebar visibility", () => {
    expect(normalizeExperimentalSettings({ enableGoalsSidebarLink: true }).enableThreeColumnDecisionInbox).toBe(false);
    const enabled = applyExperimentalSettingsPatch({}, { enableThreeColumnDecisionInbox: true });
    const saved = JSON.parse(JSON.stringify(enabled));
    expect(applyExperimentalSettingsPatch(saved, { enableGoalsSidebarLink: false }).enableThreeColumnDecisionInbox).toBe(true);
    expect(applyExperimentalSettingsPatch(saved, { enableThreeColumnDecisionInbox: false }).enableThreeColumnDecisionInbox).toBe(false);
  });

  it("retains the legacy composer preference through saved and unrelated settings updates", () => {
    expect(normalizeExperimentalSettings({}).enableLegacyComposerSubmit).toBe(false);
    const enabled = applyExperimentalSettingsPatch({}, { enableLegacyComposerSubmit: true });
    const saved = JSON.parse(JSON.stringify(enabled));
    expect(normalizeExperimentalSettings(saved).enableLegacyComposerSubmit).toBe(true);
    expect(applyExperimentalSettingsPatch(saved, { enableGoalsSidebarLink: true }).enableLegacyComposerSubmit).toBe(true);
    expect(applyExperimentalSettingsPatch(saved, { enableLegacyComposerSubmit: false }).enableLegacyComposerSubmit).toBe(false);
  });
  it("keeps Agent Chat on for new and existing people, ignoring stored and managed off values", () => {
    expect(instanceExperimentalSettingsSchema.parse({}).enableAgentChat).toBe(true);
    expect(INSTANCE_FEATURE_CATALOG.enableAgentChat).toMatchObject({ cloudDefault: true, selfHostedDefault: true });
    for (const stored of [undefined, null, {}, { enableAgentChat: false }, { enableAgentChat: false, enableGoalsSidebarLink: "invalid" }]) {
      expect(normalizeExperimentalSettings(stored).enableAgentChat).toBe(true);
    }
    expect(applyExperimentalSettingsPatch({}, { enableAgentChat: false }).enableAgentChat).toBe(true);
    const config: ManagedInstanceConfig = {
      v: 1, mode: "cloud", catalogVersion: "test", plugins: { autoInstall: [] }, environments: [], pluginEnvironments: [],
      features: { enableAgentChat: false },
    };
    const result = applyManagedExperimentalOverlay(normalizeExperimentalSettings({ enableAgentChat: false }), config);
    expect(result.experimental.enableAgentChat).toBe(true);
    expect(result.managedKeys.enableAgentChat).toBeUndefined();
  });

  it("defaults remote workspace enrollment on while preserving explicit operator choices", () => {
    expect(instanceExperimentalSettingsSchema.parse({}).remoteWorkspaceStorageEnabled).toBe(true);
    expect(INSTANCE_FEATURE_CATALOG.remoteWorkspaceStorageEnabled).toMatchObject({ cloudDefault: true, selfHostedDefault: true });
    for (const stored of [undefined, null, {}, { enableApps: true }, { remoteWorkspaceStorageEnabled: "invalid" }]) {
      expect(normalizeExperimentalSettings(stored).remoteWorkspaceStorageEnabled).toBe(true);
    }
    const disabled = applyExperimentalSettingsPatch({}, { remoteWorkspaceStorageEnabled: false });
    expect(normalizeExperimentalSettings(JSON.parse(JSON.stringify(disabled))).remoteWorkspaceStorageEnabled).toBe(false);
    expect(normalizeExperimentalSettings({ remoteWorkspaceStorageEnabled: false, enableGoalsSidebarLink: "invalid" }).remoteWorkspaceStorageEnabled).toBe(false);
    expect(applyExperimentalSettingsPatch(disabled, { enableRecords: true }).remoteWorkspaceStorageEnabled).toBe(false);
    expect(applyExperimentalSettingsPatch(disabled, { remoteWorkspaceStorageEnabled: true }).remoteWorkspaceStorageEnabled).toBe(true);
  });

  it("defaults create latch ownership on while preserving explicit operator choices", () => {
    expect(instanceExperimentalSettingsSchema.parse({}).enableCreateLatchOwnership).toBe(true);
    expect(INSTANCE_FEATURE_CATALOG.enableCreateLatchOwnership).toMatchObject({ cloudDefault: true, selfHostedDefault: true });
    for (const stored of [undefined, null, {}, { enableApps: true }, { enableCreateLatchOwnership: "invalid" }]) {
      expect(normalizeExperimentalSettings(stored).enableCreateLatchOwnership).toBe(true);
    }
    const disabled = applyExperimentalSettingsPatch({}, { enableCreateLatchOwnership: false });
    expect(normalizeExperimentalSettings(JSON.parse(JSON.stringify(disabled))).enableCreateLatchOwnership).toBe(false);
    expect(normalizeExperimentalSettings({ enableCreateLatchOwnership: false, enableDecisions: "invalid" }).enableCreateLatchOwnership).toBe(false);
    expect(applyExperimentalSettingsPatch(disabled, { enableStatusCards: true }).enableCreateLatchOwnership).toBe(false);
    expect(applyExperimentalSettingsPatch(disabled, { enableCreateLatchOwnership: true }).enableCreateLatchOwnership).toBe(true);
  });

  it("forces retired enableStatusCards key to false and strips removed deprecated keys", () => {
    const normalized = normalizeExperimentalSettings({
      enableStatusCards: true,
      enableSummaries: true,
      enableDecisions: true,
      enableGitHubReviewBots: false,
      enableMemoryConnectors: false,
      enableDreamdataConnector: false,
    });
    expect(normalized.enableStatusCards).toBe(false);
    for (const removed of ["enableSummaries", "enableDecisions", "enableGitHubReviewBots", "enableMemoryConnectors", "enableDreamdataConnector"]) {
      expect(normalized).not.toHaveProperty(removed);
    }
    expect(
      applyExperimentalSettingsPatch({}, { enableStatusCards: true }),
    ).toMatchObject({
      enableStatusCards: false,
    });
  });

  it.each([
    { stored: {}, managed: undefined, expected: true },
    { stored: { remoteWorkspaceStorageEnabled: false }, managed: undefined, expected: false },
    { stored: { remoteWorkspaceStorageEnabled: false }, managed: true, expected: true },
    { stored: { remoteWorkspaceStorageEnabled: true }, managed: false, expected: false },
  ])("respects Cloud enrollment defaults and managed choices: $expected", ({ stored, managed, expected }) => {
    const config: ManagedInstanceConfig = {
      v: 1, mode: "cloud", catalogVersion: "test", plugins: { autoInstall: [] }, environments: [], pluginEnvironments: [],
      features: managed === undefined ? {} : { remoteWorkspaceStorageEnabled: managed },
    };
    const normalized = normalizeExperimentalSettings(stored);
    const result = applyManagedExperimentalOverlay(applyCloudCatalogDefaults(normalized, stored, config), config);
    expect(result.experimental.remoteWorkspaceStorageEnabled).toBe(expected);
    expect(normalized.remoteWorkspaceStorageEnabled).toBe("remoteWorkspaceStorageEnabled" in stored ? stored.remoteWorkspaceStorageEnabled : true);
    expect(result.managedKeys.remoteWorkspaceStorageEnabled).toEqual(managed === undefined
      ? undefined : { managed: true, managedBy: "paperclip-cloud" });
  });
  it("keeps Notebook off for legacy or invalid settings and round-trips explicit operator choices", () => {
    for (const stored of [undefined, null, {}, { enableApps: true },
      { enablePaperclipNotebook: "true" }, { enablePaperclipNotebook: 1 },
      { enablePaperclipNotebook: true, enableGoalsSidebarLink: "invalid" }]) {
      expect(normalizeExperimentalSettings(stored).enablePaperclipNotebook).toBe(false);
    }
    const enabled = applyExperimentalSettingsPatch({}, { enablePaperclipNotebook: true });
    const restored = normalizeExperimentalSettings(JSON.parse(JSON.stringify(enabled)));
    expect(restored).toMatchObject({ enablePaperclipNotebook: true });
    const disabled = applyExperimentalSettingsPatch(restored, { enablePaperclipNotebook: false });
    expect(normalizeExperimentalSettings(JSON.parse(JSON.stringify(disabled))).enablePaperclipNotebook).toBe(false);
  });
  it("keeps OpenAI Dot opt-in and persists its setting independently of its prerequisites", () => {
    expect(normalizeExperimentalSettings({}).enableOpenAiDot).toBe(false);
    const enabled = applyExperimentalSettingsPatch({}, { enableOpenAiDot: true });
    expect(normalizeExperimentalSettings(JSON.parse(JSON.stringify(enabled)))).toMatchObject({
      enableOpenAiDot: true, enablePublicMcp: true,
    });
    expect(applyExperimentalSettingsPatch(enabled, { enableOpenAiDot: false }).enableOpenAiDot).toBe(false);
  });
  it("keeps Claude Duet independent of existing agent settings", () => {
    const legacy = { enableOpenAiDot: true, enableGrokBot: true };
    expect(normalizeExperimentalSettings(legacy).enableClaudeDuet).toBe(false);
    const enabled = applyExperimentalSettingsPatch(legacy, { enableClaudeDuet: true });
    expect(normalizeExperimentalSettings(JSON.parse(JSON.stringify(enabled))).enableClaudeDuet).toBe(true);
    expect(applyExperimentalSettingsPatch(enabled, { enableClaudeDuet: false })).toMatchObject({ ...legacy, enableClaudeDuet: false });
  });
  it("keeps chat connectors opt-in across legacy storage and patches without disabling Apps", () => {
    for (const stored of [undefined, {}, { enableApps: true }]) {
      expect(normalizeExperimentalSettings(stored).enableChatConnectors).toBe(false);
    }
    const enabled = applyExperimentalSettingsPatch({}, { enableChatConnectors: true });
    expect(normalizeExperimentalSettings(JSON.parse(JSON.stringify(enabled))).enableChatConnectors).toBe(true);
    const disabled = applyExperimentalSettingsPatch(enabled, { enableChatConnectors: false });
    expect(disabled).toMatchObject({ enableApps: true, enableChatConnectors: false });
  });
  it("preserves Telegram access for legacy enableChatConnectors installs while honoring explicit enableTelegramBot choices", () => {
    expect(normalizeExperimentalSettings({}).enableTelegramBot).toBe(false);
    expect(normalizeExperimentalSettings({ enableChatConnectors: true }).enableTelegramBot).toBe(true);
    expect(
      normalizeExperimentalSettings({ enableChatConnectors: true, enableTelegramBot: false }).enableTelegramBot,
    ).toBe(false);
    expect(
      normalizeExperimentalSettings({ enableChatConnectors: false, enableTelegramBot: true }).enableTelegramBot,
    ).toBe(true);
  });
  it("always enables Paperclip Runner and ignores stored or patched off values", () => {
    for (const stored of [undefined, null, {}, { enableNativeRunner: false }, { enableNativeRunner: "invalid" }]) {
      expect(normalizeExperimentalSettings(stored).enableNativeRunner).toBe(true);
    }
    const saved = applyExperimentalSettingsPatch({}, { enableNativeRunner: false });
    expect(normalizeExperimentalSettings(JSON.parse(JSON.stringify(saved))).enableNativeRunner).toBe(true);
  });
  it("always normalizes deprecated enableEnvironments to true regardless of stored values", () => {
    for (const stored of [{}, { enableEnvironments: false }, { enableEnvironments: "nope" }]) {
      expect(normalizeExperimentalSettings(stored).enableEnvironments).toBe(true);
    }
    const saved = applyExperimentalSettingsPatch({}, { enableEnvironments: false });
    expect(normalizeExperimentalSettings(JSON.parse(JSON.stringify(saved))).enableEnvironments).toBe(true);
  });
  it("ignores retired experimental flags without resetting current settings", () => {
    expect(normalizeExperimentalSettings({
      enableEnvironments: true,
      enableNativeRunner: false,
      enableAiConnectionRouters: false,
      enableManagedSandboxOnly: false,
      enableIsolatedWorkspaces: true,
      enableIssuePlanDecompositions: true,
      enableExperimentalFileViewer: true,
      enableBuiltInAgents: true,
      enableGoalsSidebarLink: true,
      enableServerInfoDebugView: true,
      enablePaperclipDeveloperMode: true,
      autoRestartDevServerWhenIdle: true,
      enableWorkspaceBranchReconcileForward: true,
      enableWorkspaceDirtyQuarantineRepair: false,
      enableNewestFirstIssueThread: true,
      enablePipelines: true,
      enableCases: true,
      enableSmokeLab: true,
    })).toEqual({
      enableEnvironments: true,
      enableNativeRunner: true,
      remoteWorkspaceStorageEnabled: true,
      enableAiConnectionRouters: false,
      enableManagedSandboxOnly: false,
      enableIsolatedWorkspaces: true,
      enableIsolatedWorkspacesByDefault: false,
      enableStreamlinedLeftNavigation: true,
      enableStreamlinedUi: true,
      enableApps: true,
    enableMcpAggregators: true,
      enableAgentChat: true,
      enablePublicMcp: true,
      enableOpenAiDot: false,
      enableMuse: false,
      enableGrokBot: false,
      enableClaudeDuet: false,
      enableCombinedInboxTasks: true,
      enableArtifactsV1: true,
      enableChatConnectors: false,
      enableMicrosoftTeamsBot: false,
      enableTelegramBot: false,
      enablePaperclipNotebook: false,
      enableGoogleWorkspaceConnector: false,
      enableGoogleWorkspaceSelfManagedConnector: true,
      enableAwsConnector: true,
      enableAzureFoundry: false,
      enableAwsAgentcore: false,
      enableByocStorage: false,
      enableClassicTaskInterface: false,
      enableLegacyComposerSubmit: false,
      enableExternalObjects: true,
      enableCloudTrialInference: false,
      enableIssuePlanDecompositions: true,
      enableExperimentalFileViewer: true,
      enableDottasRightTask: true,
      enableBuiltInAgents: true,
      enableBetaSkills: false,
      enableStatusCards: false,
      enableResponsibilities: false,
      enableRecords: true,
      enableThreeColumnDecisionInbox: false,
      enableFastResponses: true,
      enableDecisionPrioritization: false,
      enableGoalsSidebarLink: true,
      enableServerInfoDebugView: true,
      enablePaperclipDeveloperMode: true,
      enableSimplifiedEnglishInteractions: false,
      autoRestartDevServerWhenIdle: true,
      enableWorkspaceBranchReconcileForward: true,
      enableWorkspaceDirtyQuarantineRepair: false,
      enableOwnerInstanceAdmin: false,
      enableSandboxDuplexBridge: false,
      enableMcpTasks: false,
      enableAntigravitySwarm: false,
      enableRunnerPreviewIngress: false,
      enableWorktreeRunExecution: false,
      enableInteractiveDecisionViews: true,
      enableCodeMode: false,
      enableCreateLatchOwnership: true,
      enableTeams: false,
      enableInstallableRoutines: false,
      worktreeRunExecutionActivatedAt: null,
      worktreeRunExecutionActivationInstanceId: null,
    });
  });

  it("keeps streamlined UI on for empty, legacy, and explicitly disabled stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableStreamlinedUi).toBe(true);
    expect(normalizeExperimentalSettings({}).enableStreamlinedUi).toBe(true);
    expect(
      normalizeExperimentalSettings({ enableStreamlinedLeftNavigation: false }).enableStreamlinedUi,
    ).toBe(true);
    expect(normalizeExperimentalSettings({ enableStreamlinedUi: false }).enableStreamlinedUi).toBe(true);
  });

  it("keeps Apps on for empty, legacy, and explicitly disabled stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableApps).toBe(true);
    expect(normalizeExperimentalSettings({}).enableApps).toBe(true);
    expect(normalizeExperimentalSettings({ enableGoalsSidebarLink: true }).enableApps).toBe(true);
    expect(normalizeExperimentalSettings({ enableApps: false }).enableApps).toBe(true);
  });

  it("retains the deprecated ingress key for stored-settings compatibility", () => {
    expect(
      normalizeExperimentalSettings({ enableRunnerPreviewIngress: true })
        .enableRunnerPreviewIngress,
    ).toBe(true);
  });

  it("strips the removed enableFirstTaskPlanProposal key from stored settings", () => {
    const normalized = normalizeExperimentalSettings({
      enableFirstTaskPlanProposal: true,
      enablePaperclipDeveloperMode: true,
    });
    expect(normalized).not.toHaveProperty("enableFirstTaskPlanProposal");
    expect(normalized.enablePaperclipDeveloperMode).toBe(true);
  });

  it("ignores the retired Conference Room setting in stored rows and patches", () => {
    const stored = normalizeExperimentalSettings({ enableConferenceRoomChat: true, enableAzureFoundry: true });
    expect(stored).not.toHaveProperty("enableConferenceRoomChat");
    expect(stored.enableAzureFoundry).toBe(true);
    expect(patchInstanceExperimentalSettingsSchema.parse({ enableConferenceRoomChat: true })).toEqual({});
  });

  it("defaults enableCombinedInboxTasks to true for empty and legacy stored settings and respects explicit opt-out", () => {
    expect(normalizeExperimentalSettings(undefined).enableCombinedInboxTasks).toBe(true);
    expect(normalizeExperimentalSettings({}).enableCombinedInboxTasks).toBe(true);
    expect(normalizeExperimentalSettings({ enableGoalsSidebarLink: true }).enableCombinedInboxTasks).toBe(true);
    expect(normalizeExperimentalSettings({ enableCombinedInboxTasks: "invalid" }).enableCombinedInboxTasks).toBe(true);
    expect(normalizeExperimentalSettings({ enableCombinedInboxTasks: false }).enableCombinedInboxTasks).toBe(false);
    expect(
      normalizeExperimentalSettings({
        enableCombinedInboxTasks: false,
        enableGoalsSidebarLink: "invalid",
      }).enableCombinedInboxTasks,
    ).toBe(false);
    expect(
      applyExperimentalSettingsPatch(
        { enableCombinedInboxTasks: false, enableGoalsSidebarLink: "invalid" },
        { enableRecords: true },
      ).enableCombinedInboxTasks,
    ).toBe(false);
    const optedOut = applyExperimentalSettingsPatch({}, { enableCombinedInboxTasks: false });
    expect(optedOut.enableCombinedInboxTasks).toBe(false);
    expect(normalizeExperimentalSettings(JSON.parse(JSON.stringify(optedOut))).enableCombinedInboxTasks).toBe(false);
  });

  it("forces retired enableClassicTaskInterface key to false for empty, legacy, and patched settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableClassicTaskInterface).toBe(false);
    expect(normalizeExperimentalSettings({}).enableClassicTaskInterface).toBe(false);
    expect(
      normalizeExperimentalSettings({ enableTaskChatRedesign: true }).enableClassicTaskInterface,
    ).toBe(false);
    expect(
      normalizeExperimentalSettings({ enableClassicTaskInterface: true }).enableClassicTaskInterface,
    ).toBe(false);
    expect(
      applyExperimentalSettingsPatch({}, { enableClassicTaskInterface: true }).enableClassicTaskInterface,
    ).toBe(false);
  });

  it("defaults enableSimplifiedEnglishInteractions to false for empty and legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableSimplifiedEnglishInteractions).toBe(false);
    expect(normalizeExperimentalSettings({}).enableSimplifiedEnglishInteractions).toBe(false);
    expect(
      normalizeExperimentalSettings({ enableStreamlinedLeftNavigation: true })
        .enableSimplifiedEnglishInteractions,
    ).toBe(false);
    expect(
      normalizeExperimentalSettings({ enableSimplifiedEnglishInteractions: true })
        .enableSimplifiedEnglishInteractions,
    ).toBe(true);
  });

  it("defaults enableServerInfoDebugView to false for empty and legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableServerInfoDebugView).toBe(false);
    expect(normalizeExperimentalSettings({}).enableServerInfoDebugView).toBe(false);
    expect(
      normalizeExperimentalSettings({ autoRestartDevServerWhenIdle: true }).enableServerInfoDebugView,
    ).toBe(false);
  });

  it("defaults enablePaperclipDeveloperMode to false for empty and legacy settings", () => {
    expect(normalizeExperimentalSettings(undefined).enablePaperclipDeveloperMode).toBe(false);
    expect(normalizeExperimentalSettings({}).enablePaperclipDeveloperMode).toBe(false);
    expect(
      normalizeExperimentalSettings({ enableServerInfoDebugView: true })
        .enablePaperclipDeveloperMode,
    ).toBe(false);
  });

  it("defaults enableGoalsSidebarLink to false for empty and legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableGoalsSidebarLink).toBe(false);
    expect(normalizeExperimentalSettings({}).enableGoalsSidebarLink).toBe(false);
    expect(
      normalizeExperimentalSettings({ enableStreamlinedLeftNavigation: true }).enableGoalsSidebarLink,
    ).toBe(false);
  });

  it("keeps promoted features on across stored and managed values", () => {
    for (const key of ["enableExternalObjects", "enableFastResponses", "enableInteractiveDecisionViews", "enableDottasRightTask"] as const) {
      expect(instanceExperimentalSettingsSchema.parse({})[key]).toBe(true);
      expect(INSTANCE_FEATURE_CATALOG[key]).toMatchObject({ cloudDefault: true, selfHostedDefault: true });
      expect(normalizeExperimentalSettings({ [key]: false })[key]).toBe(true);
      expect(applyExperimentalSettingsPatch({}, { [key]: false })[key]).toBe(true);
      const config: ManagedInstanceConfig = {
        v: 1, mode: "cloud", catalogVersion: "test", plugins: { autoInstall: [] }, environments: [], pluginEnvironments: [],
        features: { [key]: false },
      };
      const result = applyManagedExperimentalOverlay(normalizeExperimentalSettings({ [key]: false }), config);
      expect(result.experimental[key]).toBe(true);
      expect(result.managedKeys[key]).toBeUndefined();
    }
  });

  it("defaults workspace branch repair settings to true for empty and legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableWorkspaceBranchReconcileForward).toBe(true);
    expect(normalizeExperimentalSettings({}).enableWorkspaceBranchReconcileForward).toBe(true);
    expect(
      normalizeExperimentalSettings({ enableExperimentalFileViewer: true })
        .enableWorkspaceBranchReconcileForward,
    ).toBe(true);
    expect(normalizeExperimentalSettings(undefined).enableWorkspaceDirtyQuarantineRepair).toBe(true);
    expect(normalizeExperimentalSettings({}).enableWorkspaceDirtyQuarantineRepair).toBe(true);
    expect(
      normalizeExperimentalSettings({ enableWorkspaceBranchReconcileForward: false })
        .enableWorkspaceDirtyQuarantineRepair,
    ).toBe(true);
  });

  it("defaults enableBuiltInAgents to false for empty and legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableBuiltInAgents).toBe(false);
    expect(normalizeExperimentalSettings({}).enableBuiltInAgents).toBe(false);
    expect(normalizeExperimentalSettings({ enableExternalObjects: true }).enableBuiltInAgents).toBe(false);
  });

  it("preserves enableBetaSkills and defaults it off for legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableBetaSkills).toBe(false);
    expect(normalizeExperimentalSettings({}).enableBetaSkills).toBe(false);
    expect(normalizeExperimentalSettings({ enableBetaSkills: true }).enableBetaSkills).toBe(true);
  });

  it("always enables enableRecords and ignores historical off values or patches", () => {
    expect(normalizeExperimentalSettings(undefined).enableRecords).toBe(true);
    expect(normalizeExperimentalSettings({}).enableRecords).toBe(true);
    expect(normalizeExperimentalSettings({ enableRecords: false }).enableRecords).toBe(true);
    expect(INSTANCE_FEATURE_CATALOG.enableRecords).toMatchObject({
      title: "Record Databases (compatibility)",
      tier: "managed",
      cloudDefault: true,
      selfHostedDefault: true,
    });
    const patchedOff = applyExperimentalSettingsPatch({}, { enableRecords: false });
    expect(patchedOff.enableRecords).toBe(true);
  });

  it("sets worktree run execution activation fields on a false to true transition", () => {
    const activatedAt = new Date("2026-07-10T12:00:00.000Z");

    const next = applyExperimentalSettingsPatch(
      { enableWorktreeRunExecution: false },
      { enableWorktreeRunExecution: true },
      {
        now: () => activatedAt,
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      },
    );

    expect(next.enableWorktreeRunExecution).toBe(true);
    expect(next.worktreeRunExecutionActivatedAt).toBe("2026-07-10T12:00:00.000Z");
    expect(next.worktreeRunExecutionActivationInstanceId).toBe("worktree-instance");
  });

  it("clears worktree run execution activation fields on a true to false transition", () => {
    const next = applyExperimentalSettingsPatch(
      {
        enableWorktreeRunExecution: true,
        worktreeRunExecutionActivatedAt: "2026-07-10T12:00:00.000Z",
        worktreeRunExecutionActivationInstanceId: "worktree-instance",
      },
      { enableWorktreeRunExecution: false },
      {
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      },
    );

    expect(next.enableWorktreeRunExecution).toBe(false);
    expect(next.worktreeRunExecutionActivatedAt).toBeNull();
    expect(next.worktreeRunExecutionActivationInstanceId).toBeNull();
  });

  it("refreshes the activation cutoff when worktree run execution is re-toggled", () => {
    const firstActivation = applyExperimentalSettingsPatch(
      { enableWorktreeRunExecution: false },
      { enableWorktreeRunExecution: true },
      {
        now: () => new Date("2026-07-10T12:00:00.000Z"),
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      },
    );
    const disabled = applyExperimentalSettingsPatch(
      firstActivation,
      { enableWorktreeRunExecution: false },
      {
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      },
    );

    const secondActivation = applyExperimentalSettingsPatch(
      disabled,
      { enableWorktreeRunExecution: true },
      {
        now: () => new Date("2026-07-10T12:05:00.000Z"),
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      },
    );

    expect(secondActivation.worktreeRunExecutionActivatedAt).toBe("2026-07-10T12:05:00.000Z");
    expect(secondActivation.worktreeRunExecutionActivatedAt).not.toBe(
      firstActivation.worktreeRunExecutionActivatedAt,
    );
  });

  it("strips client-supplied activation fields before applying experimental patches", () => {
    const next = applyExperimentalSettingsPatch(
      { enableWorktreeRunExecution: false },
      {
        enableWorktreeRunExecution: false,
        worktreeRunExecutionActivatedAt: "2026-07-10T12:00:00.000Z",
        worktreeRunExecutionActivationInstanceId: "copied-instance",
      },
      {
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      },
    );

    expect(next.worktreeRunExecutionActivatedAt).toBeNull();
    expect(next.worktreeRunExecutionActivationInstanceId).toBeNull();
  });

  it("resolves worktree run execution as armed only when the cutoff matches the current instance", async () => {
    const experimental = normalizeExperimentalSettings({
      enableWorktreeRunExecution: true,
      worktreeRunExecutionActivatedAt: "2026-07-10T12:00:00.000Z",
      worktreeRunExecutionActivationInstanceId: "worktree-instance",
    });

    await expect(
      resolveWorktreeRunExecutionActivationState({
        getExperimental: async () => experimental,
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      }),
    ).resolves.toEqual({
      armed: true,
      cutoff: "2026-07-10T12:00:00.000Z",
      activationInstanceId: "worktree-instance",
      reason: null,
    });
  });

  it("fails closed when worktree run execution is missing a cutoff", async () => {
    const experimental = normalizeExperimentalSettings({
      enableWorktreeRunExecution: true,
      worktreeRunExecutionActivationInstanceId: "worktree-instance",
    });

    await expect(
      resolveWorktreeRunExecutionActivationState({
        getExperimental: async () => experimental,
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      }),
    ).resolves.toMatchObject({
      armed: false,
      cutoff: null,
      reason: "missing_cutoff",
    });
  });

  it("fails closed when worktree run execution was activated by another instance", async () => {
    const experimental = normalizeExperimentalSettings({
      enableWorktreeRunExecution: true,
      worktreeRunExecutionActivatedAt: "2026-07-10T12:00:00.000Z",
      worktreeRunExecutionActivationInstanceId: "source-instance",
    });

    await expect(
      resolveWorktreeRunExecutionActivationState({
        getExperimental: async () => experimental,
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "target-instance",
        },
      }),
    ).resolves.toMatchObject({
      armed: false,
      cutoff: null,
      activationInstanceId: "source-instance",
      reason: "instance_id_mismatch",
    });
  });

  it("fails closed on settings read errors and avoids reads outside worktree runtimes", async () => {
    await expect(
      resolveWorktreeRunExecutionActivationState({
        getExperimental: async () => {
          throw new Error("settings unavailable");
        },
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      }),
    ).resolves.toMatchObject({
      armed: false,
      cutoff: null,
      reason: "settings_read_error",
    });

    const getExperimental = vi.fn<() => Promise<InstanceExperimentalSettings>>();
    await expect(
      resolveWorktreeRunExecutionActivationState({
        getExperimental,
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "false",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      }),
    ).resolves.toMatchObject({
      armed: false,
      cutoff: null,
      reason: "not_worktree_runtime",
    });
    expect(getExperimental).not.toHaveBeenCalled();
  });

  it("defaults enableCodeMode to false and preserves explicit boolean toggles", () => {
    expect(normalizeExperimentalSettings(undefined).enableCodeMode).toBe(false);
    expect(normalizeExperimentalSettings({}).enableCodeMode).toBe(false);
    expect(normalizeExperimentalSettings({ enableCodeMode: true }).enableCodeMode).toBe(true);
    expect(normalizeExperimentalSettings({ enableCodeMode: false }).enableCodeMode).toBe(false);
    expect(normalizeExperimentalSettings({ unknownLegacyKey: 123 }).enableCodeMode).toBe(false);
  });

  it("keeps enableMicrosoftTeamsBot disabled by default on self-hosted and Cloud even when enableChatConnectors defaults on", () => {
    expect(normalizeExperimentalSettings(undefined).enableMicrosoftTeamsBot).toBe(false);
    expect(normalizeExperimentalSettings({ enableChatConnectors: true }).enableMicrosoftTeamsBot).toBe(false);
    expect(normalizeExperimentalSettings({ enableMicrosoftTeamsBot: true }).enableMicrosoftTeamsBot).toBe(true);
    expect(normalizeExperimentalSettings({ unknownLegacyKey: 123 }).enableMicrosoftTeamsBot).toBe(false);

    const cloudConfig: ManagedInstanceConfig = {
      v: 1,
      mode: "cloud",
      catalogVersion: "test",
      plugins: { autoInstall: [] },
      environments: [],
      pluginEnvironments: [],
      features: {},
    };
    const cloudResolved = applyManagedExperimentalOverlay(
      applyCloudCatalogDefaults(normalizeExperimentalSettings({}), {}, cloudConfig),
      cloudConfig,
    );
    expect(cloudResolved.experimental.enableChatConnectors).toBe(true);
    expect(cloudResolved.experimental.enableMicrosoftTeamsBot).toBe(false);
  });

});
