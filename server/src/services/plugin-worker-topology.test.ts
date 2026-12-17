import { describe, expect, it } from "vitest";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { SINGLETON_LEADER_SCOPES } from "./singleton-leader-lease.js";
import {
  PAPERCLIP_PROCESS_ROLE_ENV_VAR,
  classifyBackgroundDutyTopology,
  classifyPluginWorkerTopology,
  hasScheduledPluginJobs,
  isSandboxOrEnvironmentDriverPlugin,
  isStatefulInboundChatGatewayPlugin,
  resolvePaperclipProcessRole,
  type PluginTopologyManifestInput,
} from "./plugin-worker-topology.js";

/** Faithful manifest shape of `packages/plugins/sandbox-providers/daytona/src/manifest.ts`. */
const daytonaManifest: PaperclipPluginManifestV1 = {
  id: "paperclip.daytona-sandbox-provider",
  apiVersion: 1,
  version: "0.1.11",
  displayName: "Daytona Sandbox Provider",
  description:
    "First-party sandbox provider plugin that provisions Daytona sandboxes as Paperclip execution environments.",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: ["environment.drivers.register"],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  environmentDrivers: [
    {
      driverKey: "daytona",
      kind: "sandbox_provider",
      displayName: "Daytona Sandbox",
      supportsReusableLeases: true,
      configSchema: { type: "object", properties: {} },
    },
  ],
};

/** Faithful manifest shape of `packages/plugins/plugin-workspace-diff/src/manifest.ts`. */
const workspaceDiffManifest: PaperclipPluginManifestV1 = {
  id: "paperclip.workspace-diff",
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Workspace Changes",
  description: "Adds a Changes tab to execution and project workspaces.",
  author: "Paperclip",
  categories: ["workspace", "ui"],
  capabilities: [
    "ui.detailTab.register",
    "execution.workspaces.read",
    "project.workspaces.read",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
    ui: "./dist/ui",
  },
};

describe("resolvePaperclipProcessRole", () => {
  it("defaults to 'all' when PAPERCLIP_PROCESS_ROLE is unset or blank (N=1 compatibility)", () => {
    expect(resolvePaperclipProcessRole({})).toBe("all");
    expect(resolvePaperclipProcessRole({ [PAPERCLIP_PROCESS_ROLE_ENV_VAR]: "" })).toBe("all");
    expect(resolvePaperclipProcessRole({ [PAPERCLIP_PROCESS_ROLE_ENV_VAR]: "   " })).toBe("all");
  });

  it("parses valid process roles case-insensitively and fails closed on invalid values", () => {
    expect(resolvePaperclipProcessRole({ [PAPERCLIP_PROCESS_ROLE_ENV_VAR]: "web" })).toBe("web");
    expect(resolvePaperclipProcessRole({ [PAPERCLIP_PROCESS_ROLE_ENV_VAR]: " WORKER " })).toBe("worker");
    expect(resolvePaperclipProcessRole({ [PAPERCLIP_PROCESS_ROLE_ENV_VAR]: "ALL" })).toBe("all");
    expect(() =>
      resolvePaperclipProcessRole({ [PAPERCLIP_PROCESS_ROLE_ENV_VAR]: "scheduler" }),
    ).toThrow(/PAPERCLIP_PROCESS_ROLE/);
  });
});

describe("classifyPluginWorkerTopology", () => {
  it("classifies the real Daytona sandbox provider manifest as per_worker on worker/all and web_metadata_only on web", () => {
    expect(isSandboxOrEnvironmentDriverPlugin(daytonaManifest)).toBe(true);
    expect(isStatefulInboundChatGatewayPlugin(daytonaManifest)).toBe(false);
    expect(hasScheduledPluginJobs(daytonaManifest)).toBe(false);

    const onAll = classifyPluginWorkerTopology(daytonaManifest, { role: "all" });
    expect(onAll).toMatchObject({
      pluginId: "paperclip.daytona-sandbox-provider",
      role: "all",
      mode: "per_worker",
      intrinsicMode: "per_worker",
      shouldSpawnWorker: true,
      shouldLoadMetadata: true,
      requiresSingletonLeader: false,
      leaderScope: null,
      hasScheduledJobs: false,
      shouldScheduleJobs: false,
      jobLeaderScope: null,
    });

    const onWorker = classifyPluginWorkerTopology(daytonaManifest, { role: "worker" });
    expect(onWorker.mode).toBe("per_worker");
    expect(onWorker.shouldSpawnWorker).toBe(true);
    expect(onWorker.requiresSingletonLeader).toBe(false);

    const onWeb = classifyPluginWorkerTopology(daytonaManifest, { role: "web" });
    expect(onWeb).toMatchObject({
      pluginId: "paperclip.daytona-sandbox-provider",
      role: "web",
      mode: "web_metadata_only",
      intrinsicMode: "per_worker",
      shouldSpawnWorker: false,
      shouldLoadMetadata: true,
      requiresSingletonLeader: false,
      shouldScheduleJobs: false,
    });
  });

  it("classifies stateful inbound chat gateways (Slack/Discord/iMessage) as singleton_leader", () => {
    const gateways: PluginTopologyManifestInput[] = [
      {
        id: "paperclip.slack-gateway",
        categories: ["connector"],
        capabilities: ["events.subscribe", "http.outbound", "issues.create"],
      },
      {
        id: "acme.discord-bot",
        categories: ["connector"],
        capabilities: ["http.outbound", "issue.comments.create"],
      },
      {
        id: "paperclip.imessage-bridge",
        categories: ["connector"],
        capabilities: ["http.outbound"],
      },
    ];

    for (const manifest of gateways) {
      expect(isStatefulInboundChatGatewayPlugin(manifest)).toBe(true);
      const onWorker = classifyPluginWorkerTopology(manifest, { role: "worker" });
      expect(onWorker).toMatchObject({
        pluginId: manifest.id,
        mode: "singleton_leader",
        intrinsicMode: "singleton_leader",
        shouldSpawnWorker: true,
        requiresSingletonLeader: true,
        leaderScope: SINGLETON_LEADER_SCOPES.inboundChatGateways,
      });

      const onWeb = classifyPluginWorkerTopology(manifest, { role: "web" });
      expect(onWeb.mode).toBe("web_metadata_only");
      expect(onWeb.shouldSpawnWorker).toBe(false);
    }

    // Explicit statefulInboundGateway flag classifies custom gateway plugins too.
    const customGateway = classifyPluginWorkerTopology(
      {
        id: "acme.custom-realtime-relay",
        categories: ["connector"],
        capabilities: ["http.outbound"],
      },
      { role: "worker", statefulInboundGateway: true },
    );
    expect(customGateway.mode).toBe("singleton_leader");
    expect(customGateway.leaderScope).toBe(SINGLETON_LEADER_SCOPES.inboundChatGateways);
  });

  it("classifies scheduled cron job plugins as singleton_leader with plugin_scheduled_jobs scope", () => {
    const cronPlugin: PluginTopologyManifestInput = {
      id: "acme.nightly-sync",
      categories: ["automation"],
      capabilities: ["jobs.schedule", "issues.read"],
      jobs: [{ jobKey: "sync", displayName: "Sync", schedule: "*/15 * * * *" }],
    };

    expect(hasScheduledPluginJobs(cronPlugin)).toBe(true);

    const onWorker = classifyPluginWorkerTopology(cronPlugin, { role: "worker" });
    expect(onWorker).toMatchObject({
      mode: "singleton_leader",
      intrinsicMode: "singleton_leader",
      shouldSpawnWorker: true,
      requiresSingletonLeader: true,
      leaderScope: SINGLETON_LEADER_SCOPES.pluginScheduledJobs,
      hasScheduledJobs: true,
      shouldScheduleJobs: true,
      jobLeaderScope: SINGLETON_LEADER_SCOPES.pluginScheduledJobs,
    });

    const onWeb = classifyPluginWorkerTopology(cronPlugin, { role: "web" });
    expect(onWeb).toMatchObject({
      mode: "web_metadata_only",
      shouldSpawnWorker: false,
      shouldLoadMetadata: true,
      hasScheduledJobs: true,
      shouldScheduleJobs: false,
    });
  });

  it("keeps hybrid sandbox providers per_worker for execution while still gating their scheduled jobs to singleton_leader", () => {
    const hybridSandbox: PluginTopologyManifestInput = {
      id: "acme.custom-sandbox-with-reaper",
      categories: ["automation"],
      capabilities: ["environment.drivers.register", "jobs.schedule"],
      environmentDrivers: [
        {
          driverKey: "custom",
          kind: "sandbox_provider",
          displayName: "Custom Sandbox",
          configSchema: { type: "object" },
        },
      ],
      jobs: [{ jobKey: "reap", displayName: "Reap stale", schedule: "0 * * * *" }],
    };

    const onWorker = classifyPluginWorkerTopology(hybridSandbox, { role: "worker" });
    expect(onWorker).toMatchObject({
      mode: "per_worker",
      intrinsicMode: "per_worker",
      shouldSpawnWorker: true,
      requiresSingletonLeader: false,
      leaderScope: null,
      hasScheduledJobs: true,
      shouldScheduleJobs: true,
      jobLeaderScope: SINGLETON_LEADER_SCOPES.pluginScheduledJobs,
    });

    const onWeb = classifyPluginWorkerTopology(hybridSandbox, { role: "web" });
    expect(onWeb.mode).toBe("web_metadata_only");
    expect(onWeb.shouldSpawnWorker).toBe(false);
    expect(onWeb.shouldScheduleJobs).toBe(false);
  });

  it("classifies stateless UI/workspace plugins as per_worker on worker/all and web_metadata_only on web", () => {
    const onAll = classifyPluginWorkerTopology(workspaceDiffManifest, { role: "all" });
    expect(onAll.mode).toBe("per_worker");
    expect(onAll.shouldSpawnWorker).toBe(true);
    expect(onAll.requiresSingletonLeader).toBe(false);

    const onWeb = classifyPluginWorkerTopology(workspaceDiffManifest, { role: "web" });
    expect(onWeb.mode).toBe("web_metadata_only");
    expect(onWeb.shouldSpawnWorker).toBe(false);
    expect(onWeb.shouldLoadMetadata).toBe(true);
  });

  it("reads PAPERCLIP_PROCESS_ROLE from env when role option is omitted", () => {
    const res = classifyPluginWorkerTopology(daytonaManifest, {
      env: { [PAPERCLIP_PROCESS_ROLE_ENV_VAR]: "web" },
    });
    expect(res.role).toBe("web");
    expect(res.mode).toBe("web_metadata_only");
    expect(res.shouldSpawnWorker).toBe(false);
  });
});

describe("classifyBackgroundDutyTopology", () => {
  it("classifies routines, maintenance sweeps, gateways, and plugin cron as singleton_leader and sandbox execution as per_worker", () => {
    expect(classifyBackgroundDutyTopology("routines_and_sweeps", { role: "worker" })).toEqual({
      duty: "routines_and_sweeps",
      role: "worker",
      mode: "singleton_leader",
      intrinsicMode: "singleton_leader",
      shouldRun: true,
      requiresSingletonLeader: true,
      leaderScope: SINGLETON_LEADER_SCOPES.routinesAndSweeps,
    });

    expect(classifyBackgroundDutyTopology("maintenance_sweeps", { role: "all" })).toMatchObject({
      mode: "singleton_leader",
      shouldRun: true,
      requiresSingletonLeader: true,
      leaderScope: SINGLETON_LEADER_SCOPES.routinesAndSweeps,
    });

    expect(classifyBackgroundDutyTopology("inbound_chat_gateways", { role: "worker" })).toMatchObject({
      mode: "singleton_leader",
      shouldRun: true,
      requiresSingletonLeader: true,
      leaderScope: SINGLETON_LEADER_SCOPES.inboundChatGateways,
    });

    expect(classifyBackgroundDutyTopology("plugin_scheduled_jobs", { role: "worker" })).toMatchObject({
      mode: "singleton_leader",
      shouldRun: true,
      requiresSingletonLeader: true,
      leaderScope: SINGLETON_LEADER_SCOPES.pluginScheduledJobs,
    });

    expect(classifyBackgroundDutyTopology("sandbox_execution", { role: "worker" })).toEqual({
      duty: "sandbox_execution",
      role: "worker",
      mode: "per_worker",
      intrinsicMode: "per_worker",
      shouldRun: true,
      requiresSingletonLeader: false,
      leaderScope: null,
    });

    // role=web skips all background/execution duties.
    for (const duty of [
      "routines_and_sweeps",
      "maintenance_sweeps",
      "inbound_chat_gateways",
      "plugin_scheduled_jobs",
      "sandbox_execution",
    ] as const) {
      expect(classifyBackgroundDutyTopology(duty, { role: "web" })).toMatchObject({
        duty,
        role: "web",
        mode: "web_metadata_only",
        shouldRun: false,
        requiresSingletonLeader: false,
      });
    }
  });
});
