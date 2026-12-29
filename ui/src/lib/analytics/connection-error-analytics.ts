import {
  CONNECTION_ERROR_EVENT,
  connectionErrorTelemetryToAnalyticsProperties,
  normalizeConnectionErrorSlug,
  sanitizeTelemetryConnectorKey,
  type ConnectionErrorAuthMethod,
  type ConnectionErrorFlow,
  type ConnectionErrorKind,
  type ConnectionErrorStage,
  type ConnectionErrorTelemetryEventInput,
} from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { captureProductAnalyticsEvent } from "./product-analytics";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ConnectionErrorTelemetrySender = (
  payload: ConnectionErrorTelemetryEventInput,
) => void;

function defaultSendConnectionErrorTelemetry(
  payload: ConnectionErrorTelemetryEventInput,
): void {
  const props = connectionErrorTelemetryToAnalyticsProperties(payload);
  const stringProps: Record<string, string> = {};
  for (const [key, value] of Object.entries(props)) {
    stringProps[key] = String(value);
  }
  captureProductAnalyticsEvent(CONNECTION_ERROR_EVENT, stringProps);
}

let sender: ConnectionErrorTelemetrySender = defaultSendConnectionErrorTelemetry;

export function setConnectionErrorTelemetrySenderForTest(
  next: ConnectionErrorTelemetrySender,
): void {
  sender = next;
}

export function resetConnectionErrorTelemetryForTest(): void {
  sender = defaultSendConnectionErrorTelemetry;
}

export function classifyClientConnectionError(
  error: unknown,
  fallbackCode = "connection_failed",
): { errorCode: string; providerError?: string; httpStatus?: number } {
  let httpStatus: number | undefined;
  let rawCode: string | null = null;
  let rawProviderError: string | null = null;

  if (error instanceof ApiError) {
    if (Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) {
      httpStatus = error.status;
    }
    const body = error.body && typeof error.body === "object" && !Array.isArray(error.body)
      ? (error.body as Record<string, unknown>)
      : null;
    const details = body?.details && typeof body.details === "object" && !Array.isArray(body.details)
      ? (body.details as Record<string, unknown>)
      : null;
    if (typeof details?.code === "string") rawCode = details.code;
    else if (typeof body?.code === "string") rawCode = body.code;
    if (typeof details?.providerError === "string") rawProviderError = details.providerError;
    else if (typeof body?.providerError === "string") rawProviderError = body.providerError;
  } else if (error && typeof error === "object") {
    const rec = error as Record<string, unknown>;
    if (typeof rec.status === "number" && Number.isInteger(rec.status) && rec.status >= 100 && rec.status <= 599) {
      httpStatus = rec.status;
    }
    if (typeof rec.code === "string") rawCode = rec.code;
  }

  const providerError = rawProviderError
    ? normalizeConnectionErrorSlug(rawProviderError, "unrecognized")
    : undefined;
  const errorCode = rawCode
    ? normalizeConnectionErrorSlug(rawCode, fallbackCode)
    : providerError
      ? providerError
      : httpStatus !== undefined
        ? `http_${httpStatus}`
        : error instanceof TypeError
          ? "network_error"
          : normalizeConnectionErrorSlug(fallbackCode, "connection_failed");

  return {
    errorCode,
    ...(providerError ? { providerError } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
  };
}

export function captureConnectionError(input: {
  companyId?: string | null;
  connectorKind: ConnectionErrorKind;
  connectorKey: string;
  adapterType?: string | null;
  authMethod: ConnectionErrorAuthMethod;
  stage: ConnectionErrorStage;
  flow: ConnectionErrorFlow;
  errorCode: string;
  providerError?: string | null;
  httpStatus?: number;
}): void {
  const companyId = input.companyId?.trim();
  const normalizedCompanyId = companyId && UUID_RE.test(companyId) ? companyId : undefined;
  const adapterType = input.adapterType
    ? normalizeConnectionErrorSlug(input.adapterType, "") || undefined
    : undefined;
  const providerError = input.providerError
    ? normalizeConnectionErrorSlug(input.providerError, "unrecognized")
    : undefined;
  const httpStatus =
    typeof input.httpStatus === "number" &&
    Number.isInteger(input.httpStatus) &&
    input.httpStatus >= 100 &&
    input.httpStatus <= 599
      ? input.httpStatus
      : undefined;

  sender({
    ...(normalizedCompanyId ? { companyId: normalizedCompanyId } : {}),
    occurredAt: new Date().toISOString(),
    connectorKind: input.connectorKind,
    connectorKey: sanitizeTelemetryConnectorKey(input.connectorKind, input.connectorKey),
    ...(adapterType ? { adapterType } : {}),
    authMethod: input.authMethod,
    stage: input.stage,
    flow: input.flow,
    errorCode: normalizeConnectionErrorSlug(input.errorCode, "unknown"),
    ...(providerError ? { providerError } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    source: "client",
  });
}

/**
 * Records a client-side connection error ONLY when the failure did not return
 * an HTTP response from a server endpoint that already records `connection.error`
 * (e.g. network / offline / transport errors), preventing double-counting.
 */
export function captureClientOnlyConnectionError(
  error: unknown,
  input: {
    companyId?: string | null;
    connectorKind: ConnectionErrorKind;
    connectorKey: string;
    adapterType?: string | null;
    authMethod: ConnectionErrorAuthMethod;
    stage: ConnectionErrorStage;
    flow: ConnectionErrorFlow;
    fallbackCode?: string;
  },
): void {
  if (error instanceof ApiError) return;
  captureConnectionError({
    companyId: input.companyId,
    connectorKind: input.connectorKind,
    connectorKey: input.connectorKey,
    adapterType: input.adapterType,
    authMethod: input.authMethod,
    stage: input.stage,
    flow: input.flow,
    ...classifyClientConnectionError(error, input.fallbackCode ?? "connection_failed"),
  });
}
