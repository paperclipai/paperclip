import { and, eq } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import type { MicrosoftFoundryConnectionConfig } from "@paperclipai/shared";
import { unprocessable } from "../../errors.js";
import { isUuidSecretRef } from "../json-schema-secret-refs.js";
import {
  authorizeCompanyMicrosoftFoundryConnection,
  resolveCompanyMicrosoftFoundryConnection,
  type AuthorizedCompanyMicrosoftFoundryConnection,
} from "./connection-resolver.js";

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
  actorUserId?: string | null;
  probeMode?: boolean;
  readOnlyInspection?: boolean;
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
  const trimmedRunId =
    typeof heartbeatRunId === "string" ? heartbeatRunId.trim() : "";
  if (!trimmedRunId) {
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
  const connectionId = readLinkedFoundryConnectionId(
    input.provider,
    input.config,
  );
  if (!connectionId) return input.config;

  const userId =
    typeof input.actor?.userId === "string" && input.actor.userId.trim()
      ? input.actor.userId.trim()
      : null;
  const agentId =
    typeof input.actor?.agentId === "string" && input.actor.agentId.trim()
      ? input.actor.agentId.trim()
      : null;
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

  const next = overwriteConnectionOwnedFields(input.config, authorized);
  delete next.apiKey;
  delete next.clientSecret;
  return next;
}

/**
 * Authorizes and hydrates a linked Microsoft Foundry connection for sandbox
 * environment probes, runtime execution, and orphan lease cleanup.
 *
 * Security invariant: never grants anonymous access when neither an authorized
 * operator probe (`mode === "probe"` with valid `accessContext`, or
 * `runtimeContext.probeMode === true` with an authenticated `actorUserId`) nor
 * a verified database `heartbeatRunId` is present.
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
  const connectionId = readLinkedFoundryConnectionId(
    input.provider,
    input.config,
  );
  if (!connectionId) return input.config;

  let userId: string | null = null;
  let agentId: string | null = null;
  let allowSystemSharedWithoutUser = false;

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
    const runIdentity = await resolveRunIdentity(
      input.db,
      input.companyId,
      input.runtimeContext?.heartbeatRunId,
    );
    const probeActorUserId =
      input.runtimeContext?.probeMode === true &&
      typeof input.runtimeContext.actorUserId === "string" &&
      input.runtimeContext.actorUserId.trim().length > 0
        ? input.runtimeContext.actorUserId.trim()
        : null;

    if (runIdentity.foundRun) {
      userId = runIdentity.responsibleUserId;
      agentId = runIdentity.agentId;
      allowSystemSharedWithoutUser = !userId;
    } else if (probeActorUserId) {
      userId = probeActorUserId;
      allowSystemSharedWithoutUser = false;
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
      },
    );
    const next = overwriteConnectionOwnedFields(input.config, authorized);
    delete next.apiKey;
    delete next.clientSecret;
    return next;
  }

  const isOperatorProbe =
    input.mode === "probe" || input.runtimeContext?.probeMode === true;

  const resolved = await resolveCompanyMicrosoftFoundryConnection(input.db, {
    companyId: input.companyId,
    connectionId,
    userId,
    agentId,
    allowSystemSharedWithoutUser,
    audit: {
      responsibleUserId: userId,
      actorType:
        input.mode === "probe"
          ? (input.accessContext?.actorType ?? "system")
          : isOperatorProbe && userId
            ? "user"
            : "system",
      actorId:
        input.mode === "probe"
          ? (input.accessContext?.actorId ?? "environment-probe-config")
          : isOperatorProbe && userId
            ? userId
            : (input.runtimeContext?.consumerId ?? "environment"),
      issueId: input.runtimeContext?.issueId ?? null,
      heartbeatRunId:
        input.mode === "probe"
          ? (input.accessContext?.heartbeatRunId ?? null)
          : (input.runtimeContext?.heartbeatRunId ?? null),
    },
  });

  const next = overwriteConnectionOwnedFields(input.config, resolved);
  if (resolved.config.authMode === "api_key") {
    next.apiKey = resolved.credentialValue;
    delete next.clientSecret;
  } else {
    next.clientSecret = resolved.credentialValue;
    delete next.apiKey;
  }
  return next;
}
