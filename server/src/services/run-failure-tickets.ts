import { createHash } from "node:crypto";
import { activityLog, agents, companies, heartbeatRuns, instanceSettings, issues, linearProjectLinks, projects, type Db } from "@paperclipai/db";
import { isUuidLike, readProviderFailure, RUN_FAILURE_ORIGIN_KIND } from "@paperclipai/shared";
import { and, asc, desc, eq, gt, inArray, isNull, lte, notExists, notInArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { logger } from "../middleware/logger.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { loadRunBoundIssue } from "./issue-creation-source.js";
import { issueService } from "./issues.js";
import { linearBridgeService } from "./linear-bridge/service.js";
import {
  collectRunFailureHostTokenSecrets,
  collectRunFailureSecretValues,
  redactRunFailureSecretValues,
  sanitizeRunFailureText,
} from "./run-failure-diagnostics.js";
import { createRunSecretRedactionRegistry } from "./run-secret-redaction.js";

const HOUR_MS = 60 * 60_000;
const MAX_NEW_TICKETS = 10;
const RUN_RECORDED = "heartbeat_run.failure_ticket_recorded";
const RUN_ENTITY_TYPE = "heartbeat_run";
const automaticRetry = alias(heartbeatRuns, "automatic_retry");
const LIMIT_FAILURE = /terminal limit failure|usageLimitExceeded|\b(?:usage[\s_-]*limit|rate[\s_-]*limit|5[\s-]*hour[\s-]*limit|weekly[\s-]*limit|quota\b|too many requests|billing_error|credit_balance_exhausted|spend_limit_exceeded|account_on_hold)/i;

type PendingSummary = {
  count: number;
  latestAt: string;
  latestRunId: string;
  lastCommentAt: number;
};

type CompanyTicketState = {
  firstSeenAt: string;
  openedAt: number[];
  summaries: Record<string, PendingSummary>;
};

type Options = {
  publicBaseUrl?: string;
  projectId?: string;
  syncProject?: (companyId: string, projectId: string) => Promise<unknown>;
};

function fingerprint(companyId: string, agentId: string, errorCode: string | null, error: string) {
  const cause = error.toLowerCase()
    .replace(/("(?:[\w-]*id|[\w-]*timestamp)"\s*:\s*)"[^"]*"/g, "$1<id>")
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?/g, "<time>")
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b[0-9a-f]{16,}\b/g, "<id>")
    .replace(/(\b(?:[\w-]*id|pid)\s*[:=]\s*)[\w.-]+/g, "$1<id>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
  return createHash("sha256").update(JSON.stringify([companyId, agentId, errorCode, cause])).digest("hex");
}

function isLimitFailure(errorCode: string | null, error: string, ...providerFailures: unknown[]) {
  return errorCode === "provider_limit_wait" || LIMIT_FAILURE.test(errorCode?.replaceAll("_", " ") ?? "") ||
    LIMIT_FAILURE.test(errorCode ?? "") || LIMIT_FAILURE.test(error) || providerFailures.some(failure => {
      const category = readProviderFailure(failure)?.category;
      return category === "quota_exhausted" || category === "rate_limit";
    });
}

function publicOrigin(baseUrl?: string) {
  if (!baseUrl) return "";
  try {
    const url = new URL(baseUrl);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : "";
  } catch {
    return "";
  }
}

function literalBlock(value: string) {
  return value.split(/\r?\n/).map(line => `    ${line}`).join("\n");
}

function removeEnvironmentDump(value: string) {
  return value.split(/\r?\n/).filter(line => !/^\s*(?:export\s+)?[A-Z_][A-Z0-9_]*=/.test(line))
    .join("\n").split(/(?:^|[\s{,])["']?(?:env|environment)["']?\s*[:=]\s*\{/i, 1)[0]!.trim();
}

export function runFailureTicketService(db: Db, options: Options = {}) {
  const syncProject = options.syncProject ?? linearBridgeService(db).syncProject;
  const issueSvc = issueService(db);
  const origin = publicOrigin(options.publicBaseUrl);

  async function pollCompany(company: { id: string; issuePrefix: string }, now: Date) {
    const companyId = company.id;
    const key = `run-failure-tickets:${companyId}`;
    const publications: ActivityPublication[] = [];

    const linkedProjectId = await db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
      const [row] = await tx.select({ state: instanceSettings.general }).from(instanceSettings)
        .where(eq(instanceSettings.singletonKey, key));
      if (!row) {
        const state: CompanyTicketState = { firstSeenAt: now.toISOString(), openedAt: [], summaries: {} };
        await tx.insert(instanceSettings).values({ singletonKey: key, general: state });
        return null;
      }

      const state = row.state as CompanyTicketState;
      const hourAgo = now.getTime() - HOUR_MS;
      const cutoff = new Date(Math.max(Date.parse(state.firstSeenAt), hourAgo - HOUR_MS));
      const candidates = await tx.select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        agentName: agents.name,
        issueId: heartbeatRuns.issueId,
        nativeIssueId: heartbeatRuns.nativeIssueId,
        status: heartbeatRuns.status,
        finishedAt: sql<Date>`${heartbeatRuns.finishedAt}`.mapWith(heartbeatRuns.finishedAt),
        error: heartbeatRuns.error,
        errorCode: heartbeatRuns.errorCode,
        stderr: heartbeatRuns.stderrExcerpt,
        providerFailure: sql<unknown>`${heartbeatRuns.resultJson}->'providerFailure'`,
        startupProviderFailure: sql<unknown>`${heartbeatRuns.resultJson} #> '{providerLimitStartup,failure}'`,
        errorFamily: sql<string | null>`${heartbeatRuns.resultJson}->>'errorFamily'`,
        contextSnapshot: sql<Record<string, unknown>>`jsonb_build_object(
          'issueId', coalesce(${heartbeatRuns.contextSnapshot}->'issueId', ${heartbeatRuns.contextSnapshot}->'issue_id'),
          'taskId', ${heartbeatRuns.contextSnapshot}->'taskId',
          'taskKey', ${heartbeatRuns.contextSnapshot}->'taskKey',
          'paperclipIssue', jsonb_build_object('id', ${heartbeatRuns.contextSnapshot}->'paperclipIssue'->'id')
        )`,
      }).from(heartbeatRuns)
        .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
        .where(and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, ["failed", "timed_out"]),
          gt(heartbeatRuns.finishedAt, cutoff),
          lte(heartbeatRuns.finishedAt, now),
          or(isNull(heartbeatRuns.scheduledRetryAt), lte(heartbeatRuns.scheduledRetryAt, now)),
          // Some paths schedule a new row. The retry chain's final failure is the one to file.
          notExists(tx.select({ id: automaticRetry.id }).from(automaticRetry).where(and(
            eq(automaticRetry.companyId, companyId), eq(automaticRetry.agentId, heartbeatRuns.agentId),
            eq(automaticRetry.retryOfRunId, heartbeatRuns.id), eq(automaticRetry.invocationSource, "automation"),
          ))),
          notExists(tx.select({ id: activityLog.id }).from(activityLog).where(and(
            eq(activityLog.companyId, companyId), eq(activityLog.entityType, RUN_ENTITY_TYPE),
            eq(activityLog.entityId, sql`${heartbeatRuns.id}::text`), eq(activityLog.action, RUN_RECORDED),
          ))),
        ))
        .orderBy(asc(heartbeatRuns.finishedAt), asc(heartbeatRuns.id));

      const openedAt = state.openedAt.filter(time => time > hourAgo);
      const summaries = state.summaries;
      let changed = openedAt.length !== state.openedAt.length;
      let rateLimited = false;
      let syncId: string | null = null;

      const ticketScope = and(eq(issues.companyId, companyId), eq(issues.originKind, RUN_FAILURE_ORIGIN_KIND));
      const open = and(ticketScope, notInArray(issues.status, ["done", "cancelled"]), isNull(issues.hiddenAt));
      const txDb = tx as unknown as Db;
      const activity = { companyId, actorType: "system" as const, actorId: RUN_FAILURE_ORIGIN_KIND, entityType: "issue" };

      const pickProject = async () => {
        if (options.projectId && isUuidLike(options.projectId)) {
          const [override] = await tx.select({ id: projects.id, linkedId: linearProjectLinks.projectId })
            .from(projects)
            .leftJoin(linearProjectLinks, and(eq(linearProjectLinks.projectId, projects.id),
              eq(linearProjectLinks.companyId, companyId), isNull(linearProjectLinks.unlinkedAt)))
            .where(and(eq(projects.id, options.projectId), eq(projects.companyId, companyId)));
          if (override) return override;
        }
        const [link] = await tx.select({ id: linearProjectLinks.projectId, linkedId: linearProjectLinks.projectId })
          .from(linearProjectLinks)
          .innerJoin(projects, and(eq(projects.id, linearProjectLinks.projectId), eq(projects.companyId, companyId)))
          .where(and(eq(linearProjectLinks.companyId, companyId), isNull(linearProjectLinks.unlinkedAt)))
          .orderBy(desc(linearProjectLinks.linkedAt), asc(linearProjectLinks.id)).limit(1);
        return link;
      };

      let projectPromise: ReturnType<typeof pickProject> | undefined;
      for (const run of candidates) {
        const error = run.error ?? "";
        if (run.errorFamily === "provider_quota" ||
          isLimitFailure(run.errorCode, error, run.providerFailure, run.startupProviderFailure)) continue;
        const source = await loadRunBoundIssue(txDb, run);
        if (source?.originKind === RUN_FAILURE_ORIGIN_KIND) continue;
        const originId = fingerprint(companyId, run.agentId, run.errorCode, error);
        const [existing] = await tx.select({ id: issues.id }).from(issues)
          .where(and(open, eq(issues.originId, originId))).limit(1);

        let issueId: string;
        if (existing) {
          issueId = existing.id;
          const summary = summaries[issueId];
          const latestAt = run.finishedAt.toISOString();
          const previousIsLater = summary?.count && summary.latestAt > latestAt;
          summaries[issueId] = {
            count: (summary?.count ?? 0) + 1,
            latestAt: previousIsLater ? summary.latestAt : latestAt,
            latestRunId: previousIsLater ? summary.latestRunId : run.id,
            lastCommentAt: summary?.lastCommentAt ?? 0,
          };
        } else {
          if (openedAt.length >= MAX_NEW_TICKETS) {
            rateLimited = true;
            continue;
          }
          const project = await (projectPromise ??= pickProject());
          const restricted = source && (source.visibility === "private" || source.hiddenAt || source.conversationAgentId ||
            (source.projectId && await tx.select({ id: projects.id }).from(projects)
              .where(and(eq(projects.companyId, companyId), eq(projects.id, source.projectId),
                eq(projects.visibility, "private"))).limit(1).then(rows => rows.length > 0)));
          const evidence = await createRunSecretRedactionRegistry(txDb).redactForRun(companyId, run.id, {
            agentName: run.agentName,
            errorCode: restricted ? "" : run.errorCode ?? "",
            error: restricted ? "" : error,
            stderr: restricted ? "" : run.stderr ?? "",
          });
          const redacted = redactRunFailureSecretValues(evidence,
            collectRunFailureSecretValues(process.env, [], { hostProcess: true }), collectRunFailureHostTokenSecrets(process.env));
          const agentName = sanitizeRunFailureText(redacted.agentName, 45).replace(/\s+/g, " ");
          const errorCode = sanitizeRunFailureText(redacted.errorCode, 100);
          const message = sanitizeRunFailureText(removeEnvironmentDump(redacted.error), 1200);
          const stderr = sanitizeRunFailureText(removeEnvironmentDump(redacted.stderr), 1600);
          const outcome = run.status === "timed_out" ? "timed out" : "failed";
          const cause = message.split("\n")[0] || errorCode || `Run ${outcome}`;
          const title = `Run failing: ${agentName} — ${cause}`.slice(0, 90).trimEnd();
          const time = run.finishedAt.toISOString();
          const link = (path: string) => `${origin}/${encodeURIComponent(company.issuePrefix)}/${path}`;
          const description = [
            `The agent run ${outcome}.`,
            `Agent: ${agentName}`,
            `Error code: ${errorCode || "Unavailable"}`,
            message && `Error message\n\n${literalBlock(message)}`,
            `First failure: ${time}\nLatest failure: ${time}\nFailure count: 1`,
            restricted ? "Run details are available to users with access to the source task." :
              `[Open failed run](${link(`agents/${run.agentId}/runs/${run.id}`)})`,
            source && !restricted && `[Open source issue](${link(`issues/${source.id}`)})`,
            stderr && `+++ Details\n\n${literalBlock(stderr)}\n\n+++`,
          ].filter(Boolean).join("\n\n");
          const ticket = await issueSvc.create(companyId, {
            title, description, status: "todo", scope: "board", priority: "high",
            originKind: RUN_FAILURE_ORIGIN_KIND, originId, projectId: project?.id ?? null,
            assigneeAgentId: null, assigneeUserId: null, createdAt: now,
          }, tx);
          issueId = ticket.id;
          await logActivity(txDb, { ...activity, action: "issue.created", entityId: issueId,
            details: { identifier: ticket.identifier, originKind: RUN_FAILURE_ORIGIN_KIND } }, publications);
          openedAt.push(now.getTime());
          syncId = project?.linkedId ?? null;
        }
        // A receipt is inserted in the same transaction as the ticket or pending summary.
        // Run IDs remain deduped even if a run's terminal timestamp is written again.
        await tx.insert(activityLog).values({
          ...activity, action: RUN_RECORDED, entityType: RUN_ENTITY_TYPE, entityId: run.id,
          details: { issueId },
        });
        changed = true;
      }

      for (const [issueId, summary] of Object.entries(summaries)) {
        if (summary.lastCommentAt > hourAgo) continue;
        const [ticket] = summary.count ? await tx.select({ id: issues.id }).from(issues)
          .where(and(open, eq(issues.id, issueId))).limit(1) : [];
        if (!ticket) {
          delete summaries[issueId];
        } else {
          const count = summary.count;
          const comment = await issueSvc.addComment(issueId,
            `${count} more ${count === 1 ? "failure" : "failures"}, latest at ${summary.latestAt}, run ${summary.latestRunId}.`,
            {}, { authorType: "system", createdAt: now }, tx);
          await logActivity(txDb, { ...activity, action: "issue.comment_added", entityId: issueId,
            details: { commentId: comment.id, originKind: RUN_FAILURE_ORIGIN_KIND } }, publications);
          summary.count = 0;
          summary.lastCommentAt = now.getTime();
        }
        changed = true;
      }

      if (changed) {
        await tx.update(instanceSettings).set({ general: { ...state, openedAt }, updatedAt: now })
          .where(eq(instanceSettings.singletonKey, key));
      }
      if (rateLimited) logger.warn({ companyId }, "run failure tickets reached the hourly creation limit");
      return syncId;
    });

    for (const publication of publications) publishActivity(publication);
    if (linkedProjectId) {
      void syncProject(companyId, linkedProjectId).catch(err => {
        logger.warn({ err, companyId, projectId: linkedProjectId }, "could not sync run failure tickets to Linear");
      });
    }
  }

  return {
    async poll(now = new Date(), isPaused: () => boolean = () => false) {
      for (const company of await db.select({ id: companies.id, issuePrefix: companies.issuePrefix }).from(companies)) {
        if (isPaused()) return;
        try {
          await pollCompany(company, now);
        } catch (err) {
          logger.warn({ err, companyId: company.id }, "run failure ticket reconciliation failed");
        }
      }
    },
  };
}

export function startRunFailureTickets(db: Db, options: Options & { isPaused: () => boolean }) {
  if (process.env.PAPERCLIP_RUN_FAILURE_TICKETS === "off") return () => {};
  const rawInterval = process.env.PAPERCLIP_RUN_FAILURE_TICKETS_MS;
  const configured = Number(rawInterval);
  const interval = rawInterval?.trim() && Number.isFinite(configured)
    ? Math.max(30_000, Math.min(600_000, configured))
    : 60_000;
  const service = runFailureTicketService(db, {
    ...options,
    projectId: process.env.PAPERCLIP_RUN_FAILURE_TICKETS_PROJECT_ID?.trim() || options.projectId,
  });
  let running = false;
  let stopped = false;
  const isPaused = () => stopped || options.isPaused();
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (!isPaused()) await service.poll(new Date(), isPaused);
    } catch (err) {
      logger.warn({ err }, "run failure ticket poll failed");
    } finally {
      running = false;
    }
  };
  const first = setTimeout(() => void tick(), 0);
  const timer = setInterval(() => void tick(), interval);
  first.unref();
  timer.unref();
  return () => {
    stopped = true;
    clearTimeout(first);
    clearInterval(timer);
  };
}
