import { createHash, randomUUID } from "node:crypto";
import {
  Codewire,
  CodewireError,
  NotFoundError,
  TimeoutError,
} from "@codewire/sdk";
import type {
  IsolationTier,
  Sandbox,
  SandboxCreateOptions,
  SandboxResources,
} from "@codewire/sdk";
import {
  definePlugin,
  PluginEnvironmentCreationCleanupError,
  readEnvironmentCreationCleanupError,
} from "@paperclipai/plugin-sdk";
import type {
  PluginEnvironmentAcquireLeaseParams,
  PluginEnvironmentCreationCleanup,
  PluginEnvironmentDestroyLeaseParams,
  PluginEnvironmentExecuteParams,
  PluginEnvironmentExecuteResult,
  PluginEnvironmentInspectLeaseParams,
  PluginEnvironmentLease,
  PluginEnvironmentLeaseObservation,
  PluginEnvironmentProbeParams,
  PluginEnvironmentProbeResult,
  PluginEnvironmentRealizeWorkspaceParams,
  PluginEnvironmentRealizeWorkspaceResult,
  PluginEnvironmentReleaseLeaseParams,
  PluginEnvironmentResumeLeaseParams,
  PluginEnvironmentTerminationReceipt,
  PluginEnvironmentValidateConfigParams,
  PluginEnvironmentValidationResult,
} from "@paperclipai/plugin-sdk";

interface CodewireDriverConfig {
  apiKey: string | null;
  organizationId: string | null;
  apiUrl: string | null;
  image: string | null;
  preset: string | null;
  snapshot: string | null;
  cpu: number | null;
  memoryMb: number | null;
  diskGb: number | null;
  isolationTier: IsolationTier | null;
  networkPolicy: string | null;
  namePrefix: string;
  workingDirectory: string;
  timeoutMs: number;
  reuseLease: boolean;
}

const DEFAULT_API_URL = "https://codewire.sh";
const DEFAULT_TIMEOUT_MS = 3_600_000;
const DEFAULT_WORKING_DIRECTORY = "/workspace";
const READY_TIMEOUT_MS = 180_000;
const STATE_CONFIRM_TIMEOUT_MS = 60_000;
const STATE_POLL_INTERVAL_MS = 250;
const EXPIRY_MARGIN_SECONDS = 5;
const PROBE_TTL_SECONDS = 900;
const CREATION_CLEANUP_SCHEMA = "paperclip/environment-creation-cleanup/v1";
const CLEANUP_IDENTIFIER = /^[a-zA-Z0-9_-]{1,200}$/;
const ISOLATION_TIERS = new Set<string>(["standard", "gvisor", "confidential"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const ACTIVE_STATES = new Set([
  "pending",
  "pending_build",
  "building",
  "pulling_snapshot",
  "creating",
  "starting",
  "running",
  "restoring",
  "resizing",
]);
const STOPPED_STATES = new Set(["stopped", "archived"]);
const DESTROYED_STATES = new Set(["destroying", "destroyed"]);
const TERMINAL_EXPIRED_STATES = new Set(["destroying", "destroyed", "error", "build_failed"]);

const clients = new Map<string, Codewire>();

function parseOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseOptionalNumber(value: unknown): number | null {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function normalizeNamePrefix(value: string | null): string {
  const normalized = (value ?? "paperclip")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  return normalized.length > 0 ? normalized.slice(0, 24).replace(/-+$/, "") : "paperclip";
}

function parseIsolationTier(value: unknown): IsolationTier | null {
  const raw = parseOptionalString(value);
  if (!raw) return null;
  return ISOLATION_TIERS.has(raw) ? (raw as IsolationTier) : (raw as IsolationTier);
}

function parseDriverConfig(raw: Record<string, unknown>): CodewireDriverConfig {
  const rawTimeout = raw.timeoutMs === undefined || raw.timeoutMs === null || raw.timeoutMs === ""
    ? DEFAULT_TIMEOUT_MS
    : Number(raw.timeoutMs);
  const rawApiUrl = parseOptionalString(raw.apiUrl);
  return {
    apiKey: parseOptionalString(raw.apiKey),
    organizationId: parseOptionalString(raw.organizationId),
    apiUrl: rawApiUrl ? rawApiUrl.replace(/\/+$/, "") : null,
    image: parseOptionalString(raw.image),
    preset: parseOptionalString(raw.preset),
    snapshot: parseOptionalString(raw.snapshot),
    cpu: parseOptionalNumber(raw.cpu),
    memoryMb: parseOptionalNumber(raw.memoryMb),
    diskGb: parseOptionalNumber(raw.diskGb),
    isolationTier: parseIsolationTier(raw.isolationTier),
    networkPolicy: parseOptionalString(raw.networkPolicy),
    namePrefix: normalizeNamePrefix(parseOptionalString(raw.namePrefix)),
    workingDirectory: parseOptionalString(raw.workingDirectory) ?? DEFAULT_WORKING_DIRECTORY,
    timeoutMs: Number.isFinite(rawTimeout) ? Math.trunc(rawTimeout) : Number.NaN,
    reuseLease: raw.reuseLease === true,
  };
}

function validateApiUrl(apiUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(apiUrl);
  } catch {
    return "apiUrl must be a valid URL.";
  }
  if (parsed.username || parsed.password) {
    return "apiUrl must not contain embedded credentials.";
  }
  if (parsed.search || parsed.hash) {
    return "apiUrl must not contain a query string or fragment.";
  }
  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp = parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) {
    return "apiUrl must use https:// (plain http:// is allowed on loopback only).";
  }
  return null;
}

function canonicalApiUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(trimmed);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return trimmed;
  }
}

function trustedApiUrl(): string {
  const envUrl =
    parseOptionalString(process.env.CODEWIRE_API_URL)
    ?? parseOptionalString(process.env.CODEWIRE_SERVER_URL);
  return canonicalApiUrl(envUrl ?? DEFAULT_API_URL);
}

function isCustomApiUrl(config: CodewireDriverConfig): boolean {
  if (!config.apiUrl) return false;
  return canonicalApiUrl(config.apiUrl) !== trustedApiUrl();
}

function resolveApiKey(config: CodewireDriverConfig): string {
  if (config.apiKey) return config.apiKey;
  if (isCustomApiUrl(config)) {
    throw new Error(
      `Custom Codewire apiUrl requires an explicit apiKey in config; CODEWIRE_API_KEY is only used for ${trustedApiUrl()}.`,
    );
  }
  const envApiKey = process.env.CODEWIRE_API_KEY?.trim() ?? "";
  if (!envApiKey) {
    throw new Error("Codewire environments require an API key in config or CODEWIRE_API_KEY.");
  }
  return envApiKey;
}

function resolveOrganizationId(config: CodewireDriverConfig): string {
  if (config.organizationId) return config.organizationId;
  const envOrgId =
    process.env.CODEWIRE_ORGANIZATION_ID?.trim()
    || process.env.CODEWIRE_ORG_ID?.trim()
    || "";
  if (!envOrgId) {
    throw new Error(
      "Codewire environments require an organizationId in config or CODEWIRE_ORGANIZATION_ID.",
    );
  }
  return envOrgId;
}

function resolveApiUrl(config: CodewireDriverConfig): string | null {
  return (
    config.apiUrl
    ?? parseOptionalString(process.env.CODEWIRE_API_URL)
    ?? parseOptionalString(process.env.CODEWIRE_SERVER_URL)
  );
}

function accountFingerprint(config: CodewireDriverConfig): string {
  const apiKey = resolveApiKey(config);
  const organizationId = resolveOrganizationId(config);
  const apiUrl = resolveApiUrl(config) ?? "";
  return createHash("sha256").update(`${apiKey}\0${organizationId}\0${apiUrl}`).digest("hex");
}

function clientFor(config: CodewireDriverConfig): Codewire {
  const cacheKey = accountFingerprint(config);
  let client = clients.get(cacheKey);
  if (!client) {
    const apiUrl = resolveApiUrl(config);
    client = new Codewire({
      apiKey: resolveApiKey(config),
      organizationId: resolveOrganizationId(config),
      ...(apiUrl ? { apiUrl } : {}),
    });
    clients.set(cacheKey, client);
  }
  return client;
}

function isValidShellEnvKey(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function namePart(value: string): string {
  return value.replace(/[^a-z0-9]+/gi, "").slice(0, 8).toLowerCase();
}

function buildSandboxName(config: CodewireDriverConfig, environmentId: string, runId: string): string {
  const envPart = namePart(environmentId) || "env";
  const runPart = namePart(runId) || randomUUID().slice(0, 8);
  return `${config.namePrefix}-${envPart}-${runPart}-${randomUUID().slice(0, 4)}`.slice(0, 63);
}

function sandboxLabels(environmentId: string, runId: string): Record<string, string> {
  const labels: Record<string, string> = { "paperclip-provider": "codewire" };
  const environment = environmentId.replace(/[^A-Za-z0-9._-]+/g, "").slice(0, 63);
  const run = runId.replace(/[^A-Za-z0-9._-]+/g, "").slice(0, 63);
  if (environment) labels["paperclip-environment"] = environment;
  if (run) labels["paperclip-run"] = run;
  return labels;
}

function expirySeconds(requestedExpiresAt: string, now: number): number {
  const deadline = Date.parse(requestedExpiresAt);
  if (!Number.isFinite(deadline)) {
    throw new Error(`requestedExpiresAt is not a valid timestamp: ${requestedExpiresAt}`);
  }
  const seconds = Math.floor((deadline - now) / 1000) - EXPIRY_MARGIN_SECONDS;
  if (seconds < 1) {
    throw new Error("Codewire cannot bound a lease whose requested expiry is less than six seconds away.");
  }
  return seconds;
}

function buildResources(config: CodewireDriverConfig): SandboxResources | undefined {
  const resources: SandboxResources = {};
  if (config.cpu != null) resources.cpu = config.cpu;
  if (config.memoryMb != null) resources.memoryMb = config.memoryMb;
  if (config.diskGb != null) resources.diskGb = config.diskGb;
  return Object.keys(resources).length > 0 ? resources : undefined;
}

async function createSandbox(
  client: Codewire,
  config: CodewireDriverConfig,
  input: {
    name: string;
    labels: Record<string, string>;
    workingDirectory: string;
    ttlSeconds?: number;
  },
): Promise<Sandbox> {
  const resources = buildResources(config);
  const options: Omit<SandboxCreateOptions, "client" | "apiKey" | "jwtToken" | "organizationId" | "orgId" | "apiUrl" | "baseUrl" | "fetch" | "requestTimeout"> = {
    name: input.name,
    labels: input.labels,
    workingDirectory: input.workingDirectory,
    wait: false,
    ...(input.ttlSeconds !== undefined ? { timeout: input.ttlSeconds } : {}),
    ...(config.image ? { image: config.image } : {}),
    ...(config.preset ? { preset: config.preset } : {}),
    ...(config.snapshot ? { snapshot: config.snapshot } : {}),
    ...(resources ? { resources } : {}),
    ...(config.isolationTier ? { isolationTier: config.isolationTier } : {}),
    ...(config.networkPolicy ? { networkPolicy: config.networkPolicy } : {}),
  };
  return await client.sandboxes.create(options);
}

function creationCleanup(
  config: CodewireDriverConfig,
  sandboxId: string,
  owner: { companyId: string; environmentId: string; runId: string },
  labels: Record<string, string>,
): PluginEnvironmentCreationCleanup {
  return {
    providerLeaseId: sandboxId,
    companyId: owner.companyId,
    environmentId: owner.environmentId,
    runId: owner.runId,
    attemptId: randomUUID(),
    accountFingerprint: accountFingerprint(config),
    labels: Object.fromEntries(Object.entries(labels).filter(([, value]) => CLEANUP_IDENTIFIER.test(value))),
  };
}

async function sandboxOrNull(client: Codewire, sandboxId: string): Promise<Sandbox | null> {
  try {
    return await client.sandboxes.get(sandboxId);
  } catch (error) {
    if (error instanceof NotFoundError) return null;
    throw error;
  }
}

async function checkFailedCreation(
  client: Codewire,
  config: CodewireDriverConfig,
  params: PluginEnvironmentDestroyLeaseParams,
): Promise<void> {
  const cleanup = readEnvironmentCreationCleanupError({
    data: { schema: CREATION_CLEANUP_SCHEMA, cleanup: params.leaseMetadata?.failedCreateCleanup },
  });
  const matches = cleanup !== null
    && cleanup.companyId === params.companyId
    && cleanup.environmentId === params.environmentId
    && cleanup.providerLeaseId === params.providerLeaseId
    && cleanup.accountFingerprint === accountFingerprint(config);
  const sandbox = matches ? await sandboxOrNull(client, cleanup.providerLeaseId) : null;
  if (
    !matches
    || (sandbox && Object.entries(cleanup.labels).some(([key, value]) => sandbox.labels[key] !== value))
  ) {
    throw new Error("The failed-creation cleanup does not match a Codewire sandbox that this environment created.");
  }
}

async function confirmState(
  client: Codewire,
  sandboxId: string,
  accept: (sandbox: Sandbox | null) => boolean,
  description: string,
): Promise<Sandbox | null> {
  const deadline = Date.now() + STATE_CONFIRM_TIMEOUT_MS;
  for (;;) {
    const sandbox = await sandboxOrNull(client, sandboxId);
    if (accept(sandbox)) return sandbox;
    if (Date.now() >= deadline) {
      throw new Error(
        `Codewire did not confirm that sandbox ${sandboxId} is ${description} (last state: ${sandbox?.state ?? "missing"}).`,
      );
    }
    await sleep(STATE_POLL_INTERVAL_MS);
  }
}

function isSuspended(sandbox: Sandbox): boolean {
  return sandbox.state === "running" && Boolean(sandbox.environment?.suspended_at);
}

async function destroySandbox(
  client: Codewire,
  sandboxId: string,
): Promise<PluginEnvironmentTerminationReceipt> {
  const sandbox = await sandboxOrNull(client, sandboxId);
  if (sandbox && sandbox.state !== "destroyed") {
    try {
      await sandbox.delete();
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
  }
  await confirmState(
    client,
    sandboxId,
    (current) => current === null || current.state === "destroyed",
    "destroyed",
  );
  return { providerLeaseId: sandboxId, state: "destroyed" };
}

async function stopSandbox(
  client: Codewire,
  sandboxId: string,
): Promise<PluginEnvironmentTerminationReceipt> {
  const sandbox = await sandboxOrNull(client, sandboxId);
  if (!sandbox) return { providerLeaseId: sandboxId, state: "destroyed" };
  if (DESTROYED_STATES.has(sandbox.state)) {
    await confirmState(
      client,
      sandboxId,
      (current) => current === null || current.state === "destroyed",
      "destroyed",
    );
    return { providerLeaseId: sandboxId, state: "destroyed" };
  }
  if (sandbox.state !== "stopped" && sandbox.state !== "archived") {
    if (sandbox.state !== "stopping" && sandbox.state !== "archiving") {
      try {
        await sandbox.stop();
      } catch (error) {
        if (error instanceof NotFoundError) return { providerLeaseId: sandboxId, state: "destroyed" };
        throw error;
      }
    }
  }
  const confirmed = await confirmState(
    client,
    sandboxId,
    (current) =>
      current === null
      || current.state === "stopped"
      || current.state === "archived"
      || current.state === "destroyed",
    "stopped",
  );
  return {
    providerLeaseId: sandboxId,
    state: !confirmed || confirmed.state === "destroyed" ? "destroyed" : "stopped",
  };
}

async function suspendOrStopOrDestroy(
  client: Codewire,
  sandboxId: string,
): Promise<PluginEnvironmentTerminationReceipt | void> {
  let sandbox: Sandbox | null;
  try {
    sandbox = await sandboxOrNull(client, sandboxId);
  } catch (error) {
    console.warn(
      `Failed to inspect Codewire sandbox ${sandboxId} for reuse: ${formatErrorMessage(error)}. Deleting it instead.`,
    );
    return await destroySandbox(client, sandboxId);
  }
  if (!sandbox || DESTROYED_STATES.has(sandbox.state)) return;
  if (sandbox.state === "stopped" || sandbox.state === "archived" || isSuspended(sandbox)) return;

  if (sandbox.state === "running" && sandbox.environment?.isolation_tier === "standard") {
    try {
      await sandbox.environment.suspend();
      return;
    } catch (suspendError) {
      console.warn(
        `Failed to suspend Codewire sandbox ${sandboxId} for reuse: ${formatErrorMessage(suspendError)}. Stopping it instead.`,
      );
    }
  }

  try {
    await stopSandbox(client, sandboxId);
  } catch (stopError) {
    console.warn(
      `Failed to stop Codewire sandbox ${sandboxId} for reuse: ${formatErrorMessage(stopError)}. Deleting it instead.`,
    );
    return await destroySandbox(client, sandboxId);
  }
}

async function wakeSandbox(client: Codewire, sandbox: Sandbox): Promise<void> {
  if (isSuspended(sandbox)) {
    await sandbox.environment.resume();
    await sandbox.waitReady({ timeout: READY_TIMEOUT_MS });
    return;
  }
  if (sandbox.state === "stopping" || sandbox.state === "archiving") {
    const settled = await confirmState(
      client,
      sandbox.id,
      (current) =>
        current === null
        || current.state === "stopped"
        || current.state === "archived"
        || current.state === "destroyed",
      "stopped",
    );
    if (!settled || settled.state === "destroyed") {
      throw new NotFoundError(`sandbox ${sandbox.id} was destroyed while stopping`);
    }
    await settled.start();
    await settled.waitReady({ timeout: READY_TIMEOUT_MS });
    return;
  }
  if (sandbox.state === "stopped" || sandbox.state === "archived") {
    await sandbox.start();
  }
  await sandbox.waitReady({ timeout: READY_TIMEOUT_MS });
}

function isInactiveExecError(error: unknown): boolean {
  return (
    error instanceof CodewireError
    && (error.status === 400 || error.status === 409)
    && /\b(stopped|suspended|archived|not running)\b/i.test(error.message)
  );
}

function isExecTimeout(error: unknown): boolean {
  return (
    error instanceof TimeoutError
    || (error instanceof CodewireError && (error.status === 504 || /timed out|deadline exceeded/i.test(error.message)))
  );
}

async function withRunningSandbox<T>(
  client: Codewire,
  sandboxId: string,
  work: (sandbox: Sandbox) => Promise<T>,
): Promise<T> {
  const sandbox = await client.sandboxes.get(sandboxId);
  if (sandbox.state !== "running" || isSuspended(sandbox)) {
    await wakeSandbox(client, sandbox);
  }
  try {
    return await work(sandbox);
  } catch (error) {
    if (!isInactiveExecError(error)) throw error;
    const latest = await client.sandboxes.get(sandboxId);
    await wakeSandbox(client, latest);
    return await work(latest);
  }
}

async function ensureWorkspace(sandbox: Sandbox, remoteCwd: string): Promise<void> {
  try {
    await sandbox.files.makeDir(remoteCwd, { parents: true });
  } catch (error) {
    throw new Error(
      `Failed to create ${remoteCwd} on Codewire sandbox ${sandbox.id}: ${formatErrorMessage(error)}`,
    );
  }
}

function leaseMetadata(input: {
  config: CodewireDriverConfig;
  sandbox: Pick<Sandbox, "id" | "name">;
  remoteCwd: string;
  resumedLease: boolean;
}): Record<string, unknown> {
  return {
    provider: "codewire",
    sandboxId: input.sandbox.id,
    sandboxName: input.sandbox.name ?? input.sandbox.id,
    organizationId: resolveOrganizationId(input.config),
    image: input.config.image,
    preset: input.config.preset,
    snapshot: input.config.snapshot,
    isolationTier: input.config.isolationTier,
    remoteCwd: input.remoteCwd,
    timeoutMs: input.config.timeoutMs,
    reuseLease: input.config.reuseLease,
    resumedLease: input.resumedLease,
  };
}

async function acquireSandbox(
  config: CodewireDriverConfig,
  input: {
    companyId: string;
    environmentId: string;
    runId: string;
    requestedCwd?: string;
    requestedExpiresAt?: string | null;
  },
): Promise<PluginEnvironmentLease> {
  const client = clientFor(config);
  const ttlSeconds = input.requestedExpiresAt
    ? expirySeconds(input.requestedExpiresAt, Date.now())
    : undefined;
  const remoteCwd = input.requestedCwd?.trim() || config.workingDirectory;
  const labels = sandboxLabels(input.environmentId, input.runId);
  const createdAtMs = Date.now();
  const sandbox = await createSandbox(client, config, {
    name: buildSandboxName(config, input.environmentId, input.runId),
    labels,
    workingDirectory: remoteCwd,
    ttlSeconds,
  });
  try {
    await sandbox.waitReady({ timeout: READY_TIMEOUT_MS });
    await ensureWorkspace(sandbox, remoteCwd);
    const expiresAt = input.requestedExpiresAt && ttlSeconds !== undefined
      ? new Date(Math.min(createdAtMs + ttlSeconds * 1000, Date.parse(input.requestedExpiresAt))).toISOString()
      : undefined;
    return {
      providerLeaseId: sandbox.id,
      metadata: leaseMetadata({ config, sandbox, remoteCwd, resumedLease: false }),
      ...(expiresAt ? { expiresAt } : {}),
    };
  } catch (error) {
    try {
      await destroySandbox(client, sandbox.id);
    } catch (cleanupError) {
      throw new PluginEnvironmentCreationCleanupError(
        [error, cleanupError],
        `Codewire sandbox ${sandbox.id} could not be deleted after its acquisition failed.`,
        creationCleanup(config, sandbox.id, input, labels),
      );
    }
    throw error;
  }
}

const plugin = definePlugin({
  async setup(ctx) {
    ctx.logger.info("codewire sandbox provider plugin ready");
  },

  async onHealth() {
    return { status: "ok", message: "codewire sandbox provider plugin healthy" };
  },

  async onShutdown() {
    const open = [...clients.values()];
    clients.clear();
    for (const client of open) {
      try {
        client.close();
      } catch {}
    }
  },

  async onEnvironmentValidateConfig(
    params: PluginEnvironmentValidateConfigParams,
  ): Promise<PluginEnvironmentValidationResult> {
    const config = parseDriverConfig(params.config);
    const errors: string[] = [];

    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 86_400_000) {
      errors.push("timeoutMs must be between 1 and 86400000.");
    }
    if (!config.workingDirectory.startsWith("/") || config.workingDirectory.includes("\0")) {
      errors.push("workingDirectory must be an absolute POSIX path.");
    }
    const sourceCount = [config.image, config.preset, config.snapshot].filter(Boolean).length;
    if (sourceCount > 1) {
      errors.push("Set at most one of image, preset, or snapshot.");
    }
    if (config.cpu != null && (!Number.isFinite(config.cpu) || config.cpu <= 0)) {
      errors.push("cpu must be a positive number.");
    }
    if (config.memoryMb != null && (!Number.isInteger(config.memoryMb) || config.memoryMb <= 0)) {
      errors.push("memoryMb must be a positive integer.");
    }
    if (config.diskGb != null && (!Number.isInteger(config.diskGb) || config.diskGb <= 0)) {
      errors.push("diskGb must be a positive integer.");
    }
    if (config.isolationTier != null && !ISOLATION_TIERS.has(config.isolationTier)) {
      errors.push("isolationTier must be one of standard, gvisor, or confidential.");
    }
    let urlError: string | null = null;
    if (config.apiUrl) {
      urlError = validateApiUrl(config.apiUrl);
      if (urlError) errors.push(urlError);
    }
    if (!config.apiKey && !urlError && isCustomApiUrl(config)) {
      errors.push(
        `Custom Codewire apiUrl requires an explicit apiKey in config; CODEWIRE_API_KEY is only used for ${trustedApiUrl()}.`,
      );
    } else if (!config.apiKey && !(process.env.CODEWIRE_API_KEY?.trim())) {
      errors.push("Codewire environments require an API key in config or CODEWIRE_API_KEY.");
    }
    if (
      !config.organizationId
      && !(process.env.CODEWIRE_ORGANIZATION_ID?.trim())
      && !(process.env.CODEWIRE_ORG_ID?.trim())
    ) {
      errors.push("Codewire environments require an organizationId in config or CODEWIRE_ORGANIZATION_ID.");
    }

    if (errors.length > 0) {
      return { ok: false, errors };
    }

    return {
      ok: true,
      normalizedConfig: { ...config },
    };
  },

  async onEnvironmentProbe(
    params: PluginEnvironmentProbeParams,
  ): Promise<PluginEnvironmentProbeResult> {
    const config = parseDriverConfig(params.config);
    const configMetadata = {
      provider: "codewire",
      organizationId: config.organizationId ?? parseOptionalString(process.env.CODEWIRE_ORGANIZATION_ID) ?? parseOptionalString(process.env.CODEWIRE_ORG_ID),
      image: config.image,
      preset: config.preset,
      snapshot: config.snapshot,
      workingDirectory: config.workingDirectory,
      timeoutMs: config.timeoutMs,
      reuseLease: config.reuseLease,
    };
    let sandbox: Sandbox | null = null;
    let result: PluginEnvironmentProbeResult;
    try {
      const client = clientFor(config);
      sandbox = await createSandbox(client, config, {
        name: `${config.namePrefix}-probe-${randomUUID().slice(0, 8)}`,
        labels: sandboxLabels(params.environmentId, "probe"),
        workingDirectory: config.workingDirectory,
        ttlSeconds: PROBE_TTL_SECONDS,
      });
      await sandbox.waitReady({ timeout: READY_TIMEOUT_MS });
      await ensureWorkspace(sandbox, config.workingDirectory);
      result = {
        ok: true,
        summary: `Connected to Codewire sandbox ${sandbox.name ?? sandbox.id}.`,
        metadata: {
          ...configMetadata,
          sandboxId: sandbox.id,
          sandboxName: sandbox.name ?? sandbox.id,
          remoteCwd: config.workingDirectory,
        },
      };
    } catch (error) {
      result = {
        ok: false,
        summary: "Codewire environment probe failed.",
        metadata: { ...configMetadata, error: formatErrorMessage(error) },
      };
    }
    if (!sandbox) return result;
    try {
      await destroySandbox(clientFor(config), sandbox.id);
      return result;
    } catch (error) {
      return {
        ok: false,
        summary: `Codewire environment probe could not delete its sandbox ${sandbox.name ?? sandbox.id}.`,
        metadata: {
          ...result.metadata,
          sandboxId: sandbox.id,
          sandboxName: sandbox.name ?? sandbox.id,
          cleanupError: formatErrorMessage(error),
        },
      };
    }
  },

  async onEnvironmentAcquireLease(
    params: PluginEnvironmentAcquireLeaseParams,
  ): Promise<PluginEnvironmentLease> {
    return await acquireSandbox(parseDriverConfig(params.config), {
      companyId: params.companyId,
      environmentId: params.environmentId,
      runId: params.runId,
      requestedCwd: params.requestedCwd,
      requestedExpiresAt: params.requestedExpiresAt,
    });
  },

  async onEnvironmentResumeLease(
    params: PluginEnvironmentResumeLeaseParams,
  ): Promise<PluginEnvironmentLease> {
    const config = parseDriverConfig(params.config);
    const client = clientFor(config);
    const sandbox = await sandboxOrNull(client, params.providerLeaseId);
    if (!sandbox || TERMINAL_EXPIRED_STATES.has(sandbox.state)) {
      return { providerLeaseId: null, metadata: { expired: true } };
    }
    try {
      await wakeSandbox(client, sandbox);
    } catch (error) {
      if (error instanceof NotFoundError) {
        return { providerLeaseId: null, metadata: { expired: true } };
      }
      throw error;
    }
    const remoteCwd = parseOptionalString(params.leaseMetadata?.remoteCwd) ?? config.workingDirectory;
    await ensureWorkspace(sandbox, remoteCwd);
    return {
      providerLeaseId: sandbox.id,
      metadata: leaseMetadata({ config, sandbox, remoteCwd, resumedLease: true }),
    };
  },

  async onEnvironmentReleaseLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    const config = parseDriverConfig(params.config);
    const client = clientFor(config);
    if (params.resourceDisposition === "stop_and_retain") {
      return await stopSandbox(client, params.providerLeaseId);
    }
    if (config.reuseLease) {
      if (params.cancelActiveWork) return await stopSandbox(client, params.providerLeaseId);
      return await suspendOrStopOrDestroy(client, params.providerLeaseId);
    }
    return await destroySandbox(client, params.providerLeaseId);
  },

  async onEnvironmentStopLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt> {
    if (!params.providerLeaseId) {
      throw new Error("No provider lease ID available to stop.");
    }
    const config = parseDriverConfig(params.config);
    return await stopSandbox(clientFor(config), params.providerLeaseId);
  },

  async onEnvironmentDestroyLease(
    params: PluginEnvironmentDestroyLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    const config = parseDriverConfig(params.config);
    const client = clientFor(config);
    if (params.leaseMetadata?.failedCreateCleanup !== undefined) {
      await checkFailedCreation(client, config, params);
    }
    return await destroySandbox(client, params.providerLeaseId);
  },

  async onEnvironmentInspectLease(
    params: PluginEnvironmentInspectLeaseParams,
  ): Promise<PluginEnvironmentLeaseObservation> {
    const config = parseDriverConfig(params.config);
    const sandbox = await sandboxOrNull(clientFor(config), params.providerLeaseId);
    if (!sandbox || sandbox.state === "destroyed") {
      return { providerLeaseId: params.providerLeaseId, state: "destroyed" };
    }
    if (isSuspended(sandbox) || STOPPED_STATES.has(sandbox.state)) {
      return { providerLeaseId: params.providerLeaseId, state: "stopped" };
    }
    if (ACTIVE_STATES.has(sandbox.state)) {
      return { providerLeaseId: params.providerLeaseId, state: "active" };
    }
    return { providerLeaseId: params.providerLeaseId, state: "unknown" };
  },

  async onEnvironmentRealizeWorkspace(
    params: PluginEnvironmentRealizeWorkspaceParams,
  ): Promise<PluginEnvironmentRealizeWorkspaceResult> {
    const config = parseDriverConfig(params.config);
    const remoteCwd =
      parseOptionalString(params.lease.metadata?.remoteCwd)
      ?? params.workspace.remotePath
      ?? config.workingDirectory;

    if (params.lease.providerLeaseId) {
      await withRunningSandbox(
        clientFor(config),
        params.lease.providerLeaseId,
        (sandbox) => ensureWorkspace(sandbox, remoteCwd),
      );
    }

    return {
      cwd: remoteCwd,
      metadata: {
        provider: "codewire",
        remoteCwd,
      },
    };
  },

  async onEnvironmentExecute(
    params: PluginEnvironmentExecuteParams,
  ): Promise<PluginEnvironmentExecuteResult> {
    const sandboxId = params.lease.providerLeaseId;
    if (!sandboxId) {
      return {
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: "No provider lease ID available for execution.",
      };
    }

    const envEntries = Object.entries(params.env ?? {});
    const env: Record<string, string> = {};
    for (const [key, value] of envEntries) {
      if (!isValidShellEnvKey(key)) {
        throw new Error(`Invalid sandbox environment variable key: ${key}`);
      }
      if (typeof value === "string") {
        env[key] = value;
      }
    }

    const config = parseDriverConfig(params.config);
    const client = clientFor(config);
    const timeoutMs = params.timeoutMs != null && params.timeoutMs > 0 ? params.timeoutMs : config.timeoutMs;
    const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
    const cwd = params.cwd ?? parseOptionalString(params.lease.metadata?.remoteCwd) ?? undefined;
    const argv = [params.command, ...(params.args ?? [])];

    try {
      const result = await withRunningSandbox(client, sandboxId, (sandbox) =>
        sandbox.commands.run(argv, {
          ...(cwd ? { cwd } : {}),
          ...(Object.keys(env).length > 0 ? { env } : {}),
          ...(params.stdin != null ? { stdin: params.stdin } : {}),
          timeout: timeoutSeconds,
        }),
      );
      return {
        exitCode: result.exitCode,
        timedOut: false,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    } catch (error) {
      if (isExecTimeout(error)) {
        return {
          exitCode: null,
          timedOut: true,
          stdout: "",
          stderr: `${formatErrorMessage(error)}\n`,
        };
      }
      throw error;
    }
  },
});

export default plugin;
