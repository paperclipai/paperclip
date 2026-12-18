import type { Request, Response } from "express";
import type { SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  HEARTBEAT_RUN_LIST_DEFAULT_LIMIT,
  HEARTBEAT_RUN_LIST_MAX_LIMIT,
  latestFailedRunsByAgent,
} from "@paperclipai/shared";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import {
  issueReadSqlCondition,
  type authorizationService,
} from "../services/authorization.js";
import { runsHiddenFromSupportSession } from "../services/cloud-support-session.js";
import {
  canUseBoardSqlPushdownForActor,
  getHeartbeatRunReadDecisions,
  redactHeartbeatRunListRow,
} from "../services/heartbeat-run-privacy.js";
import {
  readPreloadedHeartbeatRunReadDecisions,
  readPreloadedHeartbeatRunRedactions,
} from "../services/heartbeat/run-state.js";
import type { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { getActorInfo } from "./authz.js";

type HeartbeatRunListAccess = Pick<ReturnType<typeof authorizationService>, "decide"> & {
  decideReads?: ReturnType<typeof authorizationService>["decideReads"];
};

type HeartbeatRunListService = {
  list: (
    companyId: string,
    agentId?: string,
    limit?: number,
    options?: {
      summary?: boolean;
      offset?: number;
      latestFailuresOnly?: boolean;
      boardReadCondition?: SQL<boolean>;
    },
  ) => Promise<Array<{
    id: string;
    companyId: string;
    scopeKind?: "company" | "issue" | null;
    issueId?: string | null;
    agentId: string;
    status: string;
    createdAt: Date | string;
  } & Record<string, unknown>>>;
};

type HeartbeatRunListRedactions = {
  prepareRedactorForRuns?: ReturnType<typeof createRunSecretRedactionRegistry>["prepareRedactorForRuns"];
  redactForRuns: ReturnType<typeof createRunSecretRedactionRegistry>["redactForRuns"];
};

export async function handleListCompanyHeartbeatRuns(
  deps: {
    db: Db;
    access: HeartbeatRunListAccess;
    heartbeat: HeartbeatRunListService;
    runRedactions: HeartbeatRunListRedactions;
    assertRunTelemetryReadAllowed: (req: Request, res: Response, companyId: string) => Promise<boolean>;
  },
  req: Request,
  res: Response,
  companyId: string,
): Promise<void> {
  const canInlineBoardReadDecision = Boolean(
    deps.access.decideReads
    && typeof (deps.db as { select?: unknown })?.select === "function"
    && canUseBoardSqlPushdownForActor(req.actor, companyId),
  );

  const [allowedResult, boardReadConditionResult] = await Promise.allSettled([
    deps.assertRunTelemetryReadAllowed(req, res, companyId),
    canInlineBoardReadDecision
      ? retryIdempotentDatabaseOperation(() => issueReadSqlCondition(deps.db, req.actor))
      : Promise.resolve<SQL<boolean> | undefined>(undefined),
  ]);

  if (allowedResult.status === "rejected") {
    throw allowedResult.reason;
  }
  if (!allowedResult.value) {
    return;
  }
  const boardReadCondition =
    boardReadConditionResult.status === "fulfilled" ? boardReadConditionResult.value : undefined;

  const agentId = req.query.agentId as string | undefined;
  const limitParam = req.query.limit as string | undefined;
  const limit = limitParam
    ? Math.max(1, Math.min(HEARTBEAT_RUN_LIST_MAX_LIMIT, parseInt(limitParam, 10) || HEARTBEAT_RUN_LIST_DEFAULT_LIMIT))
    : HEARTBEAT_RUN_LIST_DEFAULT_LIMIT;
  const offsetParam = req.query.offset as string | undefined;
  const offset = offsetParam ? Math.max(0, parseInt(offsetParam, 10) || 0) : undefined;
  const summary = req.query.summary === "true" || req.query.summary === "1";
  const latestFailuresOnly = req.query.latestFailuresOnly === "true";
  const listOptions = {
    summary,
    offset,
    ...(latestFailuresOnly ? { latestFailuresOnly: true } : {}),
    ...(boardReadCondition ? { boardReadCondition } : {}),
  };

  const recentRuns = await deps.heartbeat.list(companyId, agentId, limit, listOptions);
  const runs = latestFailuresOnly ? latestFailedRunsByAgent(recentRuns) : recentRuns;
  const viewerUserId = req.actor.type === "board" ? getActorInfo(req).actorId : null;
  if (runs.length === 0) {
    res.json(await deps.runRedactions.redactForRuns(companyId, [], viewerUserId));
    return;
  }

  const preloadedReadDecisions = readPreloadedHeartbeatRunReadDecisions(runs);
  const preloadedRegistries = readPreloadedHeartbeatRunRedactions(runs);
  const runIds = runs.map((run) => run.id);

  const [readDecisionsResult, googleRunsResult, redactorResult] = await Promise.allSettled([
    preloadedReadDecisions
      ? Promise.resolve(preloadedReadDecisions)
      : getHeartbeatRunReadDecisions(deps.db, deps.access, req.actor, runs, {
          verifiedCompanyScopeReadId: companyId,
        }),
    runsHiddenFromSupportSession(deps.db, req.actor, companyId, runIds),
    typeof deps.runRedactions.prepareRedactorForRuns === "function"
      ? deps.runRedactions.prepareRedactorForRuns(
          companyId,
          runIds,
          viewerUserId,
          preloadedRegistries ? { preloadedRegistries } : undefined,
        )
      : Promise.resolve(null),
  ]);

  if (readDecisionsResult.status === "rejected") {
    throw readDecisionsResult.reason;
  }
  if (googleRunsResult.status === "rejected") {
    throw googleRunsResult.reason;
  }
  if (redactorResult.status === "rejected") {
    throw redactorResult.reason;
  }

  const readDecisions = readDecisionsResult.value;
  const googleRuns = googleRunsResult.value;
  const redact = redactorResult.value;

  const payload = runs.map((run, index) =>
    readDecisions[index] && !googleRuns.has(run.id) ? run : redactHeartbeatRunListRow(run),
  );

  if (redact) {
    res.json(redact(payload));
    return;
  }

  res.json(
    preloadedRegistries
      ? await deps.runRedactions.redactForRuns(companyId, payload, viewerUserId, { preloadedRegistries })
      : await deps.runRedactions.redactForRuns(companyId, payload, viewerUserId),
  );
}
