import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { pendingFailedNativeRetryCancellationCondition } from "./native-runtime/native-cancellation-request.js";
import { CANCELLABLE_HEARTBEAT_RUN_STATUSES } from "./heartbeat/recovery.js";
import { promoteDeferredWorkIntents } from "./work-intent-outbox.js";
import { agents, companies, environments, heartbeatRuns, issueComments, issues, plugins, pluginCompanySettings, type Db } from "@paperclipai/db";
import type { IssueCommentPresentation } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import { redactCurrentUserText } from "../log-redaction.js";
import { logActivitiesBatch, publishActivity, type ActivityPublication, type LogActivityInput } from "./activity-log.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { instanceSettingsService } from "./instance-settings.js";
import { notifyIssueRecovery } from "./issue-recovery-notifications.js";
import { pluginHasAgentEnvironments, pluginServesAgentEnvironment } from "./plugin-environment-driver.js";
import { heartbeatService } from "./heartbeat.js";
import { listInvalidOrgChainDescendantIds } from "./agent-invokability.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import type { LifecycleAgent, LifecycleDriver } from "../modules/agent-lifecycle/index.js";
import { agentHarnessVerificationService } from "./agent-harness-verification.js";
import { NATIVE_PROBE_CLEANUP_PENDING, isNativeProbeCleanupPending } from "./ai-connection-runtime.js";
import { RUNNER_PROBE_INTERRUPTED_CODE } from "./native-runtime/setup-probe-failure.js";
import { logger } from "../middleware/logger.js";
import { agentInstanceSecretService } from "./agent-instance-secrets.js";
import { AGENT_LIFECYCLE_STOP_REASON, COMPANY_ARCHIVED_STOP_REASON } from "./governance-pause-stop.js";
import { notifyStatusCardIssueChange } from "./status-card-notifications.js";

const INTERRUPTED_TESTS_BEFORE_NOTICE = 3;
const VERIFICATION_PAUSE_NOTICE_BATCH_SIZE = 200;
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
  // Fast path: skip locking when no queued runs are waiting on this agent.
  const initialQueuedRuns = await db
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
  if (!initialQueuedRuns.some(run => extractQueuedRunIssueId(run) !== null)) return;

  const instanceSettings = instanceSettingsService(db);
  const publications: ActivityPublication[] = [];

  await db.transaction(async (tx) => {
    // Hold key share on the agent row so a concurrent repair/retry cannot clear
    // retryRequired between our check and the batched comment insert.
    const [currentAgent] = await tx
      .select({
        id: agents.id,
        name: agents.name,
        lifecycleState: agents.lifecycleState,
        lifecycleVersion: agents.lifecycleVersion,
        lifecycleError: agents.lifecycleError,
        lifecycleOperation: agents.lifecycleOperation,
      })
      .from(agents)
      .where(and(eq(agents.id, agent.id), eq(agents.companyId, agent.companyId)))
      .for("key share");
    if (
      !currentAgent
      || !["verifying", "resuming"].includes(currentAgent.lifecycleState)
      || currentAgent.lifecycleVersion !== agent.lifecycleVersion
      || currentAgent.lifecycleOperation?.retryRequired !== true
    ) {
      return;
    }

    const activeQueuedRuns = await tx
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

    const activeCandidateIds = [...new Set(
      activeQueuedRuns
        .map(extractQueuedRunIssueId)
        .filter((issueId): issueId is string => issueId !== null),
    )];
    if (activeCandidateIds.length === 0) return;

    // Lock waiting issues in deterministic ID order so concurrent writers cannot deadlock.
    const lockedIssues = await tx
      .select({
        id: issues.id,
        identifier: issues.identifier,
      })
      .from(issues)
      .where(and(
        eq(issues.companyId, agent.companyId),
        inUuidArray(issues.id, activeCandidateIds),
        isNull(issues.hiddenAt),
        notInArray(issues.status, ["done", "cancelled"]),
      ))
      .orderBy(asc(issues.id))
      .for("update");
    if (lockedIssues.length === 0) return;

    const reason = currentAgent.lifecycleError?.trim() || DEFAULT_VERIFICATION_PAUSED_REASON;
    const errorHash = createHash("sha256").update(reason).digest("hex").slice(0, 16);
    const dedupeKey = `agent-lifecycle-verification-paused:${agent.id}:v${currentAgent.lifecycleVersion}:${errorHash}`;
    const lockedIssueIds = lockedIssues.map(row => row.id);

    const existingNotices = await tx
      .select({ issueId: issueComments.issueId })
      .from(issueComments)
      .where(and(
        eq(issueComments.companyId, agent.companyId),
        inUuidArray(issueComments.issueId, lockedIssueIds),
        eq(issueComments.authorType, "system"),
        isNull(issueComments.deletedAt),
        eq(issueComments.clientRequestId, dedupeKey),
      ));
    const alreadyNotified = new Set(existingNotices.map(row => row.issueId));
    const targetIssues = lockedIssues.filter(issue => !alreadyNotified.has(issue.id));
    if (targetIssues.length === 0) return;

    const agentName = currentAgent.name.trim() || "This agent";
    const rawBody = `**${agentName}** could not finish setup, so this task is waiting until its configuration is updated and verification is retried.\n\n${reason}`;
    const censorUsernameInLogs = (await instanceSettings.getGeneral({ db: tx as unknown as Db })).censorUsernameInLogs;
    const redactedBody = redactCurrentUserText(rawBody, { enabled: censorUsernameInLogs });
    const presentation: IssueCommentPresentation = {
      kind: "system_notice",
      tone: "warning",
      title: truncateNoticeTitle(`${agentName} setup needs attention`),
      density: "compact",
      detailsDefaultOpen: false,
    };

    await notifyStatusCardIssueChange(tx, agent.companyId);
    await notifyIssueRecovery(tx, { companyId: agent.companyId });
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.dotEvents, `company:${agent.companyId}`);

    const issueById = new Map(targetIssues.map(issue => [issue.id, issue]));
    for (let offset = 0; offset < targetIssues.length; offset += VERIFICATION_PAUSE_NOTICE_BATCH_SIZE) {
      const batch = targetIssues.slice(offset, offset + VERIFICATION_PAUSE_NOTICE_BATCH_SIZE);
      const insertedComments = await tx
        .insert(issueComments)
        .values(batch.map(issue => ({
          companyId: agent.companyId,
          issueId: issue.id,
          authorAgentId: null,
          authorUserId: null,
          onBehalfOfUserId: null,
          authorType: "system" as const,
          createdByRunId: null,
          body: redactedBody,
          clientRequestId: dedupeKey,
          presentation,
          metadata: null,
          sourceTrust: null,
          createdAt: sql`statement_timestamp()`,
          updatedAt: sql`statement_timestamp()`,
        })))
        .returning({
          id: issueComments.id,
          issueId: issueComments.issueId,
        });

      const batchIssueIds = batch.map(issue => issue.id);
      await tx
        .update(issues)
        .set({ updatedAt: sql`statement_timestamp()` })
        .where(and(
          eq(issues.companyId, agent.companyId),
          inUuidArray(issues.id, batchIssueIds),
        ));

      const activityInputs: LogActivityInput[] = insertedComments.map(comment => ({
        companyId: agent.companyId,
        actorType: "system",
        actorId: "agent-lifecycle",
        action: "issue.comment_added",
        entityType: "issue",
        entityId: comment.issueId,
        issueId: comment.issueId,
        details: {
          commentId: comment.id,
          identifier: issueById.get(comment.issueId)?.identifier ?? comment.issueId,
          agentId: agent.id,
          lifecycleVersion: currentAgent.lifecycleVersion,
        },
      }));
      await logActivitiesBatch(tx as unknown as Db, activityInputs, publications);
    }
  });

  for (const publication of publications) {
    publishActivity(publication);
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
