import { createHmac } from "node:crypto";
import {
  AZURE_STORAGE_ENTRA_SCOPE,
  defaultEntraTokenCache,
  FOUNDRY_ENTRA_SCOPE,
  type EntraTokenCache,
  type FetchLike,
} from "./auth.js";
import { parseProjectEndpointUrl, type AzureFoundryDriverConfig } from "./config.js";

export const FOUNDRY_DATA_PLANE_API_VERSION = "v1";
export const MAX_INVOCATION_RESPONSE_BYTES = 64 * 1024 * 1024;

export class FoundryInvocationError extends Error {
  readonly status: number;
  readonly responseBody: string;

  constructor(message: string, status: number, responseBody = "") {
    super(message);
    this.name = "FoundryInvocationError";
    this.status = status;
    this.responseBody = responseBody;
  }
}

export interface FoundryRestoreHint {
  sessionId: string;
  blobContainerUrl: string;
  blobSasToken?: string;
  bearerToken?: string;
}

export interface FoundryInvocationRequest<TPayload = unknown> {
  op:
    | "ping"
    | "describe"
    | "exec"
    | "sync_in"
    | "sync_out"
    | "trigger_async_snapshot"
    | "snapshot_status"
    | "hydrate";
  payload?: TPayload;
  launcherSignature?: string;
  restore?: FoundryRestoreHint;
}

export interface FoundryInvocationResponse<TResult = unknown> {
  ok: boolean;
  op?: string;
  status?: string;
  accepted?: boolean;
  error?: string;
  result?: TResult;
  hydration?: {
    hydrated: boolean;
    source: string;
    durationMs: number;
    archiveKey?: string;
    sha256?: string;
  };
}

export interface FoundryExecPayload {
  command?: string;
  args?: string[];
  script?: string;
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
}

export interface FoundryExecResult {
  exitCode: number | null;
  signal?: string;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface FoundryDescribeResult {
  mode: string;
  protocolVersion: number;
  sessionId?: string;
  homeDir: string;
  hydrated: boolean;
  arch: string;
  os: string;
  uptimeMs: number;
  computeBackend: "foundry_serverless_microvm" | "byo_aks_kata_vm";
  byoAks?: {
    detected: boolean;
    kubernetesHost?: string;
    nodeName?: string;
    aksResourceId?: string;
    isolation?: string;
  };
  disk?: {
    homeTotalBytes: number;
    homeFreeBytes: number;
  };
  binaries?: Record<string, boolean>;
  snapshot?: Record<string, unknown> | null;
}

export interface FoundrySessionObservation {
  exists: boolean;
  status: number;
  state: "active" | "destroyed";
}

export interface FoundrySnapshotWaitResult {
  ok: boolean;
  completed: boolean;
  failed?: boolean;
  timedOut: boolean;
  state?: string;
}

/**
 * Computes a short-lived HMAC-SHA256 request signature (`t=<ts>,v1=<hex>`) over
 * `<timestampSec>\n<sessionId>\n<op>` so Paperclip authenticates `/invocations`
 * and `/invocations_ws` without ever transmitting the plaintext `launcherSecret`.
 */
export function signLauncherRequest(
  secret: string,
  timestampSec: number,
  sessionId: string,
  op: string,
): string {
  const digest = createHmac("sha256", secret)
    .update(`${timestampSec}\n${sessionId}\n${op}`)
    .digest("hex");
  return `t=${timestampSec},v1=${digest}`;
}

export interface FoundryClientOptions {
  config: AzureFoundryDriverConfig;
  tokenCache?: EntraTokenCache;
  fetchFn?: FetchLike;
  maxResponseBytes?: number;
}

/**
 * Reads an HTTP response body up to `maxBytes`, aborting the underlying stream
 * immediately if the server sends more bytes than allowed so an untrusted or
 * runaway sandbox response can never exhaust Paperclip host memory.
 */
async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  controller: AbortController,
  label: string,
): Promise<string> {
  const contentLengthRaw = response.headers?.get?.("content-length");
  if (contentLengthRaw) {
    const contentLength = Number.parseInt(contentLengthRaw, 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      controller.abort();
      await response.body?.cancel().catch(() => undefined);
      throw new FoundryInvocationError(
        `Foundry ${label} response Content-Length (${contentLength} bytes) exceeds ${maxBytes}-byte limit.`,
        response.status || 413,
      );
    }
  }

  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new FoundryInvocationError(
        `Foundry ${label} response exceeded ${maxBytes}-byte limit.`,
        response.status || 413,
      );
    }
    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  const chunks: string[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        controller.abort();
        await reader.cancel().catch(() => undefined);
        throw new FoundryInvocationError(
          `Foundry ${label} response exceeded ${maxBytes}-byte limit.`,
          response.status || 413,
        );
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    reader.releaseLock();
  }
}

/**
 * Builds the canonical Foundry Hosted Agents Invocations URL.
 *
 * CRITICAL ROUTING RULE:
 * Foundry Hosted Agents ignores session IDs in headers or JSON bodies for
 * Invocations routing — `agent_session_id` MUST ALWAYS be passed as a query
 * parameter on `POST .../endpoint/protocols/invocations`.
 */
export function buildFoundryInvocationsUrl(
  config: Pick<AzureFoundryDriverConfig, "projectEndpoint" | "hostedAgentName" | "allowLoopbackHttpForTest">,
  sessionId: string,
): string {
  const parsed = parseProjectEndpointUrl(config.projectEndpoint, config.allowLoopbackHttpForTest);
  if (!parsed) {
    throw new Error(`Invalid Microsoft Foundry projectEndpoint: ${config.projectEndpoint}`);
  }
  const agent = encodeURIComponent(config.hostedAgentName);
  const query = new URLSearchParams({
    "api-version": FOUNDRY_DATA_PLANE_API_VERSION,
    agent_session_id: sessionId,
  });
  return `${parsed.projectEndpoint}/agents/${agent}/endpoint/protocols/invocations?${query.toString()}`;
}

/**
 * Builds the canonical Foundry Hosted Agents WebSocket URL (`invocations_ws`)
 * with session affinity in the query string.
 */
export function buildFoundryInvocationsWsUrl(
  config: Pick<AzureFoundryDriverConfig, "projectEndpoint" | "hostedAgentName" | "allowLoopbackHttpForTest">,
  sessionId: string,
): string {
  const parsed = parseProjectEndpointUrl(config.projectEndpoint, config.allowLoopbackHttpForTest);
  if (!parsed) {
    throw new Error(`Invalid Microsoft Foundry projectEndpoint: ${config.projectEndpoint}`);
  }
  const wsOrigin = parsed.accountOrigin.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  const agent = encodeURIComponent(config.hostedAgentName);
  const query = new URLSearchParams({
    "api-version": FOUNDRY_DATA_PLANE_API_VERSION,
    agent_session_id: sessionId,
  });
  return `${wsOrigin}/api/projects/${encodeURIComponent(parsed.projectName)}/agents/${agent}/endpoint/protocols/invocations_ws?${query.toString()}`;
}

/**
 * Builds the non-waking Foundry session metadata URL (`GET .../sessions/{sessionId}?api-version=v1`)
 * used by `onEnvironmentInspectLease` so lease inspection never wakes a stopped microVM.
 */
export function buildFoundryGetSessionUrl(
  config: Pick<AzureFoundryDriverConfig, "projectEndpoint" | "hostedAgentName" | "allowLoopbackHttpForTest">,
  sessionId: string,
): string {
  const parsed = parseProjectEndpointUrl(config.projectEndpoint, config.allowLoopbackHttpForTest);
  if (!parsed) {
    throw new Error(`Invalid Microsoft Foundry projectEndpoint: ${config.projectEndpoint}`);
  }
  const agent = encodeURIComponent(config.hostedAgentName);
  const encodedSession = encodeURIComponent(sessionId);
  return `${parsed.projectEndpoint}/agents/${agent}/endpoint/sessions/${encodedSession}?api-version=${FOUNDRY_DATA_PLANE_API_VERSION}`;
}

/**
 * Builds the Foundry explicit stop-session URL so Sandbox mode (or
 * `stopSessionOnTurnEnd: true`) stops Azure compute billing immediately while
 * preserving the session's `/home/session` volume (returns HTTP 204 No Content).
 */
export function buildFoundryStopSessionUrl(
  config: Pick<AzureFoundryDriverConfig, "projectEndpoint" | "hostedAgentName" | "allowLoopbackHttpForTest">,
  sessionId: string,
): string {
  const parsed = parseProjectEndpointUrl(config.projectEndpoint, config.allowLoopbackHttpForTest);
  if (!parsed) {
    throw new Error(`Invalid Microsoft Foundry projectEndpoint: ${config.projectEndpoint}`);
  }
  const agent = encodeURIComponent(config.hostedAgentName);
  const encodedSession = encodeURIComponent(sessionId);
  return `${parsed.projectEndpoint}/agents/${agent}/endpoint/sessions/${encodedSession}:stop?api-version=${FOUNDRY_DATA_PLANE_API_VERSION}`;
}

/**
 * Builds the Foundry explicit delete-session URL (`DELETE .../sessions/{sessionId}?api-version=v1`)
 * used when permanently destroying a lease.
 */
export function buildFoundryDeleteSessionUrl(
  config: Pick<AzureFoundryDriverConfig, "projectEndpoint" | "hostedAgentName" | "allowLoopbackHttpForTest">,
  sessionId: string,
): string {
  return buildFoundryGetSessionUrl(config, sessionId);
}

/**
 * Builds deterministic Foundry `agent_session_id` values:
 * - `mode: "computer"` -> `pc-agent-<agentId>` (persistent 100 GiB $HOME per agent)
 * - `mode: "sandbox"`  -> `pc-task-<runId>` (isolated microVM per run/attempt)
 */
export function buildFoundrySessionId(input: {
  mode: "computer" | "sandbox";
  agentId?: string | null;
  issueId?: string | null;
  runId?: string | null;
  environmentId: string;
}): string {
  const sanitize = (raw: string) =>
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64);

  if (input.mode === "computer") {
    const key = sanitize(input.agentId || input.environmentId) || "default";
    return `pc-agent-${key}`;
  }
  const key = sanitize(input.runId || input.issueId || input.environmentId) || "task";
  return `pc-task-${key}`;
}

export function assertRuntimeFoundryCredentials(
  config: Pick<
    AzureFoundryDriverConfig,
    "authMode" | "tenantId" | "clientId" | "clientSecret" | "apiKey" | "launcherSecret"
  >,
): void {
  if (config.authMode === "entra_service_principal") {
    if (!config.tenantId?.trim() || !config.clientId?.trim() || !config.clientSecret?.trim()) {
      throw new Error(
        "Microsoft Foundry Entra Service Principal credentials (tenantId, clientId, clientSecret) are incomplete.",
      );
    }
    return;
  }
  if (config.authMode === "api_key") {
    if (!config.apiKey?.trim()) {
      throw new Error("Microsoft Foundry apiKey is required when authMode is api_key.");
    }
    return;
  }
  if (config.authMode === "launcher_token") {
    if (!config.launcherSecret?.trim()) {
      throw new Error("Microsoft Foundry launcherSecret is required when authMode is launcher_token.");
    }
  }
}

export function createFoundryClient(options: FoundryClientOptions) {
  const { config } = options;
  assertRuntimeFoundryCredentials(config);
  const tokenCache = options.tokenCache ?? defaultEntraTokenCache;
  const fetchFn = options.fetchFn ?? fetch;
  const maxResponseBytes = options.maxResponseBytes ?? MAX_INVOCATION_RESPONSE_BYTES;

  async function buildAuthHeaders(
    sessionId: string,
    op: string,
    precomputedLauncherSignature?: string,
  ): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };

    if (config.authMode === "entra_service_principal") {
      const token = await tokenCache.getAccessToken(config, FOUNDRY_ENTRA_SCOPE);
      headers.Authorization = `Bearer ${token}`;
    } else if (config.authMode === "api_key" && config.apiKey) {
      headers["api-key"] = config.apiKey;
    }

    if (config.launcherSecret) {
      const sig =
        precomputedLauncherSignature ??
        signLauncherRequest(config.launcherSecret, Math.floor(Date.now() / 1000), sessionId, op);
      headers["X-Paperclip-Launcher-Signature"] = sig;
    }

    if (config.hostedAgentVersion) {
      headers["x-ms-foundry-agent-version"] = config.hostedAgentVersion;
    }

    return headers;
  }

  async function resolveBlobBearerToken(): Promise<string | undefined> {
    if (config.blobSasToken) return undefined;
    if (config.authMode !== "entra_service_principal") return undefined;
    if (!config.tenantId || !config.clientId || !config.clientSecret) return undefined;
    try {
      return await tokenCache.getAccessToken(config, AZURE_STORAGE_ENTRA_SCOPE);
    } catch {
      return undefined;
    }
  }

  async function restoreHintFor(sessionId: string): Promise<FoundryRestoreHint | undefined> {
    if (!config.blobSnapshotEnabled || !config.blobContainerUrl) return undefined;
    const bearerToken = await resolveBlobBearerToken();
    return {
      sessionId,
      blobContainerUrl: config.blobContainerUrl,
      ...(config.blobSasToken ? { blobSasToken: config.blobSasToken } : {}),
      ...(bearerToken ? { bearerToken } : {}),
    };
  }

  async function invoke<TResult = unknown, TPayload = unknown>(
    sessionId: string,
    request: FoundryInvocationRequest<TPayload>,
    opts?: { timeoutMs?: number; includeRestoreHint?: boolean },
  ): Promise<FoundryInvocationResponse<TResult>> {
    const url = buildFoundryInvocationsUrl(config, sessionId);
    const restoreHint =
      opts?.includeRestoreHint && !request.restore ? await restoreHintFor(sessionId) : undefined;
    const launcherSignature = config.launcherSecret
      ? signLauncherRequest(config.launcherSecret, Math.floor(Date.now() / 1000), sessionId, request.op)
      : undefined;
    const bodyObj: FoundryInvocationRequest<TPayload> = {
      ...request,
      ...(launcherSignature ? { launcherSignature } : {}),
      ...(restoreHint ? { restore: restoreHint } : {}),
    };
    const rawBody = JSON.stringify(bodyObj);
    const headers = await buildAuthHeaders(sessionId, request.op, launcherSignature);

    const controller = new AbortController();
    const timeoutMs = opts?.timeoutMs ?? config.timeoutMs;
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      const response = await fetchFn(url, {
        method: "POST",
        headers,
        body: rawBody,
        signal: controller.signal,
      });

      const responseText = await readBoundedResponseText(
        response,
        maxResponseBytes,
        controller,
        `invocation "${request.op}"`,
      );
      if (!response.ok) {
        throw new FoundryInvocationError(
          `Foundry invocation "${request.op}" failed (HTTP ${response.status}): ${responseText.slice(0, 400)}`,
          response.status,
          responseText,
        );
      }

      const parsed = JSON.parse(responseText) as FoundryInvocationResponse<TResult>;
      if (!parsed.ok) {
        throw new FoundryInvocationError(
          parsed.error || `Foundry invocation "${request.op}" returned ok=false`,
          response.status,
          responseText,
        );
      }
      return parsed;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function getSession(
    sessionId: string,
    opts?: { timeoutMs?: number },
  ): Promise<FoundrySessionObservation> {
    const url = buildFoundryGetSessionUrl(config, sessionId);
    const headers = await buildAuthHeaders(sessionId, "session");
    delete headers["Content-Type"];
    const controller = new AbortController();
    const timeoutMs = opts?.timeoutMs ?? Math.min(config.timeoutMs, 15_000);
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const response = await fetchFn(url, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      if (response.status === 404 || response.status === 410) {
        await response.body?.cancel().catch(() => undefined);
        return { exists: false, status: response.status, state: "destroyed" };
      }
      const text = await readBoundedResponseText(
        response,
        64 * 1024,
        controller,
        `getSession "${sessionId}"`,
      );
      if (!response.ok) {
        throw new FoundryInvocationError(
          `Foundry get session "${sessionId}" failed (HTTP ${response.status}): ${text.slice(0, 300)}`,
          response.status,
          text,
        );
      }
      if (text.trim().length > 0) {
        try {
          const body = JSON.parse(text) as { status?: unknown; state?: unknown };
          const rawState = String(body.state ?? body.status ?? "").trim().toLowerCase();
          if (rawState === "deleted" || rawState === "destroyed" || rawState === "expired") {
            return { exists: false, status: response.status, state: "destroyed" };
          }
        } catch {
          // Non-JSON or empty session metadata still indicates an existing session resource.
        }
      }
      return { exists: true, status: response.status, state: "active" };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function stopSession(sessionId: string, opts?: { timeoutMs?: number }): Promise<{ stopped: boolean; status: number }> {
    const url = buildFoundryStopSessionUrl(config, sessionId);
    const headers = await buildAuthHeaders(sessionId, "session");
    const controller = new AbortController();
    const timeoutMs = opts?.timeoutMs ?? Math.min(config.timeoutMs, 30_000);
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const response = await fetchFn(url, {
        method: "POST",
        headers,
        body: "",
        signal: controller.signal,
      });
      if (response.status === 404 || response.status === 204) {
        await response.body?.cancel().catch(() => undefined);
        return { stopped: true, status: response.status };
      }
      if (!response.ok) {
        const text = await readBoundedResponseText(
          response,
          64 * 1024,
          controller,
          `stopSession "${sessionId}"`,
        ).catch(() => "");
        throw new FoundryInvocationError(
          `Foundry stop session "${sessionId}" failed (HTTP ${response.status}): ${text.slice(0, 300)}`,
          response.status,
          text,
        );
      }
      await response.body?.cancel().catch(() => undefined);
      return { stopped: true, status: response.status };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function deleteSession(sessionId: string, opts?: { timeoutMs?: number }): Promise<{ deleted: boolean; status: number }> {
    const url = buildFoundryDeleteSessionUrl(config, sessionId);
    const headers = await buildAuthHeaders(sessionId, "session");
    const controller = new AbortController();
    const timeoutMs = opts?.timeoutMs ?? Math.min(config.timeoutMs, 30_000);
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const response = await fetchFn(url, {
        method: "DELETE",
        headers,
        signal: controller.signal,
      });
      if (response.status === 404 || response.status === 204) {
        await response.body?.cancel().catch(() => undefined);
        return { deleted: true, status: response.status };
      }
      if (!response.ok) {
        const text = await readBoundedResponseText(
          response,
          64 * 1024,
          controller,
          `deleteSession "${sessionId}"`,
        ).catch(() => "");
        throw new FoundryInvocationError(
          `Foundry delete session "${sessionId}" failed (HTTP ${response.status}): ${text.slice(0, 300)}`,
          response.status,
          text,
        );
      }
      await response.body?.cancel().catch(() => undefined);
      return { deleted: true, status: response.status };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function getWebSocketSecretHeaders(
    sessionId = "",
  ): Promise<Array<{ name: string; value: string }>> {
    const headers: Array<{ name: string; value: string }> = [];
    if (config.authMode === "entra_service_principal") {
      const token = await tokenCache.getAccessToken(config, FOUNDRY_ENTRA_SCOPE);
      headers.push({ name: "Authorization", value: `Bearer ${token}` });
    } else if (config.authMode === "api_key" && config.apiKey) {
      headers.push({ name: "api-key", value: config.apiKey });
    }
    if (config.launcherSecret) {
      headers.push({
        name: "X-Paperclip-Launcher-Signature",
        value: signLauncherRequest(config.launcherSecret, Math.floor(Date.now() / 1000), sessionId, "ws"),
      });
    }
    if (config.hostedAgentVersion) {
      headers.push({ name: "x-ms-foundry-agent-version", value: config.hostedAgentVersion });
    }
    return headers;
  }

  return {
    invoke,
    getSession,
    stopSession,
    deleteSession,
    getWebSocketSecretHeaders,
    restoreHintFor,
    ping: (sessionId: string, timeoutMs?: number) =>
      invoke(sessionId, { op: "ping" }, { timeoutMs }),
    describe: (
      sessionId: string,
      timeoutMs?: number,
      opts?: { includeRestoreHint?: boolean },
    ) =>
      invoke<FoundryDescribeResult>(
        sessionId,
        { op: "describe" },
        { timeoutMs, includeRestoreHint: opts?.includeRestoreHint },
      ),
    exec: (sessionId: string, payload: FoundryExecPayload, timeoutMs?: number) =>
      invoke<FoundryExecResult, FoundryExecPayload>(
        sessionId,
        { op: "exec", payload },
        { timeoutMs: timeoutMs ?? payload.timeoutMs },
      ),
    getSnapshotStatus: async (sessionId: string, timeoutMs = 5_000) =>
      await invoke<{ state?: string }>(
        sessionId,
        { op: "snapshot_status" },
        { timeoutMs },
      ),
    triggerAsyncSnapshot: async (sessionId: string) => {
      if (!config.blobSnapshotEnabled || !config.blobContainerUrl) {
        return { ok: true, accepted: false };
      }
      const bearerToken = await resolveBlobBearerToken();
      return await invoke(
        sessionId,
        {
          op: "trigger_async_snapshot",
          payload: {
            sessionId,
            blobContainerUrl: config.blobContainerUrl,
            ...(config.blobSasToken ? { blobSasToken: config.blobSasToken } : {}),
            ...(bearerToken ? { bearerToken } : {}),
          },
        },
        { timeoutMs: 10_000 },
      );
    },
    waitForSnapshotBeforeStop: async (
      sessionId: string,
      maxWaitMs = config.timeoutMs,
      signal?: AbortSignal,
    ): Promise<FoundrySnapshotWaitResult> => {
      const deadline = Date.now() + maxWaitMs;
      let lastState: string | undefined;
      let delayMs = 250;
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          return {
            ok: false,
            completed: false,
            timedOut: false,
            state: "aborted",
          };
        }
        const statusResp = await invoke<{ state?: string }>(
          sessionId,
          { op: "snapshot_status" },
          { timeoutMs: Math.min(5_000, Math.max(250, maxWaitMs)) },
        );
        if (signal?.aborted) {
          return {
            ok: false,
            completed: false,
            timedOut: false,
            state: "aborted",
          };
        }
        const state = statusResp.result?.state;
        lastState = state;
        if (state === "failed") {
          return {
            ok: false,
            completed: false,
            failed: true,
            timedOut: false,
            state,
          };
        }
        if (!state || (state !== "queued" && state !== "running")) {
          return {
            ok: true,
            completed: true,
            timedOut: false,
            state,
          };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const sleepMs = Math.min(delayMs, remaining);
        delayMs = Math.min(2_000, Math.round(delayMs * 1.5));
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          }, sleepMs);
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (signal?.aborted) {
        return {
          ok: false,
          completed: false,
          timedOut: false,
          state: "aborted",
        };
      }
      return {
        ok: false,
        completed: false,
        timedOut: true,
        state: lastState,
      };
    },
  };
}

export type FoundryClient = ReturnType<typeof createFoundryClient>;
