import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { pendingFailedNativeRetryCancellationCondition } from "./native-runtime/native-cancellation-request.js";
import { CANCELLABLE_HEARTBEAT_RUN_STATUSES } from "./heartbeat/recovery.js";
import { promoteDeferredWorkIntents } from "./work-intent-outbox.js";
import { agents, companies, environments, heartbeatRuns, issueComments, issues, plugins, pluginCompanySettings, type Db } from "@paperclipai/db";
import type { IssueCommentPresentation } from "@paperclipai/shared";
import { instanceSettingsService } from "./instance-settings.js";
import { pluginHasAgentEnvironments, pluginServesAgentEnvironment } from "./plugin-environment-driver.js";
import { heartbeatService } from "./heartbeat.js";
import { issueService } from "./issues.js";
import { listInvalidOrgChainDescendantIds } from "./agent-invokability.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import type { LifecycleAgent, LifecycleDriver } from "../modules/agent-lifecycle/index.js";
import { agentHarnessVerificationService } from "./agent-harness-verification.js";
import { NATIVE_PROBE_CLEANUP_PENDING, isNativeProbeCleanupPending } from "./ai-connection-runtime.js";
import { RUNNER_PROBE_INTERRUPTED_CODE } from "./native-runtime/setup-probe-failure.js";
import { logger } from "../middleware/logger.js";
import { agentInstanceSecretService } from "./agent-instance-secrets.js";
import { AGENT_LIFECYCLE_STOP_REASON, COMPANY_ARCHIVED_STOP_REASON } from "./governance-pause-stop.js";

const INTERRUPTED_TESTS_BEFORE_NOTICE = 3;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_VERIFICATION_PAUSED_REASON =
  "Automatic verification is paused. Update Configuration or choose Retry now.";

function extractQueuedRunIssueId(run: {
  issueId: string | null;
  nativeIssueId: string | null;
  contextSnapshot: Record<string, unknown> | null;
}): string | null {
  for (const candidate of [
    run.issueId,
    run.nativeIssueId,
    run.contextSnapshot?.issueId,
    run.contextSnapshot?.taskId,
  ]) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (UUID_PATTERN.test(trimmed)) return trimmed;
    }
  }
  return null;
}

function truncateNoticeTitle(title: string): string {
  const normalized = title.trim();
  return normalized.length > 160 ? `${normalized.slice(0, 159)}…` : normalized;
}

async function notifyQueuedIssuesOfPausedVerification(db: Db, agent: LifecycleAgent): Promise<void> {
  const [agentRow] = await db
    .select({ name: agents.name })
    .from(agents)
    .where(and(eq(agents.id, agent.id), eq(agents.companyId, agent.companyId)))
    .limit(1);
  if (!agentRow) return;

  const queuedRuns = await db
    .select({
      issueId: heartbeatRuns.issueId,
      nativeIssueId: heartbeatRuns.nativeIssueId,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, agent.companyId),
      eq(heartbeatRuns.agentId, agent.id),
      eq(heartbeatRuns.status, "queued"),
      isNull(heartbeatRuns.startedAt),
    ));

  const candidateIssueIds = [...new Set(
    queuedRuns
      .map(extractQueuedRunIssueId)
      .filter((issueId): issueId is string => issueId !== null),
  )];
  if (candidateIssueIds.length === 0) return;

  const waitingIssues = await db
    .select({ id: issues.id })
    .from(issues)
    .where(and(
      eq(issues.companyId, agent.companyId),
      inArray(issues.id, candidateIssueIds),
      isNull(issues.hiddenAt),
      notInArray(issues.status, ["done", "cancelled"]),
    ));
  const waitingIssueIds = waitingIssues.map(row => row.id);
  if (waitingIssueIds.length === 0) return;

  const reason = agent.lifecycleError?.trim() || DEFAULT_VERIFICATION_PAUSED_REASON;
  const errorHash = createHash("sha256").update(reason).digest("hex").slice(0, 16);
  const dedupeKey = `agent-lifecycle-verification-paused:${agent.id}:v${agent.lifecycleVersion}:${errorHash}`;

  const existingNotices = await db
    .select({ issueId: issueComments.issueId })
    .from(issueComments)
    .where(and(
      eq(issueComments.companyId, agent.companyId),
      inArray(issueComments.issueId, waitingIssueIds),
      eq(issueComments.authorType, "system"),
      isNull(issueComments.deletedAt),
      eq(issueComments.clientRequestId, dedupeKey),
    ));
  const alreadyNotified = new Set(existingNotices.map(row => row.issueId));
  const targetIssueIds = waitingIssueIds.filter(issueId => !alreadyNotified.has(issueId));
  if (targetIssueIds.length === 0) return;

  const agentName = agentRow.name.trim() || "This agent";
  const body = `**${agentName}** could not finish setup, so this task is waiting until its configuration is updated and verification is retried.\n\n${reason}`;
  const presentation: IssueCommentPresentation = {
    kind: "system_notice",
    tone: "warning",
    title: truncateNoticeTitle(`${agentName} setup needs attention`),
    density: "compact",
    detailsDefaultOpen: false,
  };
  const issuesSvc = issueService(db);

  for (const issueId of targetIssueIds) {
    try {
      await db.transaction(async (tx) => {
        const [lockedIssue] = await tx
          .select({ id: issues.id })
          .from(issues)
          .where(and(
            eq(issues.id, issueId),
            eq(issues.companyId, agent.companyId),
            isNull(issues.hiddenAt),
            notInArray(issues.status, ["done", "cancelled"]),
          ))
          .for("update");
        if (!lockedIssue) return;

        const [existing] = await tx
          .select({ id: issueComments.id })
          .from(issueComments)
          .where(and(
            eq(issueComments.companyId, agent.companyId),
            eq(issueComments.issueId, issueId),
            eq(issueComments.authorType, "system"),
            isNull(issueComments.deletedAt),
            eq(issueComments.clientRequestId, dedupeKey),
          ))
          .limit(1);
        if (existing) return;

        await issuesSvc.addComment(
          issueId,
          body,
          {},
          {
            authorType: "system",
            presentation,
            clientRequestId: dedupeKey,
          },
          tx,
        );
      });
    } catch (err) {
      logger.warn(
        { err, companyId: agent.companyId, agentId: agent.id, issueId },
        "failed to post verification-paused notice on waiting issue",
      );
    }
  }
}

export function createLifecycleDriver(db: Db, manager: PluginWorkerManager): LifecycleDriver {
  const { verify } = agentHarnessVerificationService(db, manager);
  const heartbeat = heartbeatService(db, { pluginWorkerManager: manager });

  async function resolveAgentEnvironment(agent: { id: string; companyId: string }) {
    const [placement] = await db.select({ environmentId: agents.defaultEnvironmentId }).from(agents)
      .where(and(eq(agents.id, agent.id), eq(agents.companyId, agent.companyId)));
    const environmentId = placement?.environmentId ?? (await instanceSettingsService(db).get()).defaultEnvironmentId;
    const [environment] = environmentId ? await db.select().from(environments).where(eq(environments.id, environmentId)) : [];
    return environment;
  }

  return {
    async onReady(agent) {
      await db.transaction(tx => promoteDeferredWorkIntents(tx, { companyId: agent.companyId, trigger: "pause_lifted" }));
      await heartbeat.resumeQueuedRunsForAgent(agent.companyId, agent.id);
    },
    async onVerificationPaused(agent) {
      await notifyQueuedIssuesOfPausedVerification(db, agent);
    },
    async requiredPluginIds(agent) {
      const selected = agent.lifecycleRequiredPluginIds;
      const installed = await db.select().from(plugins).where(inArray(plugins.status, ["ready", "error", "installed", "upgrade_pending"]));
      const disabled = await db.select({ pluginId: pluginCompanySettings.pluginId }).from(pluginCompanySettings)
        .where(and(eq(pluginCompanySettings.companyId, agent.companyId), eq(pluginCompanySettings.enabled, false)));
      const candidates = installed.filter(plugin => !disabled.some(row => row.pluginId === plugin.id) &&
        plugin.manifestJson.agentLifecycle && plugin.manifestJson.capabilities.includes("agents.lifecycle.manage"));
      const environment = await resolveAgentEnvironment(agent);
      if (selected !== null) {
        const added = candidates.filter(plugin => pluginServesAgentEnvironment(plugin, environment) && !selected.includes(plugin.id));
        return [...selected, ...added.map(plugin => plugin.id)];
      }
      return candidates.filter(plugin => !pluginHasAgentEnvironments(plugin) || pluginServesAgentEnvironment(plugin, environment)).map(plugin => plugin.id);
    },
    async runPlugin(agent, pluginId) {
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, pluginId));
      const [settings] = await db.select().from(pluginCompanySettings).where(and(
        eq(pluginCompanySettings.pluginId, pluginId), eq(pluginCompanySettings.companyId, agent.companyId)));
      if (settings?.enabled === false || !plugin || plugin.status !== "ready" || !plugin.manifestJson.agentLifecycle || !plugin.manifestJson.capabilities.includes("agents.lifecycle.manage")) {
        throw Object.assign(new Error("A required lifecycle plugin is unavailable"), { code: "required_plugin_unavailable" });
      }
      const operationId = agent.lifecycleOperation!.id;
      const secrets = agentInstanceSecretService(db);
      const instanceSecrets = ["preparing", "resuming"].includes(agent.lifecycleState)
        ? await secrets.read({ companyId: agent.companyId, agentId: agent.id, pluginId }) : {};
      const environment = await resolveAgentEnvironment(agent);
      const environmentDriverKey = pluginServesAgentEnvironment(plugin, environment) && typeof environment?.config?.driverKey === "string"
        ? environment.config.driverKey : undefined;
      const request = { companyId: agent.companyId, agentId: agent.id, operationId, version: agent.lifecycleVersion, phase: agent.lifecycleState,
        ...(environmentDriverKey ? { environmentDriverKey } : {}), instanceSecrets };
      const result = await manager.call(plugin.id, "agentLifecycle", request, 30_000);
      if (!result || result.operationId !== operationId || result.version !== agent.lifecycleVersion || !["complete", "pending"].includes(result.status)) {
        throw Object.assign(new Error("Invalid lifecycle result"), { code: "invalid_lifecycle_result" });
      }
      if (result.instanceSecrets !== undefined) await secrets.apply(request, pluginId, result.instanceSecrets, agent.lifecycleOperation?.leaseOwner);
      return result.status;
    },
    async runHost(agent) {
      if (agent.lifecycleState === "verifying") {
        try { return await verify(agent); }
        catch (error) {
          // The test's Runner ended early, or was not seen to stop. Neither says
          // anything about the configuration, so setup continues with growing pauses.
          const pending = isNativeProbeCleanupPending(error) ? NATIVE_PROBE_CLEANUP_PENDING
            : (error as { code?: unknown } | null)?.code === RUNNER_PROBE_INTERRUPTED_CODE ? RUNNER_PROBE_INTERRUPTED_CODE : null;
          if (!pending) throw error;
          logger.warn({ agentId: agent.id, companyId: agent.companyId, attempts: agent.lifecycleOperation?.attempts, reason: pending },
            "agent verification continues because its last test did not finish");
          const passes = (agent.lifecycleOperation as { pendingPasses?: unknown } | null)?.pendingPasses;
          // One early end is a hiccup. A Runner that never gets through a test is something to show.
          return pending === RUNNER_PROBE_INTERRUPTED_CODE && typeof passes === "number" && passes >= INTERRUPTED_TESTS_BEFORE_NOTICE - 1
            ? { pending, problem: "harness_test_interrupted" } : { pending };
        }
      }
      if (["pausing", "terminating", "cleaning_up"].includes(agent.lifecycleState)) {
        const ids = agent.lifecycleState === "pausing" ? [agent.id]
          : [agent.id, ...listInvalidOrgChainDescendantIds(agent.id,
            await db.select().from(agents).where(eq(agents.companyId, agent.companyId)))];
        const reason = agent.lifecycleHolds?.includes("company_archived")
          ? COMPANY_ARCHIVED_STOP_REASON : AGENT_LIFECYCLE_STOP_REASON;
        // Record what this pause stopped the runs for, so a budget resume
        // continues only the work its own budget stopped, never a manual pause.
        if (agent.lifecycleState === "pausing") {
          // The cause recorded when the pause started survives a resume that
          // already removed the holds before this Stop ran.
          const cause = agent.lifecycleOperation?.pauseCause;
          const pauseStop = sql`jsonb_build_object('pauseStop', jsonb_build_object(
            'holds', ${JSON.stringify(cause?.holds ?? agent.lifecycleHolds ?? [])}::jsonb,
            'companyPauseReason', ${cause ? sql`${cause.companyPauseReason}::text`
              : sql`(select ${companies.pauseReason} from ${companies} where ${companies.id} = ${agent.companyId})`}))`;
          await db.update(heartbeatRuns).set({
            resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${pauseStop}`,
          }).where(and(eq(heartbeatRuns.companyId, agent.companyId), eq(heartbeatRuns.agentId, agent.id),
            or(inArray(heartbeatRuns.status, [...CANCELLABLE_HEARTBEAT_RUN_STATUSES]), pendingFailedNativeRetryCancellationCondition()),
            sql`not (coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) ? 'pauseStop')`));
        }
        const blocker = await heartbeat.agentInvocationStopBlocker(ids, reason,
          { preservePauseDeferred: agent.lifecycleState === "pausing",
            ...(agent.lifecycleOperation?.id ? { trigger: `lifecycle:${agent.lifecycleOperation.id}` } : {}) });
        if (blocker) return { pending: blocker };
      }
      return "complete";
    },
  };
}
