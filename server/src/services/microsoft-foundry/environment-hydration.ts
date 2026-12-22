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
): Promise<{ responsibleUserId: string | null; agentId: string | null }> {
  if (!heartbeatRunId) {
    return { responsibleUserId: null, agentId: null };
  }
  const [run] = await db
    .select({
      responsibleUserId: heartbeatRuns.responsibleUserId,
      agentId: heartbeatRuns.agentId,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, companyId),
        eq(heartbeatRuns.id, heartbeatRunId),
      ),
    )
    .limit(1);
  return {
    responsibleUserId: run?.responsibleUserId ?? null,
    agentId: run?.agentId ?? null,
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

  const userId = input.actor?.userId ?? null;
  const agentId = input.actor?.agentId ?? null;
  const authorized = await authorizeCompanyMicrosoftFoundryConnection(
    input.db,
    {
      companyId: input.companyId,
      connectionId,
      userId,
      agentId,
      allowSystemSharedWithoutUser: !userId,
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
 * Connection-owned fields (`projectEndpoint`, `authMode`, `tenantId`,
 * `clientId`, `aksResourceId`, `blobContainerUrl`, and the active secret) are
 * authoritatively overwritten from the authorized connection so a caller can
 * never override `projectEndpoint` to exfiltrate credentials and stale fields
 * from a previously selected connection never survive.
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
    if (input.accessContext?.actorType === "user") {
      userId = input.accessContext.actorId;
    } else if (input.accessContext?.actorType === "agent") {
      agentId = input.accessContext.actorId;
      const runIdentity = await resolveRunIdentity(
        input.db,
        input.companyId,
        input.accessContext.heartbeatRunId,
      );
      userId = runIdentity.responsibleUserId;
      allowSystemSharedWithoutUser = !userId;
    } else {
      allowSystemSharedWithoutUser = true;
    }
  } else {
    const runIdentity = await resolveRunIdentity(
      input.db,
      input.companyId,
      input.runtimeContext?.heartbeatRunId,
    );
    userId = runIdentity.responsibleUserId;
    agentId = runIdentity.agentId;
    allowSystemSharedWithoutUser = !userId;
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
          : "system",
      actorId:
        input.mode === "probe"
          ? (input.accessContext?.actorId ?? "environment-probe-config")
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
