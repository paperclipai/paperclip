import type { Db } from "@paperclipai/db";
import type { Request } from "express";
import { redactCurrentUserValue } from "../log-redaction.js";
import { redactEventPayload } from "../redaction.js";
import { executionProjectionForRun } from "../services/execution-projection.js";
import { listRunIdentityContexts } from "../services/run-identity.js";
import { readTaskPanelActivations } from "../services/plugin-task-panels.js";
import { filterReadableWorkspaceOperations } from "../services/heartbeat-run-privacy.js";
import {
  isCloudSupportSession,
  withoutGoogleOperationsForSupportSession,
} from "../services/cloud-support-session.js";
import type { accessService, heartbeatService, workspaceOperationService } from "../services/index.js";

export type RunRedactionClient = {
  redactorForRun?: (
    companyId: string,
    runId: string,
    viewerUserId?: string | null,
  ) => Promise<<T>(value: T) => T>;
  redactForRun: <T>(
    companyId: string,
    runId: string,
    value: T,
    viewerUserId?: string | null,
  ) => Promise<T>;
};

export type CurrentUserRedactionOptions = {
  enabled: boolean;
};

const TERMINAL_HEARTBEAT_RUN_STATUSES = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "interrupted",
]);

function isTerminalHeartbeatRunStatus(status: string | null | undefined): boolean {
  return typeof status === "string" && TERMINAL_HEARTBEAT_RUN_STATUSES.has(status);
}

export function prepareRunRedactor(
  runRedactions: RunRedactionClient,
  companyId: string,
  runId: string,
  viewerUserId?: string | null,
): Promise<<T>(value: T) => Promise<T> | T> {
  if (typeof runRedactions.redactorForRun === "function") {
    return viewerUserId === undefined
      ? runRedactions.redactorForRun(companyId, runId)
      : runRedactions.redactorForRun(companyId, runId, viewerUserId);
  }
  return Promise.resolve(<T>(value: T) =>
    viewerUserId === undefined
      ? runRedactions.redactForRun(companyId, runId, value)
      : runRedactions.redactForRun(companyId, runId, value, viewerUserId),
  );
}

export async function hydrateAndRedactHeartbeatRun<
  TRun extends NonNullable<Awaited<ReturnType<ReturnType<typeof heartbeatService>["getRun"]>>>,
>(input: {
  db: Db;
  heartbeat: ReturnType<typeof heartbeatService>;
  runRedactions: RunRedactionClient;
  getCurrentUserRedactionOptions: () => Promise<CurrentUserRedactionOptions>;
  runId: string;
  run: TRun;
  viewerUserId: string | null;
}) {
  const decoratedRun = input.heartbeat.decorateActiveRunStatus(input.run);
  if (isTerminalHeartbeatRunStatus(input.run.status)) {
    const [
      retryExhaustedReason,
      execution,
      identityHistory,
      outputSilence,
      currentUserRedactionOptions,
      applyRunRedaction,
    ] = await Promise.all([
      input.heartbeat.getRetryExhaustedReason(input.runId),
      executionProjectionForRun(input.db, input.run.companyId, input.run.id),
      listRunIdentityContexts(input.db, input.run.companyId, input.run.id),
      input.heartbeat.buildRunOutputSilence(input.run),
      input.getCurrentUserRedactionOptions(),
      prepareRunRedactor(input.runRedactions, input.run.companyId, input.run.id, input.viewerUserId),
    ]);
    return applyRunRedaction(
      redactCurrentUserValue(
        { ...decoratedRun, execution, identityHistory, retryExhaustedReason, outputSilence },
        currentUserRedactionOptions,
      ),
    );
  }
  const [
    retryExhaustedReason,
    execution,
    identityHistory,
    outputSilence,
    currentUserRedactionOptions,
  ] = await Promise.all([
    input.heartbeat.getRetryExhaustedReason(input.runId),
    executionProjectionForRun(input.db, input.run.companyId, input.run.id),
    listRunIdentityContexts(input.db, input.run.companyId, input.run.id),
    input.heartbeat.buildRunOutputSilence(input.run),
    input.getCurrentUserRedactionOptions(),
  ]);
  return input.runRedactions.redactForRun(
    input.run.companyId,
    input.run.id,
    redactCurrentUserValue(
      { ...decoratedRun, execution, identityHistory, retryExhaustedReason, outputSilence },
      currentUserRedactionOptions,
    ),
    input.viewerUserId,
  );
}

export async function readAndRedactHeartbeatRunEvents(input: {
  db: Db;
  heartbeat: ReturnType<typeof heartbeatService>;
  runRedactions: RunRedactionClient;
  getCurrentUserRedactionOptions: () => Promise<CurrentUserRedactionOptions>;
  runId: string;
  run: { id: string; companyId: string; status?: string | null };
  view: unknown;
  afterSeq: unknown;
  limit: unknown;
}) {
  const canOverlapRedactor = isTerminalHeartbeatRunStatus(input.run.status);
  if (input.view === "plugin-panels") {
    if (canOverlapRedactor) {
      const [rawPanels, options, applyRunRedaction] = await Promise.all([
        readTaskPanelActivations(input.db, input.run.companyId, input.run.id),
        input.getCurrentUserRedactionOptions(),
        prepareRunRedactor(input.runRedactions, input.run.companyId, input.run.id),
      ]);
      const panels = redactCurrentUserValue(rawPanels, options);
      return applyRunRedaction(panels.map((panel) => redactEventPayload({ ...panel })));
    }
    const [rawPanels, options] = await Promise.all([
      readTaskPanelActivations(input.db, input.run.companyId, input.run.id),
      input.getCurrentUserRedactionOptions(),
    ]);
    const panels = redactCurrentUserValue(rawPanels, options);
    return input.runRedactions.redactForRun(
      input.run.companyId,
      input.run.id,
      panels.map((panel) => redactEventPayload({ ...panel })),
    );
  }

  const afterSeq = Number(input.afterSeq ?? 0);
  const limit = Number(input.limit ?? 200);
  const cursor = Number.isFinite(afterSeq) ? afterSeq : 0;
  const pageLimit = Number.isFinite(limit) ? limit : 200;
  const listEventsPromise =
    input.view === "conversation"
      ? input.heartbeat.listEvents(input.runId, cursor, pageLimit, true)
      : input.heartbeat.listEvents(input.runId, cursor, pageLimit);

  if (canOverlapRedactor) {
    const [events, currentUserRedactionOptions, applyRunRedaction] = await Promise.all([
      listEventsPromise,
      input.getCurrentUserRedactionOptions(),
      prepareRunRedactor(input.runRedactions, input.run.companyId, input.run.id),
    ]);
    const redactedEvents = events.map((event) =>
      redactCurrentUserValue(
        {
          ...event,
          payload: redactEventPayload(event.payload),
        },
        currentUserRedactionOptions,
      ),
    );
    return applyRunRedaction(redactedEvents);
  }

  const [events, currentUserRedactionOptions] = await Promise.all([
    listEventsPromise,
    input.getCurrentUserRedactionOptions(),
  ]);
  const redactedEvents = events.map((event) =>
    redactCurrentUserValue(
      {
        ...event,
        payload: redactEventPayload(event.payload),
      },
      currentUserRedactionOptions,
    ),
  );
  return input.runRedactions.redactForRun(input.run.companyId, input.run.id, redactedEvents);
}

export async function readAndRedactHeartbeatRunLog(input: {
  heartbeat: ReturnType<typeof heartbeatService>;
  runRedactions: RunRedactionClient;
  run: NonNullable<Awaited<ReturnType<ReturnType<typeof heartbeatService>["getRunLogAccess"]>>>;
  offset: unknown;
  limitBytes: number;
  alignStartToRecord: boolean;
  signal: AbortSignal;
}) {
  const offset = Number(input.offset ?? 0);
  const logOptions = {
    offset: Number.isFinite(offset) ? offset : 0,
    limitBytes: input.limitBytes,
    ...(input.alignStartToRecord ? { alignStartToRecord: true } : {}),
    signal: input.signal,
  };
  if (isTerminalHeartbeatRunStatus(input.run.status)) {
    const [result, applyRunRedaction] = await Promise.all([
      input.heartbeat.readLog(input.run, logOptions),
      prepareRunRedactor(input.runRedactions, input.run.companyId, input.run.id),
    ]);
    return applyRunRedaction(result);
  }
  const result = await input.heartbeat.readLog(input.run, logOptions);
  return input.runRedactions.redactForRun(input.run.companyId, input.run.id, result);
}

export async function listAndRedactHeartbeatRunWorkspaceOperations(input: {
  db: Db;
  access: ReturnType<typeof accessService>;
  workspaceOperations: ReturnType<typeof workspaceOperationService>;
  getCurrentUserRedactionOptions: () => Promise<CurrentUserRedactionOptions>;
  actor: Request["actor"];
  runId: string;
  run: {
    id: string;
    companyId: string;
    scopeKind?: "company" | "issue" | null;
    issueId?: string | null;
  };
  executionWorkspaceId: string | null;
}) {
  const [operations, currentUserRedactionOptions] = await Promise.all([
    input.workspaceOperations.listForRun(input.runId, input.executionWorkspaceId, input.run.companyId),
    input.getCurrentUserRedactionOptions(),
  ]);
  const visibleOperations =
    operations.length === 0
      ? []
      : await filterReadableWorkspaceOperations(input.db, input.access, input.actor, operations, {
          verifiedRun: input.run,
          verifiedCompanyScopeReadId: input.run.companyId,
        });
  const shown =
    visibleOperations.length === 0 || !isCloudSupportSession(input.actor)
      ? visibleOperations
      : await withoutGoogleOperationsForSupportSession(
          input.db,
          input.actor,
          input.run.companyId,
          visibleOperations,
        );
  return redactCurrentUserValue(shown, currentUserRedactionOptions);
}
