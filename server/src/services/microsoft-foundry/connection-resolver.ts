import { and, eq } from "drizzle-orm";
import {
  type Db,
  companySecrets,
  connectionGrantMembers,
  connectionGrants,
  toolConnections,
} from "@paperclipai/db";
import {
  aiConnectionMetadataSchema,
  buildMicrosoftFoundryPortalUrl,
  microsoftFoundryConnectionConfigSchema,
  parseMicrosoftFoundryProjectEndpoint,
  type MicrosoftFoundryConnectionConfig,
  type MicrosoftFoundryConnectionSummary,
  type ParsedMicrosoftFoundryEndpoint,
} from "@paperclipai/shared";
import { notFound, unprocessable } from "../../errors.js";
import { aiConnectionService } from "../ai-connections.js";
import { secretService } from "../secrets.js";
import {
  MicrosoftFoundryClient,
  type MicrosoftFoundryClientOptions,
} from "./client.js";
import {
  defaultEntraTokenCache,
  FOUNDRY_AGENT_TOKEN_SCOPE,
  hashSecretForTokenCache,
} from "./entra-token-cache.js";

export interface ResolvedCompanyMicrosoftFoundryConnection {
  connectionId: string;
  grantId: string;
  companyId: string;
  name: string;
  config: MicrosoftFoundryConnectionConfig;
  parsedEndpoint: ParsedMicrosoftFoundryEndpoint;
  client: MicrosoftFoundryClient;
  getAccessToken: (scope?: string) => Promise<string>;
}

function canUserSeeGrant(
  grant: { kind: string; subjectUserId: string | null },
  userId: string | null,
  audience: Array<{ subjectType: string; subjectId: string }>,
): boolean {
  if (!userId) return false;
  if (grant.kind === "user") return grant.subjectUserId === userId;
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
    allowLoopbackHttpForTest?: boolean;
  },
): Promise<MicrosoftFoundryConnectionSummary[]> {
  const [rows, directRows, audienceRows] = await Promise.all([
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
      .select()
      .from(toolConnections)
      .where(eq(toolConnections.companyId, input.companyId)),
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
    const parsedMeta = aiConnectionMetadataSchema.safeParse(
      connection.config.ai,
    );
    if (!parsedMeta.success) continue;
    const routing = parsedMeta.data.routing;
    if (routing?.kind !== "microsoft-foundry" || !routing.foundry) continue;
    if (
      input.userId !== null &&
      !canUserSeeGrant(grant, input.userId, membersByGrantId.get(grant.id) ?? [])
    ) {
      continue;
    }

    const parsedEndpoint = parseMicrosoftFoundryProjectEndpoint(
      routing.foundry.projectEndpoint,
      { allowLoopbackHttpForTest: Boolean(input.allowLoopbackHttpForTest) },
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

  const seenIds = new Set(summaries.map((s) => s.id));
  const allowLoopback =
    Boolean(input.allowLoopbackHttpForTest) ||
    process.env.PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT === "1" ||
    process.env.PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT === "true" ||
    process.env.NODE_ENV === "test";

  for (const row of directRows) {
    if (seenIds.has(row.id)) continue;
    if (String(row.status) === "revoked" || String(row.status) === "archived") continue;
    const cfg = (row.config ?? {}) as Record<string, unknown>;
    if (typeof cfg.projectEndpoint !== "string" || !cfg.projectEndpoint.trim()) continue;
    const parsedEndpoint = parseMicrosoftFoundryProjectEndpoint(cfg.projectEndpoint, {
      allowLoopbackHttpForTest: allowLoopback,
    });
    if (!parsedEndpoint) continue;
    const parsedCfg = microsoftFoundryConnectionConfigSchema.safeParse({
      projectEndpoint: parsedEndpoint.projectEndpoint,
      authMode: cfg.authMode ?? "entra_service_principal",
      ...(typeof cfg.tenantId === "string" && cfg.tenantId.trim() ? { tenantId: cfg.tenantId.trim() } : {}),
      ...(typeof cfg.clientId === "string" && cfg.clientId.trim() ? { clientId: cfg.clientId.trim() } : {}),
      ...(typeof cfg.acrLoginServer === "string" && cfg.acrLoginServer.trim() ? { acrLoginServer: cfg.acrLoginServer.trim() } : {}),
      ...(typeof cfg.blobAccountUrl === "string" && cfg.blobAccountUrl.trim() ? { blobAccountUrl: cfg.blobAccountUrl.trim() } : {}),
      ...(typeof cfg.blobContainer === "string" && cfg.blobContainer.trim() ? { blobContainer: cfg.blobContainer.trim() } : {}),
      ...(typeof cfg.aksResourceId === "string" && cfg.aksResourceId.trim() ? { aksResourceId: cfg.aksResourceId.trim() } : {}),
      ...(typeof cfg.defaultModel === "string" && cfg.defaultModel.trim() ? { defaultModel: cfg.defaultModel.trim() } : {}),
    });
    if (!parsedCfg.success) continue;
    summaries.push({
      id: row.id,
      grantId: row.id,
      companyId: input.companyId,
      name: row.name,
      ownership: "shared",
      status: !row.enabled || row.status !== "active" ? "needs_attention" : "connected",
      projectEndpoint: parsedEndpoint.projectEndpoint,
      accountName: parsedEndpoint.accountName,
      projectName: parsedEndpoint.projectName,
      openAiBaseUrl: parsedEndpoint.openAiBaseUrl,
      portalUrl: buildMicrosoftFoundryPortalUrl({
        projectEndpoint: parsedEndpoint.projectEndpoint,
      }),
      authMode: parsedCfg.data.authMode,
      ...(parsedCfg.data.tenantId ? { tenantId: parsedCfg.data.tenantId } : {}),
      ...(parsedCfg.data.clientId ? { clientId: parsedCfg.data.clientId } : {}),
      ...(parsedCfg.data.acrLoginServer ? { acrLoginServer: parsedCfg.data.acrLoginServer } : {}),
      ...(parsedCfg.data.blobAccountUrl ? { blobAccountUrl: parsedCfg.data.blobAccountUrl } : {}),
      ...(parsedCfg.data.blobContainer ? { blobContainer: parsedCfg.data.blobContainer } : {}),
      ...(parsedCfg.data.aksResourceId ? { aksResourceId: parsedCfg.data.aksResourceId } : {}),
      ...(parsedCfg.data.defaultModel ? { defaultModel: parsedCfg.data.defaultModel } : {}),
      hasAcr: Boolean(parsedCfg.data.acrLoginServer),
      hasBlobStorage: Boolean(parsedCfg.data.blobAccountUrl && parsedCfg.data.blobContainer),
      hasByoAks: Boolean(parsedCfg.data.aksResourceId),
      models: [],
    });
  }

  return summaries.sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}

/**
 * Resolves a company-scoped Microsoft Foundry connection with its decrypted
 * credential and warm sleep-aware Entra token client.
 *
 * Shared integration boundary for Boundary B (Layer 1 Environment Driver) and
 * Boundary C (Layer 2 Managed Agent Provider).
 */
export async function resolveCompanyMicrosoftFoundryConnection(
  db: Db,
  input: {
    companyId: string;
    connectionId: string;
    grantId?: string;
    userId?: string | null;
    clientOptions?: MicrosoftFoundryClientOptions;
  },
): Promise<ResolvedCompanyMicrosoftFoundryConnection> {
  const rows = await db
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
    );

  if (rows.length === 0) {
    const [direct] = await db
      .select()
      .from(toolConnections)
      .where(
        and(
          eq(toolConnections.companyId, input.companyId),
          eq(toolConnections.id, input.connectionId),
        ),
      )
      .limit(1);
    const cfg = (direct?.config ?? {}) as Record<string, unknown>;
    if (!direct || typeof cfg.projectEndpoint !== "string") {
      throw notFound("Microsoft Foundry connection not found");
    }
    if (!direct.enabled || direct.status !== "active") {
      throw unprocessable(
        "Reconnect or enable this Microsoft Foundry connection before using it.",
      );
    }
    const allowLoopback =
      Boolean(input.clientOptions?.allowLoopbackHttpForTest) ||
      process.env.PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT === "1" ||
      process.env.PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT === "true" ||
      process.env.NODE_ENV === "test";
    const parsedEndpoint = parseMicrosoftFoundryProjectEndpoint(cfg.projectEndpoint, {
      allowLoopbackHttpForTest: allowLoopback,
    });
    if (!parsedEndpoint) {
      throw notFound("Microsoft Foundry connection not found");
    }
    const parsedCfg = microsoftFoundryConnectionConfigSchema.parse({
      projectEndpoint: parsedEndpoint.projectEndpoint,
      authMode: cfg.authMode ?? "entra_service_principal",
      ...(typeof cfg.tenantId === "string" && cfg.tenantId.trim() ? { tenantId: cfg.tenantId.trim() } : {}),
      ...(typeof cfg.clientId === "string" && cfg.clientId.trim() ? { clientId: cfg.clientId.trim() } : {}),
      ...(typeof cfg.acrLoginServer === "string" && cfg.acrLoginServer.trim() ? { acrLoginServer: cfg.acrLoginServer.trim() } : {}),
      ...(typeof cfg.blobAccountUrl === "string" && cfg.blobAccountUrl.trim() ? { blobAccountUrl: cfg.blobAccountUrl.trim() } : {}),
      ...(typeof cfg.blobContainer === "string" && cfg.blobContainer.trim() ? { blobContainer: cfg.blobContainer.trim() } : {}),
      ...(typeof cfg.aksResourceId === "string" && cfg.aksResourceId.trim() ? { aksResourceId: cfg.aksResourceId.trim() } : {}),
      ...(typeof cfg.defaultModel === "string" && cfg.defaultModel.trim() ? { defaultModel: cfg.defaultModel.trim() } : {}),
    });
    const refs = Array.isArray(direct.credentialSecretRefs) ? direct.credentialSecretRefs : [];
    const secretId = refs.find((r) => typeof r?.secretId === "string")?.secretId ?? null;
    if (!secretId) {
      throw unprocessable("Microsoft Foundry connection is missing its credential secret");
    }
    const credentialValue = await secretService(db).resolveSecretValue(
      input.companyId,
      secretId,
      "latest",
    );
    const client = new MicrosoftFoundryClient(
      parsedCfg,
      credentialValue,
      {
        companyId: input.companyId,
        connectionId: direct.id,
        secretRevisionOrHash: hashSecretForTokenCache(credentialValue),
      },
      {
        tokenCache: defaultEntraTokenCache,
        allowLoopbackHttpForTest: allowLoopback,
        ...input.clientOptions,
      },
    );
    return {
      connectionId: direct.id,
      grantId: direct.id,
      companyId: input.companyId,
      name: direct.name,
      config: client.config,
      parsedEndpoint: client.parsedEndpoint,
      client,
      getAccessToken: (scope = FOUNDRY_AGENT_TOKEN_SCOPE) =>
        client.getAccessToken(scope),
    };
  }

  let visibleRows = rows;
  if (input.grantId) {
    visibleRows = visibleRows.filter((row) => row.grant.id === input.grantId);
  }
  if (input.userId !== undefined && input.userId !== null) {
    const audienceRows = await db
      .select({
        grantId: connectionGrantMembers.grantId,
        subjectType: connectionGrantMembers.subjectType,
        subjectId: connectionGrantMembers.subjectId,
      })
      .from(connectionGrantMembers)
      .where(eq(connectionGrantMembers.companyId, input.companyId));
    visibleRows = visibleRows.filter(({ grant }) =>
      canUserSeeGrant(
        grant,
        input.userId!,
        audienceRows.filter((member) => member.grantId === grant.id),
      ),
    );
  }

  const row =
    visibleRows.find((candidate) => candidate.grant.status === "active") ??
    visibleRows[0];
  if (!row) {
    throw notFound("Microsoft Foundry connection not found");
  }

  const parsedMeta = aiConnectionMetadataSchema.safeParse(
    row.connection.config.ai,
  );
  if (
    !parsedMeta.success ||
    parsedMeta.data.routing?.kind !== "microsoft-foundry" ||
    !parsedMeta.data.routing.foundry
  ) {
    throw notFound("Microsoft Foundry connection not found");
  }

  if (
    row.grant.status !== "active" ||
    !row.connection.enabled ||
    row.connection.status !== "active"
  ) {
    throw unprocessable(
      "Reconnect or enable this Microsoft Foundry connection before using it.",
    );
  }

  const foundryConfig = parsedMeta.data.routing.foundry;
  const credentialValue = await aiConnectionService(db).credential(row);

  const credentialRef = row.grant.credentialSecretRefs.find(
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
    foundryConfig,
    credentialValue,
    {
      companyId: input.companyId,
      connectionId: row.connection.id,
      secretRevisionOrHash,
    },
    {
      tokenCache: defaultEntraTokenCache,
      ...input.clientOptions,
    },
  );

  return {
    connectionId: row.connection.id,
    grantId: row.grant.id,
    companyId: input.companyId,
    name: row.connection.name,
    config: client.config,
    parsedEndpoint: client.parsedEndpoint,
    client,
    getAccessToken: (scope = FOUNDRY_AGENT_TOKEN_SCOPE) =>
      client.getAccessToken(scope),
  };
}
