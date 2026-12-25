import { describe, expect, it } from "vitest";
import { PLUGIN_CAPABILITIES } from "../constants.js";
import { resolveDeclaredSandboxCapabilities } from "../environment-support.js";
import { pluginToolDeclarationSchema, pluginApiRouteDeclarationSchema, pluginManagedRoutineDeclarationSchema, pluginManifestV1Schema, pluginUiSlotDeclarationSchema } from "./plugin.js";

function buildSandboxProviderManifest(driver: Record<string, unknown>) {
  return {
    id: "paperclip.capability-provider",
    apiVersion: 1,
    version: "0.1.0",
    displayName: "Capability Provider",
    description: "Sandbox provider that declares fine-grained capabilities.",
    author: "Paperclip",
    categories: ["automation"],
    capabilities: ["environment.drivers.register"],
    entrypoints: { worker: "./dist/worker.js" },
    environmentDrivers: [
      {
        driverKey: "capability-provider",
        kind: "sandbox_provider",
        displayName: "Capability Provider",
        configSchema: { type: "object" },
        ...driver,
      },
    ],
  };
}

it("validates ordered login drivers against the same manifest", () => {
  const manifest = buildSandboxProviderManifest({ kind: "environment_driver", supportsTasks: true, supportsLoginPty: true, creationOperationVersion: 1 });
  const key = manifest.environmentDrivers[0]!.driverKey;
  expect(pluginManifestV1Schema.safeParse({ ...manifest, loginDriverPreference: [key] }).success).toBe(true);
  for (const preference of [[], [key, key], ["undeclared"]]) {
    expect(pluginManifestV1Schema.safeParse({ ...manifest, loginDriverPreference: preference }).success).toBe(false);
  }
  expect(pluginManifestV1Schema.safeParse({ ...buildSandboxProviderManifest({}), loginDriverPreference: [key] }).success).toBe(false);
});

describe("plugin capability constants", () => {
  it("exposes each capability once", () => {
    expect(new Set(PLUGIN_CAPABILITIES).size).toBe(PLUGIN_CAPABILITIES.length);
  });

  it("includes telemetry.events.subscribe and validates manifests declaring it", () => {
    expect(PLUGIN_CAPABILITIES).toContain("telemetry.events.subscribe");
    const parsed = pluginManifestV1Schema.parse({
      id: "example.telemetry-sink",
      apiVersion: 1,
      version: "0.1.0",
      displayName: "Telemetry Sink",
      description: "Receives host telemetry events.",
      author: "Tests",
      categories: ["automation"],
      capabilities: ["telemetry.events.subscribe"],
      entrypoints: { worker: "./dist/worker.js" },
    });
    expect(parsed.capabilities).toEqual(["telemetry.events.subscribe"]);
  });

  it("includes inspection.authority.provide and validates manifests declaring it", () => {
    expect(PLUGIN_CAPABILITIES).toContain("inspection.authority.provide");
    const parsed = pluginManifestV1Schema.parse({
      id: "example.inspection-authority",
      apiVersion: 1,
      version: "0.1.0",
      displayName: "Inspection Authority",
      description: "Authorizes read-only operator inspection requests.",
      author: "Tests",
      categories: ["connector"],
      capabilities: ["inspection.authority.provide"],
      entrypoints: { worker: "./dist/worker.js" },
    });
    expect(parsed.capabilities).toEqual(["inspection.authority.provide"]);
  });
});

describe("plugin manifest validators", () => {
  it("preserves explicit workspace ancestry support without changing legacy declarations", () => {
    const manifest = { id: "example.storage", apiVersion: 1, version: "1.0.0", displayName: "Storage", description: "Storage", author: "Tests",
      categories: ["workspace"], capabilities: ["workspaces.manage", "events.subscribe"], resourceLifecycle: ["project"],
      entrypoints: { worker: "worker.js" }, workspaceProvider: { modes: ["isolated_workspace"], strategies: ["git_worktree"] } };
    expect(pluginManifestV1Schema.parse(manifest).workspaceProvider?.supportsMergeAncestry).toBeUndefined();
    for (const supportsMergeAncestry of [true, false]) {
      expect(pluginManifestV1Schema.parse({ ...manifest, workspaceProvider: { ...manifest.workspaceProvider, supportsMergeAncestry } })
        .workspaceProvider?.supportsMergeAncestry).toBe(supportsMergeAncestry);
    }
    expect(pluginManifestV1Schema.safeParse({ ...manifest, workspaceProvider: { ...manifest.workspaceProvider, supportsMergeAncestry: "false" } }).success).toBe(false);
  });
  it("accepts only version 1 of the workspace environment capability", () => {
    const manifest = { id: "example.storage", apiVersion: 1, version: "1.0.0", displayName: "Storage", description: "Storage", author: "Tests",
      categories: ["workspace"], capabilities: ["workspaces.manage", "events.subscribe"], resourceLifecycle: ["project"],
      entrypoints: { worker: "worker.js" }, workspaceProvider: { modes: ["isolated_workspace"], strategies: ["git_worktree"] } };
    expect(pluginManifestV1Schema.parse(manifest).workspaceProvider?.workspaceEnvironmentVersion).toBeUndefined();
    expect(pluginManifestV1Schema.parse({ ...manifest, workspaceProvider: { ...manifest.workspaceProvider, workspaceEnvironmentVersion: 1 } })
      .workspaceProvider?.workspaceEnvironmentVersion).toBe(1);
    for (const workspaceEnvironmentVersion of [2, "1", true])
      expect(pluginManifestV1Schema.safeParse({ ...manifest, workspaceProvider: { ...manifest.workspaceProvider, workspaceEnvironmentVersion } }).success).toBe(false);
  });
  it("limits environment skills to unique declarations owned by the plugin", () => {
    const manifest = { ...buildSandboxProviderManifest({ skillKeys: ["desktop"] }),
      capabilities: ["environment.drivers.register", "skills.managed"],
      skills: [{ skillKey: "desktop", displayName: "Desktop" }] };
    expect(pluginManifestV1Schema.parse(manifest).environmentDrivers![0].skillKeys).toEqual(["desktop"]);
    for (const keys of [["missing"], ["desktop", "desktop"]]) {
      expect(pluginManifestV1Schema.safeParse({ ...manifest,
        environmentDrivers: [{ ...manifest.environmentDrivers[0], skillKeys: keys }] }).success).toBe(false);
    }
    expect(pluginManifestV1Schema.safeParse({ ...manifest, capabilities: ["environment.drivers.register"] }).success).toBe(false);
  });
  it("accepts protected environment keys only as variable names", () => {
    expect(pluginManifestV1Schema.parse(buildSandboxProviderManifest({ protectedEnvironmentKeys: ["DESKTOP_SESSION"] }))
      .environmentDrivers?.[0]?.protectedEnvironmentKeys).toEqual(["DESKTOP_SESSION"]);
    for (const keys of [["BAD-NAME"], ["1BAD"], "DESKTOP_SESSION", Array.from({ length: 65 }, (_, index) => `K${index}`)]) {
      expect(pluginManifestV1Schema.safeParse(buildSandboxProviderManifest({ protectedEnvironmentKeys: keys })).success).toBe(false);
    }
  });
  it("retains the agent prerequisite on environment drivers", () => {
    const manifest = { ...buildSandboxProviderManifest({ requiresAgent: true }), agentLifecycle: true,
      capabilities: ["environment.drivers.register", "agents.lifecycle.manage"] };
    expect(pluginManifestV1Schema.parse(manifest).environmentDrivers?.[0]?.requiresAgent).toBe(true);
    expect(pluginManifestV1Schema.safeParse(buildSandboxProviderManifest({ requiresAgent: "true" })).success).toBe(false);
    expect(pluginManifestV1Schema.safeParse({ ...manifest, agentLifecycle: undefined }).success).toBe(false);
  });
  it("requires authority for required agent lifecycle participants", () => {
    const manifest = { id: "example.lifecycle", apiVersion: 1, version: "0.1.0", displayName: "Lifecycle", description: "Lifecycle tests", author: "Tests", categories: ["automation"], entrypoints: { worker: "worker.js" }, agentLifecycle: true };
    expect(pluginManifestV1Schema.safeParse({ ...manifest, capabilities: ["agents.read"] }).success).toBe(false);
    expect(pluginManifestV1Schema.parse({ ...manifest, capabilities: ["agents.lifecycle.manage"] }).agentLifecycle).toBe(true);
  });

  it("requires subscription authority and known resource types for durable delivery", () => {
    const manifest = { id: "example.lifecycle", apiVersion: 1, version: "1.0.0", displayName: "Lifecycle", description: "Lifecycle tests", author: "Tests", categories: ["automation"], entrypoints: { worker: "worker.js" }, resourceLifecycle: ["project"] };
    expect(pluginManifestV1Schema.safeParse({ ...manifest, capabilities: ["projects.read"] }).success).toBe(false);
    expect(pluginManifestV1Schema.parse({ ...manifest, capabilities: ["events.subscribe"] }).resourceLifecycle).toEqual(["project"]);
    for (const resourceLifecycle of [[], ["issue"]]) {
      expect(pluginManifestV1Schema.safeParse({ ...manifest, resourceLifecycle, capabilities: ["events.subscribe"] }).success).toBe(false);
    }
  });

  it("requires routing authority for native pooled connector declarations without a custom UI bundle", () => {
    const manifest = { id: "example.pool", apiVersion: 1, version: "0.1.0", displayName: "Pool", description: "Pool", author: "Tests", categories: ["connector"], entrypoints: { worker: "worker.js" }, aiConnectionRouter: { name: "AI connection pool", description: "Use saved connections" } };
    expect(pluginManifestV1Schema.safeParse({ ...manifest, capabilities: ["ui.page.register"] }).success).toBe(false);
    expect(pluginManifestV1Schema.parse({ ...manifest, capabilities: ["ai.connections.route"] }).aiConnectionRouter).toEqual(manifest.aiConnectionRouter);
  });
  it("accepts existing-style plugins that do not request access or authorization capabilities", () => {
    const parsed = pluginManifestV1Schema.parse({
      id: "paperclip.compat-dashboard",
      apiVersion: 1,
      version: "0.1.0",
      displayName: "Compat Dashboard",
      description: "Dashboard-only plugin without access or authorization host APIs.",
      author: "Paperclip",
      categories: ["ui"],
      capabilities: ["ui.dashboardWidget.register"],
      entrypoints: {
        worker: "./dist/worker.js",
        ui: "./dist/ui.js",
      },
      ui: {
        slots: [
          {
            type: "dashboardWidget",
            id: "compat-dashboard",
            displayName: "Compat Dashboard",
            exportName: "CompatDashboard",
          },
        ],
      },
    });

    expect(parsed.capabilities).toEqual(["ui.dashboardWidget.register"]);
  });

  it("accepts sandbox provider template config bindings", () => {
    const parsed = pluginManifestV1Schema.parse({
      id: "paperclip.template-provider",
      apiVersion: 1,
      version: "0.1.0",
      displayName: "Template Provider",
      description: "Sandbox provider with captured template config binding.",
      author: "Paperclip",
      categories: ["automation"],
      capabilities: ["environment.drivers.register"],
      entrypoints: { worker: "./dist/worker.js" },
      environmentDrivers: [
        {
          driverKey: "template-provider",
          kind: "sandbox_provider",
          displayName: "Template Provider",
          supportsTemplateCapture: true,
          templateRefKind: "provider_template",
          templateConfigBinding: {
            field: "templateId",
            unsetFields: ["image"],
          },
          configSchema: { type: "object" },
        },
      ],
    });

    expect(parsed.environmentDrivers?.[0]?.templateConfigBinding).toEqual({
      field: "templateId",
      unsetFields: ["image"],
    });
  });

  it("rejects template config bindings that replace provider identity", () => {
    const parsed = pluginManifestV1Schema.safeParse({
      id: "paperclip.bad-template-provider",
      apiVersion: 1,
      version: "0.1.0",
      displayName: "Bad Template Provider",
      categories: ["automation"],
      capabilities: ["environment.drivers.register"],
      entrypoints: { worker: "./dist/worker.js" },
      environmentDrivers: [
        {
          driverKey: "bad-template-provider",
          kind: "sandbox_provider",
          displayName: "Bad Template Provider",
          templateConfigBinding: {
            field: "provider",
          },
          configSchema: { type: "object" },
        },
      ],
    });

    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues.some((issue) => issue.message.includes("provider key"))).toBe(true);
  });
});

describe("plugin managed routine validators", () => {
  it("accepts core issue surface visibility values in routine templates", () => {
    const parsed = pluginManagedRoutineDeclarationSchema.parse({
      routineKey: "wiki.refresh",
      title: "Refresh Wiki",
      activityGatePolicy: "require_external_activity",
      activityGateScope: "project",
      issueTemplate: { surfaceVisibility: "default" },
    });

    expect(parsed.issueTemplate?.surfaceVisibility).toBe("default");
    expect(parsed.activityGatePolicy).toBe("require_external_activity");
    expect(parsed.activityGateScope).toBe("project");
  });

  it("rejects non-core issue surface visibility values in routine templates", () => {
    const parsed = pluginManagedRoutineDeclarationSchema.safeParse({
      routineKey: "wiki.refresh",
      title: "Refresh Wiki",
      issueTemplate: { surfaceVisibility: "normal" },
    });

    expect(parsed.success).toBe(false);
  });
});

describe("plugin managed skill validators", () => {
  const baseManifest = {
    id: "paperclip.test-managed-skills",
    apiVersion: 1,
    version: "0.1.0",
    displayName: "Managed Skills",
    description: "Managed skills test plugin.",
    author: "Paperclip",
    categories: ["automation"],
    entrypoints: { worker: "./dist/worker.js" },
  } as const;

  it("requires skills.managed when managed skills are declared", () => {
    const parsed = pluginManifestV1Schema.safeParse({
      ...baseManifest,
      capabilities: [],
      skills: [{ skillKey: "wiki-maintainer", displayName: "Wiki Maintainer" }],
    });

    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues.some((issue) => issue.message.includes("skills.managed"))).toBe(true);
  });

  it("accepts managed skills with the skills.managed capability", () => {
    const parsed = pluginManifestV1Schema.parse({
      ...baseManifest,
      capabilities: ["skills.managed"],
      skills: [{ skillKey: "wiki-maintainer", displayName: "Wiki Maintainer" }],
    });

    expect(parsed.skills?.[0]?.skillKey).toBe("wiki-maintainer");
  });
});

describe("plugin UI slot validators", () => {
  it("accepts route-scoped sidebar slots with a routePath", () => {
    const parsed = pluginUiSlotDeclarationSchema.parse({
      type: "routeSidebar",
      id: "wiki-route-sidebar",
      displayName: "Wiki Sidebar",
      exportName: "WikiSidebar",
      routePath: "wiki",
    });

    expect(parsed.routePath).toBe("wiki");
  });

  it("requires route-scoped sidebar slots to declare a routePath", () => {
    const parsed = pluginUiSlotDeclarationSchema.safeParse({
      type: "routeSidebar",
      id: "wiki-route-sidebar",
      displayName: "Wiki Sidebar",
      exportName: "WikiSidebar",
    });

    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues[0]?.message).toBe("routeSidebar slots require routePath");
  });

  it("keeps reserved company route protection for route-scoped sidebars", () => {
    const parsed = pluginUiSlotDeclarationSchema.safeParse({
      type: "routeSidebar",
      id: "settings-route-sidebar",
      displayName: "Settings Sidebar",
      exportName: "SettingsSidebar",
      routePath: "settings",
    });

    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues.some((issue) => issue.message.includes("reserved by the host"))).toBe(true);
  });

  it("accepts workspace entity types as detailTab targets", () => {
    const parsed = pluginUiSlotDeclarationSchema.parse({
      type: "detailTab",
      id: "workspace-diff-viewer",
      displayName: "Diff",
      exportName: "WorkspaceDiffViewer",
      entityTypes: ["execution_workspace", "project_workspace"],
    });

    expect(parsed.entityTypes).toEqual(["execution_workspace", "project_workspace"]);
  });

  it("accepts execution_workspace as a toolbarButton entityType", () => {
    const parsed = pluginUiSlotDeclarationSchema.parse({
      type: "toolbarButton",
      id: "workspace-open-diff",
      displayName: "Open diff",
      exportName: "OpenWorkspaceDiffButton",
      entityTypes: ["execution_workspace"],
    });

    expect(parsed.entityTypes).toEqual(["execution_workspace"]);
  });

  it("accepts company settings page slots with a non-core settings route", () => {
    const parsed = pluginUiSlotDeclarationSchema.parse({
      type: "companySettingsPage",
      id: "permissions-settings",
      displayName: "Permissions",
      exportName: "PermissionsSettingsPage",
      routePath: "permissions",
    });

    expect(parsed.routePath).toBe("permissions");
  });

  it("prevents company settings page slots from shadowing core settings routes", () => {
    const parsed = pluginUiSlotDeclarationSchema.safeParse({
      type: "companySettingsPage",
      id: "instance-settings",
      displayName: "Instance",
      exportName: "InstanceSettingsPage",
      routePath: "instance",
    });

    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues.some((issue) => issue.message.includes("reserved by the host"))).toBe(true);
  });

  it("accepts mountScope on appShellOverlay slots and rejects it on other slot types", () => {
    const sessionSlot = pluginUiSlotDeclarationSchema.parse({
      type: "appShellOverlay",
      id: "runtime-analytics",
      displayName: "Analytics",
      exportName: "AnalyticsRuntime",
      mountScope: "session",
    });
    expect(sessionSlot.mountScope).toBe("session");

    const shellSlot = pluginUiSlotDeclarationSchema.parse({
      type: "appShellOverlay",
      id: "support-chat",
      displayName: "Support",
      exportName: "SupportChat",
      mountScope: "shell",
    });
    expect(shellSlot.mountScope).toBe("shell");

    const invalid = pluginUiSlotDeclarationSchema.safeParse({
      type: "sidebar",
      id: "bad-scope",
      displayName: "Bad Scope",
      exportName: "BadScope",
      mountScope: "session",
    });
    expect(invalid.success).toBe(false);
    if (invalid.success) return;
    expect(invalid.error.issues[0]?.message).toBe("mountScope is only supported for appShellOverlay slots");
  });
});

describe("sandbox provider capability declaration validators", () => {
  it("bounds an optional per-agent concurrency default", () => {
    for (const value of [1, 2, 50]) {
      const parsed = pluginManifestV1Schema.parse(buildSandboxProviderManifest({ defaultMaxConcurrentRuns: value }));
      expect(parsed.environmentDrivers?.[0]?.defaultMaxConcurrentRuns).toBe(value);
    }
    for (const value of [0, 51, 1.5, "2"]) {
      expect(pluginManifestV1Schema.safeParse(buildSandboxProviderManifest({ defaultMaxConcurrentRuns: value })).success).toBe(false);
    }
  });

  it("preserves a declared acquisition budget and keeps it optional", () => {
    const parsed = pluginManifestV1Schema.parse(
      buildSandboxProviderManifest({ defaultAcquireTimeoutMs: 300_000 }),
    );
    expect(parsed.environmentDrivers?.[0]?.defaultAcquireTimeoutMs).toBe(300_000);
    const legacy = pluginManifestV1Schema.parse(buildSandboxProviderManifest({}));
    expect(legacy.environmentDrivers?.[0]?.defaultAcquireTimeoutMs).toBeUndefined();
  });

  it.each([0, -1, 1.5, Infinity, NaN, "300000", 86_400_001])(
    "rejects an invalid acquisition budget: %s",
    (defaultAcquireTimeoutMs) => {
      expect(pluginManifestV1Schema.safeParse(
        buildSandboxProviderManifest({ defaultAcquireTimeoutMs }),
      ).success).toBe(false);
    },
  );

  it("test_manifest_accepts_sandbox_capabilities_and_rejects_unknown_capability_keys", () => {
    const parsed = pluginManifestV1Schema.parse(
      buildSandboxProviderManifest({
        sandboxCapabilities: {
          reusableLeases: true,
          nativeSyncIn: true,
          nativeSyncOut: false,
          persistentProcessSessions: true,
          independentControlCommands: false,
          incrementalSessionOutput: true,
        },
      }),
    );

    expect(parsed.environmentDrivers?.[0]?.sandboxCapabilities).toEqual({
      reusableLeases: true,
      nativeSyncIn: true,
      nativeSyncOut: false,
      persistentProcessSessions: true,
      independentControlCommands: false,
      incrementalSessionOutput: true,
    });

    const rejected = pluginManifestV1Schema.safeParse(
      buildSandboxProviderManifest({
        sandboxCapabilities: {
          reusableLeases: true,
          // A typo or unknown capability name must fail validation, not drop
          // silently. The nested schema is `.strict()`.
          nativeSync: true,
        },
      }),
    );

    expect(rejected.success).toBe(false);
  });

  it("test_manifest_accepts_concurrent_sync_operations_capability", () => {
    // A provider opts in to parallel bidirectional file sync with this key. The
    // strict schema accepts it and keeps the declared value.
    const parsed = pluginManifestV1Schema.parse(
      buildSandboxProviderManifest({
        sandboxCapabilities: { concurrentSyncOperations: true },
      }),
    );

    expect(parsed.environmentDrivers?.[0]?.sandboxCapabilities).toEqual({
      concurrentSyncOperations: true,
    });
  });

  it("test_manifest_rejects_unknown_sync_concurrency_capability_key", () => {
    // A neighboring but unknown concurrency key must fail validation, not drop
    // silently. The strict schema rejects a capability the host does not honor.
    const rejected = pluginManifestV1Schema.safeParse(
      buildSandboxProviderManifest({
        sandboxCapabilities: { concurrentSyncAndExec: true },
      }),
    );
    expect(rejected.success).toBe(false);
  });

  it("test_supports_reusable_leases_compat_maps_to_reusable_leases", () => {
    const parsed = pluginManifestV1Schema.parse(
      buildSandboxProviderManifest({ supportsReusableLeases: true }),
    );
    const driver = parsed.environmentDrivers?.[0];

    expect(driver?.sandboxCapabilities).toBeUndefined();
    expect(resolveDeclaredSandboxCapabilities(driver!).reusableLeases).toBe(true);
  });

  it("test_sandbox_capabilities_reusable_leases_wins_over_compat_field", () => {
    const parsed = pluginManifestV1Schema.parse(
      buildSandboxProviderManifest({
        supportsReusableLeases: true,
        sandboxCapabilities: { reusableLeases: false },
      }),
    );
    const driver = parsed.environmentDrivers?.[0];

    // The nested declaration wins over the legacy compat flag when both exist.
    expect(resolveDeclaredSandboxCapabilities(driver!).reusableLeases).toBe(false);
  });
});

describe("login pty transport capability and legacy alias", () => {
  it("test_login_pty_new_field_parses_and_carries_the_flag", () => {
    const parsed = pluginManifestV1Schema.parse(
      buildSandboxProviderManifest({ supportsLoginPty: true }),
    );

    expect(parsed.environmentDrivers?.[0]?.supportsLoginPty).toBe(true);
  });

  it("test_legacy_alias_only_canonicalizes_onto_login_pty", () => {
    const parsed = pluginManifestV1Schema.parse(
      buildSandboxProviderManifest({ supportsSetupTokenLogin: true }),
    );
    const driver = parsed.environmentDrivers?.[0];

    // The validator maps the deprecated alias onto the canonical field at parse
    // time, and it drops the alias so a downstream reader cannot read the old
    // name.
    expect(driver?.supportsLoginPty).toBe(true);
    expect(driver).not.toHaveProperty("supportsSetupTokenLogin");
  });

  it("test_conflicting_alias_and_new_field_reject", () => {
    const rejected = pluginManifestV1Schema.safeParse(
      buildSandboxProviderManifest({
        supportsLoginPty: true,
        supportsSetupTokenLogin: false,
      }),
    );

    expect(rejected.success).toBe(false);
  });

  it("test_matching_alias_and_new_field_pass", () => {
    const parsed = pluginManifestV1Schema.parse(
      buildSandboxProviderManifest({
        supportsLoginPty: true,
        supportsSetupTokenLogin: true,
      }),
    );

    expect(parsed.environmentDrivers?.[0]?.supportsLoginPty).toBe(true);
  });

  it("test_unknown_login_field_misspelling_rejects", () => {
    const rejected = pluginManifestV1Schema.safeParse(
      buildSandboxProviderManifest({ supportsLoginPTY: true }),
    );

    expect(rejected.success).toBe(false);
  });

  it("test_login_pty_accepts_literal_booleans_only", () => {
    const rejected = pluginManifestV1Schema.safeParse(
      buildSandboxProviderManifest({ supportsLoginPty: "true" }),
    );

    expect(rejected.success).toBe(false);
  });
});

describe("plugin WebSocket company resolution", () => {
  const route = { routeKey: "channel.connect", method: "GET", path: "/channels/:channelId", auth: "board", capability: "api.routes.register" };

  it("rejects body resolution only for WebSocket routes", () => {
    const companyResolution = { from: "body", key: "companyId" };
    expect(pluginApiRouteDeclarationSchema.safeParse({ ...route, companyResolution }).success).toBe(true);
    expect(pluginApiRouteDeclarationSchema.safeParse({ ...route, companyResolution, transport: "websocket" }).success).toBe(false);
  });

  it.each([
    undefined,
    { from: "query", key: "companyId" },
    { from: "issue", param: "issueId" },
    { from: "agent", param: "agentId" },
  ])("accepts body-free resolution %j", (companyResolution) => {
    expect(pluginApiRouteDeclarationSchema.safeParse({ ...route, companyResolution, transport: "websocket" }).success).toBe(true);
  });
});

describe("plugin task side-panel declarations", () => {
  const slot = { type: "detailTab", id: "view", displayName: "Live view", exportName: "LiveView", entityTypes: ["agent"], taskSidePanel: { availabilityPath: "/agents/:entityId/view/availability" } };
  const route = { routeKey: "view.availability", method: "GET", path: slot.taskSidePanel.availabilityPath, auth: "board", capability: "api.routes.register", companyResolution: { from: "agent", param: "entityId" } };
  const manifest = { id: "example.live-view", apiVersion: 1, version: "1.0.0", displayName: "Live view", description: "Live view", author: "Tests", categories: ["ui"], capabilities: ["ui.detailTab.register", "api.routes.register"], entrypoints: { worker: "worker.js", ui: "ui.js" }, ui: { slots: [slot] }, apiRoutes: [route] };
  it("accepts an optional panel backed by an authorized plugin-local agent route", () => {
    expect(pluginManifestV1Schema.parse(manifest).ui?.slots?.[0]?.taskSidePanel).toEqual(slot.taskSidePanel);
  });
  it("accepts an explicit UI-independent activity mapping and preserves legacy declarations", () => {
    const activation = { namespace: "example.runtime", activityKey: "desktop.used" };
    expect(pluginUiSlotDeclarationSchema.parse({ ...slot, taskSidePanel: { ...slot.taskSidePanel, activation } }).taskSidePanel?.activation).toEqual(activation);
    expect(pluginUiSlotDeclarationSchema.parse(slot).taskSidePanel?.activation).toBeUndefined();
    for (const value of ["视".repeat(60), "😀".repeat(160)]) {
      expect(pluginUiSlotDeclarationSchema.safeParse({ ...slot, taskSidePanel: { ...slot.taskSidePanel, activation: { namespace: value, activityKey: value } } }).success).toBe(true);
    }
    for (const activation of [{ namespace: "", activityKey: "used" }, { namespace: "runtime", activityKey: "😀".repeat(161) }, { namespace: "runtime", activityKey: "\u007f" }, { namespace: "runtime", activityKey: "used", runId: "other" }]) {
      expect(pluginUiSlotDeclarationSchema.safeParse({ ...slot, taskSidePanel: { ...slot.taskSidePanel, activation } }).success).toBe(false);
    }
  });
  it("accepts a GET availability route when a POST at the same path is declared first", () => {
    expect(pluginManifestV1Schema.safeParse({ ...manifest, apiRoutes: [{ ...route, routeKey: "view.update", method: "POST" }, route] }).success).toBe(true);
  });
  it.each(["https://example.test/:entityId", "//example/:entityId", "/../:entityId", "/agents/:entityId?redirect=elsewhere", "/agents/:agentId/view"])("rejects unsafe or unsupported path %s", availabilityPath => {
    expect(pluginUiSlotDeclarationSchema.safeParse({ ...slot, taskSidePanel: { availabilityPath } }).success).toBe(false);
  });
  it("rejects non-agent and non-detail contributions", () => {
    expect(pluginUiSlotDeclarationSchema.safeParse({ ...slot, entityTypes: ["issue"] }).success).toBe(false);
    expect(pluginUiSlotDeclarationSchema.safeParse({ ...slot, type: "page" }).success).toBe(false);
  });
  it.each([[], [{ ...route, method: "POST" }], [{ ...route, auth: "agent" }], [{ ...route, companyResolution: { from: "query", key: "companyId" } }]].map(apiRoutes => ({ apiRoutes })))("requires a declared board GET route scoped to the supplied agent", ({ apiRoutes }) => {
    expect(pluginManifestV1Schema.safeParse({ ...manifest, apiRoutes }).success).toBe(false);
  });
  describe("close path", () => {
    const closePath = "/agents/:entityId/view/close";
    const closing = { ...slot, taskSidePanel: { ...slot.taskSidePanel, closePath } };
    const closeRoute = { ...route, routeKey: "view.close", method: "POST", path: closePath };
    const withClose = { ...manifest, ui: { slots: [closing] }, apiRoutes: [route, closeRoute] };
    it("accepts an optional close path backed by an authorized POST route", () => {
      expect(pluginManifestV1Schema.parse(withClose).ui?.slots?.[0]?.taskSidePanel?.closePath).toBe(closePath);
      expect(pluginManifestV1Schema.parse(manifest).ui?.slots?.[0]?.taskSidePanel?.closePath).toBeUndefined();
    });
    it("accepts a close path that shares the availability path", () => {
      const shared = { ...slot, taskSidePanel: { ...slot.taskSidePanel, closePath: slot.taskSidePanel.availabilityPath } };
      expect(pluginManifestV1Schema.safeParse({ ...manifest, ui: { slots: [shared] }, apiRoutes: [route, { ...route, routeKey: "view.close", method: "POST" }] }).success).toBe(true);
    });
    it.each(["https://example.test/:entityId", "//example/:entityId", "/../:entityId", "/agents/:entityId?redirect=elsewhere", "/agents/:agentId/close", ""])("rejects unsafe or unsupported close path %j", closePath => {
      expect(pluginUiSlotDeclarationSchema.safeParse({ ...slot, taskSidePanel: { ...slot.taskSidePanel, closePath } }).success).toBe(false);
    });
    it.each([[route], [route, { ...closeRoute, method: "GET" }], [route, { ...closeRoute, method: "DELETE" }], [route, { ...closeRoute, auth: "agent" }], [route, { ...closeRoute, companyResolution: { from: "query", key: "companyId" } }], [route, { ...closeRoute, companyResolution: { from: "agent", param: "agentId" } }], [closeRoute]].map(apiRoutes => ({ apiRoutes })))("requires a declared board POST route scoped to the supplied agent", ({ apiRoutes }) => {
      expect(pluginManifestV1Schema.safeParse({ ...withClose, apiRoutes }).success).toBe(false);
    });
  });
});

describe("plugin chat-embed declarations", () => {
  const activation = { namespace: "example.runtime", activityKey: "view.opened" };
  const slot = { type: "detailTab", id: "browser", displayName: "Browser", exportName: "BrowserTab", entityTypes: ["agent"], chatEmbed: { availabilityPath: "/agents/:entityId/browser/availability", activation, preferInline: true } };
  const route = { routeKey: "browser.availability", method: "GET", path: slot.chatEmbed.availabilityPath, auth: "board", capability: "api.routes.register", companyResolution: { from: "agent", param: "entityId" } };
  const manifest = { id: "example.live-view", apiVersion: 1, version: "1.0.0", displayName: "Live view", description: "Live view", author: "Tests", categories: ["ui"], capabilities: ["ui.detailTab.register", "api.routes.register"], entrypoints: { worker: "worker.js", ui: "ui.js" }, ui: { slots: [slot] }, apiRoutes: [route] };
  it("accepts a chatEmbed backed by an authorized board GET route and required activation", () => {
    expect(pluginManifestV1Schema.parse(manifest).ui?.slots?.[0]?.chatEmbed).toEqual(slot.chatEmbed);
  });
  it("rejects chatEmbed without activation, on non-agent slots, or without matching board GET route", () => {
    expect(pluginUiSlotDeclarationSchema.safeParse({ ...slot, chatEmbed: { availabilityPath: slot.chatEmbed.availabilityPath } }).success).toBe(false);
    expect(pluginUiSlotDeclarationSchema.safeParse({ ...slot, entityTypes: ["issue"] }).success).toBe(false);
    expect(pluginUiSlotDeclarationSchema.safeParse({ ...slot, type: "page" }).success).toBe(false);
    expect(pluginManifestV1Schema.safeParse({ ...manifest, apiRoutes: [] }).success).toBe(false);
    expect(pluginManifestV1Schema.safeParse({ ...manifest, apiRoutes: [{ ...route, auth: "agent" }] }).success).toBe(false);
  });
  it("requires a declared board POST route when chatEmbed specifies closePath", () => {
    const closePath = "/agents/:entityId/browser/close";
    const closeRoute = { ...route, routeKey: "browser.close", method: "POST", path: closePath };
    const withClose = { ...manifest, ui: { slots: [{ ...slot, chatEmbed: { ...slot.chatEmbed, closePath } }] } };
    expect(pluginManifestV1Schema.safeParse({ ...withClose, apiRoutes: [route] }).success).toBe(false);
    expect(pluginManifestV1Schema.safeParse({ ...withClose, apiRoutes: [route, closeRoute] }).success).toBe(true);
  });
});


describe("agent environment slot requirements", () => {
  const slot = { type: "detailTab", id: "view", displayName: "View", exportName: "View", entityTypes: ["agent"], agentEnvironmentDriver: "tasks" };
  it("preserves the optional driver requirement", () => {
    expect(pluginUiSlotDeclarationSchema.parse(slot).agentEnvironmentDriver).toBe("tasks");
  });
  it.each([{ agentEnvironmentDriver: "" }, { entityTypes: ["issue"] }, { entityTypes: ["agent", "issue"] }, { type: "page" }])("rejects unsupported requirements %j", patch => {
    expect(pluginUiSlotDeclarationSchema.safeParse({ ...slot, ...patch }).success).toBe(false);
  });
});

describe("supported adapters", () => {
  const taskDriver = { kind: "environment_driver", supportsTasks: true, supportsLoginPty: true, creationOperationVersion: 1 };
  it("accepts a task driver that hosts the sign-in of every listed adapter", () => {
    const parsed = pluginManifestV1Schema.parse(buildSandboxProviderManifest({ ...taskDriver,
      supportedAdapters: ["claude_local", "codex_local", "grok_local", "copilot_runtime", "opencode_local"] }));
    expect(parsed.environmentDrivers?.[0]?.supportedAdapters).toEqual(["claude_local", "codex_local", "grok_local", "copilot_runtime", "opencode_local"]);
  });
  it("rejects an adapter with a Paperclip sign-in on a driver that cannot host it", () => {
    for (const driver of [{ ...taskDriver, supportsLoginPty: false }, { ...taskDriver, creationOperationVersion: undefined }]) {
      expect(pluginManifestV1Schema.safeParse(buildSandboxProviderManifest({ ...driver, supportedAdapters: ["grok_local"] })).success).toBe(false);
    }
    expect(pluginManifestV1Schema.safeParse(buildSandboxProviderManifest({ ...taskDriver, supportsLoginPty: false,
      supportedAdapters: ["copilot_runtime", "opencode_local"] })).success).toBe(true);
  });
  it("rejects the list outside a Runner task environment driver, and duplicates", () => {
    for (const kind of ["sandbox_provider", undefined]) {
      expect(pluginManifestV1Schema.safeParse(buildSandboxProviderManifest({ ...taskDriver, kind, supportedAdapters: ["copilot_runtime"] })).success).toBe(false);
    }
    expect(pluginManifestV1Schema.safeParse(buildSandboxProviderManifest({ ...taskDriver, supportsTasks: false, supportedAdapters: ["copilot_runtime"] })).success).toBe(false);
    expect(pluginManifestV1Schema.safeParse(buildSandboxProviderManifest({ ...taskDriver, supportedAdapters: ["claude_local", "claude_local"] })).success).toBe(false);
  });
});


describe("plugin tool risk declarations", () => {
  const tool = { name: "sync", displayName: "Sync", description: "Synchronize state", parametersSchema: { type: "object" } };
  it("preserves supported explicit risk and keeps legacy declarations compatible", () => {
    expect(pluginToolDeclarationSchema.parse(tool).risk).toBeUndefined();
    for (const risk of ["read", "write", "destructive"]) {
      expect(pluginToolDeclarationSchema.parse({ ...tool, risk }).risk).toBe(risk);
    }
  });
  it("rejects unsupported risk classifications", () => {
    for (const risk of ["safe", null, true]) expect(pluginToolDeclarationSchema.safeParse({ ...tool, risk }).success).toBe(false);
  });
});

it("negotiates skill archives only for task drivers implementing version one", () => {
  const driver = { kind: "environment_driver", supportsTasks: true, runtimeSkillPackagesVersion: 1 };
  const accepts = (overrides: Record<string, unknown>) =>
    pluginManifestV1Schema.safeParse(buildSandboxProviderManifest({ ...driver, ...overrides })).success;
  expect(accepts({})).toBe(true);
  expect(accepts({ supportsTasks: false })).toBe(false);
  expect(accepts({ runtimeSkillPackagesVersion: 2 })).toBe(true);
  expect(accepts({ runtimeSkillPackagesVersion: 3 })).toBe(false);
});

describe("warm adapters", () => {
  const taskDriver = { kind: "environment_driver", supportsTasks: true, warmTaskVersion: 1 };
  const accepts = (driver: Record<string, unknown>) => pluginManifestV1Schema.safeParse(buildSandboxProviderManifest(driver)).success;
  it("accepts a list only on a warm Runner task driver, without duplicates", () => {
    expect(accepts({ ...taskDriver, warmAdapters: ["antigravity_runtime"] })).toBe(true);
    expect(accepts({ ...taskDriver, warmAdapters: ["antigravity_runtime", "antigravity_runtime"] })).toBe(false);
    expect(accepts({ ...taskDriver, warmTaskVersion: undefined, warmAdapters: ["antigravity_runtime"] })).toBe(false);
    expect(accepts({ ...taskDriver, supportsTasks: false, warmAdapters: ["antigravity_runtime"] })).toBe(false);
  });
  it("accepts only names from supportedAdapters when the driver lists them", () => {
    const supportedAdapters = ["antigravity_runtime", "acme_runtime"];
    expect(accepts({ ...taskDriver, supportedAdapters, warmAdapters: ["acme_runtime"] })).toBe(true);
    expect(accepts({ ...taskDriver, supportedAdapters, warmAdapters: ["antigravity"] })).toBe(false);
  });
});

describe("webhooks.broker.provide capability", () => {
  const baseBrokerManifest = {
    id: "example.webhook-broker",
    apiVersion: 1 as const,
    version: "1.0.0",
    displayName: "Webhook Broker",
    description: "Generic webhook broker plugin",
    author: "Tests",
    categories: ["connector" as const],
    capabilities: ["webhooks.broker.provide" as const],
    entrypoints: { worker: "dist/worker.js" },
  };

  it("accepts webhooks.broker.provide capability with or without webhookBroker channel declaration", () => {
    expect(pluginManifestV1Schema.safeParse(baseBrokerManifest).success).toBe(true);
    expect(
      pluginManifestV1Schema.safeParse({
        ...baseBrokerManifest,
        webhookBroker: { channels: ["slack-events", "slack-forms", "github-app", "photon-receiver"] },
      }).success,
    ).toBe(true);
  });

  it("requires webhooks.broker.provide when webhookBroker is declared and rejects duplicate or unknown channels", () => {
    expect(
      pluginManifestV1Schema.safeParse({
        ...baseBrokerManifest,
        capabilities: ["http.outbound"],
        webhookBroker: { channels: ["slack-events"] },
      }).success,
    ).toBe(false);
    expect(
      pluginManifestV1Schema.safeParse({
        ...baseBrokerManifest,
        webhookBroker: { channels: ["slack-events", "slack-events"] },
      }).success,
    ).toBe(false);
    expect(
      pluginManifestV1Schema.safeParse({
        ...baseBrokerManifest,
        webhookBroker: { channels: ["unknown-channel"] },
      }).success,
    ).toBe(false);
  });
});

describe("mcp.broker.provide capability", () => {
  it("includes mcp.broker.provide in PLUGIN_CAPABILITIES and accepts manifests declaring it", () => {
    expect(PLUGIN_CAPABILITIES).toContain("mcp.broker.provide");
    expect(
      pluginManifestV1Schema.safeParse({
        id: "example.mcp-broker",
        apiVersion: 1,
        version: "1.0.0",
        displayName: "MCP Broker",
        description: "Generic MCP broker plugin",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["mcp.broker.provide"],
        entrypoints: { worker: "dist/worker.js" },
      }).success,
    ).toBe(true);
  });
});

describe("ai.trial.provide capability and trial UI slots", () => {
  it("includes ai.trial.provide in PLUGIN_CAPABILITIES and accepts manifests declaring it with trial UI slots", () => {
    expect(PLUGIN_CAPABILITIES).toContain("ai.trial.provide");
    expect(
      pluginManifestV1Schema.safeParse({
        id: "example.trial-provider",
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Managed Trial Provider",
        description: "Generic managed trial inference plugin",
        author: "Tests",
        categories: ["connector", "ui"],
        capabilities: ["ai.trial.provide", "ui.action.register"],
        entrypoints: { worker: "dist/worker.js", ui: "dist/ui" },
        ui: {
          slots: [
            {
              type: "trialBlockedBanner",
              id: "trial-blocked-banner",
              displayName: "Trial Blocked Banner",
              exportName: "TrialBlockedBanner",
            },
            {
              type: "trialGateOverlay",
              id: "trial-gate-overlay",
              displayName: "Trial Gate Overlay",
              exportName: "TrialGateOverlay",
            },
          ],
        },
      }).success,
    ).toBe(true);
  });
});
