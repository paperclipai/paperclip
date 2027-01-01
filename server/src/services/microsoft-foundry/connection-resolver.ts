import { and, eq, or } from "drizzle-orm";
import {
  type Db,
  companySecrets,
  connectionGrantMembers,
  connectionGrants,
  toolConnectionInstalls,
  toolConnections,
} from "@paperclipai/db";
import {
  aiConnectionMetadataSchema,
  buildMicrosoftFoundryPortalUrl,
  parseMicrosoftFoundryProjectEndpoint,
  type MicrosoftFoundryConnectionConfig,
  type MicrosoftFoundryConnectionSummary,
  type ParsedMicrosoftFoundryEndpoint,
} from "@paperclipai/shared";
import { forbidden, notFound, unprocessable } from "../../errors.js";
import { aiConnectionService } from "../ai-connections.js";
import {
  MicrosoftFoundryClient,
  type MicrosoftFoundryClientOptions,
} from "./client.js";
import {
  defaultEntraTokenCache,
  FOUNDRY_AGENT_TOKEN_SCOPE,
  hashSecretForTokenCache,
  type GetEntraTokenOptions,
} from "./entra-token-cache.js";

export interface AuthorizedCompanyMicrosoftFoundryConnection {
  connectionId: string;
  grantId: string;
  companyId: string;
  name: string;
  ownership: "personal" | "shared";
  config: MicrosoftFoundryConnectionConfig;
  parsedEndpoint: ParsedMicrosoftFoundryEndpoint;
  portalUrl: string;
  row: {
    connection: typeof toolConnections.$inferSelect;
    grant: typeof connectionGrants.$inferSelect;
  };
}

export interface ResolvedCompanyMicrosoftFoundryConnection
  extends AuthorizedCompanyMicrosoftFoundryConnection {
  credentialValue: string;
  client: MicrosoftFoundryClient;
  getAccessToken: (
    scope?: string,
    options?: GetEntraTokenOptions,
  ) => Promise<string>;
  getAccessTokenWithExpiry: (
    scope?: string,
    options?: GetEntraTokenOptions,
  ) => Promise<{ accessToken: string; expiresAtMs: number | null }>;
}

export interface AuthorizeMicrosoftFoundryConnectionInput {
  companyId: string;
  connectionId: string;
  grantId?: string;
  userId?: string | null;
  agentId?: string | null;
  allowUninstalledPersonal?: boolean;
  allowUninstalledShared?: boolean;
  /**
   * Explicitly permits unrestricted organization-wide shared grants when no
   * responsible user exists (for example system background runs or orphan
   * sandbox cleanup). Personal grants and audience-restricted grants still
   * fail closed when `userId` is null.
   */
  allowSystemSharedWithoutUser?: boolean;
  /**
   * Verified database binding recorded on a persisted `environments`,
   * `environment_leases`, or `sandbox_creation_operations` row. Allows an
   * active organization grant bound to that saved environment (even without a
   * live request `userId`) or the active personal grant owned by the user who
   * originally bound the connection (`boundByUserId`).
   */
  persistedEnvironmentBinding?: {
    allowBoundOrganizationGrant: boolean;
    boundByUserId?: string | null;
  };
  allowLoopbackHttpForTest?: boolean;
}

export interface ResolveMicrosoftFoundryConnectionInput
  extends AuthorizeMicrosoftFoundryConnectionInput {
  clientOptions?: MicrosoftFoundryClientOptions;
  audit?: {
    responsibleUserId: string | null;
    actorType: "user" | "agent" | "system";
    actorId: string;
    issueId?: string | null;
    heartbeatRunId?: string | null;
  };
}

export function isLoopbackFoundryEndpointAllowedForTest(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.NODE_ENV === "production") return false;
  const raw = env.PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function shouldAllowLoopback(explicitFlag?: boolean): boolean {
  if (process.env.NODE_ENV === "production") return false;
  if (explicitFlag !== undefined) return explicitFlag;
  return isLoopbackFoundryEndpointAllowedForTest();
}

function canActorUseGrant(
  grant: { kind: string; subjectUserId: string | null },
  userId: string | null | undefined,
  audience: Array<{ subjectType: string; subjectId: string }>,
  allowSystemSharedWithoutUser = false,
  persistedEnvironmentBinding?: {
    allowBoundOrganizationGrant: boolean;
    boundByUserId?: string | null;
  },
): boolean {
  if (!userId) {
    if (persistedEnvironmentBinding?.allowBoundOrganizationGrant) {
      if (grant.kind === "organization") {
        return true;
      }
      if (
        grant.kind === "user" &&
        typeof persistedEnvironmentBinding.boundByUserId === "string" &&
        persistedEnvironmentBinding.boundByUserId.trim().length > 0 &&
        grant.subjectUserId === persistedEnvironmentBinding.boundByUserId.trim()
      ) {
        return true;
      }
    }
    return (
      allowSystemSharedWithoutUser &&
      grant.kind === "organization" &&
      audience.length === 0
    );
  }
  if (grant.kind === "user") {
    return grant.subjectUserId === userId;
  }
  return (
    grant.kind === "organization" &&
    (audience.length === 0 ||
      audience.some(
        (member) =>
          member.subjectType === "user" && member.subjectId === userId,
      ))
  );
}

function mapConnectionStatus(
  connection: { enabled: boolean; status: string; healthStatus: string },
  grant: { status: string },
): MicrosoftFoundryConnectionSummary["status"] {
  if (grant.status === "revoked") return "revoked";
  if (grant.status === "expired") return "expired";
  if (
    grant.status !== "active" ||
    !connection.enabled ||
    connection.status !== "active" ||
    connection.healthStatus !== "ok"
  ) {
    return "needs_attention";
  }
  return "connected";
}

export async function listCompanyMicrosoftFoundryConnections(
  db: Db,
  input: {
    companyId: string;
    userId: string | null;
    allowSystemSharedWithoutUser?: boolean;
    allowLoopbackHttpForTest?: boolean;
  },
): Promise<MicrosoftFoundryConnectionSummary[]> {
  const allowLoopback = shouldAllowLoopback(input.allowLoopbackHttpForTest);
  const [rows, audienceRows] = await Promise.all([
    db
      .select({ connection: toolConnections, grant: connectionGrants })
      .from(toolConnections)
      .innerJoin(
        connectionGrants,
        and(
          eq(connectionGrants.companyId, toolConnections.companyId),
          eq(connectionGrants.connectionId, toolConnections.id),
        ),
      )
      .where(
        and(
          eq(toolConnections.companyId, input.companyId),
          eq(toolConnections.connectionPurpose, "ai"),
        ),
      ),
    db
      .select({
        grantId: connectionGrantMembers.grantId,
        subjectType: connectionGrantMembers.subjectType,
        subjectId: connectionGrantMembers.subjectId,
      })
      .from(connectionGrantMembers)
      .where(eq(connectionGrantMembers.companyId, input.companyId)),
  ]);

  const membersByGrantId = new Map<
    string,
    Array<{ subjectType: string; subjectId: string }>
  >();
  for (const row of audienceRows) {
    const existing = membersByGrantId.get(row.grantId);
    if (existing) existing.push(row);
    else membersByGrantId.set(row.grantId, [row]);
  }

  const summaries: MicrosoftFoundryConnectionSummary[] = [];
  for (const { connection, grant } of rows) {
    if (
      connection.companyId !== input.companyId ||
      connection.connectionPurpose !== "ai"
    ) {
      continue;
    }
    const parsedMeta = aiConnectionMetadataSchema.safeParse(
      connection.config?.ai,
    );
    if (!parsedMeta.success) continue;
    const routing = parsedMeta.data.routing;
    if (routing?.kind !== "microsoft-foundry" || !routing.foundry) continue;
    if (
      !canActorUseGrant(
        grant,
        input.userId,
        membersByGrantId.get(grant.id) ?? [],
        Boolean(input.allowSystemSharedWithoutUser),
      )
    ) {
      continue;
    }

    const parsedEndpoint = parseMicrosoftFoundryProjectEndpoint(
      routing.foundry.projectEndpoint,
      { allowLoopbackHttpForTest: allowLoopback },
    );
    if (!parsedEndpoint) continue;

    summaries.push({
      id: connection.id,
      grantId: grant.id,
      companyId: input.companyId,
      name: connection.name,
      ownership: grant.kind === "user" ? "personal" : "shared",
      status: mapConnectionStatus(connection, grant),
      projectEndpoint: parsedEndpoint.projectEndpoint,
      accountName: parsedEndpoint.accountName,
      projectName: parsedEndpoint.projectName,
      openAiBaseUrl: parsedEndpoint.openAiBaseUrl,
      portalUrl: buildMicrosoftFoundryPortalUrl({
        projectEndpoint: parsedEndpoint.projectEndpoint,
      }),
      authMode: routing.foundry.authMode,
      ...(routing.foundry.tenantId ? { tenantId: routing.foundry.tenantId } : {}),
      ...(routing.foundry.clientId ? { clientId: routing.foundry.clientId } : {}),
      ...(routing.foundry.acrLoginServer
        ? { acrLoginServer: routing.foundry.acrLoginServer }
        : {}),
      ...(routing.foundry.blobAccountUrl
        ? { blobAccountUrl: routing.foundry.blobAccountUrl }
        : {}),
      ...(routing.foundry.blobContainer
        ? { blobContainer: routing.foundry.blobContainer }
        : {}),
      ...(routing.foundry.aksResourceId
        ? { aksResourceId: routing.foundry.aksResourceId }
        : {}),
      ...(routing.foundry.defaultModel
        ? { defaultModel: routing.foundry.defaultModel }
        : {}),
      hasAcr: Boolean(routing.foundry.acrLoginServer),
      hasBlobStorage: Boolean(
        routing.foundry.blobAccountUrl && routing.foundry.blobContainer,
      ),
      hasByoAks: Boolean(routing.foundry.aksResourceId),
      models: routing.models,
    });
  }

  return summaries.sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}

/**
 * Validates company ownership, AI Microsoft Foundry purpose/routing, active
 * connection + grant health, human grant audience/personal ownership, and
 * optional agent install authorization without decrypting secrets.
 */
export async function authorizeCompanyMicrosoftFoundryConnection(
  db: Db,
  input: AuthorizeMicrosoftFoundryConnectionInput,
): Promise<AuthorizedCompanyMicrosoftFoundryConnection> {
  const rows = (
    await db
      .select({ connection: toolConnections, grant: connectionGrants })
      .from(toolConnections)
      .innerJoin(
        connectionGrants,
        and(
          eq(connectionGrants.companyId, toolConnections.companyId),
          eq(connectionGrants.connectionId, toolConnections.id),
        ),
      )
      .where(
        and(
          eq(toolConnections.companyId, input.companyId),
          eq(toolConnections.id, input.connectionId),
          eq(toolConnections.connectionPurpose, "ai"),
        ),
      )
  ).filter(
    (candidate) =>
      candidate.connection.companyId === input.companyId &&
      candidate.connection.id === input.connectionId &&
      candidate.connection.connectionPurpose === "ai" &&
      candidate.grant.companyId === input.companyId &&
      candidate.grant.connectionId === input.connectionId,
  );

  const foundryRows = rows.flatMap((candidate) => {
    const parsedMeta = aiConnectionMetadataSchema.safeParse(
      candidate.connection.config?.ai,
    );
    if (
      !parsedMeta.success ||
      parsedMeta.data.routing?.kind !== "microsoft-foundry" ||
      !parsedMeta.data.routing.foundry
    ) {
      return [];
    }
    return [{ ...candidate, foundry: parsedMeta.data.routing.foundry }];
  });

  if (foundryRows.length === 0) {
    throw notFound("Microsoft Foundry connection not found");
  }

  const grantScopedRows = input.grantId
    ? foundryRows.filter((candidate) => candidate.grant.id === input.grantId)
    : foundryRows;
  if (grantScopedRows.length === 0) {
    throw notFound("Microsoft Foundry connection grant not found");
  }

  const audienceRows = await db
    .select({
      grantId: connectionGrantMembers.grantId,
      subjectType: connectionGrantMembers.subjectType,
      subjectId: connectionGrantMembers.subjectId,
    })
    .from(connectionGrantMembers)
    .where(eq(connectionGrantMembers.companyId, input.companyId));

  const visibleRows = grantScopedRows.filter(({ grant }) =>
    canActorUseGrant(
      grant,
      input.userId,
      audienceRows.filter((member) => member.grantId === grant.id),
      Boolean(input.allowSystemSharedWithoutUser),
      input.persistedEnvironmentBinding,
    ),
  );

  if (visibleRows.length === 0) {
    throw forbidden(
      "This Microsoft Foundry connection is not shared with the acting user.",
    );
  }

  const activeRows = visibleRows.filter(
    (candidate) =>
      candidate.grant.status === "active" &&
      candidate.connection.enabled &&
      candidate.connection.status === "active" &&
      candidate.connection.healthStatus === "ok",
  );
  const selected = activeRows[0];
  if (!selected) {
    throw unprocessable(
      "Reconnect or enable this Microsoft Foundry connection before using it.",
      { code: "microsoft_foundry_connection_unavailable" },
    );
  }

  const credentialRef = selected.grant.credentialSecretRefs?.find(
    (ref) => ref.configPath === "ai.credential" && Boolean(ref.secretId),
  );
  if (!credentialRef) {
    throw unprocessable(
      "Reconnect this Microsoft Foundry connection to restore its credential.",
      { code: "microsoft_foundry_credential_missing" },
    );
  }

  if (input.agentId) {
    const allInstalls = await db
      .select({
        targetType: toolConnectionInstalls.targetType,
        targetId: toolConnectionInstalls.targetId,
      })
      .from(toolConnectionInstalls)
      .where(
        and(
          eq(toolConnectionInstalls.companyId, input.companyId),
          eq(toolConnectionInstalls.connectionId, selected.connection.id),
        ),
      );
    const matchingInstall = allInstalls.some(
      (install) =>
        (install.targetType === "company" &&
          install.targetId === input.companyId) ||
        (install.targetType === "agent" && install.targetId === input.agentId),
    );
    const permittedPersonalUninstalled =
      selected.grant.kind === "user" &&
      Boolean(input.userId) &&
      selected.grant.subjectUserId === input.userId &&
      (input.allowUninstalledPersonal === true || allInstalls.length === 0);
    const permittedSharedUninstalled =
      input.allowUninstalledShared === true &&
      selected.grant.kind === "organization";

    if (
      !matchingInstall &&
      !permittedPersonalUninstalled &&
      !permittedSharedUninstalled
    ) {
      throw forbidden(
        "This Microsoft Foundry connection is not permitted for this agent.",
      );
    }
  }

  const allowLoopback = shouldAllowLoopback(input.allowLoopbackHttpForTest);
  const parsedEndpoint = parseMicrosoftFoundryProjectEndpoint(
    selected.foundry.projectEndpoint,
    { allowLoopbackHttpForTest: allowLoopback },
  );
  if (!parsedEndpoint) {
    throw unprocessable(
      "Microsoft Foundry connection has an invalid project endpoint.",
      { code: "microsoft_foundry_connection_invalid" },
    );
  }

  return {
    connectionId: selected.connection.id,
    grantId: selected.grant.id,
    companyId: input.companyId,
    name: selected.connection.name,
    ownership: selected.grant.kind === "user" ? "personal" : "shared",
    config: selected.foundry,
    parsedEndpoint,
    portalUrl: buildMicrosoftFoundryPortalUrl({
      projectEndpoint: parsedEndpoint.projectEndpoint,
    }),
    row: {
      connection: selected.connection,
      grant: selected.grant,
    },
  };
}

/**
 * Resolves a company-scoped Microsoft Foundry connection with its decrypted
 * credential and warm sleep-aware Entra token client.
 *
 * Canonical integration boundary for Boundary B (Layer 1 Environment Driver)
 * and Boundary C (Layer 2 Managed Agent Provider).
 */
export async function resolveCompanyMicrosoftFoundryConnection(
  db: Db,
  input: ResolveMicrosoftFoundryConnectionInput,
): Promise<ResolvedCompanyMicrosoftFoundryConnection> {
  const allowLoopback = shouldAllowLoopback(
    input.clientOptions?.allowLoopbackHttpForTest ??
      input.allowLoopbackHttpForTest,
  );
  const authorized = await authorizeCompanyMicrosoftFoundryConnection(db, {
    ...input,
    allowLoopbackHttpForTest: allowLoopback,
  });

  const credentialValue = await aiConnectionService(db).credential(
    authorized.row,
    0,
    input.audit,
  );

  const credentialRef = authorized.row.grant.credentialSecretRefs.find(
    (ref) => ref.configPath === "ai.credential",
  );
  let secretRevisionOrHash = hashSecretForTokenCache(credentialValue);
  if (credentialRef) {
    const [secretRow] = await db
      .select({
        latestVersion: companySecrets.latestVersion,
        aiSessionEpoch: companySecrets.aiSessionEpoch,
      })
      .from(companySecrets)
      .where(
        and(
          eq(companySecrets.companyId, input.companyId),
          eq(companySecrets.id, credentialRef.secretId),
        ),
      )
      .limit(1);
    if (secretRow) {
      secretRevisionOrHash = `v${secretRow.latestVersion}-e${secretRow.aiSessionEpoch}`;
    }
  }

  const client = new MicrosoftFoundryClient(
    authorized.config,
    credentialValue,
    {
      companyId: input.companyId,
      connectionId: authorized.connectionId,
      secretRevisionOrHash,
    },
    {
      ...(input.clientOptions?.fetch ||
      input.clientOptions?.entraAuthorityOriginForTest
        ? {}
        : { tokenCache: defaultEntraTokenCache }),
      allowLoopbackHttpForTest: allowLoopback,
      ...input.clientOptions,
    },
  );

  return {
    ...authorized,
    credentialValue,
    config: client.config,
    parsedEndpoint: client.parsedEndpoint,
    client,
    getAccessToken: (scope = FOUNDRY_AGENT_TOKEN_SCOPE, options) =>
      client.getAccessToken(scope, options),
    getAccessTokenWithExpiry: (scope = FOUNDRY_AGENT_TOKEN_SCOPE, options) =>
      client.getAccessTokenWithExpiry(scope, options),
  };
}
