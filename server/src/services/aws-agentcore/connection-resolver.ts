import { and, eq } from "drizzle-orm";
import {
  type Db,
  companyMemberships,
  companySecrets,
  connectionGrantMembers,
  connectionGrants,
  toolConnectionInstalls,
  toolConnections,
} from "@paperclipai/db";
import {
  aiConnectionMetadataSchema,
  buildAwsAgentCoreConsoleUrl,
  extractAwsAccountIdFromRoleArn,
  resolveAwsAgentCoreRegionEndpoints,
  type AwsAgentCoreConnectionConfig,
  type AwsAgentCoreConnectionSummary,
  type AwsAgentCoreRegionEndpoints,
} from "@paperclipai/shared";
import { forbidden, notFound, unprocessable } from "../../errors.js";
import { aiConnectionService } from "../ai-connections.js";
import { getActorTeamIds } from "../authorization-read-scope.js";
import { workloadIdentityService } from "../workload-identity.js";
import {
  AwsAgentCoreClient,
  type AwsAgentCoreClientOptions,
} from "./client.js";
import {
  defaultAwsStsCredentialCache,
  hashAwsCredentialForCache,
  type CachedAwsStsCredentials,
  type GetAwsStsCredentialsOptions,
} from "./sts-credential-cache.js";

export interface AuthorizedCompanyAwsAgentCoreConnection {
  connectionId: string;
  grantId: string;
  companyId: string;
  name: string;
  ownership: "personal" | "shared";
  config: AwsAgentCoreConnectionConfig;
  endpoints: AwsAgentCoreRegionEndpoints;
  consoleUrl: string;
  row: {
    connection: typeof toolConnections.$inferSelect;
    grant: typeof connectionGrants.$inferSelect;
  };
}

export interface ResolvedCompanyAwsAgentCoreConnection
  extends AuthorizedCompanyAwsAgentCoreConnection {
  credentialValue: string;
  client: AwsAgentCoreClient;
  getAwsCredentials: (
    options?: GetAwsStsCredentialsOptions,
  ) => Promise<CachedAwsStsCredentials>;
}

export interface AuthorizeAwsAgentCoreConnectionInput {
  companyId: string;
  connectionId: string;
  grantId?: string;
  userId?: string | null;
  agentId?: string | null;
  allowUninstalledPersonal?: boolean;
  allowUninstalledShared?: boolean;
  allowSystemSharedWithoutUser?: boolean;
  /**
   * When true, permits authorizing a draft or unhealthy saved connection for
   * configuration preflight/edit checks by an actor who already owns or is in
   * the audience of its grant, while still rejecting revoked/expired grants
   * and unauthorized users or agents.
   */
  allowInactiveForConfiguration?: boolean;
  persistedEnvironmentBinding?: {
    allowBoundOrganizationGrant: boolean;
    boundByUserId?: string | null;
  };
}

export interface ResolveAwsAgentCoreConnectionInput
  extends AuthorizeAwsAgentCoreConnectionInput {
  clientOptions?: AwsAgentCoreClientOptions;
  audit?: {
    responsibleUserId: string | null;
    actorType: "user" | "agent" | "system";
    actorId: string;
    issueId?: string | null;
    heartbeatRunId?: string | null;
  };
}

function canActorUseGrant(
  grant: {
    kind: string;
    subjectUserId: string | null;
    subjectTeamId?: string | null;
  },
  userId: string | null | undefined,
  audience: Array<{ subjectType: string; subjectId: string }>,
  userTeamIds: readonly string[] = [],
  allowSystemSharedWithoutUser = false,
  persistedEnvironmentBinding?: {
    allowBoundOrganizationGrant: boolean;
    boundByUserId?: string | null;
  },
): boolean {
  if (!userId) {
    if (persistedEnvironmentBinding?.allowBoundOrganizationGrant) {
      if (grant.kind === "organization" || grant.kind === "team") return true;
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
  if (grant.kind === "team") {
    return Boolean(
      grant.subjectTeamId && userTeamIds.includes(grant.subjectTeamId),
    );
  }
  return (
    grant.kind === "organization" &&
    (audience.length === 0 ||
      audience.some(
        (member) =>
          (member.subjectType === "user" && member.subjectId === userId) ||
          (member.subjectType === "team" &&
            userTeamIds.includes(member.subjectId)),
      ))
  );
}

function canAgentUseGrantAudience(
  grant: { kind: string; subjectTeamId?: string | null },
  agentId: string,
  audience: Array<{ subjectType: string; subjectId: string }>,
  agentTeamIds: readonly string[],
): boolean {
  if (grant.kind === "team") {
    return Boolean(
      grant.subjectTeamId && agentTeamIds.includes(grant.subjectTeamId),
    );
  }
  const hasAgentOrTeamAudience = audience.some(
    (member) => member.subjectType === "agent" || member.subjectType === "team",
  );
  if (!hasAgentOrTeamAudience) return true;
  return audience.some(
    (member) =>
      (member.subjectType === "agent" && member.subjectId === agentId) ||
      (member.subjectType === "team" &&
        agentTeamIds.includes(member.subjectId)),
  );
}

function mapConnectionStatus(
  connection: { enabled: boolean; status: string; healthStatus: string },
  grant: { status: string },
): AwsAgentCoreConnectionSummary["status"] {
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

async function hasActiveCompanyUserMembership(
  db: Db,
  companyId: string,
  userId: string | null | undefined,
): Promise<boolean> {
  if (!userId) return false;
  const [row] = await db
    .select({ id: companyMemberships.id })
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
        eq(companyMemberships.status, "active"),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export async function listCompanyAwsAgentCoreConnections(
  db: Db,
  input: {
    companyId: string;
    userId: string | null;
    allowSystemSharedWithoutUser?: boolean;
  },
): Promise<AwsAgentCoreConnectionSummary[]> {
  if (
    input.userId &&
    !(await hasActiveCompanyUserMembership(db, input.companyId, input.userId))
  ) {
    return [];
  }
  const [rows, audienceRows, userTeamIds] = await Promise.all([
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
    input.userId
      ? getActorTeamIds(db, input.companyId, "user", input.userId)
      : Promise.resolve([] as string[]),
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

  const summaries: AwsAgentCoreConnectionSummary[] = [];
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
    if (routing?.kind !== "aws-agentcore" || !routing.awsAgentcore) continue;
    if (
      !canActorUseGrant(
        grant,
        input.userId,
        membersByGrantId.get(grant.id) ?? [],
        userTeamIds,
        Boolean(input.allowSystemSharedWithoutUser),
      )
    ) {
      continue;
    }

    const awsCfg = routing.awsAgentcore;
    const endpoints = resolveAwsAgentCoreRegionEndpoints(awsCfg.region);
    if (!endpoints) continue;
    const accountId =
      awsCfg.accountId ?? extractAwsAccountIdFromRoleArn(awsCfg.roleArn) ?? undefined;

    summaries.push({
      id: connection.id,
      grantId: grant.id,
      companyId: input.companyId,
      name: connection.name,
      ownership: grant.kind === "user" ? "personal" : "shared",
      status: mapConnectionStatus(connection, grant),
      region: awsCfg.region,
      ...(accountId ? { accountId } : {}),
      openAiBaseUrl: endpoints.openAiBaseUrl,
      consoleUrl: buildAwsAgentCoreConsoleUrl({ region: awsCfg.region }),
      authMode: awsCfg.authMode,
      ...(awsCfg.roleArn ? { roleArn: awsCfg.roleArn } : {}),
      ...(awsCfg.accessKeyId ? { accessKeyId: awsCfg.accessKeyId } : {}),
      ...(awsCfg.s3Bucket ? { s3Bucket: awsCfg.s3Bucket } : {}),
      ...(awsCfg.s3Prefix ? { s3Prefix: awsCfg.s3Prefix } : {}),
      ...(awsCfg.eksClusterArn ? { eksClusterArn: awsCfg.eksClusterArn } : {}),
      ...(awsCfg.efsFileSystemId ? { efsFileSystemId: awsCfg.efsFileSystemId } : {}),
      ...(awsCfg.defaultModel ? { defaultModel: awsCfg.defaultModel } : {}),
      hasS3Storage: Boolean(awsCfg.s3Bucket),
      hasByoEks: Boolean(awsCfg.eksClusterArn),
      hasEfs: Boolean(awsCfg.efsFileSystemId),
      models: routing.models,
    });
  }

  return summaries.sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}

export async function authorizeCompanyAwsAgentCoreConnection(
  db: Db,
  input: AuthorizeAwsAgentCoreConnectionInput,
): Promise<AuthorizedCompanyAwsAgentCoreConnection> {
  if (
    input.userId &&
    !(await hasActiveCompanyUserMembership(db, input.companyId, input.userId))
  ) {
    throw forbidden(
      "Active company membership is required to use this AWS Bedrock & AgentCore connection.",
    );
  }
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

  const awsRows = rows.flatMap((candidate) => {
    const parsedMeta = aiConnectionMetadataSchema.safeParse(
      candidate.connection.config?.ai,
    );
    if (
      !parsedMeta.success ||
      parsedMeta.data.routing?.kind !== "aws-agentcore" ||
      !parsedMeta.data.routing.awsAgentcore
    ) {
      return [];
    }
    return [{ ...candidate, awsAgentcore: parsedMeta.data.routing.awsAgentcore }];
  });

  if (awsRows.length === 0) {
    throw notFound("AWS Bedrock & AgentCore connection not found");
  }

  const grantScopedRows = input.grantId
    ? awsRows.filter((candidate) => candidate.grant.id === input.grantId)
    : awsRows;
  if (grantScopedRows.length === 0) {
    throw notFound("AWS Bedrock & AgentCore connection grant not found");
  }

  const [audienceRows, userTeamIds] = await Promise.all([
    db
      .select({
        grantId: connectionGrantMembers.grantId,
        subjectType: connectionGrantMembers.subjectType,
        subjectId: connectionGrantMembers.subjectId,
      })
      .from(connectionGrantMembers)
      .where(eq(connectionGrantMembers.companyId, input.companyId)),
    input.userId
      ? getActorTeamIds(db, input.companyId, "user", input.userId)
      : Promise.resolve([] as string[]),
  ]);

  const visibleRows = grantScopedRows.filter(({ grant }) =>
    canActorUseGrant(
      grant,
      input.userId,
      audienceRows.filter((member) => member.grantId === grant.id),
      userTeamIds,
      Boolean(input.allowSystemSharedWithoutUser),
      input.persistedEnvironmentBinding,
    ),
  );

  if (visibleRows.length === 0) {
    throw forbidden(
      "This AWS Bedrock & AgentCore connection is not shared with the acting user.",
    );
  }

  const activeRows = visibleRows.filter((candidate) => {
    if (input.allowInactiveForConfiguration) {
      return (
        candidate.grant.status !== "revoked" &&
        candidate.grant.status !== "expired" &&
        (candidate.connection.status === "draft" ||
          (candidate.connection.status === "active" &&
            candidate.connection.enabled))
      );
    }
    return (
      candidate.grant.status === "active" &&
      candidate.connection.enabled &&
      candidate.connection.status === "active" &&
      candidate.connection.healthStatus === "ok"
    );
  });
  const selected = activeRows[0];
  if (!selected) {
    throw unprocessable(
      "Reconnect or enable this AWS Bedrock & AgentCore connection before using it.",
      { code: "aws_agentcore_connection_unavailable" },
    );
  }

  if (
    selected.grant.kind === "user" &&
    (!selected.grant.subjectUserId ||
      !(await hasActiveCompanyUserMembership(
        db,
        input.companyId,
        selected.grant.subjectUserId,
      )))
  ) {
    throw forbidden(
      "The owner of this personal AWS Bedrock & AgentCore connection is no longer an active company member.",
    );
  }

  const credentialRef = selected.grant.credentialSecretRefs?.find(
    (ref) => ref.configPath === "ai.credential" && Boolean(ref.secretId),
  );
  if (!credentialRef && !input.allowInactiveForConfiguration) {
    throw unprocessable(
      "Reconnect this AWS Bedrock & AgentCore connection to restore its credential.",
      { code: "aws_agentcore_credential_missing" },
    );
  }

  if (input.agentId) {
    const [allInstalls, agentTeamIds] = await Promise.all([
      db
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
        ),
      getActorTeamIds(db, input.companyId, "agent", input.agentId),
    ]);
    const selectedAudience = audienceRows.filter(
      (member) => member.grantId === selected.grant.id,
    );
    if (
      !canAgentUseGrantAudience(
        selected.grant,
        input.agentId,
        selectedAudience,
        agentTeamIds,
      )
    ) {
      throw forbidden(
        "This AWS Bedrock & AgentCore connection is not permitted for this agent.",
      );
    }
    const matchingInstall = allInstalls.some(
      (install) =>
        (install.targetType === "company" &&
          install.targetId === input.companyId) ||
        (install.targetType === "agent" && install.targetId === input.agentId) ||
        (install.targetType === "team" &&
          agentTeamIds.includes(install.targetId)),
    );
    const permittedPersonalUninstalled =
      input.allowUninstalledPersonal === true &&
      selected.grant.kind === "user" &&
      Boolean(input.userId) &&
      selected.grant.subjectUserId === input.userId;
    const permittedSharedUninstalled =
      input.allowUninstalledShared === true &&
      (selected.grant.kind === "organization" ||
        selected.grant.kind === "team");

    if (
      !matchingInstall &&
      !permittedPersonalUninstalled &&
      !permittedSharedUninstalled
    ) {
      throw forbidden(
        "This AWS Bedrock & AgentCore connection is not permitted for this agent.",
      );
    }
  }

  const endpoints = resolveAwsAgentCoreRegionEndpoints(
    selected.awsAgentcore.region,
  );
  if (!endpoints) {
    throw unprocessable(
      "AWS Bedrock & AgentCore connection has an invalid region.",
      { code: "aws_agentcore_connection_invalid" },
    );
  }

  return {
    connectionId: selected.connection.id,
    grantId: selected.grant.id,
    companyId: input.companyId,
    name: selected.connection.name,
    ownership: selected.grant.kind === "user" ? "personal" : "shared",
    config: selected.awsAgentcore,
    endpoints,
    consoleUrl: buildAwsAgentCoreConsoleUrl({
      region: selected.awsAgentcore.region,
    }),
    row: {
      connection: selected.connection,
      grant: selected.grant,
    },
  };
}

export async function resolveCompanyAwsAgentCoreConnection(
  db: Db,
  input: ResolveAwsAgentCoreConnectionInput,
): Promise<ResolvedCompanyAwsAgentCoreConnection> {
  const authorized = await authorizeCompanyAwsAgentCoreConnection(db, input);

  const credentialValue = await aiConnectionService(db).credential(
    authorized.row,
    0,
    input.audit,
  );

  const credentialRef = authorized.row.grant.credentialSecretRefs.find(
    (ref) => ref.configPath === "ai.credential",
  );
  let secretRevisionOrHash = hashAwsCredentialForCache(credentialValue);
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

  const identitySvc = workloadIdentityService(db);
  const client = new AwsAgentCoreClient(
    authorized.config,
    credentialValue,
    {
      companyId: input.companyId,
      connectionId: authorized.connectionId,
      connectionName: authorized.name,
      secretRevisionOrHash,
      expectedIssuer: authorized.config.workloadIdentityIssuer ?? null,
      signConnectionToken: (signInput) =>
        identitySvc.signConnectionToken(signInput),
    },
    {
      ...(input.clientOptions?.credentialCache
        ? {}
        : { credentialCache: defaultAwsStsCredentialCache }),
      ...input.clientOptions,
    },
  );

  return {
    ...authorized,
    credentialValue,
    config: client.config,
    endpoints: client.endpoints,
    client,
    getAwsCredentials: (options) => client.getAwsCredentials(options),
  };
}
