import { AgentLifecycleConflict } from "../modules/agent-lifecycle/index.js";
import type { Request, Response, NextFunction } from "express";
import type { Db } from "@paperclipai/db";
import { ZodError } from "zod";
import { HttpError } from "../errors.js";
import { trackErrorHandlerCrash } from "@paperclipai/shared/telemetry";
import { getTelemetryClient } from "../telemetry.js";
import { reportServerError } from "../error-reporter.js";
import { COMPANY_IMPORT_API_PATH } from "../routes/company-import-paths.js";
import { logger } from "./logger.js";
import {
  isSecretSensitiveHttpRequest,
  secretSensitiveRouteFamily,
} from "./http-log-policy.js";
import { SecretSensitiveRequestError } from "./secret-sensitive-request-error.js";
import {
  collectSensitiveStringValues,
  redactSensitiveValueOccurrences,
} from "./redact-sensitive.js";
import { recordResponsibleUserDenialOnActiveRun } from "../services/responsible-user-denial-run-outcomes.js";
import { isObjectJournalBusyError } from "../services/object-byte-journal.js";
import { isExpectedMcpConnectionFailure } from "../services/mcp-connection-failure.js";
import {
  isExpectedOAuthProviderFailure,
  oauthProviderFailureReportDiagnostics,
} from "../services/tool-access/oauth/provider-failure-diagnostics.js";
import { isOpenRouterCatalogUnavailable } from "../services/openrouter-models.js";
import { isBoundlessCatalogUnavailable } from "../services/boundless-models.js";
import { readAwsSecretsManagerOutage } from "../secrets/aws-secrets-manager-provider.js";
import { isTransientUpgradeReadinessCensusMiss } from "../services/heartbeat/upgrade-readiness-census-miss.js";
import { ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE, readTransientSandboxCreationRefusal } from "../services/environment-provider-unavailable-error.js";
import { isEndedDbPoolError } from "../database-retry.js";
import { isRemoteSecretProviderOutage } from "../secrets/remote-provider-outage.js";
import { ToolGatewayHttpError } from "../services/tool-gateway.js";
import { isSecretProviderClientError } from "../secrets/types.js";
import { isStorageCredentialRejection, isStorageUnavailableError, recordedStorageFailureDiagnostics, STORAGE_TEMPORARILY_UNAVAILABLE_MESSAGE, STORAGE_UNAVAILABLE_CODE } from "../storage/storage-unavailable.js";

const SECRET_PROVIDER_UNAVAILABLE_CODE = "secret_provider_unavailable";

export interface ErrorContext {
  error: {
    message: string;
    stack?: string;
    name?: string;
    details?: unknown;
    raw?: unknown;
  };
  method: string;
  url: string;
  reqBody?: unknown;
  reqParams?: unknown;
  reqQuery?: unknown;
}

function isRedactedSkillPolicyDenial(details: Record<string, unknown> | null) {
  return details?.code === "skill_policy_denied";
}

function readZodIssues(err: unknown): unknown[] | null {
  if (err instanceof ZodError) return err.issues;
  if (
    !err ||
    typeof err !== "object" ||
    (err as { name?: unknown }).name !== "ZodError"
  )
    return null;
  const issues = (err as { issues?: unknown }).issues;
  return Array.isArray(issues) ? issues : null;
}

function attachErrorContext(
  req: Request,
  res: Response,
  payload: ErrorContext["error"],
  rawError?: Error,
) {
  (res as any).__errorContext = {
    error: payload,
    method: req.method,
    url: req.originalUrl,
    reqBody: req.body,
    reqParams: req.params,
    reqQuery: req.query,
  } satisfies ErrorContext;
  if (rawError) {
    (res as any).err = rawError;
  }
}

function sanitizeSecretSensitiveError(req: Request, error: Error): Error {
  const routeFamily = secretSensitiveRouteFamily(req.method, req.originalUrl);
  if (!routeFamily) return error;
  return new SecretSensitiveRequestError(error, {
    routeFamily,
    method: req.method,
    routePath: (req.route as { path?: unknown } | undefined)?.path,
  });
}

function sanitizeSecretSensitiveResponse(
  req: Request,
  value: unknown,
): unknown {
  if (!isSecretSensitiveHttpRequest(req.method, req.originalUrl)) return value;
  return redactSensitiveValueOccurrences(
    value,
    collectSensitiveStringValues(req.body),
  );
}

/** Report a server-side crash to every error sink. */
function reportCrash(error: Error, req: Request, reportToErrorReporter = true): void {
  const tc = getTelemetryClient();
  if (tc) trackErrorHandlerCrash(tc, { errorCode: error.name });
  if (reportToErrorReporter) {
    const diagnostics = oauthProviderFailureReportDiagnostics(error);
    if (req.actor?.type === "agent" && req.actor.runId && req.actor.companyId && req.actor.agentId) {
      reportServerError(error, {
        runId: req.actor.runId,
        companyId: req.actor.companyId,
        agentId: req.actor.agentId,
        ...diagnostics,
      });
    } else if (diagnostics) reportServerError(error, diagnostics);
    else reportServerError(error);
  }
}

/** Set by the orderly shutdown just before it ends the database pools. */
function isDatabaseClosing(req: Request): boolean {
  const locals = req.app?.locals as { paperclipDatabaseClosing?: boolean } | undefined;
  return locals?.paperclipDatabaseClosing === true;
}

function getPaperclipDb(req: Request): Db | null {
  const locals = req.app?.locals as { paperclipDb?: Db; db?: Db } | undefined;
  return locals?.paperclipDb ?? locals?.db ?? null;
}

function recordResponsibleUserDenialFromHttpError(
  req: Request,
  details: Record<string, unknown> | null,
) {
  if (req.actor?.type !== "agent") return;
  const db = getPaperclipDb(req);
  if (!db) return;

  void recordResponsibleUserDenialOnActiveRun(db, {
    runId: req.actor.runId ?? null,
    agentId: req.actor.agentId ?? null,
    companyId: req.actor.companyId ?? null,
    code: details?.code,
  }).catch((recordErr) => {
    logger.warn(
      {
        err: recordErr,
        runId: req.actor?.runId ?? null,
        agentId:
          req.actor?.type === "agent" ? (req.actor.agentId ?? null) : null,
      },
      "failed to record responsible-user denial on heartbeat run",
    );
  });
}

/**
 * The tool gateway rejects requests with its own error type. A route that lets
 * one reach this handler (such as approving a tool review from a task card)
 * would otherwise turn an expected rejection, for example a 409 asking for a
 * new review, into a 500 crash report. Gateway server failures stay on the
 * crash path so their provider text is not exposed.
 */
function clientToolGatewayErrorAsHttpError(err: unknown): unknown {
  if (!(err instanceof ToolGatewayHttpError) || err.status < 400 || err.status >= 500) return err;
  const mapped = new HttpError(err.status, err.message, { ...err.details, code: err.reasonCode });
  mapped.stack = err.stack;
  return mapped;
}

/**
 * A secret provider vault refusal (for example an IAM policy that denies the
 * server's AWS credentials) is a vault configuration problem the company must
 * fix, not a server fault. Providers classify it with a 4xx status and a fixed
 * message without provider text, so answer with those. Provider failures with
 * a 5xx status stay on the crash path: their messages are not always safe to
 * return to the client.
 */
function clientSecretProviderErrorAsHttpError(err: unknown): unknown {
  if (!isSecretProviderClientError(err) || err.status >= 500) return err;
  logger.warn(
    { provider: err.provider, operation: err.operation, providerErrorCode: err.code, status: err.status },
    "secret provider refused a request",
  );
  const mapped = new HttpError(err.status, err.message, { code: err.code });
  mapped.stack = err.stack;
  return mapped;
}

export function errorHandler(
  thrown: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
) {
  const err = clientSecretProviderErrorAsHttpError(clientToolGatewayErrorAsHttpError(thrown));
  if (err instanceof AgentLifecycleConflict) { res.status(409).json({ error: err.message }); return; }
  if (err instanceof HttpError) {
    const details =
      err.details &&
      typeof err.details === "object" &&
      !Array.isArray(err.details)
        ? (err.details as Record<string, unknown>)
        : null;
    const redactedSkillPolicyDenial = isRedactedSkillPolicyDenial(details);
    const workspaceRepairPreconditionFailure =
      details?.code === "workspace_repair_precondition_failed";
    // Its code and remediation are already top-level; repeating them only lengthens agent context.
    const boardAccessDenial = details?.code === "board_access_required";
    const structuredConnectionError = new Set([
      "user_authorization_required",
      "organization_authorization_required",
      "grant_audience_denied",
      "grant_revoked",
      "needs_reauthorization",
      "installation_required",
      "connection_not_installed",
      "subject_not_permitted",
      "standing_delegation_required",
      "grant_owner_membership_inactive",
    ]).has(typeof details?.code === "string" ? details.code : "");
    const responseDetailsValue = sanitizeSecretSensitiveResponse(
      req,
      err.details,
    );
    const responseDetails =
      responseDetailsValue &&
      typeof responseDetailsValue === "object" &&
      !Array.isArray(responseDetailsValue)
        ? (responseDetailsValue as Record<string, unknown>)
        : null;
    recordResponsibleUserDenialFromHttpError(req, details);
    if (err.status >= 500) {
      const reportableError = sanitizeSecretSensitiveError(req, err);
      attachErrorContext(
        req,
        res,
        isSecretSensitiveHttpRequest(req.method, req.originalUrl)
          ? { message: reportableError.message, name: reportableError.name }
          : {
              message: err.message,
              stack: err.stack,
              name: err.name,
              details: err.details,
            },
        reportableError,
      );
      // An unreachable public provider catalog or company secret vault still
      // answers 503, but it is the provider's outage, not a server fault.
      reportCrash(
        reportableError,
        req,
        !isExpectedMcpConnectionFailure(err)
          && !isOpenRouterCatalogUnavailable(err)
          && !isBoundlessCatalogUnavailable(err)
          && !isRemoteSecretProviderOutage(err)
          && !isExpectedOAuthProviderFailure(err)
          && !isTransientUpgradeReadinessCensusMiss(err),
      );
    }
    const secretSensitiveServerError =
      err.status >= 500 &&
      isSecretSensitiveHttpRequest(req.method, req.originalUrl);
    res.status(err.status).json(
      secretSensitiveServerError
        ? { error: "Internal server error" }
        : {
            error: sanitizeSecretSensitiveResponse(req, err.message),
            ...(typeof responseDetails?.code === "string"
              ? { code: responseDetails.code }
              : {}),
            ...(redactedSkillPolicyDenial &&
            typeof responseDetails?.reason === "string"
              ? { reason: responseDetails.reason }
              : {}),
            ...(workspaceRepairPreconditionFailure &&
            typeof responseDetails?.reason === "string"
              ? { reason: responseDetails.reason }
              : {}),
            ...(workspaceRepairPreconditionFailure &&
            typeof responseDetails?.repairPhase === "string"
              ? { repairPhase: responseDetails.repairPhase }
              : {}),
            ...(typeof responseDetails?.remediation === "string" ||
            (structuredConnectionError &&
              responseDetails?.remediation &&
              typeof responseDetails.remediation === "object")
              ? { remediation: responseDetails.remediation }
              : {}),
            ...(structuredConnectionError && responseDetails?.connection
              ? { connection: responseDetails.connection }
              : {}),
            ...(structuredConnectionError && responseDetails?.subject
              ? { subject: responseDetails.subject }
              : {}),
            ...(structuredConnectionError &&
            typeof responseDetails?.grantId === "string"
              ? { grantId: responseDetails.grantId }
              : {}),
            ...(!redactedSkillPolicyDenial &&
            !workspaceRepairPreconditionFailure &&
            !boardAccessDenial &&
            responseDetailsValue
              ? { details: responseDetailsValue }
              : {}),
          },
    );
    return;
  }

  const zodIssues = readZodIssues(err);
  if (zodIssues) {
    res.status(400).json({
      error: "Validation error",
      details: sanitizeSecretSensitiveResponse(req, zodIssues),
    });
    return;
  }

  // Only body-parser's malformed-JSON errors are client input failures.
  // Parser messages can quote request bytes; return a constant response and
  // keep the raw error out of crash reporting and HTTP error context.
  if (
    err instanceof SyntaxError &&
    "status" in err && err.status === 400 &&
    "type" in err && err.type === "entity.parse.failed"
  ) {
    res.status(400).json({ error: "Invalid JSON body" });
    return;
  }

  // body-parser answers an unrecognized Content-Encoding or body charset with
  // a 415. That is a client request the server cannot decode, not a server
  // fault. Its message quotes the client's header value, so answer with a
  // constant response and keep the raw error out of crash reporting.
  const unsupportedBodyFormat = readUnsupportedBodyFormat(err);
  if (unsupportedBodyFormat) {
    if (!res.headersSent) res.status(415).json(unsupportedBodyFormat);
    else res.end();
    return;
  }

  const rootError = err instanceof Error ? err : new Error(String(err));

  // The client tore down the connection mid-request (closed tab, dropped
  // mobile network, cancelled upload): Node surfaces it as `Error: aborted`
  // with ECONNRESET. There is no server fault to report and nobody left to
  // answer, so skip the error sinks and just close out the response.
  const errorCode = (rootError as NodeJS.ErrnoException).code;
  const isAbortedBodyRead =
    errorCode === "ECONNABORTED" &&
    "type" in rootError && rootError.type === "request.aborted" &&
    "status" in rootError && rootError.status === 400;
  if (
    (isAbortedBodyRead || (rootError.message === "aborted" && errorCode === "ECONNRESET")) &&
    !isStorageUnavailableError(rootError)
  ) {
    if (!res.headersSent) res.status(499);
    res.end();
    return;
  }

  // multer (multipart uploads) rejects with a plain `Error: Request aborted` or
  // `Error: Request closed` when the client drops the connection before the
  // body ends. Treat it as a disconnect only when the request stream really
  // stopped early, so the same text from a connected request is still reported.
  if (isMultipartClientDisconnect(rootError, req)) {
    if (!res.headersSent) res.status(499);
    res.end();
    return;
  }

  if (isMalformedMultipartBody(rootError, req)) {
    logger.warn(
      { method: req.method, route: req.route?.path, contentLength: req.headers["content-length"], reason: rootError.message },
      "Rejected a malformed multipart request body",
    );
    if (!res.headersSent) {
      res.status(400).json({ error: "Malformed multipart body" });
    } else {
      res.end();
    }
    return;
  }

  // A route that cancels its work when the response closes (for example a
  // storage read) rejects with AbortError after the client has gone. That
  // rejection is the cancellation, not a server fault. An AbortError while
  // the client is still connected is still reported.
  if (rootError.name === "AbortError" && res.destroyed && !res.writableFinished) {
    if (!res.headersSent) res.status(499);
    res.end();
    return;
  }

  // Shutdown drains the HTTP listener before it ends the pool, but a handler
  // whose client already disconnected (or whose socket the drain timeout
  // closed) keeps running. Its next query then fails with CONNECTION_ENDED
  // against the pool this process deliberately ended. That is shutdown, not a
  // server fault, so skip the error sinks. Any other error during shutdown is
  // still reported.
  if (isDatabaseClosing(req) && isEndedDbPoolError(rootError)) {
    if (!res.headersSent) {
      res.status(503).json({ error: "Server is shutting down" });
    } else {
      res.end();
    }
    return;
  }

  if (isObjectJournalBusyError(rootError)) {
    if (!res.headersSent) {
      res.set("Retry-After", "2");
      res.status(503).json({ error: rootError.message, code: rootError.code });
    } else {
      res.end();
    }
    return;
  }

  // A sandbox provider outage during a sandbox creation that this request
  // started is not a server fault. The answer is fixed text: provider text and
  // provisional sandbox names stay out, and cleanup stays with its own record.
  const providerRefusal = readTransientSandboxCreationRefusal(rootError);
  if (providerRefusal) {
    if (!res.headersSent) {
      res.set("Retry-After", "30");
      res.status(503).json({ error: providerRefusal.message, code: ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE });
    } else {
      res.end();
    }
    return;
  }

  if (isStorageUnavailableError(rootError) && !isStorageCredentialRejection(rootError)) {
    logger.warn({ method: req.method, route: req.route?.path, storageFailure: recordedStorageFailureDiagnostics(rootError) },
      "File storage was unavailable for a request");
    if (!res.headersSent) {
      res.set("Retry-After", "30");
      res.status(503).json({ error: STORAGE_TEMPORARILY_UNAVAILABLE_MESSAGE, code: STORAGE_UNAVAILABLE_CODE });
    } else {
      res.end();
    }
    return;
  }

  const secretVaultOutage = readAwsSecretsManagerOutage(rootError);
  if (secretVaultOutage) {
    logger.warn(
      { method: req.method, route: req.route?.path, provider: "aws_secrets_manager", operation: secretVaultOutage.operation },
      "Secret provider vault was unreachable for a request",
    );
    if (!res.headersSent) {
      res.set("Retry-After", "30");
      res.status(503).json({ error: secretVaultOutage.message, code: SECRET_PROVIDER_UNAVAILABLE_CODE });
    } else {
      res.end();
    }
    return;
  }

  const reportableError = sanitizeSecretSensitiveError(req, rootError);
  attachErrorContext(
    req,
    res,
    isSecretSensitiveHttpRequest(req.method, req.originalUrl)
      ? { message: reportableError.message, name: reportableError.name }
      : err instanceof Error
        ? { message: err.message, stack: err.stack, name: err.name }
        : {
            message: String(err),
            raw: err,
            stack: rootError.stack,
            name: rootError.name,
          },
    reportableError,
  );

  reportCrash(reportableError, req);

  res.status(500).json({
    error: "Internal server error",
    ...(shouldExposeTrustedCloudTenantImportError(req)
      ? { message: rootError.message }
      : {}),
  });
}

const UNSUPPORTED_BODY_FORMAT_RESPONSES: Record<string, { error: string; code: string }> = {
  "encoding.unsupported": {
    error: "Unsupported request body encoding",
    code: "request_body_encoding_unsupported",
  },
  "charset.unsupported": {
    error: "Unsupported request body charset",
    code: "request_body_charset_unsupported",
  },
};

function readUnsupportedBodyFormat(err: unknown) {
  if (!(err instanceof Error)) return null;
  const { status, type } = err as Error & { status?: unknown; type?: unknown };
  if (status !== 415 || typeof type !== "string") return null;
  return Object.hasOwn(UNSUPPORTED_BODY_FORMAT_RESPONSES, type)
    ? UNSUPPORTED_BODY_FORMAT_RESPONSES[type]
    : null;
}

const MULTIPART_CLIENT_DISCONNECT_MESSAGES = new Set(["Request aborted", "Request closed"]);

function isMultipartClientDisconnect(error: Error, req: Request) {
  return (
    error.name === "Error" &&
    MULTIPART_CLIENT_DISCONNECT_MESSAGES.has(error.message) &&
    (error as NodeJS.ErrnoException).code === undefined &&
    req.readableAborted === true
  );
}

const MALFORMED_MULTIPART_BODY_MESSAGES = new Set([
  "Unexpected end of form",
  "Unexpected end of file",
  "Malformed part header",
  "Multipart: Boundary not found",
  "Malformed content type",
]);

function isMalformedMultipartBody(error: Error, req: Request) {
  return (
    error.name === "Error" &&
    MALFORMED_MULTIPART_BODY_MESSAGES.has(error.message) &&
    (error as NodeJS.ErrnoException).code === undefined &&
    /^multipart\/form-data\b/i.test(req.headers["content-type"] ?? "")
  );
}

function shouldExposeTrustedCloudTenantImportError(req: Request) {
  return (
    req.actor?.source === "cloud_tenant" &&
    req.method === "POST" &&
    req.originalUrl.split("?")[0] === COMPANY_IMPORT_API_PATH
  );
}
