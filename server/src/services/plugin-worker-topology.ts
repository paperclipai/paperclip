import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import {
  SINGLETON_LEADER_SCOPES,
  type SingletonLeaderScope,
} from "./singleton-leader-lease.js";

/**
 * Process role & plugin worker topology classification for multi-worker
 * Paperclip deployments.
 *
 * Separates stateless horizontal execution (`per_worker`), single-owner
 * background/stateful work (`singleton_leader`), and HTTP/UI metadata serving
 * (`web_metadata_only`) while defaulting cleanly to `PAPERCLIP_PROCESS_ROLE=all`
 * for zero-config single-process (`N=1`) installations.
 */

export const PAPERCLIP_PROCESS_ROLES = ["all", "web", "worker"] as const;
export type PaperclipProcessRole = (typeof PAPERCLIP_PROCESS_ROLES)[number];

export const PAPERCLIP_PROCESS_ROLE_ENV_VAR = "PAPERCLIP_PROCESS_ROLE";

export const PLUGIN_WORKER_TOPOLOGY_MODES = [
  "per_worker",
  "singleton_leader",
  "web_metadata_only",
] as const;
export type PluginWorkerTopologyMode = (typeof PLUGIN_WORKER_TOPOLOGY_MODES)[number];

export const BACKGROUND_DUTY_KINDS = [
  "routines_and_sweeps",
  "maintenance_sweeps",
  "inbound_chat_gateways",
  "plugin_scheduled_jobs",
  "sandbox_execution",
] as const;
export type BackgroundDutyKind = (typeof BACKGROUND_DUTY_KINDS)[number];

export type PluginTopologyManifestInput = Pick<PaperclipPluginManifestV1, "id"> &
  Partial<
    Pick<
      PaperclipPluginManifestV1,
      | "capabilities"
      | "categories"
      | "environmentDrivers"
      | "jobs"
      | "webhooks"
      | "tools"
      | "apiRoutes"
      | "workspaceProvider"
      | "aiConnectionRouter"
      | "aiProvider"
      | "ui"
    >
  >;

export interface ClassifyPluginWorkerTopologyOptions {
  /** Explicit process role; overrides `PAPERCLIP_PROCESS_ROLE` from `env`. */
  role?: PaperclipProcessRole;
  /** Environment map used when `role` is omitted (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Explicitly marks a plugin as hosting a stateful inbound chat/socket gateway. */
  statefulInboundGateway?: boolean;
  /** Explicit intrinsic topology override for execution-capable roles (`all` / `worker`). */
  explicitMode?: "per_worker" | "singleton_leader";
  /** Optional explicit singleton leader scope when `explicitMode` is `"singleton_leader"`. */
  explicitLeaderScope?: SingletonLeaderScope;
}

export interface PluginWorkerTopologyClassification {
  pluginId: string;
  role: PaperclipProcessRole;
  /** Effective topology mode for this process role. */
  mode: PluginWorkerTopologyMode;
  /** Intrinsic placement mode on execution-capable roles (`all` or `worker`). */
  intrinsicMode: "per_worker" | "singleton_leader";
  /** Whether this process should spawn the plugin's out-of-process child worker. */
  shouldSpawnWorker: boolean;
  /** Whether this process loads manifest/schema/UI metadata (always true). */
  shouldLoadMetadata: boolean;
  /** Whether spawning/operating this plugin worker requires holding singleton leadership. */
  requiresSingletonLeader: boolean;
  /** Singleton leader scope when `requiresSingletonLeader` is true, else `null`. */
  leaderScope: SingletonLeaderScope | null;
  /** Whether the manifest declares scheduled cron jobs. */
  hasScheduledJobs: boolean;
  /** Whether this process should participate in scheduled job coordination. */
  shouldScheduleJobs: boolean;
  /** Singleton leader scope governing this plugin's scheduled jobs (`plugin_scheduled_jobs` or `null`). */
  jobLeaderScope: SingletonLeaderScope | null;
  /** Machine-readable reasons explaining the classification. */
  reasons: readonly string[];
}

export interface BackgroundDutyTopologyClassification {
  duty: BackgroundDutyKind;
  role: PaperclipProcessRole;
  mode: PluginWorkerTopologyMode;
  intrinsicMode: "per_worker" | "singleton_leader";
  shouldRun: boolean;
  requiresSingletonLeader: boolean;
  leaderScope: SingletonLeaderScope | null;
}

const STATEFUL_INBOUND_CHAT_GATEWAY_ID_PATTERN =
  /(?:^|[._-])(slack|discord|imessage|telegram|whatsapp|signal|chat-gateway|socket-gateway)(?:$|[._-])/i;

/**
 * Resolves `PAPERCLIP_PROCESS_ROLE` (`"all" | "web" | "worker"`).
 *
 * Unset or blank defaults to `"all"` so standalone `N=1` deployments require
 * zero env flags. Unknown non-empty values fail closed.
 */
export function resolvePaperclipProcessRole(
  env: NodeJS.ProcessEnv = process.env,
): PaperclipProcessRole {
  const raw = env[PAPERCLIP_PROCESS_ROLE_ENV_VAR]?.trim().toLowerCase();
  if (!raw) return "all";
  if (raw === "all" || raw === "web" || raw === "worker") return raw;
  throw new Error(
    `${PAPERCLIP_PROCESS_ROLE_ENV_VAR} must be one of ${PAPERCLIP_PROCESS_ROLES.join(", ")}; got "${env[PAPERCLIP_PROCESS_ROLE_ENV_VAR]}"`,
  );
}

/**
 * True when the plugin provides stateless execution / sandbox provider drivers
 * (e.g. Daytona, E2B, Modal, Kubernetes) that must run `per_worker` so RPC and
 * duplex streaming CPU scales horizontally with orchestrator workers.
 */
export function isSandboxOrEnvironmentDriverPlugin(
  manifest: PluginTopologyManifestInput,
): boolean {
  const capabilities = manifest.capabilities ?? [];
  const drivers = manifest.environmentDrivers ?? [];
  return capabilities.includes("environment.drivers.register") || drivers.length > 0;
}

/**
 * True when the plugin declares scheduled cron jobs or the `jobs.schedule`
 * capability, which must be coordinated under singleton leadership so multiple
 * workers never double-dispatch due jobs.
 */
export function hasScheduledPluginJobs(manifest: PluginTopologyManifestInput): boolean {
  const capabilities = manifest.capabilities ?? [];
  const jobs = manifest.jobs ?? [];
  return capabilities.includes("jobs.schedule") || jobs.length > 0;
}

/**
 * True when the plugin acts as a stateful inbound chat gateway / persistent
 * socket listener (e.g. Slack Socket Mode, Discord Gateway, iMessage bridge)
 * that must run strictly as a singleton leader to avoid duplicate inbound
 * events or remote session kicks.
 */
export function isStatefulInboundChatGatewayPlugin(
  manifest: PluginTopologyManifestInput,
  options: { statefulInboundGateway?: boolean } = {},
): boolean {
  if (options.statefulInboundGateway === true) return true;
  if (options.statefulInboundGateway === false) return false;
  if (isSandboxOrEnvironmentDriverPlugin(manifest)) return false;
  return STATEFUL_INBOUND_CHAT_GATEWAY_ID_PATTERN.test(manifest.id);
}

/**
 * Classifies how a plugin worker should be placed and coordinated for a given
 * `PAPERCLIP_PROCESS_ROLE`.
 *
 * Rules:
 * 1. `role === "web"` always returns `mode: "web_metadata_only"` with
 *    `shouldSpawnWorker: false`, `shouldLoadMetadata: true`, and
 *    `shouldScheduleJobs: false` (manifests/schemas without spawning sandbox
 *    execution workers or singleton background loops).
 * 2. Stateful inbound chat gateways classify as `singleton_leader` under
 *    `inbound_chat_gateways`.
 * 3. Sandbox / environment driver plugins (e.g. Daytona) classify as
 *    `per_worker` so each worker gets its own local child worker; if a hybrid
 *    driver also declares scheduled jobs, its job scheduling still binds to
 *    `plugin_scheduled_jobs` singleton leadership.
 * 4. Scheduled cron job plugins classify as `singleton_leader` under
 *    `plugin_scheduled_jobs`.
 * 5. Other stateless execution/tool/UI plugins classify as `per_worker`.
 */
export function classifyPluginWorkerTopology(
  manifest: PluginTopologyManifestInput,
  options: ClassifyPluginWorkerTopologyOptions = {},
): PluginWorkerTopologyClassification {
  const role = options.role ?? resolvePaperclipProcessRole(options.env);
  const isSandboxDriver = isSandboxOrEnvironmentDriverPlugin(manifest);
  const isInboundGateway = isStatefulInboundChatGatewayPlugin(manifest, {
    statefulInboundGateway: options.statefulInboundGateway,
  });
  const scheduledJobs = hasScheduledPluginJobs(manifest);
  const jobLeaderScope: SingletonLeaderScope | null = scheduledJobs
    ? SINGLETON_LEADER_SCOPES.pluginScheduledJobs
    : null;

  const reasons: string[] = [];
  let intrinsicMode: "per_worker" | "singleton_leader";
  let intrinsicLeaderScope: SingletonLeaderScope | null = null;

  if (options.explicitMode) {
    intrinsicMode = options.explicitMode;
    reasons.push(`explicit_mode:${options.explicitMode}`);
    if (intrinsicMode === "singleton_leader") {
      intrinsicLeaderScope =
        options.explicitLeaderScope
        ?? (isInboundGateway
          ? SINGLETON_LEADER_SCOPES.inboundChatGateways
          : scheduledJobs
            ? SINGLETON_LEADER_SCOPES.pluginScheduledJobs
            : `plugin_worker:${manifest.id}`);
    }
  } else if (isInboundGateway) {
    intrinsicMode = "singleton_leader";
    intrinsicLeaderScope = SINGLETON_LEADER_SCOPES.inboundChatGateways;
    reasons.push("stateful_inbound_chat_gateway");
  } else if (isSandboxDriver) {
    intrinsicMode = "per_worker";
    reasons.push("stateless_sandbox_or_environment_driver");
    if (scheduledJobs) {
      reasons.push("hybrid_scheduled_jobs_singleton_gated");
    }
  } else if (scheduledJobs) {
    intrinsicMode = "singleton_leader";
    intrinsicLeaderScope = SINGLETON_LEADER_SCOPES.pluginScheduledJobs;
    reasons.push("scheduled_plugin_jobs");
  } else {
    intrinsicMode = "per_worker";
    reasons.push("stateless_plugin_worker");
  }

  if (role === "web") {
    reasons.push("process_role_web_metadata_only");
    return {
      pluginId: manifest.id,
      role,
      mode: "web_metadata_only",
      intrinsicMode,
      shouldSpawnWorker: false,
      shouldLoadMetadata: true,
      requiresSingletonLeader: false,
      leaderScope: null,
      hasScheduledJobs: scheduledJobs,
      shouldScheduleJobs: false,
      jobLeaderScope,
      reasons,
    };
  }

  const requiresSingletonLeader = intrinsicMode === "singleton_leader";
  return {
    pluginId: manifest.id,
    role,
    mode: intrinsicMode,
    intrinsicMode,
    shouldSpawnWorker: true,
    shouldLoadMetadata: true,
    requiresSingletonLeader,
    leaderScope: requiresSingletonLeader ? intrinsicLeaderScope : null,
    hasScheduledJobs: scheduledJobs,
    shouldScheduleJobs: scheduledJobs,
    jobLeaderScope,
    reasons,
  };
}

/**
 * Classifies core background duties (routines, maintenance sweeps, inbound chat
 * gateways, scheduled plugin jobs, and sandbox execution) by `PAPERCLIP_PROCESS_ROLE`.
 */
export function classifyBackgroundDutyTopology(
  duty: BackgroundDutyKind,
  options: { role?: PaperclipProcessRole; env?: NodeJS.ProcessEnv } = {},
): BackgroundDutyTopologyClassification {
  const role = options.role ?? resolvePaperclipProcessRole(options.env);

  let intrinsicMode: "per_worker" | "singleton_leader";
  let leaderScope: SingletonLeaderScope | null;

  switch (duty) {
    case "routines_and_sweeps":
    case "maintenance_sweeps":
      intrinsicMode = "singleton_leader";
      leaderScope = SINGLETON_LEADER_SCOPES.routinesAndSweeps;
      break;
    case "inbound_chat_gateways":
      intrinsicMode = "singleton_leader";
      leaderScope = SINGLETON_LEADER_SCOPES.inboundChatGateways;
      break;
    case "plugin_scheduled_jobs":
      intrinsicMode = "singleton_leader";
      leaderScope = SINGLETON_LEADER_SCOPES.pluginScheduledJobs;
      break;
    case "sandbox_execution":
      intrinsicMode = "per_worker";
      leaderScope = null;
      break;
  }

  if (role === "web") {
    return {
      duty,
      role,
      mode: "web_metadata_only",
      intrinsicMode,
      shouldRun: false,
      requiresSingletonLeader: false,
      leaderScope: null,
    };
  }

  return {
    duty,
    role,
    mode: intrinsicMode,
    intrinsicMode,
    shouldRun: true,
    requiresSingletonLeader: intrinsicMode === "singleton_leader",
    leaderScope,
  };
}
