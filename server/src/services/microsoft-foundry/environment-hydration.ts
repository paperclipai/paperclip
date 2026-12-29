import { and, eq } from "drizzle-orm";
import {
  environmentLeases,
  environments,
  heartbeatRuns,
  sandboxCreationOperations,
  type Db,
} from "@paperclipai/db";
import type { MicrosoftFoundryConnectionConfig } from "@paperclipai/shared";
import { unprocessable } from "../../errors.js";
import { isUuidSecretRef } from "../json-schema-secret-refs.js";
import {
  authorizeCompanyMicrosoftFoundryConnection,
  resolveCompanyMicrosoftFoundryConnection,
  type AuthorizedCompanyMicrosoftFoundryConnection,
} from "./connection-resolver.js";

/**
 * Host-internal field stamped on saved `azure-foundry` environment configs at
 * authenticated write time. Never accepted from client input, never sent to the
 * sandbox plugin worker, and stripped before API read responses.
 */
export const FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY =
  "foundryConnectionBoundByUserId";

export interface FoundryEnvironmentProbeAccessContext {
  actorType: "agent" | "user";
  actorId: string;
  actorSource?:
    | "local_implicit"
    | "session"
    | "board_key"
    | "agent_key"
    | "agent_jwt"
    | "mcp_oauth"
    | "cloud_tenant";
  heartbeatRunId?: string | null;
}

export interface FoundryEnvironmentRuntimeContext {
  consumerId: string;
  issueId?: string | null;
  heartbeatRunId?: string | null;
  leaseId?: string | null;
  creationOperationId?: string | null;
  readOnlyInspection?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function trimmedNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

const FOUNDRY_HOST_RESOLVED_CONNECTION_KEY = "resolvedConnection";

export function stripClientFoundryBindingAuthority<
  T extends Record<string, unknown> | null | undefined,
>(config: T): T {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return config;
  }
  const hasBoundBy = Object.prototype.hasOwnProperty.call(
    config,
    FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY,
  );
  const hasResolvedConnection = Object.prototype.hasOwnProperty.call(
    config,
    FOUNDRY_HOST_RESOLVED_CONNECTION_KEY,
  );
  if (!hasBoundBy && !hasResolvedConnection) {
    return config;
  }
  const copy = { ...config };
  delete copy[FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY];
  delete copy[FOUNDRY_HOST_RESOLVED_CONNECTION_KEY];
  return copy as T;
}

function overwriteConnectionOwnedFields(
  config: Record<string, unknown>,
  authorized: Pick<
    AuthorizedCompanyMicrosoftFoundryConnection,
    "connectionId" | "config" | "parsedEndpoint"
  >,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...config,
    connectionId: authorized.connectionId,
    projectEndpoint: authorized.parsedEndpoint.projectEndpoint,
    authMode: authorized.config.authMode,
  };
  delete next[FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY];

  const foundryCfg: MicrosoftFoundryConnectionConfig = authorized.config;

  if (
    foundryCfg.authMode === "entra_service_principal" &&
    foundryCfg.tenantId
  ) {
    next.tenantId = foundryCfg.tenantId;
  } else {
    delete next.tenantId;
  }

  if (
    foundryCfg.authMode === "entra_service_principal" &&
    foundryCfg.clientId
  ) {
    next.clientId = foundryCfg.clientId;
  } else {
    delete next.clientId;
  }

  if (foundryCfg.aksResourceId) {
    next.aksResourceId = foundryCfg.aksResourceId;
  } else {
    delete next.aksResourceId;
  }

  if (foundryCfg.blobAccountUrl && foundryCfg.blobContainer) {
    next.blobContainerUrl = `${foundryCfg.blobAccountUrl.trim().replace(/\/+$/, "")}/${foundryCfg.blobContainer.trim().replace(/^\/+/, "")}`;
  } else {
    delete next.blobContainerUrl;
  }

  return next;
}

async function resolveRunIdentity(
  db: Db,
  companyId: string,
  heartbeatRunId?: string | null,
): Promise<{
  foundRun: boolean;
  responsibleUserId: string | null;
  agentId: string | null;
}> {
  const trimmedRunId = trimmedNonEmptyString(heartbeatRunId);
  if (!trimmedRunId || !isUuidSecretRef(trimmedRunId)) {
    return { foundRun: false, responsibleUserId: null, agentId: null };
  }
  const [run] = await db
    .select({
      id: heartbeatRuns.id,
      responsibleUserId: heartbeatRuns.responsibleUserId,
      agentId: heartbeatRuns.agentId,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, companyId),
        eq(heartbeatRuns.id, trimmedRunId),
      ),
    )
    .limit(1);
  if (!run || run.id !== trimmedRunId) {
    return { foundRun: false, responsibleUserId: null, agentId: null };
  }
  return {
    foundRun: true,
    responsibleUserId: run.responsibleUserId ?? null,
    agentId: run.agentId ?? null,
  };
}

/**
 * Verifies against the database that `(companyId, connectionId)` was genuinely
 * persisted on a saved `environments` row, an `environment_leases` row, or a
 * `sandbox_creation_operations` row. Arbitrary unpersisted in-memory configs
 * never match, preventing anonymous credential hydration.
 */
async function resolvePersistedFoundryEnvironmentBinding(
  db: Db,
  input: {
    companyId: string;
    connectionId: string;
    consumerId?: string | null;
    leaseId?: string | null;
    creationOperationId?: string | null;
  },
): Promise<
  | {
      allowBoundOrganizationGrant: true;
      boundByUserId: string | null;
    }
  | undefined
> {
  const leaseId = trimmedNonEmptyString(input.leaseId);
  if (leaseId && isUuidSecretRef(leaseId)) {
    const [lease] = await db
      .select({
        id: environmentLeases.id,
        companyId: environmentLeases.companyId,
        environmentId: environmentLeases.environmentId,
        metadata: environmentLeases.metadata,
      })
      .from(environmentLeases)
      .where(
        and(
          eq(environmentLeases.id, leaseId),
          eq(environmentLeases.companyId, input.companyId),
        ),
      )
      .limit(1);
    const meta = asRecord(lease?.metadata);
    if (
      lease &&
      lease.id === leaseId &&
      lease.companyId === input.companyId &&
      meta.provider === "azure-foundry" &&
      trimmedNonEmptyString(meta.connectionId) === input.connectionId
    ) {
      let boundByUserId = trimmedNonEmptyString(
        meta[FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY],
      );
      if (!boundByUserId && lease.environmentId) {
        const [env] = await db
          .select({
            id: environments.id,
            driver: environments.driver,
            config: environments.config,
          })
          .from(environments)
          .where(eq(environments.id, lease.environmentId))
          .limit(1);
        const envCfg = asRecord(env?.config);
        if (
          env &&
          env.driver === "sandbox" &&
          envCfg.provider === "azure-foundry" &&
          trimmedNonEmptyString(envCfg.connectionId) === input.connectionId
        ) {
          boundByUserId = trimmedNonEmptyString(
            envCfg[FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY],
          );
        }
      }
      return { allowBoundOrganizationGrant: true, boundByUserId };
    }
  }

  const creationOpId = trimmedNonEmptyString(input.creationOperationId);
  if (creationOpId && isUuidSecretRef(creationOpId)) {
    const [op] = await db
      .select({
        id: sandboxCreationOperations.id,
        companyId: sandboxCreationOperations.companyId,
        config: sandboxCreationOperations.config,
      })
      .from(sandboxCreationOperations)
      .where(
        and(
          eq(sandboxCreationOperations.id, creationOpId),
          eq(sandboxCreationOperations.companyId, input.companyId),
        ),
      )
      .limit(1);
    const opCfg = asRecord(op?.config);
    if (
      op &&
      op.id === creationOpId &&
      op.companyId === input.companyId &&
      opCfg.provider === "azure-foundry" &&
      trimmedNonEmptyString(opCfg.connectionId) === input.connectionId
    ) {
      return {
        allowBoundOrganizationGrant: true,
        boundByUserId: trimmedNonEmptyString(
          opCfg[FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY],
        ),
      };
    }
  }

  const envId = trimmedNonEmptyString(input.consumerId);
  if (envId && isUuidSecretRef(envId)) {
    const [env] = await db
      .select({
        id: environments.id,
        driver: environments.driver,
        config: environments.config,
      })
      .from(environments)
      .where(eq(environments.id, envId))
      .limit(1);
    const envCfg = asRecord(env?.config);
    if (
      env &&
      env.id === envId &&
      env.driver === "sandbox" &&
      envCfg.provider === "azure-foundry" &&
      trimmedNonEmptyString(envCfg.connectionId) === input.connectionId
    ) {
      return {
        allowBoundOrganizationGrant: true,
        boundByUserId: trimmedNonEmptyString(
          envCfg[FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY],
        ),
      };
    }
  }

  return undefined;
}

function readLinkedFoundryConnectionId(
  provider: string,
  config: Record<string, unknown>,
): string | null {
  if (provider !== "azure-foundry") return null;
  if (config.connectionId === undefined || config.connectionId === null) {
    return null;
  }
  const trimmed =
    typeof config.connectionId === "string" ? config.connectionId.trim() : "";
  if (!trimmed) return null;
  if (!isUuidSecretRef(trimmed)) {
    throw unprocessable(
      "Linked Microsoft Foundry connectionId must be a valid UUID.",
    );
  }
  return trimmed;
}

export function stampPersistedFoundryBindingAuthority(
  persistedConfig: Record<string, unknown>,
  options: {
    provider: string;
    actorUserId?: string | null;
    previousPersistedConfig?: Record<string, unknown> | null;
  },
): Record<string, unknown> {
  const clean = stripClientFoundryBindingAuthority(persistedConfig);
  const connectionId = readLinkedFoundryConnectionId(options.provider, clean);
  if (!connectionId) return clean;

  const actorUserId = trimmedNonEmptyString(options.actorUserId);
  const prevCfg = asRecord(options.previousPersistedConfig);
  const preservedUserId =
    trimmedNonEmptyString(prevCfg.connectionId) === connectionId
      ? trimmedNonEmptyString(prevCfg[FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY])
      : null;
  const boundByUserId = actorUserId ?? preservedUserId;
  if (!boundByUserId) return clean;

  return {
    ...clean,
    [FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY]: boundByUserId,
  };
}

/**
 * Authorizes a linked Microsoft Foundry connection before persisting an
 * `azure-foundry` sandbox environment and overwrites connection-owned fields so
 * caller-supplied endpoints or stale secrets cannot override the connection.
 */
export async function hydrateAzureFoundryEnvironmentConfigForPersistence(input: {
  db: Db;
  companyId: string;
  provider: string;
  config: Record<string, unknown>;
  actor?: { userId?: string | null; agentId?: string | null };
}): Promise<Record<string, unknown>> {
  const cleanConfig = stripClientFoundryBindingAuthority(input.config);
  const connectionId = readLinkedFoundryConnectionId(
    input.provider,
    cleanConfig,
  );
  if (!connectionId) return cleanConfig;

  const userId = trimmedNonEmptyString(input.actor?.userId);
  const agentId = trimmedNonEmptyString(input.actor?.agentId);
  const authorized = await authorizeCompanyMicrosoftFoundryConnection(
    input.db,
    {
      companyId: input.companyId,
      connectionId,
      userId,
      agentId,
      allowSystemSharedWithoutUser: false,
    },
  );

  const next = overwriteConnectionOwnedFields(cleanConfig, authorized);
  delete next.apiKey;
  delete next.clientSecret;
  return next;
}

/**
 * Attaches an ephemeral host-only validation hint (`resolvedConnection.credentialBound`)
 * strictly after `hydrateAzureFoundryEnvironmentConfigForPersistence` has authorized
 * the linked Microsoft Foundry connection and verified its active credential grant
 * in the database. Never persisted on `environments.config`.
 */
export function withPersistedFoundryConnectionValidationHint(
  provider: string,
  hydratedForPersistence: Record<string, unknown>,
): Record<string, unknown> {
  const connectionId = readLinkedFoundryConnectionId(
    provider,
    hydratedForPersistence,
  );
  if (!connectionId) return hydratedForPersistence;
  return {
    ...hydratedForPersistence,
    [FOUNDRY_HOST_RESOLVED_CONNECTION_KEY]: { credentialBound: true },
  };
}

/**
 * Authorizes and hydrates a linked Microsoft Foundry connection for sandbox
 * environment draft probes, runtime execution, saved-environment probes /
 * qualification, and lease / creation-recovery cleanup.
 *
 * Security invariants:
 * - Unsaved draft `mode === "probe"` requires an authenticated `accessContext`
 *   (`user` or live `agent` run); anonymous draft probes fail closed (`403`).
 * - Live agent task runs (`heartbeatRunId` matching `heartbeat_runs`) enforce
 *   full run `agentId` + `responsibleUserId` connection authorization.
 * - Non-run operations (`POST /environments/:id/probe`, `qualifyAgentRunner`,
 *   `sandboxBinding`, probe/reusable lease release/destroy, orphan cleanup)
 *   only hydrate when `(companyId, connectionId)` is verified against a
 *   persisted `environments`, `environment_leases`, or
 *   `sandbox_creation_operations` database row; unpersisted in-memory configs
 *   fail closed (`403`).
 */
export async function hydrateAzureFoundryLinkedConnectionConfig(input: {
  db: Db;
  companyId: string;
  provider: string;
  config: Record<string, unknown>;
  mode: "probe" | "runtime" | "cleanup";
  accessContext?: FoundryEnvironmentProbeAccessContext;
  runtimeContext?: FoundryEnvironmentRuntimeContext;
}): Promise<Record<string, unknown>> {
  const cleanConfig = stripClientFoundryBindingAuthority(input.config);
  const connectionId = readLinkedFoundryConnectionId(
    input.provider,
    cleanConfig,
  );
  if (!connectionId) return cleanConfig;

  let userId: string | null = null;
  let agentId: string | null = null;
  let allowSystemSharedWithoutUser = false;
  let persistedEnvironmentBinding:
    | {
        allowBoundOrganizationGrant: true;
        boundByUserId: string | null;
      }
    | undefined;

  if (input.mode === "probe") {
    if (
      input.accessContext?.actorType === "user" &&
      input.accessContext.actorId.trim()
    ) {
      userId = input.accessContext.actorId.trim();
    } else if (
      input.accessContext?.actorType === "agent" &&
      input.accessContext.actorId.trim()
    ) {
      agentId = input.accessContext.actorId.trim();
      const runIdentity = await resolveRunIdentity(
        input.db,
        input.companyId,
        input.accessContext.heartbeatRunId,
      );
      if (runIdentity.foundRun) {
        userId = runIdentity.responsibleUserId;
        allowSystemSharedWithoutUser = !userId;
      }
    }
  } else {
    const requestedRunId = trimmedNonEmptyString(
      input.runtimeContext?.heartbeatRunId,
    );
    if (requestedRunId) {
      const runIdentity = await resolveRunIdentity(
        input.db,
        input.companyId,
        requestedRunId,
      );
      if (runIdentity.foundRun) {
        userId = runIdentity.responsibleUserId;
        agentId = runIdentity.agentId;
        allowSystemSharedWithoutUser = !userId;
      } else if (input.runtimeContext?.creationOperationId) {
        // Ad-hoc probe sandbox creation operations carry a synthetic runId UUID
        // rather than a `heartbeat_runs` row; verify the persisted creation
        // operation row in DB instead.
        persistedEnvironmentBinding =
          await resolvePersistedFoundryEnvironmentBinding(input.db, {
            companyId: input.companyId,
            connectionId,
            consumerId: input.runtimeContext.consumerId,
            leaseId: input.runtimeContext.leaseId,
            creationOperationId: input.runtimeContext.creationOperationId,
          });
      }
    } else {
      persistedEnvironmentBinding =
        await resolvePersistedFoundryEnvironmentBinding(input.db, {
          companyId: input.companyId,
          connectionId,
          consumerId: input.runtimeContext?.consumerId,
          leaseId: input.runtimeContext?.leaseId,
          creationOperationId: input.runtimeContext?.creationOperationId,
        });
    }
  }

  if (input.mode === "runtime" && input.runtimeContext?.readOnlyInspection) {
    const authorized = await authorizeCompanyMicrosoftFoundryConnection(
      input.db,
      {
        companyId: input.companyId,
        connectionId,
        userId,
        agentId,
        allowSystemSharedWithoutUser,
        persistedEnvironmentBinding,
      },
    );
    const next = overwriteConnectionOwnedFields(cleanConfig, authorized);
    delete next.apiKey;
    delete next.clientSecret;
    return next;
  }

  const auditUserId =
    userId ?? persistedEnvironmentBinding?.boundByUserId ?? null;

  const resolved = await resolveCompanyMicrosoftFoundryConnection(input.db, {
    companyId: input.companyId,
    connectionId,
    userId,
    agentId,
    allowSystemSharedWithoutUser,
    persistedEnvironmentBinding,
    audit: {
      responsibleUserId: auditUserId,
      actorType:
        input.mode === "probe"
          ? (input.accessContext?.actorType ?? "system")
          : "system",
      actorId:
        input.mode === "probe"
          ? (input.accessContext?.actorId ?? "environment-probe-config")
          : (input.runtimeContext?.consumerId ?? "environment"),
      issueId: input.runtimeContext?.issueId ?? null,
      heartbeatRunId:
        input.mode === "probe"
          ? (input.accessContext?.heartbeatRunId ?? null)
          : userId || allowSystemSharedWithoutUser
            ? (input.runtimeContext?.heartbeatRunId ?? null)
            : null,
    },
  });

  const next = overwriteConnectionOwnedFields(cleanConfig, resolved);
  if (resolved.config.authMode === "api_key") {
    next.apiKey = resolved.credentialValue;
    delete next.clientSecret;
  } else {
    next.clientSecret = resolved.credentialValue;
    delete next.apiKey;
  }
  return next;
}
