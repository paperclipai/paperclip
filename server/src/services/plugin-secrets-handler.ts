/**
 * Plugin secrets host-side handler. Plugin workers may resolve shared
 * `secret_ref` config bindings only with an explicit company context.
 */

import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companySecretBindings, environments, plugins } from "@paperclipai/db";
import type { EnvSecretRefBinding, SecretProjectionClass, SecretVersionSelector } from "@paperclipai/shared";
import { envBindingSecretRefSchema } from "@paperclipai/shared";
import {
  collectSecretRefPaths,
  isUuidSecretRef,
  readConfigValueAtPath,
} from "./json-schema-secret-refs.js";
import { secretService } from "./secrets.js";
import { unprocessable } from "../errors.js";

// ---------------------------------------------------------------------------
// Error helpers
// ---------------------------------------------------------------------------

function invalidSecretRef(secretRef: unknown): Error {
  const rendered = typeof secretRef === "string" ? secretRef : JSON.stringify(secretRef);
  const err = new Error(
    `Invalid secret reference for plugin: ${rendered ?? "<empty>"}. Use { type: "secret_ref", secretId, version? }`,
  );
  err.name = "InvalidSecretRefError";
  return err;
}

function requireCompanyId(companyId: unknown): string {
  if (typeof companyId !== "string" || companyId.trim().length === 0) {
    throw unprocessable("companyId is required for plugin secret resolution");
  }
  return companyId.trim();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSecretRefBinding(value: unknown): EnvSecretRefBinding | null {
  const parsed = envBindingSecretRefSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function assertSecretRefBinding(
  value: unknown,
  path: string,
  rejectLegacyUuid = false,
): EnvSecretRefBinding | null {
  if (rejectLegacyUuid && typeof value === "string" && isUuidSecretRef(value)) {
    throw unprocessable(
      `Plugin secret ref at ${path} must use { type: "secret_ref", secretId, version? }`,
    );
  }
  if (!isPlainRecord(value) || value.type !== "secret_ref") return null;
  const parsed = parseSecretRefBinding(value);
  if (!parsed) {
    throw unprocessable(`Invalid secret_ref binding at ${path}`);
  }
  return parsed;
}

export interface PluginConfigSecretRefBinding {
  secretId: string;
  configPath: string;
  versionSelector?: SecretVersionSelector;
  required?: boolean;
  label?: string | null;
  projectionClass?: SecretProjectionClass;
  projectionAllowlistKey?: string | null;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** Extract shared object-shaped secret refs from plugin config. */
export function extractSecretRefBindingsFromConfig(
  configJson: unknown,
  schema?: Record<string, unknown> | null,
): PluginConfigSecretRefBinding[] {
  if (configJson == null || typeof configJson !== "object") return [];

  const refsByPath = new Map<string, PluginConfigSecretRefBinding>();
  const addRef = (binding: EnvSecretRefBinding, configPath: string) => {
    refsByPath.set(configPath, {
      secretId: binding.secretId,
      configPath,
      versionSelector: binding.version ?? "latest",
      required: true,
      label: configPath,
      projectionClass: binding.projectionClass,
      projectionAllowlistKey: binding.projectionAllowlistKey ?? null,
    });
  };

  const secretPaths = collectSecretRefPaths(schema);
  for (const dotPath of secretPaths) {
    const current = readConfigValueAtPath(configJson as Record<string, unknown>, dotPath);
    const binding = assertSecretRefBinding(current, dotPath, true);
    if (binding) addRef(binding, dotPath);
  }

  function walk(value: unknown, path: string): void {
    const binding = assertSecretRefBinding(value, path || "$");
    if (binding) {
      addRef(binding, path || "$");
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, path ? `${path}.${index}` : String(index)));
      return;
    }
    if (!isPlainRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      walk(child, path ? `${path}.${key}` : key);
    }
  }

  walk(configJson, "");
  return [...refsByPath.values()];
}

const PLUGIN_SECRET_URI_RE =
  /^secret:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\?version=(\d+|latest))?$/i;

/**
 * Collect object-shaped `secret_ref` bindings, `secret://<uuid>` URIs, and
 * schema-declared `format: "secret-ref"` bare UUID strings from a
 * `driver: "plugin"` environment `driverConfig`.
 */
export function collectPluginDriverSecretRefs(
  driverConfig: Record<string, unknown>,
  configSchema?: Record<string, unknown> | null,
): Array<{ secretId: string; configPath: string; versionSelector?: SecretVersionSelector }> {
  const refsByPath = new Map<
    string,
    { secretId: string; configPath: string; versionSelector?: SecretVersionSelector }
  >();
  function walkDriver(value: unknown, path: string): void {
    const normalizedPath = path || "$";
    const binding = parseSecretRefBinding(value);
    if (binding) {
      refsByPath.set(normalizedPath, {
        secretId: binding.secretId,
        configPath: normalizedPath,
        versionSelector: binding.version ?? "latest",
      });
      return;
    }
    if (typeof value === "string") {
      const uriMatch = PLUGIN_SECRET_URI_RE.exec(value.trim());
      if (uriMatch) {
        const rawVer = uriMatch[2];
        const versionSelector: SecretVersionSelector =
          rawVer && rawVer !== "latest" ? Number(rawVer) : "latest";
        refsByPath.set(normalizedPath, {
          secretId: uriMatch[1]!,
          configPath: normalizedPath,
          versionSelector,
        });
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walkDriver(item, path ? `${path}.${index}` : String(index)));
      return;
    }
    if (!isPlainRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      walkDriver(child, path ? `${path}.${key}` : key);
    }
  }
  walkDriver(driverConfig, "");

  if (configSchema) {
    for (const schemaPath of collectSecretRefPaths(configSchema)) {
      if (refsByPath.has(schemaPath)) continue;
      const current = readConfigValueAtPath(driverConfig, schemaPath);
      if (typeof current === "string" && isUuidSecretRef(current.trim())) {
        refsByPath.set(schemaPath, {
          secretId: current.trim(),
          configPath: schemaPath,
          versionSelector: "latest",
        });
      }
    }
  }

  return [...refsByPath.values()];
}

export async function collectPluginEnvironmentSecretRefs(
  db: Db,
  config: {
    pluginKey: string;
    driverKey: string;
    driverConfig?: Record<string, unknown> | null;
  },
): Promise<Array<{ secretId: string; configPath: string; versionSelector?: SecretVersionSelector }>> {
  let configSchema: Record<string, unknown> | null = null;
  try {
    const [pluginRow] = await db
      .select({ manifestJson: plugins.manifestJson, status: plugins.status })
      .from(plugins)
      .where(eq(plugins.pluginKey, config.pluginKey))
      .limit(1);
    if (pluginRow && pluginRow.status !== "uninstalled") {
      const driver = pluginRow.manifestJson?.environmentDrivers?.find(
        (candidate) => candidate.driverKey === config.driverKey,
      );
      if (isPlainRecord(driver?.configSchema)) {
        configSchema = driver.configSchema;
      }
    }
  } catch {
    // Fall back to explicit binding/URI extraction when an isolated test mock omits the plugins table.
  }
  return collectPluginDriverSecretRefs(config.driverConfig ?? {}, configSchema);
}

// ---------------------------------------------------------------------------
// Handler factory
// ---------------------------------------------------------------------------

export interface PluginSecretsResolveParams {
  /** Shared secret reference object from company-scoped plugin config. */
  secretRef: string | EnvSecretRefBinding;
  /** Authorized company context for this worker invocation. */
  companyId?: string;
  /** Config path that produced this ref. Required when a secret appears in multiple paths. */
  configPath?: string;
  actorType?: "agent" | "user" | "system" | "plugin";
  actorId?: string | null;
  issueId?: string | null;
  heartbeatRunId?: string | null;
}

export interface PluginSecretsHandlerOptions {
  db: Db;
  pluginId: string;
}

export interface PluginSecretsService {
  resolve(params: PluginSecretsResolveParams): Promise<string>;
}

function createRateLimiter(maxAttempts: number, windowMs: number) {
  const attempts = new Map<string, number[]>();

  return {
    check(key: string): boolean {
      const now = Date.now();
      const windowStart = now - windowMs;
      const existing = (attempts.get(key) ?? []).filter((ts) => ts > windowStart);
      if (existing.length >= maxAttempts) return false;
      existing.push(now);
      attempts.set(key, existing);
      return true;
    },
  };
}

export function createPluginSecretsHandler(
  options: PluginSecretsHandlerOptions,
): PluginSecretsService {
  const { db, pluginId } = options;
  const rateLimiter = createRateLimiter(30, 60_000);

  async function lookupBinding(input: {
    companyId: string;
    secretId: string;
    versionSelector: SecretVersionSelector;
    configPath?: string;
  }) {
    const conditions = [
      eq(companySecretBindings.companyId, input.companyId),
      eq(companySecretBindings.targetType, "plugin"),
      eq(companySecretBindings.targetId, pluginId),
      eq(companySecretBindings.secretId, input.secretId),
    ];
    if (input.configPath) {
      conditions.push(eq(companySecretBindings.configPath, input.configPath));
    }
    const rows = await db
      .select()
      .from(companySecretBindings)
      .where(and(...conditions));
    const matchingVersion = rows.filter(
      (row) => row.versionSelector === String(input.versionSelector),
    );
    if (matchingVersion.length > 0) {
      return matchingVersion;
    }

    // Plugin environment drivers (`driver: "plugin"`, e.g. `byoc-computer`) bind
    // their `driverConfig` secret references to `{ targetType: "environment", targetId: environment.id }`.
    // Allow the owning plugin worker (and never any other plugin) to resolve those bindings.
    const envConditions = [
      eq(companySecretBindings.companyId, input.companyId),
      eq(companySecretBindings.targetType, "environment"),
      eq(companySecretBindings.secretId, input.secretId),
    ];
    if (input.configPath) {
      envConditions.push(eq(companySecretBindings.configPath, input.configPath));
    }
    const envBindingRows = (
      await db
        .select()
        .from(companySecretBindings)
        .where(and(...envConditions))
    ).filter(
      (row) =>
        row.versionSelector === String(input.versionSelector) &&
        isUuidSecretRef(row.targetId),
    );
    if (envBindingRows.length === 0) {
      return [];
    }

    const [pluginRow] = await db
      .select({ pluginKey: plugins.pluginKey })
      .from(plugins)
      .where(eq(plugins.id, pluginId))
      .limit(1);
    if (!pluginRow?.pluginKey) {
      return [];
    }

    const envIds = [...new Set(envBindingRows.map((row) => row.targetId))];
    const ownedEnvs = await db
      .select({ id: environments.id, driver: environments.driver, config: environments.config })
      .from(environments)
      .where(inArray(environments.id, envIds));
    const ownedEnvIds = new Set(
      ownedEnvs
        .filter(
          (env) =>
            env.driver === "plugin" &&
            isPlainRecord(env.config) &&
            env.config.pluginKey === pluginRow.pluginKey,
        )
        .map((env) => env.id),
    );

    const ownedBindings = envBindingRows.filter((row) => ownedEnvIds.has(row.targetId));
    if (ownedBindings.length <= 1) {
      return ownedBindings;
    }
    // Multiple environments owned by the same plugin in the same company may share one
    // secret at the same `configPath`; collapse identical `(configPath, versionSelector)`
    // bindings while still rejecting genuinely ambiguous multi-path lookups.
    const byConfigPath = new Map<string, (typeof ownedBindings)[number]>();
    for (const row of ownedBindings) {
      if (!byConfigPath.has(row.configPath)) {
        byConfigPath.set(row.configPath, row);
      }
    }
    return [...byConfigPath.values()];
  }

  return {
    async resolve(params: PluginSecretsResolveParams): Promise<string> {
      if (typeof params.secretRef === "string") {
        throw invalidSecretRef(params.secretRef.trim() || "<empty>");
      }

      const bindingRef = parseSecretRefBinding(params.secretRef);
      if (!bindingRef) throw invalidSecretRef(params.secretRef);

      const companyId = requireCompanyId(params.companyId);

      if (!rateLimiter.check(`${companyId}:${pluginId}`)) {
        const err = new Error("Rate limit exceeded for secret resolution");
        err.name = "RateLimitExceededError";
        throw err;
      }

      const versionSelector = bindingRef.version ?? "latest";
      const bindings = await lookupBinding({
        companyId,
        secretId: bindingRef.secretId,
        versionSelector,
        configPath: params.configPath,
      });

      if (bindings.length === 0) {
        throw unprocessable(
          `Secret is not bound to plugin:${pluginId}${params.configPath ? ` at ${params.configPath}` : ""}`,
          { code: "binding_missing" },
        );
      }
      if (bindings.length > 1) {
        throw unprocessable(
          "Plugin secret reference is ambiguous; pass configPath when resolving this secret",
          { code: "binding_ambiguous" },
        );
      }

      const binding = bindings[0]!;
      return secretService(db).resolveSecretValue(companyId, bindingRef.secretId, versionSelector, {
        bindingContext: {
          consumerType: binding.targetType === "environment" ? "environment" : "plugin",
          consumerId: binding.targetType === "environment" ? binding.targetId : pluginId,
          configPath: binding.configPath,
          actorType: params.actorType ?? "plugin",
          actorId: params.actorId ?? pluginId,
          issueId: params.issueId ?? null,
          heartbeatRunId: params.heartbeatRunId ?? null,
          pluginId,
        },
        accessContext: {
          consumerType: "plugin_worker",
          consumerId: pluginId,
          configPath: binding.configPath,
          actorType: params.actorType ?? "plugin",
          actorId: params.actorId ?? pluginId,
          issueId: params.issueId ?? null,
          heartbeatRunId: params.heartbeatRunId ?? null,
          pluginId,
        },
      });
    },
  };
}
