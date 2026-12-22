import { z } from "zod";
import { tailscaleConnectionService } from "./connectors/tailscale/connections.js";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { connectionGrants, toolConnections } from "@paperclipai/db";
import type {
  Environment,
  EnvironmentDriver,
  FakeSandboxEnvironmentConfig,
  LocalEnvironmentConfig,
  PluginEnvironmentConfig,
  PluginSandboxEnvironmentConfig,
  SandboxEnvironmentConfig,
  SecretProvider,
  SecretVersionSelector,
  SshEnvironmentConfig,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { parseObject } from "../adapters/utils.js";
import { aiConnectionService } from "./ai-connections.js";
import { secretService } from "./secrets.js";
import {
  resolvePluginSandboxProviderConfigSchema,
  validatePluginEnvironmentDriverConfig,
  validatePluginSandboxProviderConfig,
} from "./plugin-environment-driver.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import {
  collectSecretRefPaths,
  isUuidSecretRef,
  parseSecretRefBindingObject,
  readConfigValueAtPath,
  writeConfigValueAtPath,
} from "./json-schema-secret-refs.js";
import {
  applyActiveEnvironmentCustomImageTemplateRowForRuntime,
  fetchActiveEnvironmentCustomImageTemplateRow,
} from "./environment-custom-image-runtime.js";

const secretRefSchema = z.object({
  type: z.literal("secret_ref"),
  secretId: z.string().guid(),
  version: z.union([z.literal("latest"), z.number().int().positive()]).optional().default("latest"),
}).strict();

const sshEnvironmentConfigSchema = z.object({
  useHostAuth: z.boolean().optional(),
  tailscaleConnectionId: z.string().uuid().optional(),
  tailscaleDeviceId: z.string().trim().min(1).max(256).optional(),
  network: z.enum(["direct", "tailscale"]).optional(),
  tailscaleAuthKey: z.null().optional(),
  tailscaleAuthKeySecretRef: secretRefSchema.extend({ version: z.literal("latest").optional().default("latest") }).optional().nullable(),
  host: z.string({ error: "SSH environments require a host." }).trim().min(1, "SSH environments require a host."),
  port: z.coerce.number().int().min(1).max(65535).default(22),
  username: z.string({ error: "SSH environments require a username." }).trim().min(1, "SSH environments require a username."),
  remoteWorkspacePath: z
    .string({ error: "SSH environments require a remote workspace path." })
    .trim()
    .min(1, "SSH environments require a remote workspace path.")
    .refine((value) => value.startsWith("/"), "SSH remote workspace path must be absolute."),
  privateKey: z.null().optional().default(null),
  privateKeySecretRef: secretRefSchema.optional().nullable().default(null),
  knownHosts: z
    .string()
    .trim()
    .optional()
    .nullable()
    .transform((value) => (value && value.length > 0 ? value : null)),
  strictHostKeyChecking: z.boolean().optional().default(true),
}).strict();

const sshEnvironmentConfigProbeSchema = sshEnvironmentConfigSchema.extend({
  privateKey: z
    .string()
    .trim()
    .optional()
    .nullable()
    .transform((value) => (value && value.length > 0 ? value : null)),
}).strict();

const sshEnvironmentConfigPersistenceSchema = sshEnvironmentConfigProbeSchema;

function assertTailscaleSelection(config: Record<string, unknown>) {
  if (!config.tailscaleConnectionId || !config.tailscaleDeviceId || config.network !== "tailscale" || config.tailscaleAuthKey) {
    throw unprocessable("Connect Tailscale and select a machine before saving this environment.");
  }
}

function validateTailscaleSelection(config: Record<string, unknown>) {
  if (config.network === "tailscale" || config.tailscaleConnectionId !== undefined || config.tailscaleDeviceId !== undefined) assertTailscaleSelection(config);
}

const fakeSandboxEnvironmentConfigSchema = z.object({
  provider: z.literal("fake").default("fake"),
  image: z
    .string()
    .trim()
    .min(1, "Fake sandbox environments require an image.")
    .default("ubuntu:24.04"),
  reuseLease: z.boolean().optional().default(false),
  streamRunLogs: z.boolean().optional(),
  runnerLifecycleMode: z.enum(["inherit", "per_turn", "warm"]).optional(),
  runnerIdleTimeoutMs: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(86_400_000)
    .optional(),
  archiveOnRelease: z.boolean().optional(),
}).strict();

const pluginSandboxProviderKeySchema = z.string()
  .trim()
  .min(1, "Sandbox provider is required.")
  .regex(
    /^[a-z0-9][a-z0-9._-]*$/,
    "Sandbox provider key must start with a lowercase alphanumeric and contain only lowercase letters, digits, dots, hyphens, or underscores",
  );

const pluginSandboxEnvironmentConfigSchema = z.object({
  provider: pluginSandboxProviderKeySchema,
  timeoutMs: z.coerce.number().int().min(1).max(86_400_000).optional(),
  reuseLease: z.boolean().optional().default(false),
  streamRunLogs: z.boolean().optional(),
  runnerLifecycleMode: z.enum(["inherit", "per_turn", "warm"]).optional(),
  runnerIdleTimeoutMs: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(86_400_000)
    .optional(),
  archiveOnRelease: z.boolean().optional(),
}).catchall(z.unknown());

const pluginEnvironmentConfigSchema = z.object({
  runnerLifecycleMode: z.enum(["inherit", "per_turn", "warm"]).optional(),
  runnerIdleTimeoutMs: z.number().int().positive().max(86_400_000).optional(),
  pluginKey: z.string().min(1),
  driverKey: z.string().min(1).regex(
    /^[a-z0-9][a-z0-9._-]*$/,
    "Environment driver key must start with a lowercase alphanumeric and contain only lowercase letters, digits, dots, hyphens, or underscores",
  ),
  driverConfig: z.record(z.string(), z.unknown()).optional().default({}),
}).strict();

export const ENVIRONMENT_CONFIG_SCHEMA_KEYS = {
  ssh: Object.keys(sshEnvironmentConfigPersistenceSchema.shape),
  fakeSandbox: Object.keys(fakeSandboxEnvironmentConfigSchema.shape),
  pluginSandbox: Object.keys(pluginSandboxEnvironmentConfigSchema.shape),
  plugin: Object.keys(pluginEnvironmentConfigSchema.shape),
} as const;

export type ParsedEnvironmentConfig =
  | { driver: "local"; config: LocalEnvironmentConfig }
  | { driver: "ssh"; config: SshEnvironmentConfig }
  | { driver: "sandbox"; config: SandboxEnvironmentConfig }
  | { driver: "plugin"; config: PluginEnvironmentConfig };

function toErrorMessage(error: z.ZodError) {
  const first = error.issues[0];
  if (!first) return "Invalid environment config.";
  return first.message;
}

function getSandboxProvider(raw: Record<string, unknown>) {
  return typeof raw.provider === "string" && raw.provider.trim().length > 0 ? raw.provider.trim() : "fake";
}

// Operator flags removed when session-output streaming moved to the verified
// capability snapshot. A saved environment config can still carry a removed key.
// The server now decides session-output streaming from the effective capability
// snapshot alone, so no consumer reads these flags. Strip a removed key before
// validation so a strict schema (the fake sandbox) still loads an old config,
// and so the removed flag never reaches the parsed config.
const REMOVED_SANDBOX_CONFIG_KEYS = ["streamAgentSessionOutput"] as const;

function stripRemovedSandboxConfigKeys(raw: Record<string, unknown>): Record<string, unknown> {
  if (!REMOVED_SANDBOX_CONFIG_KEYS.some((key) => key in raw)) {
    return raw;
  }
  const next = { ...raw };
  for (const key of REMOVED_SANDBOX_CONFIG_KEYS) {
    delete next[key];
  }
  return next;
}

function parseSandboxEnvironmentConfig(
  input: Record<string, unknown> | null | undefined,
) {
  const raw = stripRemovedSandboxConfigKeys(parseObject(input));
  const provider = getSandboxProvider(raw);

  if (provider === "fake") {
    const parsed = fakeSandboxEnvironmentConfigSchema.safeParse(raw);
    return parsed.success
      ? ({ success: true as const, data: parsed.data satisfies FakeSandboxEnvironmentConfig })
      : ({ success: false as const, error: parsed.error });
  }

  const parsed = pluginSandboxEnvironmentConfigSchema.safeParse(raw);
  return parsed.success
    ? ({ success: true as const, data: parsed.data satisfies PluginSandboxEnvironmentConfig })
    : ({ success: false as const, error: parsed.error });
}

async function getSandboxProviderConfigSchema(
  db: Db,
  provider: string,
): Promise<Record<string, unknown> | null> {
  return resolvePluginSandboxProviderConfigSchema({
    db,
    driverKey: provider,
    clone: false,
  });
}

export async function resolveSandboxProviderSecretRefPaths(
  db: Db,
  provider: string,
): Promise<Set<string>> {
  return collectSecretRefPaths(await getSandboxProviderConfigSchema(db, provider));
}

function secretName(input: {
  environmentName: string;
  driver: EnvironmentDriver;
  field: string;
}) {
  const slug = input.environmentName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "environment";
  return `environment-${input.driver}-${slug}-${input.field}-${randomUUID().slice(0, 8)}`;
}

async function createEnvironmentSecret(input: {
  db: Db;
  companyId: string;
  environmentName: string;
  driver: EnvironmentDriver;
  field: string;
  provider: SecretProvider;
  value: string;
  actor?: { userId?: string | null; agentId?: string | null };
}) {
  const created = await secretService(input.db).create(
    input.companyId,
    {
      name: secretName(input),
      provider: input.provider,
      value: input.value,
      description: `Secret for ${input.environmentName} ${input.field}.`,
    },
    input.actor,
  );
  return {
    type: "secret_ref" as const,
    secretId: created.id,
    version: "latest" as const,
  };
}

/**
 * Secret pickers submit `{ type: "secret_ref", secretId, version }` binding
 * objects for `format: "secret-ref"` fields, while persisted configs store the
 * bare secret id. Collapse binding objects to the secret id so every consumer
 * downstream deals with one shape. Sandbox provider references always resolve
 * the latest version, so pinned bindings are rejected rather than silently
 * resolved to a different version than the caller asked for.
 */
function canonicalizeSecretRefValue(value: unknown, path: string): unknown {
  const binding = parseSecretRefBindingObject(value);
  if (!binding) return value;
  if (binding.version !== "latest") {
    throw unprocessable(
      `Secret binding at ${path} pins version ${binding.version}; sandbox provider secret references always resolve the latest version.`,
    );
  }
  return binding.secretId;
}

async function persistConfigSecretRefs(input: {
  db: Db;
  companyId: string;
  environmentName: string;
  driver: EnvironmentDriver;
  secretProvider: SecretProvider;
  config: Record<string, unknown>;
  schema: Record<string, unknown> | null;
  actor?: { userId?: string | null; agentId?: string | null };
}): Promise<Record<string, unknown>> {
  let nextConfig = { ...input.config };
  for (const path of collectSecretRefPaths(input.schema)) {
    const rawValue = canonicalizeSecretRefValue(readConfigValueAtPath(nextConfig, path), path);
    if (typeof rawValue !== "string") continue;
    const trimmed = rawValue.trim();
    if (trimmed.length === 0) {
      nextConfig = writeConfigValueAtPath(nextConfig, path, undefined);
      continue;
    }
    if (isUuidSecretRef(trimmed)) {
      nextConfig = writeConfigValueAtPath(nextConfig, path, trimmed);
      continue;
    }
    const created = await createEnvironmentSecret({
      db: input.db,
      companyId: input.companyId,
      environmentName: input.environmentName,
      driver: input.driver,
      field: path.replace(/[^a-z0-9]+/gi, "-").toLowerCase(),
      provider: input.secretProvider,
      value: trimmed,
      actor: input.actor,
    });
    nextConfig = writeConfigValueAtPath(nextConfig, path, created.secretId);
  }
  return nextConfig;
}

async function resolveConfigSecretRefsForRuntime(input: {
  db: Db;
  companyId: string;
  config: Record<string, unknown>;
  schema: Record<string, unknown> | null;
  readOnlyInspection?: boolean;
  context: {
    consumerId: string;
    issueId?: string | null;
    heartbeatRunId?: string | null;
  };
}): Promise<Record<string, unknown>> {
  const secrets = secretService(input.db);
  const targets: Array<{ path: string; secretId: string }> = [];
  for (const path of collectSecretRefPaths(input.schema)) {
    const current = canonicalizeSecretRefValue(readConfigValueAtPath(input.config, path), path);
    if (typeof current !== "string") continue;
    const trimmed = current.trim();
    if (!isUuidSecretRef(trimmed)) continue;
    if (!input.context.consumerId) {
      throw unprocessable("Runtime secret resolution requires an environment id");
    }
    targets.push({ path, secretId: trimmed });
  }
  if (targets.length === 0) return { ...input.config };

  const resolvedValues = await Promise.all(
    targets.map(({ path, secretId }) =>
      input.readOnlyInspection
        ? secrets.resolveSecretValueForReadOnlyEnvironmentInspection(input.companyId, secretId, "latest", {
            environmentId: input.context.consumerId,
            configPath: path,
            issueId: input.context.issueId,
            heartbeatRunId: input.context.heartbeatRunId,
          })
        : secrets.resolveSecretValue(input.companyId, secretId, "latest", {
            consumerType: "environment",
            consumerId: input.context.consumerId,
            actorType: "system",
            actorId: null,
            issueId: input.context.issueId ?? null,
            heartbeatRunId: input.context.heartbeatRunId ?? null,
            configPath: path,
          }),
    ),
  );

  let nextConfig = { ...input.config };
  for (let i = 0; i < targets.length; i += 1) {
    nextConfig = writeConfigValueAtPath(nextConfig, targets[i]!.path, resolvedValues[i]!);
  }
  return nextConfig;
}

type ProbeAccessContext = {
  actorType: "agent" | "user";
  actorId: string;
  actorSource?: "local_implicit" | "session" | "board_key" | "agent_key" | "agent_jwt" | "mcp_oauth" | "cloud_tenant";
  heartbeatRunId?: string | null;
};

async function resolveProbeSecretValue(input: {
  db: Db;
  companyId: string;
  secretId: string;
  version: number | "latest";
  configPath: string;
  accessContext?: ProbeAccessContext;
}): Promise<string> {
  return secretService(input.db).resolveSecretValueForEphemeralAccess(
    input.companyId,
    input.secretId,
    input.version,
    {
      consumerType: "system",
      consumerId: "environment-probe-config",
      configPath: input.configPath,
      actorType: input.accessContext?.actorType ?? "system",
      actorId: input.accessContext?.actorId ?? null,
      actorSource: input.accessContext?.actorSource,
      heartbeatRunId: input.accessContext?.heartbeatRunId ?? null,
    },
  );
}

async function resolveConfigSecretRefsForProbe(input: {
  db: Db;
  companyId: string;
  config: Record<string, unknown>;
  schema: Record<string, unknown> | null;
  accessContext?: ProbeAccessContext;
}): Promise<Record<string, unknown>> {
  let nextConfig = { ...input.config };
  for (const path of collectSecretRefPaths(input.schema)) {
    const current = canonicalizeSecretRefValue(readConfigValueAtPath(nextConfig, path), path);
    if (typeof current !== "string") continue;
    const trimmed = current.trim();
    if (!isUuidSecretRef(trimmed)) continue;
    // Unsaved draft probes do not have an environment record yet, so they
    // cannot rely on environment-bound secret resolution. Resolve directly for
    // this ephemeral board-only probe and never persist the plaintext value.
    nextConfig = writeConfigValueAtPath(
      nextConfig,
      path,
      await resolveProbeSecretValue({
        db: input.db,
        companyId: input.companyId,
        secretId: trimmed,
        version: "latest",
        configPath: path,
        accessContext: input.accessContext,
      }),
    );
  }
  return nextConfig;
}

async function hydrateAzureFoundryLinkedConnectionConfig(input: {
  db: Db;
  companyId: string;
  provider: string;
  config: Record<string, unknown>;
  mode: "probe" | "runtime" | "cleanup";
  accessContext?: ProbeAccessContext;
  runtimeContext?: {
    consumerId: string;
    issueId?: string | null;
    heartbeatRunId?: string | null;
    readOnlyInspection?: boolean;
  };
}): Promise<Record<string, unknown>> {
  if (input.provider !== "azure-foundry") return input.config;
  const connectionId =
    typeof input.config.connectionId === "string" ? input.config.connectionId.trim() : "";
  if (!connectionId || !isUuidSecretRef(connectionId)) return input.config;

  const [connection] = await input.db
    .select()
    .from(toolConnections)
    .where(and(eq(toolConnections.id, connectionId), eq(toolConnections.companyId, input.companyId)))
    .limit(1);

  if (!connection) {
    throw unprocessable(
      `Linked Microsoft Foundry connection "${connectionId}" was not found in this organization.`,
    );
  }

  const rawConnConfig = parseObject(connection.config);
  const aiRouting = parseObject(parseObject(rawConnConfig.ai).routing);
  const connConfig =
    aiRouting.kind === "microsoft-foundry" &&
    typeof aiRouting.foundry === "object" &&
    aiRouting.foundry !== null
      ? parseObject(aiRouting.foundry)
      : rawConnConfig;
  const next: Record<string, unknown> = { ...input.config };

  const copyIfMissing = (targetKey: string, sourceKey = targetKey) => {
    const existing = next[targetKey];
    if (typeof existing === "string" && existing.trim().length > 0) return;
    const candidate = connConfig[sourceKey];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      next[targetKey] = candidate.trim();
    }
  };

  copyIfMissing("projectEndpoint");
  copyIfMissing("authMode");
  copyIfMissing("tenantId");
  copyIfMissing("clientId");
  copyIfMissing("aksResourceId");

  if (
    !(typeof next.blobContainerUrl === "string" && next.blobContainerUrl.trim().length > 0) &&
    typeof connConfig.blobAccountUrl === "string" &&
    connConfig.blobAccountUrl.trim().length > 0 &&
    typeof connConfig.blobContainer === "string" &&
    connConfig.blobContainer.trim().length > 0
  ) {
    next.blobContainerUrl = `${connConfig.blobAccountUrl.trim().replace(/\/+$/, "")}/${connConfig.blobContainer.trim().replace(/^\/+/, "")}`;
  }

  const authMode = typeof next.authMode === "string" ? next.authMode : "entra_service_principal";
  const secretField = authMode === "api_key" ? "apiKey" : "clientSecret";
  const alreadyHasSecret =
    typeof next[secretField] === "string" && (next[secretField] as string).trim().length > 0;

  if (!alreadyHasSecret) {
    let candidateRefs = Array.isArray(connection.credentialSecretRefs)
      ? [...connection.credentialSecretRefs]
      : [];
    let activeGrant: typeof connectionGrants.$inferSelect | null = null;
    if (candidateRefs.length === 0) {
      const grants = await input.db
        .select()
        .from(connectionGrants)
        .where(
          and(
            eq(connectionGrants.companyId, input.companyId),
            eq(connectionGrants.connectionId, connectionId),
          ),
        );
      activeGrant = (grants.find((g) => g.status === "active") ?? grants[0]) ?? null;
      if (activeGrant && Array.isArray(activeGrant.credentialSecretRefs)) {
        candidateRefs = [...activeGrant.credentialSecretRefs];
      }
    }
    if (activeGrant) {
      const resolved = await aiConnectionService(input.db).credential({
        connection,
        grant: activeGrant,
      });
      if (resolved) {
        next[secretField] = resolved;
      }
    } else {
    const preferredKeys = authMode === "api_key"
      ? ["apiKey", "api_key", "ai.credential", "secret", "clientSecret"]
      : ["clientSecret", "client_secret", "ai.credential", "secret", "apiKey"];
    const matchesRef = (
      ref: (typeof candidateRefs)[number],
      candidateKey: string,
    ) => {
      if (!ref || typeof ref.secretId !== "string") return false;
      const cfgPath = typeof ref.configPath === "string" ? ref.configPath : "";
      const label = typeof ref.label === "string" ? ref.label : "";
      return (
        cfgPath === candidateKey ||
        cfgPath.endsWith(`.${candidateKey}`) ||
        label === candidateKey
      );
    };
    const matchingRef =
      preferredKeys
        .map((key) => candidateRefs.find((ref) => matchesRef(ref, key)))
        .find(Boolean) ??
      candidateRefs.find((ref) => ref && typeof ref.secretId === "string");

    if (matchingRef?.secretId) {
      const secrets = secretService(input.db);
      const versionSelector = matchingRef.versionSelector ?? "latest";
      const resolved =
        input.mode === "probe"
          ? await resolveProbeSecretValue({
              db: input.db,
              companyId: input.companyId,
              secretId: matchingRef.secretId,
              version: versionSelector,
              configPath: `connection:${connectionId}:${secretField}`,
              accessContext: input.accessContext,
            })
          : input.mode === "cleanup"
            ? await secrets.resolveSecretValueForSandboxCleanup(
                input.companyId,
                matchingRef.secretId,
                versionSelector,
                {
                  configPath: `connection:${connectionId}:${secretField}`,
                  issueId: input.runtimeContext?.issueId ?? null,
                  heartbeatRunId: input.runtimeContext?.heartbeatRunId ?? null,
                },
              )
            : input.runtimeContext?.readOnlyInspection
            ? await secrets.resolveSecretValueForReadOnlyEnvironmentInspection(
                input.companyId,
                matchingRef.secretId,
                versionSelector,
                {
                  environmentId: input.runtimeContext.consumerId,
                  configPath: `connection:${connectionId}:${secretField}`,
                  issueId: input.runtimeContext.issueId,
                  heartbeatRunId: input.runtimeContext.heartbeatRunId,
                },
              )
            : await secrets.resolveSecretValue(
                input.companyId,
                matchingRef.secretId,
                versionSelector,
                {
                  consumerType: "environment",
                  consumerId: input.runtimeContext?.consumerId ?? connectionId,
                  actorType: "system",
                  actorId: null,
                  issueId: input.runtimeContext?.issueId ?? null,
                  heartbeatRunId: input.runtimeContext?.heartbeatRunId ?? null,
                  configPath: `connection:${connectionId}:${secretField}`,
                },
              );
      next[secretField] = resolved;
    }
    }
  }

  return next;
}

export async function collectEnvironmentSecretRefs(input: {
  db: Db;
  environment: Pick<Environment, "id" | "driver" | "config">;
}): Promise<Array<{ secretId: string; configPath: string; versionSelector?: SecretVersionSelector }>> {
  const parsed = parseEnvironmentDriverConfig(input.environment);
  if (parsed.driver === "ssh") {
    const binding = parsed.config.privateKeySecretRef;
    return binding ? [{ secretId: binding.secretId, configPath: "privateKeySecretRef", versionSelector: binding.version ?? "latest" }] : [];
  }
  if (parsed.driver === "sandbox" && parsed.config.provider !== "fake") {
    const schema = await getSandboxProviderConfigSchema(input.db, parsed.config.provider);
    const refs: Array<{ secretId: string; configPath: string; versionSelector?: SecretVersionSelector }> = [];
    for (const path of collectSecretRefPaths(schema)) {
      const current = readConfigValueAtPath(parsed.config as Record<string, unknown>, path);
      const binding = parseSecretRefBindingObject(current);
      if (binding) {
        refs.push({ secretId: binding.secretId, configPath: path, versionSelector: binding.version });
        continue;
      }
      if (typeof current === "string" && isUuidSecretRef(current.trim())) {
        refs.push({ secretId: current.trim(), configPath: path, versionSelector: "latest" });
      }
    }
    return refs;
  }
  return [];
}

export function stripSandboxProviderEnvelope(config: SandboxEnvironmentConfig): Record<string, unknown> {
  const {
    provider: _provider,
    streamRunLogs: _streamRunLogs,
    ...driverConfig
  } = config as Record<string, unknown>;
  return driverConfig;
}

// The host owns these sandbox run-behavior flags, not the provider plugin. The
// host passes the whole config to the plugin, so a plugin that allowlists only
// its provider fields may drop them from its normalized config. Re-apply them
// from the parsed envelope after plugin normalization. Otherwise a saved
// environment can silently fall back to per-turn runner behavior even though
// the caller explicitly selected a warm lifecycle.
const HOST_OWNED_SANDBOX_FLAGS = [
  "streamRunLogs",
  "runnerLifecycleMode",
  "runnerIdleTimeoutMs",
] as const;

function applyHostOwnedSandboxFlags(
  normalizedConfig: Record<string, unknown>,
  envelope: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...normalizedConfig };
  for (const key of HOST_OWNED_SANDBOX_FLAGS) {
    if (envelope[key] !== undefined) {
      merged[key] = envelope[key];
    }
  }
  return merged;
}

export function normalizeEnvironmentConfig(input: {
  driver: EnvironmentDriver;
  config: Record<string, unknown> | null | undefined;
}): Record<string, unknown> {
  if (input.driver === "local") {
    return { ...parseObject(input.config) };
  }

  if (input.driver === "ssh") {
    validateTailscaleSelection(parseObject(input.config));
    const parsed = sshEnvironmentConfigSchema.safeParse(parseObject(input.config));
    if (!parsed.success) {
      throw unprocessable(toErrorMessage(parsed.error), {
        issues: parsed.error.issues,
      });
    }
    return parsed.data satisfies SshEnvironmentConfig;
  }

  if (input.driver === "sandbox") {
    const parsed = parseSandboxEnvironmentConfig(input.config);
    if (!parsed.success) {
      throw unprocessable(toErrorMessage(parsed.error), {
        issues: parsed.error.issues,
      });
    }
    return parsed.data;
  }

  if (input.driver === "plugin") {
    const parsed = pluginEnvironmentConfigSchema.safeParse(parseObject(input.config));
    if (!parsed.success) {
      throw unprocessable(toErrorMessage(parsed.error), {
        issues: parsed.error.issues,
      });
    }
    return parsed.data satisfies PluginEnvironmentConfig;
  }

  throw unprocessable(`Unsupported environment driver "${input.driver}".`);
}

export function normalizeEnvironmentConfigForProbe(input: {
  db: Db;
  companyId: string;
  driver: EnvironmentDriver;
  config: Record<string, unknown> | null | undefined;
  accessContext?: ProbeAccessContext;
  pluginWorkerManager?: PluginWorkerManager;
}): Promise<Record<string, unknown>> | Record<string, unknown> {
  if (input.driver === "ssh") {
    validateTailscaleSelection(parseObject(input.config));
    const parsed = sshEnvironmentConfigProbeSchema.safeParse(parseObject(input.config));
    if (!parsed.success) {
      throw unprocessable(toErrorMessage(parsed.error), {
        issues: parsed.error.issues,
      });
    }
    if (!parsed.data.privateKey && parsed.data.privateKeySecretRef) {
      const binding = parsed.data.privateKeySecretRef;
      return resolveProbeSecretValue({
        db: input.db,
        companyId: input.companyId,
        secretId: binding.secretId,
        version: binding.version ?? "latest",
        configPath: "privateKeySecretRef",
        accessContext: input.accessContext,
      }).then((privateKey): Record<string, unknown> => {
        const resolved: SshEnvironmentConfig = { ...parsed.data, privateKey };
        return { ...resolved };
      });
    }
    return parsed.data satisfies SshEnvironmentConfig;
  }

  if (input.driver === "sandbox") {
    const parsed = parseSandboxEnvironmentConfig(input.config);
    if (!parsed.success) {
      throw unprocessable(toErrorMessage(parsed.error), {
        issues: parsed.error.issues,
      });
    }
    if (parsed.data.provider === "fake") {
      return parsed.data;
    }
    if (!input.pluginWorkerManager) {
      throw unprocessable("Sandbox provider config validation requires a running plugin worker manager.");
    }
    return validatePluginSandboxProviderConfig({
      db: input.db,
      workerManager: input.pluginWorkerManager,
      provider: parsed.data.provider,
      config: stripSandboxProviderEnvelope(parsed.data),
    }).then(async (validated) => {
      const withSecrets = await resolveConfigSecretRefsForProbe({
        db: input.db,
        companyId: input.companyId,
        config: applyHostOwnedSandboxFlags(
          validated.normalizedConfig,
          parsed.data,
        ),
        accessContext: input.accessContext,
        schema:
          validated.driver.configSchema &&
          typeof validated.driver.configSchema === "object" &&
          !Array.isArray(validated.driver.configSchema)
            ? validated.driver.configSchema as Record<string, unknown>
            : null,
      });
      const hydrated = await hydrateAzureFoundryLinkedConnectionConfig({
        db: input.db,
        companyId: input.companyId,
        provider: parsed.data.provider,
        config: withSecrets,
        mode: "probe",
        accessContext: input.accessContext,
      });
      return {
        provider: parsed.data.provider,
        ...hydrated,
      };
    });
  }

  return normalizeEnvironmentConfig({
    driver: input.driver,
    config: input.config,
  });
}

export async function normalizeEnvironmentConfigForPersistence(input: {
  db: Db;
  operation?: "create" | "update";
  companyId: string;
  environmentName: string;
  driver: EnvironmentDriver;
  secretProvider: SecretProvider;
  config: Record<string, unknown> | null | undefined;
  actor?: { userId?: string | null; agentId?: string | null };
  pluginWorkerManager?: PluginWorkerManager;
}): Promise<Record<string, unknown>> {
  if (input.driver === "ssh") {
    const raw = { ...parseObject(input.config) };
    if (raw.network === "direct") {
      for (const field of ["tailscaleConnectionId", "tailscaleDeviceId", "tailscaleAuthKeySecretRef", "tailscaleAuthKey"]) delete raw[field];
    }
    validateTailscaleSelection(raw);
    const parsed = sshEnvironmentConfigPersistenceSchema.safeParse(raw);
    if (!parsed.success) {
      throw unprocessable(toErrorMessage(parsed.error), {
        issues: parsed.error.issues,
      });
    }
    const secrets = secretService(input.db);
    const { privateKey, ...stored } = parsed.data;
    if (stored.tailscaleConnectionId) {
      const binding = await tailscaleConnectionService(input.db).environmentBinding(input.companyId, stored.tailscaleConnectionId, stored.tailscaleDeviceId!);
      stored.host = binding.host;
      stored.tailscaleAuthKeySecretRef = { type: "secret_ref", secretId: binding.secretId, version: "latest" };
    }
    let nextPrivateKeySecretRef = stored.privateKeySecretRef;
    if (privateKey) {
      nextPrivateKeySecretRef = await createEnvironmentSecret({
        db: input.db,
        companyId: input.companyId,
        environmentName: input.environmentName,
        driver: input.driver,
        field: "private-key",
        provider: input.secretProvider,
        value: privateKey,
        actor: input.actor,
      });
      if (
        stored.privateKeySecretRef &&
        stored.privateKeySecretRef.secretId !== nextPrivateKeySecretRef.secretId
      ) {
        await secrets.remove(stored.privateKeySecretRef.secretId);
      }
    }
    return {
      ...stored,
      ...(input.operation === "create" ? { useHostAuth: stored.useHostAuth ?? false } : {}),
      ...(stored.tailscaleAuthKeySecretRef ? { tailscaleAuthKey: null } : {}),
      privateKey: null,
      privateKeySecretRef: nextPrivateKeySecretRef,
    } satisfies SshEnvironmentConfig;
  }

  if (input.driver === "sandbox") {
    const parsed = parseSandboxEnvironmentConfig(input.config);
    if (!parsed.success) {
      throw unprocessable(toErrorMessage(parsed.error), {
        issues: parsed.error.issues,
      });
    }
    if (parsed.data.provider === "fake") {
      throw unprocessable(
        "Built-in fake sandbox environments are reserved for internal probes and cannot be saved.",
      );
    }
    if (!input.pluginWorkerManager) {
      throw unprocessable("Sandbox provider config validation requires a running plugin worker manager.");
    }
    const validated = await validatePluginSandboxProviderConfig({
      db: input.db,
      workerManager: input.pluginWorkerManager,
      provider: parsed.data.provider,
      config: stripSandboxProviderEnvelope(parsed.data),
    });
    return await persistConfigSecretRefs({
      db: input.db,
      companyId: input.companyId,
      environmentName: input.environmentName,
      driver: input.driver,
      secretProvider: input.secretProvider,
      config: {
        provider: parsed.data.provider,
        ...applyHostOwnedSandboxFlags(validated.normalizedConfig, parsed.data),
      },
      schema:
        validated.driver.configSchema && typeof validated.driver.configSchema === "object" && !Array.isArray(validated.driver.configSchema)
          ? validated.driver.configSchema as Record<string, unknown>
          : null,
      actor: input.actor,
    });
  }

  if (input.driver === "plugin") {
    const parsed = pluginEnvironmentConfigSchema.safeParse(parseObject(input.config));
    if (!parsed.success) {
      throw unprocessable(toErrorMessage(parsed.error), {
        issues: parsed.error.issues,
      });
    }
    if (!input.pluginWorkerManager) {
      throw unprocessable("Plugin environment config validation requires a running plugin worker manager.");
    }
    return { ...(await validatePluginEnvironmentDriverConfig({
      db: input.db,
      workerManager: input.pluginWorkerManager,
      config: parsed.data,
    })) };
  }

  return normalizeEnvironmentConfig({
    driver: input.driver,
    config: input.config,
  });
}

export async function resolveEnvironmentDriverConfigForRuntime(
  db: Db,
  companyId: string | null,
  environment: Pick<Environment, "driver" | "config"> & Partial<Pick<Environment, "id">>,
  context?: {
    issueId?: string | null;
    heartbeatRunId?: string | null;
    // Force applying the active custom-image template even without a run/issue
    // context. Operator-initiated `Test` probes have no issueId/heartbeatRunId
    // but must still resolve the active custom image as prepared runtime
    // configuration and tooling so the test reflects what real agent runs use.
    applyCustomImageTemplate?: boolean;
    readOnlyCustomImageTemplate?: boolean;
    readOnlyInspection?: boolean;
    onResolvedCustomImageTemplate?: (identity: { id: string; capturedAt: string | null; templateKind: string; bindingField: string }) => void;
  },
): Promise<ParsedEnvironmentConfig> {
  const parsed = parseEnvironmentDriverConfig(environment);
  const secrets = secretService(db);
  const environmentId = environment.id;
  if (parsed.driver === "ssh") {
    const config = { ...parsed.config };
    const connectionService = config.tailscaleConnectionId ? tailscaleConnectionService(db) : null;
    if (connectionService) {
      if (!companyId) throw unprocessable("Tailscale requires a company context.");
      const connection = await connectionService.get(companyId, config.tailscaleConnectionId!);
      if (!connection.secretId || connection.status !== "connected" || connection.secretId !== config.tailscaleAuthKeySecretRef?.secretId) {
        throw unprocessable("Reconnect Tailscale and save this environment again.", { code: "tailscale_reauthorization_required" });
      }
    }
    const bindingContext = (configPath: string) => {
      if (!environmentId || !companyId) throw unprocessable("Runtime secret resolution requires an environment and company context");
      return { consumerType: "environment" as const, consumerId: environmentId,
        actorType: "system" as const, actorId: null, issueId: context?.issueId ?? null,
        heartbeatRunId: context?.heartbeatRunId ?? null, configPath };
    };
    if (config.privateKeySecretRef) {
      const binding = config.privateKeySecretRef;
      config.privateKey = await secrets.resolveSecretValue(companyId!, binding.secretId,
        binding.version ?? "latest", bindingContext("privateKeySecretRef"));
    }
    if (config.network === "tailscale" && !context?.readOnlyInspection) {
      const binding = config.tailscaleAuthKeySecretRef;
      if (!binding) throw unprocessable("Connect Tailscale before running tasks in this environment.");
      bindingContext("tailscaleAuthKeySecretRef");
      if (!connectionService) throw unprocessable("Connect Tailscale and select a machine before running tasks.");
      const connection = await connectionService.environmentBinding(companyId!, config.tailscaleConnectionId!, config.tailscaleDeviceId!, binding.secretId);
      config.host = connection.host;
      config.tailscaleIdentity = `${companyId}:${connection.secretId}`;
      config.tailscaleSocket = connection.socket;
    }
    return { driver: "ssh", config };
  }

  if (parsed.driver === "sandbox" && parsed.config.provider !== "fake") {
    const shouldApplyCustomImage = Boolean(
      environmentId && (context?.issueId || context?.heartbeatRunId || context?.applyCustomImageTemplate),
    );
    const [schemaResult, templateRowResult] = await Promise.allSettled([
      getSandboxProviderConfigSchema(db, parsed.config.provider),
      shouldApplyCustomImage
        ? fetchActiveEnvironmentCustomImageTemplateRow(db, environmentId!, parsed.config.provider)
        : Promise.resolve(null),
    ]);
    if (schemaResult.status === "rejected") throw schemaResult.reason;
    const schema = schemaResult.value;
    let runtimeConfig = parsed.config;
    if (companyId) {
      const resolvedSecrets = await resolveConfigSecretRefsForRuntime({
        db,
        companyId,
        config: parsed.config as Record<string, unknown>,
        schema,
        readOnlyInspection: context?.readOnlyInspection,
        context: {
          consumerId: environmentId!,
          issueId: context?.issueId ?? null,
          heartbeatRunId: context?.heartbeatRunId ?? null,
        },
      });
      runtimeConfig = (await hydrateAzureFoundryLinkedConnectionConfig({
        db,
        companyId,
        provider: parsed.config.provider,
        config: resolvedSecrets,
        mode: "runtime",
        runtimeContext: {
          consumerId: environmentId!,
          issueId: context?.issueId ?? null,
          heartbeatRunId: context?.heartbeatRunId ?? null,
          readOnlyInspection: context?.readOnlyInspection,
        },
      })) as SandboxEnvironmentConfig;
    } else {
      for (const path of collectSecretRefPaths(schema)) {
        const current = readConfigValueAtPath(parsed.config as Record<string, unknown>, path);
        if (parseSecretRefBindingObject(current) || (typeof current === "string" && isUuidSecretRef(current.trim()))) {
          throw unprocessable("Runtime secret resolution requires a companyId context");
        }
      }
    }
    if (!shouldApplyCustomImage) {
      return { driver: "sandbox", config: runtimeConfig };
    }
    if (templateRowResult.status === "rejected") throw templateRowResult.reason;
    return {
      driver: "sandbox",
      config: await applyActiveEnvironmentCustomImageTemplateRowForRuntime(db, {
        row: templateRowResult.value,
        baseConfig: parsed.config,
        runtimeConfig,
        // Match the capture-time fingerprint exclusions: secret-ref paths
        // are excluded when the template's source fingerprint is computed,
        // so they must be excluded when re-checking it here.
        secretRefExcludePaths: collectSecretRefPaths(schema),
        readOnly: context?.readOnlyCustomImageTemplate,
        onResolvedTemplate: context?.onResolvedCustomImageTemplate,
      }),
    };
  }

  return parsed;
}

/**
 * Resolve the connection secrets of a recorded sandbox config for a durable
 * orphan-sandbox teardown. The retry reads the recorded config from the durable
 * `pending_cleanup` lease row, not from the current environment. So this
 * resolver must not require the environment binding: a delete removed the
 * environment, or a provider change replaced the binding. It resolves each
 * schema-declared secret ref by id at the latest version through
 * `resolveSecretValueForSandboxCleanup`, which authorizes the read from the
 * durable orphan record and skips the binding check. The resolved values are
 * used once for the teardown RPC and never persisted.
 */
export async function resolveSandboxCleanupConfigSecrets(
  db: Db,
  companyId: string,
  config: SandboxEnvironmentConfig,
  context?: { issueId?: string | null; heartbeatRunId?: string | null },
): Promise<SandboxEnvironmentConfig> {
  if (config.provider === "fake") return config;
  const schema = await getSandboxProviderConfigSchema(db, config.provider);
  const secrets = secretService(db);
  let nextConfig = { ...config } as Record<string, unknown>;
  for (const path of collectSecretRefPaths(schema)) {
    const current = canonicalizeSecretRefValue(readConfigValueAtPath(nextConfig, path), path);
    if (typeof current !== "string") continue;
    const trimmed = current.trim();
    if (!isUuidSecretRef(trimmed)) continue;
    nextConfig = writeConfigValueAtPath(
      nextConfig,
      path,
      await secrets.resolveSecretValueForSandboxCleanup(companyId, trimmed, "latest", {
        configPath: path,
        issueId: context?.issueId ?? null,
        heartbeatRunId: context?.heartbeatRunId ?? null,
      }),
    );
  }
  nextConfig = await hydrateAzureFoundryLinkedConnectionConfig({
    db,
    companyId,
    provider: config.provider,
    config: nextConfig,
    mode: "cleanup",
    runtimeContext: {
      consumerId: "sandbox-cleanup",
      issueId: context?.issueId ?? null,
      heartbeatRunId: context?.heartbeatRunId ?? null,
    },
  });
  return nextConfig as SandboxEnvironmentConfig;
}

export function readSshEnvironmentPrivateKeySecretId(
  environment: Pick<Environment, "driver" | "config">,
): string | null {
  if (environment.driver !== "ssh") return null;
  const parsed = sshEnvironmentConfigSchema.safeParse(parseObject(environment.config));
  if (!parsed.success) return null;
  return parsed.data.privateKeySecretRef?.secretId ?? null;
}

export function parseEnvironmentDriverConfig(
  environment: Pick<Environment, "driver" | "config">,
): ParsedEnvironmentConfig {
  if (environment.driver === "local") {
    return {
      driver: "local",
      config: { ...parseObject(environment.config) },
    };
  }

  if (environment.driver === "ssh") {
    validateTailscaleSelection(parseObject(environment.config));
    const parsed = sshEnvironmentConfigSchema.parse(parseObject(environment.config));
    return {
      driver: "ssh",
      config: parsed,
    };
  }

  if (environment.driver === "sandbox") {
    const parsed = parseSandboxEnvironmentConfig(environment.config);
    if (!parsed.success) {
      throw parsed.error;
    }
    return {
      driver: "sandbox",
      config: parsed.data,
    };
  }

  if (environment.driver === "plugin") {
    const parsed = pluginEnvironmentConfigSchema.parse(parseObject(environment.config));
    return {
      driver: "plugin",
      config: parsed,
    };
  }

  throw new Error(`Unsupported environment driver "${environment.driver}".`);
}
