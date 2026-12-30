import { and, eq } from "drizzle-orm";
import {
  environmentLeases,
  environments,
  heartbeatRuns,
  sandboxCreationOperations,
  type Db,
} from "@paperclipai/db";
import type { AwsAgentCoreConnectionConfig } from "@paperclipai/shared";
import { unprocessable } from "../../errors.js";
import { isUuidSecretRef } from "../json-schema-secret-refs.js";
import {
  hydrateAzureFoundryEnvironmentConfigForPersistence,
  hydrateAzureFoundryLinkedConnectionConfig,
  stampPersistedFoundryBindingAuthority,
  withPersistedFoundryConnectionValidationHint,
  type FoundryEnvironmentProbeAccessContext,
  type FoundryEnvironmentRuntimeContext,
} from "../microsoft-foundry/environment-hydration.js";
import {
  authorizeCompanyAwsAgentCoreConnection,
  resolveCompanyAwsAgentCoreConnection,
  type AuthorizedCompanyAwsAgentCoreConnection,
} from "./connection-resolver.js";
import { DEFAULT_AWS_STS_LAUNCH_MIN_REMAINING_MS } from "./sts-credential-cache.js";

/**
 * Host-internal field stamped on saved `aws-agentcore` environment configs at
 * authenticated write time. Never accepted from client input, never sent to the
 * sandbox plugin worker, and stripped before API read responses.
 */
export const AWS_CONNECTION_BOUND_BY_USER_ID_KEY = "awsConnectionBoundByUserId";
const AWS_HOST_RESOLVED_CONNECTION_KEY = "resolvedConnection";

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

export function stripClientAwsBindingAuthority<
  T extends Record<string, unknown> | null | undefined,
>(config: T): T {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return config;
  }
  const hasBoundBy = Object.prototype.hasOwnProperty.call(
    config,
    AWS_CONNECTION_BOUND_BY_USER_ID_KEY,
  );
  const hasResolvedConnection = Object.prototype.hasOwnProperty.call(
    config,
    AWS_HOST_RESOLVED_CONNECTION_KEY,
  );
  if (!hasBoundBy && !hasResolvedConnection) {
    return config;
  }
  const copy = { ...config };
  delete copy[AWS_CONNECTION_BOUND_BY_USER_ID_KEY];
  delete copy[AWS_HOST_RESOLVED_CONNECTION_KEY];
  return copy as T;
}

function overwriteAwsConnectionOwnedFields(
  config: Record<string, unknown>,
  authorized: Pick<
    AuthorizedCompanyAwsAgentCoreConnection,
    "connectionId" | "config"
  >,
): Record<string, unknown> {
  const awsCfg: AwsAgentCoreConnectionConfig = authorized.config;
  const requestedAuthMode = trimmedNonEmptyString(config.authMode);
  const effectiveAuthMode =
    requestedAuthMode === "launcher_token" || requestedAuthMode === "bearer_token"
      ? requestedAuthMode
      : "aws_sigv4";

  const next: Record<string, unknown> = {
    ...config,
    connectionId: authorized.connectionId,
    region: awsCfg.region,
    authMode: effectiveAuthMode,
  };
  delete next[AWS_CONNECTION_BOUND_BY_USER_ID_KEY];

  if (awsCfg.eksClusterArn) {
    next.eksClusterArn = awsCfg.eksClusterArn;
  } else {
    delete next.eksClusterArn;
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

async function resolvePersistedAwsEnvironmentBinding(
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
      meta.provider === "aws-agentcore" &&
      trimmedNonEmptyString(meta.connectionId) === input.connectionId
    ) {
      let boundByUserId = trimmedNonEmptyString(
        meta[AWS_CONNECTION_BOUND_BY_USER_ID_KEY],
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
          envCfg.provider === "aws-agentcore" &&
          trimmedNonEmptyString(envCfg.connectionId) === input.connectionId
        ) {
          boundByUserId = trimmedNonEmptyString(
            envCfg[AWS_CONNECTION_BOUND_BY_USER_ID_KEY],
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
      opCfg.provider === "aws-agentcore" &&
      trimmedNonEmptyString(opCfg.connectionId) === input.connectionId
    ) {
      return {
        allowBoundOrganizationGrant: true,
        boundByUserId: trimmedNonEmptyString(
          opCfg[AWS_CONNECTION_BOUND_BY_USER_ID_KEY],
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
      envCfg.provider === "aws-agentcore" &&
      trimmedNonEmptyString(envCfg.connectionId) === input.connectionId
    ) {
      return {
        allowBoundOrganizationGrant: true,
        boundByUserId: trimmedNonEmptyString(
          envCfg[AWS_CONNECTION_BOUND_BY_USER_ID_KEY],
        ),
      };
    }
  }

  return undefined;
}

function readLinkedAwsConnectionId(
  provider: string,
  config: Record<string, unknown>,
): string | null {
  if (provider !== "aws-agentcore") return null;
  if (config.connectionId === undefined || config.connectionId === null) {
    return null;
  }
  const trimmed =
    typeof config.connectionId === "string" ? config.connectionId.trim() : "";
  if (!trimmed) return null;
  if (!isUuidSecretRef(trimmed)) {
    throw unprocessable(
      "Linked AWS Bedrock & AgentCore connectionId must be a valid UUID.",
    );
  }
  return trimmed;
}

export function stampPersistedAwsBindingAuthority(
  persistedConfig: Record<string, unknown>,
  options: {
    provider: string;
    actorUserId?: string | null;
    previousPersistedConfig?: Record<string, unknown> | null;
  },
): Record<string, unknown> {
  const clean = stripClientAwsBindingAuthority(persistedConfig);
  const connectionId = readLinkedAwsConnectionId(options.provider, clean);
  if (!connectionId) return clean;

  const actorUserId = trimmedNonEmptyString(options.actorUserId);
  const prevCfg = asRecord(options.previousPersistedConfig);
  const preservedUserId =
    trimmedNonEmptyString(prevCfg.connectionId) === connectionId
      ? trimmedNonEmptyString(prevCfg[AWS_CONNECTION_BOUND_BY_USER_ID_KEY])
      : null;
  const boundByUserId = actorUserId ?? preservedUserId;
  if (!boundByUserId) return clean;

  return {
    ...clean,
    [AWS_CONNECTION_BOUND_BY_USER_ID_KEY]: boundByUserId,
  };
}

export async function hydrateAwsAgentCoreEnvironmentConfigForPersistence(input: {
  db: Db;
  companyId: string;
  provider: string;
  config: Record<string, unknown>;
  actor?: { userId?: string | null; agentId?: string | null };
}): Promise<Record<string, unknown>> {
  const cleanConfig = stripClientAwsBindingAuthority(input.config);
  const connectionId = readLinkedAwsConnectionId(input.provider, cleanConfig);
  if (!connectionId) return cleanConfig;

  const userId = trimmedNonEmptyString(input.actor?.userId);
  const agentId = trimmedNonEmptyString(input.actor?.agentId);
  const authorized = await authorizeCompanyAwsAgentCoreConnection(input.db, {
    companyId: input.companyId,
    connectionId,
    userId,
    agentId,
    allowSystemSharedWithoutUser: false,
  });

  const next = overwriteAwsConnectionOwnedFields(cleanConfig, authorized);
  delete next.accessKeyId;
  delete next.secretAccessKey;
  delete next.sessionToken;
  return next;
}

export function withPersistedAwsConnectionValidationHint(
  provider: string,
  hydratedForPersistence: Record<string, unknown>,
): Record<string, unknown> {
  const connectionId = readLinkedAwsConnectionId(
    provider,
    hydratedForPersistence,
  );
  if (!connectionId) return hydratedForPersistence;
  return {
    ...hydratedForPersistence,
    [AWS_HOST_RESOLVED_CONNECTION_KEY]: { credentialBound: true },
  };
}

export async function hydrateAwsAgentCoreLinkedConnectionConfig(input: {
  db: Db;
  companyId: string;
  provider: string;
  config: Record<string, unknown>;
  mode: "probe" | "runtime" | "cleanup";
  accessContext?: FoundryEnvironmentProbeAccessContext;
  runtimeContext?: FoundryEnvironmentRuntimeContext;
}): Promise<Record<string, unknown>> {
  const cleanConfig = stripClientAwsBindingAuthority(input.config);
  const connectionId = readLinkedAwsConnectionId(input.provider, cleanConfig);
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
        persistedEnvironmentBinding =
          await resolvePersistedAwsEnvironmentBinding(input.db, {
            companyId: input.companyId,
            connectionId,
            consumerId: input.runtimeContext.consumerId,
            leaseId: input.runtimeContext.leaseId,
            creationOperationId: input.runtimeContext.creationOperationId,
          });
      }
    } else {
      persistedEnvironmentBinding = await resolvePersistedAwsEnvironmentBinding(
        input.db,
        {
          companyId: input.companyId,
          connectionId,
          consumerId: input.runtimeContext?.consumerId,
          leaseId: input.runtimeContext?.leaseId,
          creationOperationId: input.runtimeContext?.creationOperationId,
        },
      );
    }
  }

  if (input.mode === "runtime" && input.runtimeContext?.readOnlyInspection) {
    const authorized = await authorizeCompanyAwsAgentCoreConnection(input.db, {
      companyId: input.companyId,
      connectionId,
      userId,
      agentId,
      allowSystemSharedWithoutUser,
      persistedEnvironmentBinding,
    });
    const next = overwriteAwsConnectionOwnedFields(cleanConfig, authorized);
    delete next.accessKeyId;
    delete next.secretAccessKey;
    delete next.sessionToken;
    return next;
  }

  const auditUserId =
    userId ?? persistedEnvironmentBinding?.boundByUserId ?? null;
  const resolved = await resolveCompanyAwsAgentCoreConnection(input.db, {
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

  const next = overwriteAwsConnectionOwnedFields(cleanConfig, resolved);
  const creds = await resolved.getAwsCredentials({
    minRemainingMs: DEFAULT_AWS_STS_LAUNCH_MIN_REMAINING_MS,
  });
  next.accessKeyId = creds.accessKeyId;
  next.secretAccessKey = creds.secretAccessKey;
  if (creds.sessionToken) {
    next.sessionToken = creds.sessionToken;
  } else {
    delete next.sessionToken;
  }
  return next;
}

export async function hydrateCloudSandboxLinkedConnectionConfig(input: {
  db: Db;
  companyId: string;
  provider: string;
  config: Record<string, unknown>;
  mode: "probe" | "runtime" | "cleanup";
  accessContext?: FoundryEnvironmentProbeAccessContext;
  runtimeContext?: FoundryEnvironmentRuntimeContext;
}): Promise<Record<string, unknown>> {
  const foundryHydrated = await hydrateAzureFoundryLinkedConnectionConfig(input);
  return hydrateAwsAgentCoreLinkedConnectionConfig({
    ...input,
    config: foundryHydrated,
  });
}

export async function hydrateCloudSandboxEnvironmentConfigForPersistence(input: {
  db: Db;
  companyId: string;
  provider: string;
  config: Record<string, unknown>;
  actor?: { userId?: string | null; agentId?: string | null };
}): Promise<Record<string, unknown>> {
  const foundryHydrated =
    await hydrateAzureFoundryEnvironmentConfigForPersistence(input);
  return hydrateAwsAgentCoreEnvironmentConfigForPersistence({
    ...input,
    config: foundryHydrated,
  });
}

export function withPersistedCloudSandboxConnectionValidationHint(
  provider: string,
  config: Record<string, unknown>,
): Record<string, unknown> {
  return withPersistedAwsConnectionValidationHint(
    provider,
    withPersistedFoundryConnectionValidationHint(provider, config),
  );
}

export function stampPersistedCloudSandboxBindingAuthority(
  persisted: Record<string, unknown>,
  options: {
    provider: string;
    actorUserId?: string | null;
    previousPersistedConfig?: Record<string, unknown> | null;
  },
): Record<string, unknown> {
  return stampPersistedAwsBindingAuthority(
    stampPersistedFoundryBindingAuthority(persisted, options),
    options,
  );
}
