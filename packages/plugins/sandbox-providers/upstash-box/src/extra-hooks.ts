// The optional capability hooks: native file sync (through Execute's command
// path), runner ingress, interactive setup, and snapshot templates.
import { syncIn, syncOut } from "./file-sync.js";
import type { SyncTransport } from "./file-sync.js";
import { PluginEnvironmentRunnerIngressError } from "@paperclipai/plugin-sdk";
import type {
  PluginDefinition,
  PluginEnvironmentCancelInteractiveSetupParams,
  PluginEnvironmentCancelInteractiveSetupResult,
  PluginEnvironmentCaptureTemplateParams,
  PluginEnvironmentCaptureTemplateResult,
  PluginEnvironmentDeleteTemplateParams,
  PluginEnvironmentDeleteTemplateResult,
  PluginEnvironmentExecuteParams,
  PluginEnvironmentExecuteResult,
  PluginEnvironmentGetInteractiveSetupParams,
  PluginEnvironmentInteractiveSetupSession,
  PluginEnvironmentRunnerIngressEndpoint,
  PluginEnvironmentRunnerIngressEndpointParams,
  PluginEnvironmentStartInteractiveSetupParams,
  PluginEnvironmentSyncInParams,
  PluginEnvironmentSyncOutParams,
  PluginEnvironmentSyncResult,
} from "@paperclipai/plugin-sdk";
import { Box, BoxError } from "@upstash/box";
import { createHash, randomUUID } from "node:crypto";
import {
  assertLeaseOpen,
  hasPendingRevokes,
  settlePendingRevokes,
  exportRootRealpath,
  CONTROL_TIMEOUT_MS,
  Cancellation,
  DEFAULT_CAPTURE_TIMEOUT_MS,
  DEFAULT_WORKSPACE,
  RUNNER_INGRESS_PATH,
  RUNNER_INGRESS_PORT,
  UpstashBoxDriverConfig,
  acquireBox,
  bounded,
  boxApiBase,
  cacheKey,
  destroyBox,
  getBox,
  ingressUrls,
  isNotFound,
  lockOf,
  parseDriverConfig,
  parseOptionalString,
  resolveApiKey,
  sshGateway,
  statusOf,
} from "./core.js";
import { assertNotUnsafe, ensureRunning, executeInBox } from "./execute.js";

// ---------------------------------------------------------------------------
// Interactive setup and templates
// ---------------------------------------------------------------------------

export function setupSession(
  boxId: string,
  status: PluginEnvironmentInteractiveSetupSession["status"],
  expiresAt: string | null,
  includePayload: boolean,
  metadata: Record<string, unknown>,
): PluginEnvironmentInteractiveSetupSession {
  return {
    providerLeaseId: boxId,
    status,
    connectionSummary: { type: "ssh", username: boxId, hostRedacted: true, portRedacted: true, commandRedacted: true, expiresAt },
    // The gateway authenticates with the user's own Upstash credentials (an SSH
    // key added in the Upstash Console, or the Box API key as the password), so
    // the payload carries the command and no token: the API key never leaves
    // the worker.
    ...(includePayload
      ? {
          connectionPayload: {
            type: "ssh",
            command: `ssh ${boxId}@${sshGateway()}`,
            token: null,
            expiresAt,
            metadata: { auth: "Use an SSH key added in the Upstash Console, or your Upstash Box API key as the password." },
          },
        }
      : {}),
    expiresAt,
    metadata,
  };
}

/** A capture's snapshot name: Paperclip's label when it has one, made safe. */
export function snapshotName(label: string | null | undefined): string {
  const base = (label ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return `paperclip-${base || "template"}-${randomUUID().slice(0, 8)}`;
}

// ---------------------------------------------------------------------------
// Runner ingress
// ---------------------------------------------------------------------------

/** Maps a failed Box call in one ingress phase to the host's typed ingress error. */
export async function ingressStep<T>(phase: ConstructorParameters<typeof PluginEnvironmentRunnerIngressError>[0]["phase"], work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const status = error instanceof BoxError ? error.statusCode : undefined;
    if (status !== undefined && status >= 400 && status <= 599) throw new PluginEnvironmentRunnerIngressError({ phase, httpStatus: status });
    throw error;
  }
}

/**
 * The box's `updated_at`, which Upstash Box moves on pause and resume (when
 * runnerd's process is gone) and not on commands or URL changes. Read from the
 * endpoint `Box.get` uses, since the SDK does not expose the field.
 */
export async function boxUpdatedAt(config: UpstashBoxDriverConfig, boxId: string): Promise<string> {
  const response = await fetch(`${boxApiBase()}/v2/box/${encodeURIComponent(boxId)}`, {
    headers: { Authorization: `Bearer ${resolveApiKey(config)}` },
    signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
  });
  if (!response.ok) throw new BoxError(`Upstash Box ${boxId} could not be read (HTTP ${response.status}).`, response.status);
  const data = await response.json() as { updated_at?: unknown };
  if (typeof data.updated_at !== "number" && typeof data.updated_at !== "string") {
    throw new Error(`Upstash Box ${boxId} reported no update time.`);
  }
  return String(data.updated_at);
}

// ---------------------------------------------------------------------------
// Native file sync
// ---------------------------------------------------------------------------

/**
 * The file-sync module's view of a box. Its scripts run through the same path
 * as Execute, so a script that hits its deadline or a cancelling release has
 * its process tree ended and confirmed gone (or the box paused) before the sync
 * gives up the lease lock. Transfer scripts never stream to the run log.
 */
export function syncTransport(
  config: UpstashBoxDriverConfig,
  box: Box,
  params: PluginEnvironmentSyncInParams | PluginEnvironmentSyncOutParams,
  cancel: Cancellation,
  timeoutMs: number,
): SyncTransport {
  const cancelled = () => {
    if (cancel.requested) throw new Error(`Upstash Box ${box.id} was released during the file sync.`);
    assertNotUnsafe(box.id);
  };
  return {
    async exec(script, opts) {
      let result: PluginEnvironmentExecuteResult;
      try {
        result = await executeInBox(config, box, {
        driverKey: params.driverKey,
        companyId: params.companyId,
        environmentId: params.environmentId,
        config: params.config,
        lease: params.lease,
        command: "bash",
        args: ["-c", script],
        commandTimeoutMs: opts?.timeoutMs ?? timeoutMs,
      } as PluginEnvironmentExecuteParams, cancel, { streamOutput: false });
      } finally {
        // The next script registers its own; a finished one has nothing to end.
        cancel.onRequest = () => {};
      }
      return { exitCode: result.timedOut ? 124 : (result.exitCode ?? 1), stdout: result.stdout, stderr: result.stderr };
    },
    async upload(files) {
      cancelled();
      await box.files.upload(files.map((file) => ({ path: file.localPath, destination: file.remotePath })));
    },
    async readRange(remotePath, offset, length) {
      cancelled();
      return Buffer.from(await box.files.read(remotePath, { encoding: "base64", offset, length }), "base64");
    },
  };
}

/** Runs a sync under the box's shared lock, so a release waits for it or, when cancelling, ends it. */
export async function withSyncBox(
  params: PluginEnvironmentSyncInParams | PluginEnvironmentSyncOutParams,
  work: (transport: SyncTransport, remoteCwd: string, timeoutMs: number) => Promise<PluginEnvironmentSyncResult>,
): Promise<PluginEnvironmentSyncResult> {
  const boxId = params.lease.providerLeaseId;
  if (!boxId) throw new Error("Upstash Box file sync requires a provider lease ID.");
  const config = parseDriverConfig(params.config);
  const remoteCwd = parseOptionalString(params.lease.metadata?.remoteCwd) ?? DEFAULT_WORKSPACE;
  const timeoutMs = Math.max(config.timeoutMs, params.minimumTimeoutMs ?? 0);
  return await lockOf(boxId).shared(async (cancel) => {
    if (cancel.requested) throw new Error(`Upstash Box ${boxId} was released before the file sync started.`);
    assertNotUnsafe(boxId);
    assertLeaseOpen(boxId);
    const box = await getBox(config, boxId);
    await ensureRunning(config, box);
    return await work(syncTransport(config, box, params, cancel, timeoutMs), remoteCwd, timeoutMs);
  });
}

export const extraHooks = {
  async onEnvironmentSyncIn(params: PluginEnvironmentSyncInParams): Promise<PluginEnvironmentSyncResult> {
    for (const operation of params.operations) {
      for (const mapping of operation.files ?? []) {
        if (typeof mapping.targetPath === "string" && mapping.targetPath.replace(/\/+$/, "") === "") {
          throw new Error("Upstash Box file sync refuses to replace the box's root directory.");
        }
      }
    }
    // Inbound writes host data into the box, which already owns its own
    // filesystem, so a target may sit outside the workspace (as on Daytona).
    return await withSyncBox(params, (transport, remoteCwd, timeoutMs) => syncIn(transport, params, remoteCwd, { roots: ["/"], timeoutMs }));
  },

  async onEnvironmentSyncOut(params: PluginEnvironmentSyncOutParams): Promise<PluginEnvironmentSyncResult> {
    // Outbound reads only from the workspace, so a link planted in the box
    // cannot export files from elsewhere in it. The boundary is the workspace
    // as it resolved when the lease was set up; it is worked out from the lease
    // metadata before anything can wake the box, so a lease without a pin is
    // refused without touching it.
    const remoteCwd = parseOptionalString(params.lease.metadata?.remoteCwd) ?? DEFAULT_WORKSPACE;
    const rootRealpath = exportRootRealpath(params.lease.metadata, remoteCwd);
    return await withSyncBox(params, (transport, cwd, timeoutMs) => syncOut(transport, params, cwd, {
      timeoutMs,
      rootRealpaths: [rootRealpath],
    }));
  },

  async onEnvironmentRunnerIngressEndpoint(
    params: PluginEnvironmentRunnerIngressEndpointParams,
  ): Promise<PluginEnvironmentRunnerIngressEndpoint> {
    if (params.port !== RUNNER_INGRESS_PORT) throw new Error(`Upstash Box runner ingress must use port ${RUNNER_INGRESS_PORT}.`);
    if (!RUNNER_INGRESS_PATH.test(params.path)) throw new Error("Upstash Box runner ingress path is invalid.");
    const boxId = params.lease.providerLeaseId;
    if (!boxId) throw new Error("Upstash Box runner ingress requires a provider lease ID.");
    const config = parseDriverConfig(params.config);
    return await lockOf(boxId).shared(async () => {
      assertNotUnsafe(boxId);
      assertLeaseOpen(boxId);
      const box = await ingressStep("sandbox_lookup", () => getBox(config, boxId));
      await ingressStep("sandbox_start", () => ensureRunning(config, box));
      const updatedAt = await ingressStep("sandbox_refresh", () => boxUpdatedAt(config, boxId));
      const key = `${cacheKey(config, boxId)}:${params.port}`;
      let pending = ingressUrls.get(key);
      if (!pending) {
        // A revoke from an earlier stop that is still in flight would delete
        // the URL minted now; wait for it (bounded).
        await settlePendingRevokes(boxId);
        // Still unanswered: do not publish a URL that delete may remove.
        // Paperclip's runner refreshes an endpoint only on 401/403, so a URL
        // that later answers 404 would never be replaced. 503 asks it to retry.
        if (hasPendingRevokes(boxId)) throw new PluginEnvironmentRunnerIngressError({ phase: "private_preview", httpStatus: 503 });
        pending = ingressUrls.get(key);
      }
      if (!pending) {
        pending = ingressStep("private_preview", () => box.getPublicURL(params.port, { bearerToken: true })).then((minted) => {
          if (typeof minted.url !== "string" || typeof minted.token !== "string" || !minted.token) {
            throw new Error("Upstash Box returned an incomplete public URL.");
          }
          return { url: minted.url, token: minted.token };
        });
        ingressUrls.set(key, pending);
        // A failed mint is forgotten, so a later request can try again.
        const forget = pending;
        pending.catch(() => { if (ingressUrls.get(key) === forget) ingressUrls.delete(key); });
      }
      const endpoint = await pending;
      const url = new URL(endpoint.url);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
        throw new Error("Upstash Box returned an invalid public URL.");
      }
      url.protocol = "wss:";
      url.pathname = params.path;
      return {
        kind: "authenticated_websocket",
        websocketUrl: url.toString(),
        // The Box proxy checks and strips the header, so the token never reaches runnerd.
        secretHeaders: [{ name: "Authorization", value: `Bearer ${endpoint.token}` }],
        generation: createHash("sha256").update(`${boxId}\u0000${updatedAt}`).digest("hex").slice(0, 32),
      };
    });
  },

  async onEnvironmentStartInteractiveSetup(
    params: PluginEnvironmentStartInteractiveSetupParams,
  ): Promise<PluginEnvironmentInteractiveSetupSession> {
    const config = parseDriverConfig(params.config);
    // A setup box starts from the template it refines, else from the configured snapshot.
    const snapshot = params.sourceTemplateKind === "snapshot" && params.sourceTemplateRef
      ? params.sourceTemplateRef
      : config.snapshot;
    const lease = await acquireBox({ ...config, snapshot }, {
      companyId: params.companyId,
      environmentId: params.environmentId,
      runId: `setup-${params.sessionId}`,
    });
    const boxId = lease.providerLeaseId!;
    return setupSession(boxId, "waiting_for_user", params.expiresAt ?? null, true, {
      ...lease.metadata,
      setupSessionId: params.sessionId,
      sourceSnapshot: snapshot ?? null,
      expiresAt: params.expiresAt ?? null,
    });
  },

  async onEnvironmentGetInteractiveSetup(
    params: PluginEnvironmentGetInteractiveSetupParams,
  ): Promise<PluginEnvironmentInteractiveSetupSession> {
    const config = parseDriverConfig(params.config);
    const expiresAt = parseOptionalString(params.setupMetadata?.expiresAt) ?? null;
    if (!params.providerLeaseId) {
      return { providerLeaseId: null, status: "missing", connectionSummary: null, expiresAt, metadata: params.setupMetadata ?? {} };
    }
    const status = await statusOf(config, params.providerLeaseId);
    if (status === null || status === "deleted") {
      return { providerLeaseId: params.providerLeaseId, status: "missing", connectionSummary: null, expiresAt, metadata: params.setupMetadata ?? {} };
    }
    if (status === "error") {
      return { providerLeaseId: params.providerLeaseId, status: "failed", connectionSummary: null, expiresAt, metadata: params.setupMetadata ?? {} };
    }
    return setupSession(params.providerLeaseId, "waiting_for_user", expiresAt, params.includeConnectionPayload === true, params.setupMetadata ?? {});
  },

  async onEnvironmentCaptureTemplate(
    params: PluginEnvironmentCaptureTemplateParams,
  ): Promise<PluginEnvironmentCaptureTemplateResult> {
    if (!params.providerLeaseId) throw new Error("No setup box to capture a template from.");
    const config = parseDriverConfig(params.config);
    const boxId = params.providerLeaseId;
    const timeoutMs = params.timeoutMs && params.timeoutMs > 0 ? params.timeoutMs : DEFAULT_CAPTURE_TIMEOUT_MS;
    return await lockOf(boxId).shared(async () => {
      assertNotUnsafe(boxId);
      const box = await getBox(config, boxId);
      // Box snapshots a running or a paused box; the snapshot call polls until it is ready.
      const snapshot = await bounded(box.snapshot({ name: snapshotName(params.templateLabel) }), timeoutMs, "the snapshot");
      if (snapshot.status !== "ready") throw new Error(`Upstash Box snapshot ${snapshot.id} ended in status ${snapshot.status}.`);
      return {
        templateRef: snapshot.id,
        templateKind: "snapshot",
        metadata: { provider: "upstash-box", snapshotName: snapshot.name, sizeBytes: snapshot.size_bytes, sourceBoxId: boxId },
      };
    });
  },

  async onEnvironmentCancelInteractiveSetup(
    params: PluginEnvironmentCancelInteractiveSetupParams,
  ): Promise<PluginEnvironmentCancelInteractiveSetupResult> {
    if (!params.providerLeaseId) return { status: "missing" };
    const config = parseDriverConfig(params.config);
    const boxId = params.providerLeaseId;
    const status = await statusOf(config, boxId);
    if (status === null || status === "deleted") return { status: "missing" };
    await lockOf(boxId).exclusive(() => destroyBox(config, boxId), true);
    return { status: params.reason === "timed_out" ? "timed_out" : "cancelled" };
  },

  async onEnvironmentDeleteTemplate(
    params: PluginEnvironmentDeleteTemplateParams,
  ): Promise<PluginEnvironmentDeleteTemplateResult> {
    const snapshotId = params.templateRef.trim();
    // Never call deleteSnapshots without an ID: with none it deletes every snapshot.
    if (!snapshotId || (params.templateKind && params.templateKind !== "snapshot")) return { deleted: false };
    const config = parseDriverConfig(params.config);
    try {
      const { deleted } = await Box.deleteSnapshots({ apiKey: resolveApiKey(config), snapshotIds: [snapshotId] });
      return { deleted: deleted > 0 };
    } catch (error) {
      if (isNotFound(error)) return { deleted: false, metadata: { missing: true } };
      throw error;
    }
  },
} satisfies Partial<PluginDefinition>;
