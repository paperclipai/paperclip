import { canActorReadIssuePrivacy } from "./authorization.js";
import { getActorTeamIds } from "./authorization-read-scope.js";
import { lockAgentRuntimeEvents } from "./agent-runtime-locks.js";
import { isAgentAwaitingSetup } from "../modules/agent-lifecycle/index.js";
import { readAiConnectionConfigurationFailure, readAiCredentialAccessFailure } from "./ai-connection-configuration-failure.js";
import { assertAgentConnectionInstallAccess, connectionManagementService, createCapabilityProbeScope } from "./connection-management.js";
import { CHAT_HUMAN_CREDENTIAL_FIELDS, chatCredentialEntryGenerations } from "./chat-channels/credentials.js";
import { updateAgentConfigurationInTransaction } from "./agent-configuration-transaction.js";
import { emailChannelService } from "./email-channels.js";
import { emailConnectionService } from "./email-connections.js";
import { grantConnectionAgentTools } from "./connection-agent-access.js";
import { agentService } from "./agents.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { logActivity } from "./activity-log.js";
import { logger } from "../middleware/logger.js";
import { aiConnectionService } from "./ai-connections.js";
import {
  aiConnectionBindingSchema,
  aiConnectionCatalogSlug,
  aiConnectionRouterBindingSchema,
  aiConnectionSourceSlug,
  getCatalogAppStoreDefinition,
  isAgentUsingCloudTrialInference,
  isAiConnectionCompatible,
  isChatProviderEnabled,
  normalizeCatalogAppSlug,
} from "@paperclipai/shared";
import { aiBindingForAuthRecovery, isAiAuthenticationRepairable } from "./ai-auth-failure.js";
import { findLatestHeartbeatRunIdByContextOrNative, findLatestHeartbeatRunIdsByContextOrNative } from "./heartbeat-run-issue-lookup.js";
import {
  detectUnconfiguredGitHubAuthFailureInEvents,
  isGitHubWorkspaceCloneAuthFailure,
} from "./git-auth-connection-detection.js";
import { and, eq, desc, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  aiConnectionTaskPins,
  chatEndpoints,
  companies,
  toolConnections,
  toolConnectionInstalls,
  connectionGrants,
  toolCatalogEntries,
  toolProfiles,
  toolProfileEntries,
  toolProfileBindings,
  toolPolicies,
  companyMemberships,
  heartbeatRunEvents,
  heartbeatRuns,
  issueThreadInteractions,
  issueComments,
  issues,
  projects,
} from "@paperclipai/db";
import {
  APP_STORE_DEFINITIONS,
  isUuidLike,
  isConnectorFeatureEnabled,
  getAppDefinitionForApplicationKey,
  AGGREGATOR_PRIORITY, AGGREGATOR_NAMES, AGGREGATOR_CATALOG_SOURCES,
  findAggregatorService, searchAggregatorServices, prepareConnectionSearch, scoreConnectionSearch, explicitAggregatorQuery, normalizeConnectionQuery, parseAggregatorRoute, aggregatorProviderQuestion, aggregatorProviderQuestionSet,
  aggregatorContinuationInstruction, isRemoteMcpConnectorId, askUserQuestionsPayloadSchema, askUserQuestionsResultSchema,
  CONNECTABLE_APP_DEFINITIONS,
  connectionIntentPayloadSchema,
  getAvailableConnectionMethods,
  isToolConnectionAttentionHealth,
  type ConnectionSearchSavedAiConnection,
  type ConnectionSearchResultItem,
  type AggregatorServiceDefinition,
  getAppStoreDefinition,
  type ConnectionIntentInteraction,
  type ConnectionIntentSetupOptions,
  type ConnectionRequestResult,
  type ConnectionsSearchResult,
  type ToolApplication,
  type ToolConnection,
  type AiConnectionAttribution,
  type AiConnectionBinding,
} from "@paperclipai/shared";
import { instanceSettingsService } from "./instance-settings.js";
import { createNativeConnectorYield } from "./connection-native-yield.js";
import { HttpError, conflict, forbidden, notFound, unprocessable } from "../errors.js";
import type { RuntimeToolsTokenClaims } from "../runtime-tools-token.js";
import { issueThreadInteractionService, type InteractionResolutionMutationOptions } from "./issue-thread-interactions.js";
import { lockToolConnectionRuntimeInputs, toolAccessService } from "./tool-access.js";
import { toolAccessPolicyService } from "./tool-access-policy.js";
import { captureRunIdentity } from "./run-identity.js";
import { resolveManagedGitHubIdentitySelection } from "./git-credentials.js";
import { restConnectorFor } from "./connectors/rest-registry.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";
import { inTextArray, inUuidArray, isCanonicalUuid } from "../database-id-filter.js";

function isLowTrustContext(input: {
  companyId: string;
  agent?: { companyId?: string | null; permissions?: unknown } | null;
  project?: { companyId?: string | null; executionWorkspacePolicy?: unknown } | null;
  issue?: { companyId?: string | null; executionPolicy?: unknown } | null;
  run?: { companyId?: string | null; executionPolicy?: unknown } | null;
}): boolean {
  const trust = resolveCoreTrustPreset({
    companyId: input.companyId,
    agent: input.agent,
    project: input.project,
    issue: input.issue,
    run: input.run,
  });
  return trust.kind === "low_trust_review" || trust.kind === "denied";
}

async function resolveIntentLowTrust(
  dbClient: Pick<Db, "select">,
  input: {
    companyId: string;
    agentId: string;
    issue: { companyId?: string | null; projectId?: string | null; executionPolicy?: unknown } | null;
    sourceRunId?: string | null;
  },
): Promise<boolean> {
  const [agent, project, run] = await Promise.all([
    dbClient
      .select({ id: agents.id, companyId: agents.companyId, permissions: agents.permissions })
      .from(agents)
      .where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)))
      .then((rows) => rows[0] ?? null),
    input.issue?.projectId
      ? dbClient
          .select({ id: projects.id, companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy })
          .from(projects)
          .where(and(eq(projects.id, input.issue.projectId), eq(projects.companyId, input.companyId)))
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
    input.sourceRunId
      ? dbClient
          .select({
            id: heartbeatRuns.id,
            companyId: heartbeatRuns.companyId,
            executionPolicy: sql<unknown>`${heartbeatRuns.contextSnapshot} -> 'executionPolicy'`,
          })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, input.sourceRunId), eq(heartbeatRuns.companyId, input.companyId)))
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);
  return isLowTrustContext({
    companyId: input.companyId,
    agent,
    project,
    issue: input.issue,
    run,
  });
}

function lowTrustCompanyWideConnectionMessage(serviceName: string): string {
  return `You can't grant a low-trust agent access to a company-wide connection. Instead, create a dedicated ${serviceName} connection and assign it explicitly to this agent.`;
}

async function companyWideConnectionIds(
  dbClient: Pick<Db, "select">,
  companyId: string,
  connectionIds: readonly string[],
): Promise<Set<string>> {
  if (connectionIds.length === 0) return new Set();
  const rows = await dbClient
    .select({ connectionId: toolConnectionInstalls.connectionId })
    .from(toolConnectionInstalls)
    .where(and(
      eq(toolConnectionInstalls.companyId, companyId),
      inUuidArray(toolConnectionInstalls.connectionId, [...connectionIds]),
      eq(toolConnectionInstalls.targetType, "company"),
      eq(toolConnectionInstalls.targetId, companyId),
    ));
  return new Set(rows.map((row) => row.connectionId));
}

type ConnectionRunClaims = Pick<RuntimeToolsTokenClaims, "sub" | "company_id" | "run_id" | "responsible_user_id">;
type SavedChatSetup = NonNullable<ConnectionIntentInteraction["payload"]["savedSetup"]>;

/** Opaque completion proof committed alongside the rotated vault references. */
export function chatCredentialRotationId(setup: object): string | null {
  const value: unknown = Reflect.get(setup, "credentialRotationId");
  return typeof value === "string" && isUuidLike(value) ? value : null;
}

export function savedChatSetupPath(prefix: string, endpoint: { id: string; provider: string; status?: string; botExternalId?: string | null; providerAccountId?: string | null }, action?: SavedChatSetup["action"], previousRotationId?: string | null, credentialRequest?: { fields?: string[]; requireAll?: boolean }) {
  const query = new URLSearchParams({ provider: endpoint.provider, resume: endpoint.id });
  if (action === "enter_credentials" || action === "rotate_credentials") query.set("stage", "credentials");
  const configured = endpoint.status !== "draft" && (
    ["active", "paused", "revoked"].includes(endpoint.status ?? "") || !!endpoint.botExternalId || !!endpoint.providerAccountId
  );
  if (action === "enter_credentials" && configured) query.set("reconnect", "1");
  if (action === "confirm_identity") query.set("stage", "identity");
  if (action === "rotate_credentials") { query.set("reconnect", "1"); query.set("rotateSecret", "1"); query.set("afterRotationId", previousRotationId ?? "none"); }
  if (action === "enter_credentials") {
    const fields = CHAT_HUMAN_CREDENTIAL_FIELDS.filter(field => !credentialRequest?.fields || credentialRequest.fields.includes(field));
    query.set("credentialFields", fields.join(","));
    query.set("credentialMode", credentialRequest?.requireAll ? "all" : "any");
  }
  return `/${encodeURIComponent(prefix)}/apps/chat/connect?${query}`;
}

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DiscoveryGrant = Pick<
  typeof connectionGrants.$inferSelect,
  "kind" | "status" | "subjectUserId" | "subjectAgentId" | "subjectTeamId"
>;
type DiscoveryCatalogEntry = Pick<typeof toolCatalogEntries.$inferSelect, "toolName" | "description" | "lastSeenAt">;
type PendingManagement = Map<
  ConnectionSearchResultItem,
  (workerDb: Db) => Promise<ConnectionSearchResultItem["methods"]>
>;
/** Returned search results whose management capability is resolved at once. */
const SEARCH_MANAGEMENT_CONCURRENCY = 4;
/** Hard ceiling for a single `connections_search` call (below the 300s MCP client timeout). */
export const CONNECTIONS_SEARCH_TIMEOUT_MS = 120_000;

function connectionsSearchTimeoutError(timeoutMs: number) {
  return new HttpError(
    504,
    `Connection search did not finish within ${Math.max(1, Math.ceil(timeoutMs / 1000))} seconds; retry with a more specific query.`,
    { code: "connections_search_timeout" },
  );
}

function isStatementTimeoutError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth++) {
    if ((current as { code?: unknown }).code === "57014") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function grantMatchesAudience(
  grant: DiscoveryGrant,
  userId: string,
  agentId: string,
  agentTeamIds?: ReadonlySet<string>,
) {
  return (
    grant.kind === "organization"
    || (grant.kind === "user" && grant.subjectUserId === userId)
    || (grant.kind === "agent" && grant.subjectAgentId === agentId)
    || (grant.kind === "team" && Boolean(grant.subjectTeamId) && Boolean(agentTeamIds?.has(grant.subjectTeamId!)))
  );
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function sourceSlugForApplication(application: ToolApplication | undefined) {
  return text(application?.metadata?.sourceTemplateKey) ?? text(application?.metadata?.galleryKey);
}

function aiBindingMatchesService(provider: string, serviceSlug: string) {
  return provider === serviceSlug || aiConnectionCatalogSlug(provider) === serviceSlug;
}

/** AI intents saved before a provider had its own catalog entry still name the provider. */
function intentCatalogSlug(payload: { serviceSlug: string; purpose?: string }) {
  return payload.purpose === "ai" ? aiConnectionCatalogSlug(payload.serviceSlug) : payload.serviceSlug;
}

function sourceSlugForConnection(
  connection: ToolConnection,
  applications: ReadonlyMap<string, ToolApplication>,
) {
  const rawSource = aiConnectionSourceSlug(connection)
    ?? text(connection.config?.sourceTemplateKey)
    ?? text(connection.transportConfig?.sourceTemplateKey)
    ?? sourceSlugForApplication(applications.get(connection.applicationId));
  const source = normalizeCatalogAppSlug(rawSource);
  return source && getAppStoreDefinition(source) ? source : `connection:${connection.id}`;
}


function availableToolConnectionMethods(
  app: (typeof CONNECTABLE_APP_DEFINITIONS)[number],
) {
  return getAvailableConnectionMethods(app).filter(
    (method) => (method.purpose ?? "tool") === "tool" && method.transport !== "runtime_auth",
  );
}

// Large enough for first-party catalogs such as GitHub's; aggregator catalogs
// stay bounded and still report their total.
const MAX_SCOPED_REQUEST_TOOL_NAMES = 100;
// A message that opens with a setup verb, such as "Connect Notion" or "Can you
// set up Slack?". Questions and data requests ("What is the easiest way to
// connect Notion?", "Read my Notion") do not match and get the setup card.
const SETUP_REQUEST_PATTERN = /^(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?(?:connect|reconnect|set\s*up|configure|install|link|hook\s+up)\b/i;

/** Tells an agent outside a connection's grant how to request scoped access to it. */
function scopedToolRequestGuidance(connectionId: string, catalog: ReadonlyArray<{ toolName: string }>) {
  const names = [...new Set(catalog.map(tool => tool.toolName))].sort();
  const listed = names.slice(0, MAX_SCOPED_REQUEST_TOOL_NAMES);
  return `Call connection_request again with connectionId ${JSON.stringify(connectionId)} and toolNames set to only the exact names this task needs. Available indexed tool names (first ${listed.length} of ${names.length}): ${JSON.stringify(listed)}. No access was granted.`;
}

function createConnectionIntentService(db: Db) {
  const interactions = issueThreadInteractionService(db);
  const access = toolAccessService(db);

  async function assertCurrentUserWriteAccess(
    companyId: string,
    userId: string,
    bypassCurrentMembershipCheck = false,
  ) {
    if (bypassCurrentMembershipCheck) return;
    const membership = await db
      .select({
        status: companyMemberships.status,
        membershipRole: companyMemberships.membershipRole,
      })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
      ))
      .then((rows) => rows[0] ?? null);
    if (
      !membership
      || membership.status !== "active"
      || !membership.membershipRole
      || membership.membershipRole === "viewer"
    ) {
      throw forbidden("Addressed user is no longer authorized for company write access");
    }
  }

  async function lockCurrentUserWriteAccess(
    tx: DbTransaction,
    companyId: string,
    userId: string,
    bypassCurrentMembershipCheck = false,
  ) {
    if (bypassCurrentMembershipCheck) return;
    const membership = await tx
      .select({
        status: companyMemberships.status,
        membershipRole: companyMemberships.membershipRole,
      })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
      ))
      .for("update")
      .then((rows) => rows[0] ?? null);
    if (
      !membership
      || membership.status !== "active"
      || !membership.membershipRole
      || membership.membershipRole === "viewer"
    ) {
      throw forbidden("Addressed user is no longer authorized for company write access");
    }
  }

  // The reads behind a run context. A pass over many runs supplies rows it
  // loaded together, so every run goes through the same checks.
  const runContextReads = {
    run: (runId: string) => db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        status: heartbeatRuns.status,
        startedAt: heartbeatRuns.startedAt,
        runtimeMode: heartbeatRuns.runtimeMode,
        errorCode: heartbeatRuns.errorCode,
        resultJson: heartbeatRuns.resultJson,
        responsibleUserId: heartbeatRuns.responsibleUserId,
        activeIdentityContextId: heartbeatRuns.activeIdentityContextId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
        nativeIssueId: heartbeatRuns.nativeIssueId,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null),
    issue: (companyId: string, issueId: string) => db.select({
      id: issues.id,
      companyId: issues.companyId,
      projectId: issues.projectId,
      status: issues.status,
      assigneeAgentId: issues.assigneeAgentId,
      executionPolicy: issues.executionPolicy,
    }).from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId))).then((rows) => rows[0] ?? null),
    agent: (companyId: string, agentId: string) => db
      .select({ id: agents.id, companyId: agents.companyId, name: agents.name, permissions: agents.permissions })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)))
      .then((rows) => rows[0] ?? null),
    membership: (companyId: string, userId: string) => db.select({
      status: companyMemberships.status,
      membershipRole: companyMemberships.membershipRole,
    }).from(companyMemberships).where(and(
      eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, userId),
    )).then((rows) => rows[0] ?? null),
    project: (companyId: string, projectId: string) => db
      .select({ id: projects.id, companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)))
      .then((rows) => rows[0] ?? null),
  };

  async function loadRunContext(
    claims: ConnectionRunClaims,
    mode: "active" | "failed_auth" | "queued_setup" | "completed_git_auth" = "active",
    reads: typeof runContextReads = runContextReads,
  ) {
    let run = await reads.run(claims.run_id);
    if (
      !run
      || run.companyId !== claims.company_id
      || run.agentId !== claims.sub
      || (!run.activeIdentityContextId && run.responsibleUserId !== claims.responsible_user_id)
    ) throw forbidden("Runtime tool token does not match its heartbeat run");
    if (mode === "failed_auth" ? run.status !== "failed" || !isAiAuthenticationRepairable(run)
      : mode === "queued_setup" ? run.status !== "queued" || run.startedAt !== null || run.runtimeMode !== "legacy" || run.activeIdentityContextId !== null
      : mode === "completed_git_auth" ? (run.status !== "failed" && run.status !== "succeeded")
      : run.status !== "running") {
      throw forbidden("Runtime tool token is no longer active");
    }
    if (run.activeIdentityContextId && mode === "active") {
      const current = await captureRunIdentity(db, { companyId: run.companyId, agentId: run.agentId, runId: run.id }, { readScope: "identity" });
      run = { ...run, responsibleUserId: current.run.responsibleUserId };
    }
    if (!run.responsibleUserId) throw forbidden("This task needs a responsible user to connect a service");
    const snapshot = record(run.contextSnapshot);
    const issueId = text(snapshot?.issueId) ?? text(snapshot?.taskId) ?? run.nativeIssueId;
    if (!issueId) throw unprocessable("Connection requests require a task-bound heartbeat run");
    const [issue, agent, responsibleMembership] = await Promise.all([
      reads.issue(run.companyId, issueId),
      reads.agent(run.companyId, run.agentId),
      reads.membership(run.companyId, run.responsibleUserId!),
    ]);
    if (!issue || !agent) throw notFound("Runtime task or agent was not found");
    if (
      !responsibleMembership
      || responsibleMembership.status !== "active"
      || !responsibleMembership.membershipRole
      || responsibleMembership.membershipRole === "viewer"
    ) {
      throw forbidden("Responsible user is no longer authorized for company write access");
    }
    if (issue.assigneeAgentId !== agent.id) throw conflict("The requesting agent no longer owns this task");
    if (issue.status === "done" || issue.status === "cancelled") {
      throw conflict("Connection requests cannot be created on a closed task");
    }
    const project = issue.projectId ? await reads.project(run.companyId, issue.projectId) : null;
    const lowTrust = isLowTrustContext({
      companyId: run.companyId,
      agent,
      project,
      issue,
      run: { companyId: run.companyId, executionPolicy: snapshot?.executionPolicy ?? null },
    });
    return { run, issue, agent, project, lowTrust };
  }

  async function connectionInventory(companyId: string) {
    const [applications, connections] = await Promise.all([
      access.listApplications(companyId),
      access.listConnections(companyId),
    ]);
    return {
      applications,
      connections,
      applicationsById: new Map(applications.map((application) => [application.id, application] as const)),
    };
  }

  // Reuse host verification's durable lifecycle allocation. This read must not
  // allocate a task route, advance a pool cursor, or replace the agent's pool.
  async function queuedSetupManagedAgent(agent: typeof agents.$inferSelect, client = db) {
    const saved = aiConnectionBindingSchema.safeParse(agent.runtimeConfig.aiConnection).data;
    if (saved) return { agent, binding: saved, adapterConfig: agent.adapterConfig, requiresAdoption: false };
    const router = aiConnectionRouterBindingSchema.safeParse(agent.runtimeConfig.aiConnection).data;
    const operationId = text(agent.lifecycleOperation?.id);
    if (!router || !operationId) return null;
    const [pin] = await client.select().from(aiConnectionTaskPins).where(and(
      eq(aiConnectionTaskPins.companyId, agent.companyId), eq(aiConnectionTaskPins.agentId, agent.id),
      eq(aiConnectionTaskPins.poolId, router.connectionId), eq(aiConnectionTaskPins.taskKey, `lifecycle:${operationId}`),
    ));
    const binding = aiConnectionBindingSchema.safeParse(pin?.selection.binding).data;
    if (!pin || !binding || pin.selection.poolId !== router.connectionId || !isDeepStrictEqual(binding, pin.member.binding)) return null;
    return { agent, binding, adapterConfig: { ...agent.adapterConfig, ...pin.selection.runtimeConfig }, requiresAdoption: false };
  }

  async function managedAgent(companyId: string, agentId: string, serviceSlug: string, options: { fallback?: AiConnectionBinding; sourceRunId?: string | null; agentSetup?: true; agentSetupOperationId?: string;
    /** This agent's row as one discovery already read it. */
    agentRow?: () => Promise<typeof agents.$inferSelect | undefined>;
    /** A routed repair's source run and task pin, when one pass over many runs loaded them. */
    routedRows?: {
      source: typeof heartbeatRuns.$inferSelect;
      pin: (poolId: string, taskKey: string) => typeof aiConnectionTaskPins.$inferSelect | undefined;
    } } = {}, client = db) {
    const [agent] = options.agentRow ? [await options.agentRow()] : await client.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    if (!agent) return null;
    if (options.agentSetup) {
      if (options.agentSetupOperationId && options.agentSetupOperationId !== agent.lifecycleOperation?.id) return null;
      const [source] = options.sourceRunId ? await client.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.id, options.sourceRunId), eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId),
      )) : [];
      if (!source || source.status !== "queued" || source.startedAt || source.runtimeMode !== "legacy" || source.activeIdentityContextId) return null;
      // Routed setup cards must name the lifecycle operation that selected the
      // account. Legacy direct-account cards remain readable across upgrades.
      if (!options.agentSetupOperationId && aiConnectionRouterBindingSchema.safeParse(agent.runtimeConfig.aiConnection).success) return null;
      const managed = await queuedSetupManagedAgent(agent, client);
      return managed && aiBindingMatchesService(managed.binding.provider, serviceSlug) ? managed : null;
    }
    const router = aiConnectionRouterBindingSchema.safeParse(agent.runtimeConfig.aiConnection).data;
    if (router) {
      // Repair the durable task allocation, without adopting a personal default
      // or replacing the agent's pool. A changed pool invalidates the old card.
      if (!options.sourceRunId) return null;
      const [source] = options.routedRows ? [options.routedRows.source]
        : await client.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.id, options.sourceRunId)));
      const taskKey = text(source?.contextSnapshot?.aiRouterTaskKey);
      const evidence = record(source?.contextSnapshot?.aiRouterSelection);
      if (!source || !isAiAuthenticationRepairable(source) || source.status !== "failed" || evidence?.poolId !== router.connectionId || !taskKey) return null;
      const [pin] = options.routedRows ? [options.routedRows.pin(router.connectionId, taskKey)]
        : await client.select().from(aiConnectionTaskPins).where(and(eq(aiConnectionTaskPins.companyId, companyId), eq(aiConnectionTaskPins.poolId, router.connectionId), eq(aiConnectionTaskPins.agentId, agentId), eq(aiConnectionTaskPins.taskKey, taskKey)));
      const binding = pin?.selection.binding;
      if (!pin || !binding || !aiBindingMatchesService(binding.provider, serviceSlug) || JSON.stringify(evidence.binding) !== JSON.stringify(binding)) return null;
      return { agent, binding, adapterConfig: { ...agent.adapterConfig, ...pin.selection.runtimeConfig }, requiresAdoption: false };
    }
    const saved = aiConnectionBindingSchema.safeParse(agent.runtimeConfig.aiConnection).data;
    const binding = saved ?? options.fallback;
    return binding && aiBindingMatchesService(binding.provider, serviceSlug) ? { agent, binding, adapterConfig: agent.adapterConfig, requiresAdoption: !saved } : null;
  }

  async function usableConnectionForAgent(input: {
    companyId: string;
    agentId: string;
    responsibleUserId: string;
    serviceSlug: string;
    purpose?: "ai" | "channel";
    sourceRunId?: string | null;
    lowTrust?: boolean;
    agentSetup?: true;
    agentSetupOperationId?: string;
    /** Discovery reads the agent row once for all of its AI services. */
    agentRow?: () => Promise<typeof agents.$inferSelect | undefined>;
    inventory?: Awaited<ReturnType<typeof connectionInventory>>;
    discovery?: {
      matching: readonly ToolConnection[];
      grantsByConnection: ReadonlyMap<string, DiscoveryGrant[]>;
      agentTeamIds?: ReadonlySet<string>;
    };
  }) {
    const managed = input.purpose === "ai" ? await managedAgent(input.companyId, input.agentId, input.serviceSlug, { sourceRunId: input.sourceRunId, agentSetup: input.agentSetup, agentSetupOperationId: input.agentSetupOperationId, agentRow: input.agentRow }) : null;
    if (managed) {
      try {
        const selected = await aiConnectionService(db).select({ companyId: input.companyId, agentId: input.agentId, userId: input.responsibleUserId, adapterType: managed.agent.adapterType, model: managed.adapterConfig.model, runnerProvider: managed.adapterConfig.provider, acpxAgent: managed.adapterConfig.acpxAgent, binding: managed.binding, allowPersonalDefaultFallback: true });
        return access.getConnection(selected.connection.id, input.companyId);
      } catch (error) { if ([403, 404, 422].includes((error as { status?: number }).status ?? 0)) return null; throw error; }
    }
    if (input.purpose === "ai") return null;
    if (input.purpose === "channel") {
      if (input.serviceSlug !== "agentmail") return null;
      const inboxes = await assignedAgentmailInboxes(db, input.companyId, input.agentId);
      return inboxes[0] ? access.getConnection(inboxes[0].connectionId, input.companyId) : null;
    }
    let matching = input.discovery?.matching;
    if (!matching) {
      const inventory = input.inventory ?? await connectionInventory(input.companyId);
      matching = inventory.connections.filter((connection) =>
        sourceSlugForConnection(connection, inventory.applicationsById) === input.serviceSlug
        && connection.status !== "archived" && connection.connectionPurpose !== "ai"
      );
    }
    if (matching.length === 0) return null;
    const effective = await access.getConnectionAssignmentsForAgent(
      input.companyId,
      input.agentId,
      matching.map(connection => connection.id),
      input.lowTrust ? { lowTrust: true } : undefined,
    );
    const installedIds = new Set(effective.installedConnections.map((connection) => connection.id));
    const permittedIds = new Set(effective.allowedConnectionIds);
    const usable = (connection: ToolConnection | undefined) => connection
      && installedIds.has(connection.id) && permittedIds.has(connection.id)
      && connection.status === "active" && connection.enabled
      && (["mcp_remote", "local_stdio"].includes(connection.transport) || Boolean(restConnectorFor(connection)))
      && !isToolConnectionAttentionHealth(connection.healthStatus) ? connection : null;
    if (input.serviceSlug === "github") {
      const selection = await resolveManagedGitHubIdentitySelection(db, input.companyId, {
        agentId: input.agentId, responsibleUserId: input.responsibleUserId,
      });
      return usable(matching.find((connection) => connection.id === selection.grant?.connectionId));
    }
    const installed = matching.filter((connection) => installedIds.has(connection.id) && !connection.firstSignInPending);
    const grantsByConnection = await Promise.all(installed.map(async (connection) => ({
      connection,
      grants: input.discovery ? input.discovery.grantsByConnection.get(connection.id) ?? []
        : (await access.listConnectionGrants(connection.id, input.companyId)).grants,
    })));

    // Keep readiness aligned with runtime identity resolution. A dedicated
    // agent identity wins over the responsible person's personal identity,
    // while an inactive or ambiguous higher-priority identity fails closed.
    const dedicated = grantsByConnection.flatMap(({ connection, grants }) => grants
      .filter((grant) => grant.kind === "agent" && grant.subjectAgentId === input.agentId)
      .map((grant) => ({ connection, grant })));
    if (dedicated.length > 0) {
      const active = dedicated.filter(({ grant }) => grant.status === "active");
      return active.length === 1 ? usable(active[0]!.connection) : null;
    }

    const hasTeamGrants = grantsByConnection.some(({ grants }) =>
      grants.some((grant) => grant.kind === "team" && Boolean(grant.subjectTeamId)),
    );
    if (hasTeamGrants) {
      const agentTeamIds = input.discovery?.agentTeamIds
        ?? new Set(await getEffectiveAgentTeamIds(db, input.companyId, input.responsibleUserId, input.agentId));
      const teamGrants = grantsByConnection.flatMap(({ connection, grants }) => grants
        .filter((grant) => grant.kind === "team" && Boolean(grant.subjectTeamId) && agentTeamIds.has(grant.subjectTeamId!))
        .map((grant) => ({ connection, grant })));
      if (teamGrants.length > 0) {
        const active = teamGrants.filter(({ grant }) => grant.status === "active");
        return active.length === 1 ? usable(active[0]!.connection) : null;
      }
    }

    const personal = grantsByConnection.flatMap(({ connection, grants }) => grants
      .filter((grant) => grant.kind === "user" && grant.subjectUserId === input.responsibleUserId)
      .map((grant) => ({ connection, grant })));
    if (personal.length > 0) {
      const active = personal.filter(({ grant }) => grant.status === "active");
      return active.length === 1 ? usable(active[0]!.connection) : null;
    }

    const organization = grantsByConnection.flatMap(({ connection, grants }) => grants
      .filter((grant) => grant.kind === "organization")
      .map((grant) => ({ connection, grant })));
    const activeOrganization = organization.filter(({ grant }) => grant.status === "active");
    return activeOrganization.length === 1 ? usable(activeOrganization[0]!.connection) : null;
  }

  async function administrativeDenial(companyId: string, agentId: string, serviceSlug: string, inventory: Awaited<ReturnType<typeof connectionInventory>>,
    effectiveAssignments = access.getEffectiveToolAssignmentsForAgent(companyId, agentId),
  ) {
    const effective = await effectiveAssignments;
    const installed = effective.installedConnections.filter((connection) => sourceSlugForConnection(connection, inventory.applicationsById) === serviceSlug);
    if (!installed.length || effective.allowedTools.some((tool) => installed.some((connection) => connection.id === tool.connectionId))) return false;
    for (const connection of installed) {
      const [tool] = await db.select({ id: toolCatalogEntries.id }).from(toolCatalogEntries).where(and(
        eq(toolCatalogEntries.companyId, companyId), eq(toolCatalogEntries.connectionId, connection.id),
        eq(toolCatalogEntries.status, "active"), eq(toolCatalogEntries.entryKind, "tool"),
      )).limit(1);
      if (tool) return true;
    }
    return false;
  }

  function indexedCatalog(connectionId: string, companyId: string) {
    // Discovery must not contact providers or mutate their health/cache state.
    return db.select().from(toolCatalogEntries).where(and(
      eq(toolCatalogEntries.companyId, companyId), eq(toolCatalogEntries.connectionId, connectionId),
      eq(toolCatalogEntries.status, "active"),
    ));
  }

  async function getEffectiveAgentTeamIds(
    database: Db,
    companyId: string,
    userId: string,
    agentId: string,
  ): Promise<string[]> {
    const [rawAgentTeamIds, userTeamIds] = await Promise.all([
      getActorTeamIds(database, companyId, "agent", agentId),
      getActorTeamIds(database, companyId, "user", userId),
    ]);
    const userTeamIdSet = new Set(userTeamIds);
    return rawAgentTeamIds.filter((teamId) => userTeamIdSet.has(teamId));
  }

  async function loadDiscoveryIndex(companyId: string, userId: string, agentId: string, connectionIds: string[]) {
    const grantsByConnection = new Map<string, DiscoveryGrant[]>();
    const catalogsByConnection = new Map<string, DiscoveryCatalogEntry[]>();
    const agentTeamIds = new Set<string>();
    if (!connectionIds.length) return { grantsByConnection, catalogsByConnection, agentTeamIds };

    const teamIds = await getEffectiveAgentTeamIds(db, companyId, userId, agentId);
    for (const teamId of teamIds) agentTeamIds.add(teamId);

    const grants = await db.select({
      connectionId: connectionGrants.connectionId,
      kind: connectionGrants.kind,
      status: connectionGrants.status,
      subjectUserId: connectionGrants.subjectUserId,
      subjectAgentId: connectionGrants.subjectAgentId,
      subjectTeamId: connectionGrants.subjectTeamId,
    }).from(connectionGrants).where(and(
      eq(connectionGrants.companyId, companyId), inArray(connectionGrants.connectionId, connectionIds),
      or(
        eq(connectionGrants.kind, "organization"),
        and(eq(connectionGrants.kind, "user"), eq(connectionGrants.subjectUserId, userId)),
        and(eq(connectionGrants.kind, "agent"), eq(connectionGrants.subjectAgentId, agentId)),
        ...(teamIds.length > 0
          ? [and(eq(connectionGrants.kind, "team"), inUuidArray(connectionGrants.subjectTeamId, teamIds))]
          : []),
      ),
    ));
    for (const grant of grants) {
      const matching = grantsByConnection.get(grant.connectionId);
      if (matching) matching.push(grant);
      else grantsByConnection.set(grant.connectionId, [grant]);
    }

    const authorizedIds = [...new Set(grants.filter(grant => grant.status === "active").map(grant => grant.connectionId))];
    if (authorizedIds.length > 0) {
      const entries = await db.select({
        connectionId: toolCatalogEntries.connectionId,
        toolName: toolCatalogEntries.toolName,
        description: toolCatalogEntries.description,
        lastSeenAt: toolCatalogEntries.lastSeenAt,
      }).from(toolCatalogEntries).where(and(
        eq(toolCatalogEntries.companyId, companyId), eq(toolCatalogEntries.status, "active"),
        inArray(toolCatalogEntries.connectionId, authorizedIds),
      ));
      for (const entry of entries) {
        const catalog = catalogsByConnection.get(entry.connectionId);
        if (catalog) catalog.push(entry);
        else catalogsByConnection.set(entry.connectionId, [entry]);
      }
    }
    return { grantsByConnection, catalogsByConnection, agentTeamIds };
  }

  // Readiness uses the same credential, feature and assignment checks as the
  // runtime's AgentMail tools; it never starts a worker or contacts the provider.
  function assignedAgentmailInboxes(database: Db, companyId: string, agentId: string) {
    return emailChannelService(database, { heartbeat: { wakeup: async () => {
      throw new Error("Connection discovery cannot start an email worker");
    } } }).assignedInboxes(companyId, agentId);
  }

  async function resolveService(service: string, companyId: string, userId: string, agentId: string, purpose?: "ai" | "channel", discovery?: {
    settings: Awaited<ReturnType<ReturnType<typeof instanceSettingsService>["getExperimental"]>>;
    configured?: { connection: ToolConnection; application?: ToolApplication; grants: DiscoveryGrant[] };
    agentTeamIds?: ReadonlySet<string>;
  }) {
    if (!service.startsWith("connection:")) {
      const catalogSlug =
        purpose === "ai"
          ? aiConnectionCatalogSlug(service)
          : purpose === "channel"
            ? normalizeCatalogAppSlug(service)
            : service;
      const app = getAppStoreDefinition(catalogSlug);
      if (!app) throw notFound("Connection service was not found");
      if (app.experimentalFeatureKey && !isConnectorFeatureEnabled(app, discovery?.settings ?? await instanceSettingsService(db).getExperimental())) {
        throw notFound("Connection service was not found");
      }
      if (purpose === "channel" && !getAvailableConnectionMethods(app).some(method => method.purpose === "channel")) {
        throw unprocessable("This channel connection is not available");
      }
      const methods = purpose === "ai" ? getAvailableConnectionMethods(app).filter(method => method.transport === "runtime_auth")
        : purpose === "channel" ? getAvailableConnectionMethods(app).filter(method => method.purpose === "channel")
        : availableToolConnectionMethods(app);
      return { ...app, available: app.availability?.available !== false,
        searchCapabilities: methods.map((method) =>
          `${method.whenToUse} ${method.capabilityProfile?.label ?? ""} ${method.capabilityProfile?.description ?? ""}`).join(" "),
        methods: methods.map((method) => ({
          key: method.key, label: method.label ?? method.key, auth: method.auth,
        })), source: "catalog" as const };
    }
    const id = service.slice("connection:".length);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw notFound("Configured connection was not found");
    }
    const preloaded = discovery?.configured;
    const configured = isUuidLike(id) && preloaded?.connection.id === id && preloaded.connection.companyId === companyId
      ? preloaded : undefined;
    const connection = configured?.connection ?? await access.getConnection(id, companyId);
    if (connection.connectionPurpose === "ai" && purpose !== "ai") throw notFound("AI authentication is not a tool connection");
    const grants = configured?.grants ?? (await access.listConnectionGrants(id, companyId)).grants;
    const resolvedAgentTeamIds = discovery?.agentTeamIds
      ?? (grants.some(grant => grant.status === "active" && grant.kind === "team" && Boolean(grant.subjectTeamId))
        ? new Set(await getEffectiveAgentTeamIds(db, companyId, userId, agentId))
        : undefined);
    if (connection.status === "archived" || !grants.some(grant => grant.status === "active" && grantMatchesAudience(grant, userId, agentId, resolvedAgentTeamIds))) {
      throw notFound("Configured connection was not found");
    }
    const application = configured?.application ?? await access.getApplication(connection.applicationId, companyId);
    const definition = (application.applicationKey != null ? getAppDefinitionForApplicationKey(application.applicationKey) : null)
      ?? getCatalogAppStoreDefinition(sourceSlugForApplication(application))
      ?? (typeof connection.config?.sourceTemplateKey === "string"
        ? (getCatalogAppStoreDefinition(connection.config?.sourceTemplateKey) ?? getAppDefinitionForApplicationKey(connection.config?.sourceTemplateKey)) : null);
    if (definition?.experimentalFeatureKey && !isConnectorFeatureEnabled(definition,
      discovery?.settings ?? await instanceSettingsService(db).getExperimental())) {
      throw notFound("Configured connection was not found");
    }
    return {
      slug: service, name: connection.name, description: application.description, searchCapabilities: "",
      branding: { logoUrl: undefined, darkLogoUrl: undefined },
      available: connection.enabled,
      methods: [{ key: "configured", label: "Use configured connection", auth:
        connection.authKind === "oauth" ? "oauth" as const : connection.authKind === "none" ? "none" as const : "api_key" as const }],
      source: "configured" as const,
    };
  }

  async function search(
    claims: ConnectionRunClaims,
    query: string,
    options: { retryProviderChoice?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<ConnectionsSearchResult> {
    const timeoutMs = options.timeoutMs ?? CONNECTIONS_SEARCH_TIMEOUT_MS;
    const bounded = timeoutMs > 0 && Number.isFinite(timeoutMs);
    const deadlineAtMs = bounded ? Date.now() + timeoutMs : null;
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason);
      else options.signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    const timer = bounded
      ? setTimeout(() => controller.abort(connectionsSearchTimeoutError(timeoutMs)), timeoutMs)
      : null;
    const { signal } = controller;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      const fail = () => reject(signal.reason ?? connectionsSearchTimeoutError(timeoutMs));
      if (signal.aborted) fail();
      else {
        onAbort = fail;
        signal.addEventListener("abort", fail, { once: true });
      }
    });
    async function withStatementTimeout<T>(
      fn: (txDb: Db) => Promise<T>,
      shouldRun?: () => boolean,
    ): Promise<T | undefined> {
      signal.throwIfAborted();
      if (shouldRun && !shouldRun()) return undefined;
      if (deadlineAtMs === null) return fn(db);
      if (Date.now() >= deadlineAtMs) throw connectionsSearchTimeoutError(timeoutMs);
      try {
        return await db.transaction(async (rawTx) => {
          if (signal.aborted) throw signal.reason ?? connectionsSearchTimeoutError(timeoutMs);
          if (shouldRun && !shouldRun()) return undefined;
          const tx = rawTx as unknown as Db;
          const budgetMs = Math.max(1, Math.floor(deadlineAtMs - Date.now()));
          await tx.execute(sql`select set_config('statement_timeout', ${`${budgetMs}ms`}, true)`);
          return fn(tx);
        });
      } catch (error) {
        if (isStatementTimeoutError(error)) {
          const timeoutError = connectionsSearchTimeoutError(timeoutMs);
          controller.abort(timeoutError);
          throw timeoutError;
        }
        throw error;
      }
    }
    const runSearch = (async () => {
      signal.throwIfAborted();
      const pendingManagement: PendingManagement = new Map();
      const result = (await withStatementTimeout((txDb) =>
        createConnectionIntentService(txDb).searchResults(claims, query, options, pendingManagement, signal),
      ))!;
      signal.throwIfAborted();
      // Attach management only to returned results, a few at a time. The
      // resolvers are keyed by the result objects searchResults returns; a
      // failure stops the other workers before they take another result.
      const pending = result.results.flatMap(item => {
        const resolve = pendingManagement.get(item);
        return resolve ? [{ item, resolve }] : [];
      });
      if (pending.length > 0) {
        let next = 0;
        let failed = false;
        const workerCount = Math.min(SEARCH_MANAGEMENT_CONCURRENCY, pending.length);
        await Promise.all(Array.from({ length: workerCount }, async () => {
          await withStatementTimeout(async (workerDb) => {
            while (!failed && !signal.aborted && next < pending.length) {
              const entry = pending[next++]!;
              try {
                entry.item.methods = await entry.resolve(workerDb);
              } catch (error) {
                failed = true;
                throw error;
              }
            }
          }, () => !failed && !signal.aborted && next < pending.length);
        }));
      }
      signal.throwIfAborted();
      return result;
    })();
    // Prevent unhandled rejection if the timeout/abort wins the race while DB work is still unwinding.
    runSearch.catch(() => undefined);
    try {
      return await Promise.race([runSearch, aborted]);
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
      if (options.signal) options.signal.removeEventListener("abort", onCallerAbort);
    }
  }

  async function searchResults(claims: ConnectionRunClaims, query: string, options: { retryProviderChoice?: boolean },
    pendingManagement: PendingManagement, signal?: AbortSignal): Promise<ConnectionsSearchResult> {
    signal?.throwIfAborted();
    const { run, agent, issue, lowTrust } = await loadRunContext(claims);
    signal?.throwIfAborted();
    const settings = await instanceSettingsService(db).getExperimental();
    const [company] = await db.select({ prefix: companies.issuePrefix }).from(companies).where(eq(companies.id, run.companyId));
    if (!company) throw notFound("Company was not found");
    const explicit = explicitAggregatorQuery(query);
    const serviceQuery = explicit?.serviceQuery ?? query;
    const preparedQuery = prepareConnectionSearch(serviceQuery);
    const inventory = await connectionInventory(run.companyId);
    const userId = run.responsibleUserId!;
    const candidates: Array<{ item: ConnectionSearchResultItem; score: number; nameScore: number }> = [];
    // New setup of these native services is offered through aggregators instead.
    const yieldsToAggregators = createNativeConnectorYield(settings);
    const yieldingServices = new Set<string>();
    const discoveryMethods = (app: (typeof APP_STORE_DEFINITIONS)[number]) => getAvailableConnectionMethods(app)
      .filter(method => method.purpose !== "channel" || app.slug === "agentmail"
        || isChatProviderEnabled(method.provider, settings));
    const connectionsByService = new Map<string, ToolConnection[]>();
    for (const connection of inventory.connections) {
      if (connection.status === "archived") continue;
      const slug = sourceSlugForConnection(connection, inventory.applicationsById);
      const matching = connectionsByService.get(slug);
      if (matching) matching.push(connection);
      else connectionsByService.set(slug, [connection]);
    }
    const services = [...APP_STORE_DEFINITIONS.filter(app => isConnectorFeatureEnabled(app, settings)
      && discoveryMethods(app).length).map((app) => app.slug),
      ...[...connectionsByService.keys()].filter(service => service.startsWith("connection:"))];
    const serviceConnections = new Map(services.map(service => {
      const definition = getAppStoreDefinition(service);
      const methods = definition ? discoveryMethods(definition) : [];
      const aiOnly = definition && methods.every(method => method.purpose === "ai");
      const matching = (connectionsByService.get(service) ?? []).filter(connection =>
        aiOnly ? connection.connectionPurpose === "ai" : connection.connectionPurpose !== "ai");
      return [service, { definition, methods, aiOnly, matching }] as const;
    }));
    const { grantsByConnection, catalogsByConnection: authorizedCatalogs, agentTeamIds } = await loadDiscoveryIndex(
      run.companyId, userId, agent.id, [...serviceConnections.values()].flatMap(({ matching }) => matching.map(connection => connection.id)),
    );
    // Deferred management enrichment for catalog and configured results, and
    // per-search memos so identical authorization questions are asked once.
    const capabilities = new Map<string, Promise<Awaited<ReturnType<ReturnType<typeof connectionManagementService>["capability"]>>>>();
    // One actor and probe scope for every probe: the actor's own agent, run
    // identity and task reads are shared by this search's descriptions.
    const managementActor = { type: "agent" as const, companyId: run.companyId,
      agentId: agent.id, runId: run.id, onBehalfOfUserId: run.responsibleUserId };
    const probeScope = createCapabilityProbeScope(managementActor);
    // Surface authorized saved AI connections alongside matching AI provider catalog
    // entries using the same company-scoped visibility and connections:read rules as
    // GET /api/companies/:companyId/ai-connections. Skip all extra reads when the query
    // cannot match any AI provider catalog entry or non-archived AI connection.
    const savedAiByService = new Map<string, ConnectionSearchSavedAiConnection[]>();
    const nonArchivedAiConnections = inventory.connections.filter(
      (connection) => connection.connectionPurpose === "ai" && connection.status !== "archived",
    );
    if (nonArchivedAiConnections.length > 0) {
      const queryCouldMatchAi = [...serviceConnections.values()].some(({ definition, methods, aiOnly }) => {
        if (!aiOnly || !definition) return false;
        const capabilitiesText = methods
          .map((method) => `${method.whenToUse} ${method.label ?? ""} ${method.capabilityProfile?.description ?? ""}`)
          .join(" ");
        return scoreConnectionSearch(preparedQuery, [definition.slug, definition.name], `${definition.description ?? ""} ${capabilitiesText}`).score > 0;
      }) || nonArchivedAiConnections.some((connection) => {
        const aiConfig = record(connection.config?.ai);
        const routing = record(aiConfig?.routing);
        const provider = text(aiConfig?.provider) ?? "";
        const routingKind = text(routing?.kind) ?? "";
        return scoreConnectionSearch(preparedQuery, [connection.name], `${provider} ${routingKind}`).score > 0;
      });

      if (queryCouldMatchAi) {
        const nonArchivedAiConnectionIds = new Set(nonArchivedAiConnections.map((connection) => connection.id));
        const listedAi = (await aiConnectionService(db).list(run.companyId, userId, agent.id))
          .filter((account) => account.status !== "revoked" && nonArchivedAiConnectionIds.has(account.id));
        const readableAi = await connectionManagementService(db).filterReadableAiConnections(
          managementActor,
          run.companyId,
          listedAi,
          { probeScope },
        );
        for (const account of readableAi) {
          if (account.status === "revoked") continue;
          const catalogSlug = aiConnectionCatalogSlug(account.provider, account.routing);
          const safeEntry: ConnectionSearchSavedAiConnection = {
            connectionId: account.id,
            grantId: account.grantId,
            name: account.name,
            provider: account.provider,
            method: account.method,
            ownership: account.ownership,
            status: account.status,
            routingKind: account.routing?.kind ?? null,
          };
          const bucket = savedAiByService.get(catalogSlug);
          if (bucket) bucket.push(safeEntry);
          else savedAiByService.set(catalogSlug, [safeEntry]);
        }
      }
    }
    function managementCapability(workerDb: Db, purpose: "chat" | "ai" | "tool", provider: string, ready: ToolConnection | null) {
      const selfServiceUserId = ready?.createdByUserId ?? (purpose === "ai" ? run.responsibleUserId : null);
      const key = JSON.stringify([purpose, provider, ready?.id ?? null, selfServiceUserId ?? null]);
      let capability = capabilities.get(key);
      if (!capability) {
        capability = connectionManagementService(workerDb).capability(managementActor, "connections:configure", { type: "connection_management",
          companyId: run.companyId, purpose, provider, connectionId: ready?.id, operation: "configure", selfServiceUserId }, { probeScope });
        capabilities.set(key, capability);
      }
      return capability;
    }
    const toolAccessSummaries = new Map<string, Promise<{ allowedCount: number; askFirstCount: number }>>();
    function connectionToolAccess(workerDb: Db, connectionId: string) {
      let summary = toolAccessSummaries.get(connectionId);
      if (!summary) {
        summary = import("./tool-gateway.js").then(({ createToolGatewayService }) => createToolGatewayService(workerDb).summarizeConnectionAccessForAgent({
          companyId: run.companyId, connectionId, agentId: agent.id, heartbeatRunId: run.id, issueId: issue?.id, signal,
        }));
        toolAccessSummaries.set(connectionId, summary);
      }
      return summary;
    }
    let agentRowRead: Promise<typeof agents.$inferSelect | undefined> | undefined;
    const discoveryAgentRow = () => agentRowRead ??= db.select().from(agents)
      .where(and(eq(agents.companyId, run.companyId), eq(agents.id, agent.id))).then(rows => rows[0]);
    let effectiveAssignments: ReturnType<typeof access.getEffectiveToolAssignmentsForAgent> | undefined;
    const denials = new Map<string, Promise<boolean>>();
    function deniedForService(service: string) {
      const previous = denials.get(service);
      if (previous) return previous;
      effectiveAssignments ??= access.getEffectiveToolAssignmentsForAgent(run.companyId, agent.id, lowTrust ? { lowTrust: true } : undefined);
      const denial = administrativeDenial(run.companyId, agent.id, service, inventory, effectiveAssignments);
      denials.set(service, denial);
      return denial;
    }

    for (const [service, { definition, methods: availableMethods, aiOnly, matching }] of serviceConnections) {
      signal?.throwIfAborted();
      const custom = service.startsWith("connection:");
      const connection = custom ? matching[0] : undefined;
      if (custom && !connection) continue;
      let app;
      try {
        app = await resolveService(service, run.companyId, userId, agent.id, undefined, {
          settings,
          agentTeamIds,
          configured: connection ? {
            connection,
            application: inventory.applicationsById.get(connection.applicationId),
            grants: grantsByConnection.get(connection.id) ?? [],
          } : undefined,
        });
      } catch (error) {
        if (custom && (error as { status?: number }).status === 404) continue;
        throw error;
      }
      if (definition) {
        const methods = availableMethods;
        app = { ...app, searchCapabilities: methods.map(method => `${method.whenToUse} ${method.label ?? ""} ${method.capabilityProfile?.description ?? ""}`).join(" "),
          methods: methods.map(method => ({ key: method.key, label: method.label ?? method.key, auth: method.auth,
            purpose: method.purpose ?? "tool",
            ...(method.purpose === "channel" && method.provider ? {
              setupPath: `/${company.prefix}/apps/chat/connect?${new URLSearchParams({ provider: method.provider, purpose: "chat", agentId: agent.id })}`,
            } : method.purpose === "ai" ? { setupPath: `/${company.prefix}/apps/connect?${new URLSearchParams({ source: service })}` } : {}),
          })),
        };
      }
      const reauthorizationRequired = matching.filter(connection => {
        const audience = grantsByConnection.get(connection.id) ?? [];
        return !audience.some(grant => grant.status === "active")
          && audience.some(grant => grant.status === "needs_reauthorization");
      });
      const savedAi = aiOnly ? (savedAiByService.get(service) ?? []) : [];
      const catalog = matching.flatMap(connection => authorizedCatalogs.get(connection.id) ?? []);
      const { score, nameScore } = scoreConnectionSearch(
        preparedQuery,
        [app.slug, app.name, ...savedAi.map((saved) => saved.name)],
        `${app.description ?? ""} ${app.searchCapabilities} ${savedAi.map((saved) => `${saved.provider} ${saved.routingKind ?? ""}`).join(" ")} ${catalog.map(tool => `${tool.toolName} ${tool.description ?? ""}`).join(" ")}`,
      );
      if (!score) continue;
      if (definition && !matching.length && yieldsToAggregators(definition)) yieldingServices.add(service);
      const ready = await usableConnectionForAgent({ companyId: run.companyId, agentId: agent.id,
        responsibleUserId: userId, serviceSlug: service, purpose: aiOnly ? "ai" : service === "agentmail" ? "channel" : undefined,
        lowTrust, discovery: { matching, grantsByConnection, agentTeamIds }, agentRow: discoveryAgentRow });
      const denied = !aiOnly && !ready && matching.length > 0 && await deniedForService(service);
      // Management capability and tool-access summaries cost several
      // authorization reads per method. Only returned results need them, so
      // they are attached after ranking (see withManagement).
      const methods: ConnectionSearchResultItem["methods"] = app.methods.map(method => ({ ...method }));
      const item: ConnectionSearchResultItem = {
        service, name: app.name, description: app.description ?? null, logoUrl: app.branding.logoUrl ?? null,
        methods, source: app.source,
        state: ready ? "ready" : (denied && !isRemoteMcpConnectorId(service)) || !app.available || !app.methods.length ? "unavailable"
          : matching.length ? "needs_user_action" : "available",
        reason: ready ? "Connection is installed and usable by this agent" : denied ? "Ask the responsible user to grant this agent access with connection_request" : !app.available ? "Connection is disabled or unavailable"
          : reauthorizationRequired.length ? `"${reauthorizationRequired[0]!.name}" must be signed in again. A person who manages this connection must reconnect it on its app page`
          : matching.some((connection) => isToolConnectionAttentionHealth(connection.healthStatus)) ? "Connection needs attention"
          : savedAi.some((saved) => saved.status === "connected") ? "Saved AI connections are available for this provider"
          : matching.length ? "Review identity and access for this agent" : "Connect this service to continue",
        connectionId: ready?.id ?? null,
        ...(savedAi.length ? { savedConnections: savedAi } : {}),
      };
      const managedService = service;
      pendingManagement.set(item, async (workerDb) => {
        const resolvedMethods: ConnectionSearchResultItem["methods"] = [];
        for (const method of app.methods) {
          signal?.throwIfAborted();
          const declaredPurpose = availableMethods.find(candidate => candidate.key === method.key)?.purpose;
          const purpose = declaredPurpose === "channel" ? "chat" : declaredPurpose === "ai" ? "ai" : "tool";
          const capability = await managementCapability(workerDb, purpose, managedService, ready);
          const toolAccess = ready && purpose === "tool" ? await connectionToolAccess(workerDb, ready.id) : null;
          resolvedMethods.push({ ...method, management: { ...capability, canUse: toolAccess ? toolAccess.allowedCount > 0 : Boolean(ready),
            requiresApproval: Boolean(toolAccess?.askFirstCount), requiresHumanAuthentication: method.auth !== "none" && !ready,
            nextApiOperation: purpose === "chat" ? "POST /api/companies/{companyId}/chat-endpoints"
              : purpose === "ai" ? "POST /api/companies/{companyId}/ai-connections" : "POST /api/companies/{companyId}/tools/apps/connect" } });
        }
        return resolvedMethods;
      });
      candidates.push({ score, nameScore, item });
    }
    for (const app of APP_STORE_DEFINITIONS) {
      if (!isConnectorFeatureEnabled(app, settings) || discoveryMethods(app).length || findAggregatorService(app.slug) || findAggregatorService(app.name)
        || !getAvailableConnectionMethods(app).some(method => method.purpose === "channel" && !isChatProviderEnabled(method.provider, settings))) continue;
      const channelMethods = getAvailableConnectionMethods(app).filter(method => method.purpose === "channel");
      const { score, nameScore } = scoreConnectionSearch(preparedQuery, [app.slug, app.name],
        `${app.description ?? ""} ${channelMethods.map(method => `${method.whenToUse} ${method.label ?? ""}`).join(" ")}`);
      if (!score) continue;
      candidates.push({ score, nameScore, item: {
        service: app.slug, name: app.name, description: app.description ?? null, logoUrl: app.branding.logoUrl ?? null,
        methods: [], source: "catalog", state: "unavailable", connectionId: null,
        reason: `${app.name} chat is turned off on this instance. An instance admin turns it on with Chat connectors on [Experimental settings](/${company.prefix}/company/settings/instance/experimental); `
          + "then a person who manages connections can set it up. Agents cannot change instance settings. "
          + "Tell the person this, link that page and reply; do not create a chat endpoint, substitute another channel or search for another route.",
      }});
    }
    // A yielded native service is not offered for new setup when an aggregator
    // route can serve it; its routes take its place in ranked results, so broad
    // and capability-only searches still find the app. Without a route the
    // native service remains the fallback.
    const yieldedRoutes: typeof candidates = [];
    for (const service of yieldingServices) {
      signal?.throwIfAborted();
      const candidate = candidates.find(({ item }) => item.service === service);
      const routes = candidate ? await aggregatorAlternatives(service, candidate.item.name, findAggregatorService(service)) : [];
      if (!routes.length) continue;
      candidates.splice(candidates.indexOf(candidate!), 1);
      yieldedRoutes.push(...routes.map(item => ({ item, score: candidate!.score, nameScore: candidate!.nameScore })));
    }
    const publicMatches = searchAggregatorServices(preparedQuery);
    const bestMatches = publicMatches.filter(match => Math.floor(match.nameScore / 100) === Math.floor((publicMatches[0]?.nameScore ?? 0) / 100));
    const namedPublicService = findAggregatorService(serviceQuery, publicMatches);
    const publicService = namedPublicService ?? (bestMatches.length === 1 ? bestMatches[0]!.service : undefined);
    // Extract service namespaces only from the current identity's indexed tools.
    // Generic provider search/execute descriptions do not prove app support.
    const indexedServices = new Set<string>();
    for (const connection of inventory.connections) {
      const provider = sourceSlugForConnection(connection, inventory.applicationsById);
      if (!isRemoteMcpConnectorId(provider) || !connection.enabled || connection.status === "archived") continue;
      for (const entry of authorizedCatalogs.get(connection.id) ?? []) {
        const namespace = entry.toolName.toLowerCase().match(/^([a-z0-9-]+)[_.:]/)?.[1];
        if (namespace && !isRemoteMcpConnectorId(namespace)) indexedServices.add(namespace);
        if (provider === "executor" && entry.toolName === "execute") {
          for (const line of (entry.description ?? "").split("\n")) {
            const slug = line.trim().match(/^- `([a-z0-9][a-z0-9-]{0,79})`$/)?.[1];
            if (slug) indexedServices.add(slug);
          }
        }
      }
    }
    const indexedMatches = [...indexedServices].map(slug => ({ slug, ...scoreConnectionSearch(preparedQuery, [slug]) }))
      .filter(match => match.nameScore > 0).sort((a, b) => b.score - a.score);
    const bestExternalTier = Math.floor(Math.max(publicMatches[0]?.nameScore ?? 0, indexedMatches[0]?.nameScore ?? 0) / 100);
    // Native preference applies to the same app or equally strong name matches.
    // A typo match such as Notion must not hide the distinctly named app Motion.
    const exact = candidates.filter(({ item, nameScore }) => ((nameScore >= 200 && Math.floor(nameScore / 100) >= bestExternalTier) || item.service === publicService?.slug)
      && (!isRemoteMcpConnectorId(item.service) || (!publicService && !indexedMatches.length)));
    const ranked = () => [...candidates, ...yieldedRoutes].sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
      .slice(0, 40).map(({ item }) => item);
    // Aggregator routes need a recorded provider choice before connection_request.
    const rankedResult = async (suggestions = false) => {
      const results = ranked();
      if (results.some(item => item.source === "aggregator")) return discoverySuggestions(results);
      // Only a single unconnected tool result can tell the agent to configure it.
      const setupRequested = !suggestions && results.length === 1
        && await latestHumanMessageRequestsSetup(run.companyId, issue.id, run.responsibleUserId!, results[0]!);
      return directSearchResult(query, results, company.prefix, suggestions, setupRequested);
    };
    const targetService = publicService?.slug ?? (indexedMatches.length === 1 ? indexedMatches[0]!.slug : normalizeConnectionQuery(serviceQuery).replaceAll(" ", "-"));
    // Indexed-only app labels must be identical when requests re-search the slug.
    const targetName = publicService?.name ?? targetService.split("-").map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
    const previous = await providerSelections(run.companyId, issue.id, agent.id, run.responsibleUserId!, `connection-provider:${targetService}`);
    const explicitConsent = explicit && await hasExplicitProviderRequest(run.companyId, issue.id, run.responsibleUserId!, targetService, explicit.provider, previous[0]);
    if (exact.length && (!explicitConsent || exact.some(({ item }) => item.state === "unavailable"))) {
      // An aggregator listing such as "Circleback MCP" is the same app as the
      // built-in "Circleback"; compare its aliases too, not only its listed name.
      const otherApps = bestMatches.filter(({ service, nameScore }) => nameScore >= 200 && !exact.some(({ item }) =>
        item.service === service.slug || [service.name, ...service.aliases].some(name =>
          scoreConnectionSearch(name, [item.name]).nameScore === 1000)));
      if (otherApps.length && !exact.some(({ item }) => item.state === "unavailable")) {
        const otherRoutes = (await Promise.all(otherApps.slice(0, 10).map(({ service }) =>
          aggregatorAlternatives(service.slug, service.name, service)))).flat();
        if (otherRoutes.length) return discoverySuggestions([...ranked(), ...otherRoutes]);
      }
      return rankedResult();
    }
    async function aggregatorAlternatives(targetService: string, targetName: string, publicService?: AggregatorServiceDefinition) {
      const alternatives: ConnectionSearchResultItem[] = [];
      if (/^[a-z0-9][a-z0-9-]{0,79}$/.test(targetService)) {
        for (const provider of AGGREGATOR_PRIORITY) {
          // Broad execute/search descriptions are not evidence of app support. Only a
          // namespaced action (or an explicitly listed Executor integration) qualifies.
          const connections = (connectionsByService.get(provider) ?? []).filter(connection => connection.enabled);
          let indexedAt: Date | undefined;
          for (const connection of connections) {
            const entries = authorizedCatalogs.get(connection.id) ?? [];
            const matching = entries.filter(entry => {
              const name = entry.toolName.toLowerCase();
              return name.startsWith(targetService + "_") || name.startsWith(targetService + ".") || name.startsWith(targetService + ":")
                || provider === "executor" && entry.toolName === "execute"
                  && (entry.description ?? "").split("\n").some(line => line.trim() === "- `" + targetService + "`");
            });
            for (const entry of matching) if (!indexedAt || entry.lastSeenAt > indexedAt) indexedAt = entry.lastSeenAt;
          }
          const publishedAt = publicService ? (publicService.providers as Partial<Record<string, string>>)[provider] : undefined;
          const published = Boolean(publishedAt);
          if (!published && !indexedAt) continue;
          if (await deniedForService(provider)) continue;
          const app = await resolveService(provider, run.companyId, userId, agent.id, undefined, { settings });
          if (!app.available || !app.methods.length) continue;
          const providerConnections = serviceConnections.get(provider);
          const ready = await usableConnectionForAgent({ companyId: run.companyId, agentId: agent.id, responsibleUserId: userId, serviceSlug: provider, lowTrust, inventory,
            discovery: providerConnections ? { matching: providerConnections.matching, grantsByConnection } : undefined });
          alternatives.push({
            service: `via:${provider}:${targetService}`, name: `${targetName} through ${app.name}`,
            source: "aggregator", state: "available", description: `Connect ${targetName} through ${app.name}, an external service.`,
            logoUrl: app.branding.logoUrl ?? null, methods: app.methods, connectionId: ready?.id ?? null,
            reason: ready ? `${app.name} is connected; verify ${targetName} authorization and the requested action.`
              : provider === "arcade" ? "Set up an Arcade gateway with this app's tools, then authorize the app."
              : `Connect ${app.name}, then verify and authorize ${targetName}.`,
            aggregator: { provider, targetService, targetName, evidenceUrl: published ? publicService?.evidenceUrls?.[provider] ?? AGGREGATOR_CATALOG_SOURCES[provider] ?? null : null,
              verifiedAt: publishedAt ?? indexedAt!.toISOString(),
              readiness: ready ? "requires_app_verification" : "requires_provider_setup" },
          });
        }
      }
      return alternatives;
    }
    const alternatives = await aggregatorAlternatives(targetService, targetName, publicService);
    // A typo/prefix match is a discovery hint, not a selected app. Generic
    // capabilities (e.g. "pages") can resemble a catalog name ("Page X").
    // Retain authorized installed matches instead of prescribing provider consent.
    const namedTarget = namedPublicService !== undefined
      || indexedMatches.some(match => match.slug === targetService && match.nameScore >= 500);
    if (alternatives.length && !namedTarget) {
      return discoverySuggestions([...ranked(), ...alternatives]);
    }
    if (explicit && explicitConsent) {
      const selected = alternatives.find(item => item.aggregator?.provider === explicit.provider);
      if (!selected) return { version: 1, query, results: [], instruction: "The explicitly requested external provider is unavailable or its app support could not be verified. Explain the limitation. Do not switch providers automatically." };
      return { version: 1, query, results: [{ ...selected, service: explicit.provider }],
        instruction: `The user explicitly requested ${AGGREGATOR_NAMES[explicit.provider]}. Disclose that this external service handles the connection and requests to ${targetName}. Do not ask another provider-choice question or substitute another provider. Call connection_request with service ${explicit.provider} and targetService ${targetService}. Follow its returned instruction; app authorization is not yet verified.` };
    }
    if (!alternatives.length && bestMatches.length > 1) {
      const matches = (await Promise.all(bestMatches.slice(0, 10).map(({ service }) =>
        aggregatorAlternatives(service.slug, service.name, service)))).flat();
      if (matches.length) return discoverySuggestions([...ranked(), ...matches]);
    }
    if (!alternatives.length) return rankedResult(true);
    const question = aggregatorProviderQuestion(targetService, targetName, alternatives);
    const latest = previous[0];
    if (latest && (latest.status === "pending" || !options.retryProviderChoice)) {
      if (latest.status === "pending") return { version: 1, query, results: alternatives, instruction: "The provider-choice question is already pending. Finish independent work, then yield. Do not ask again.", selectionInteractionId: latest.id };
      const choice = selectedProvider(latest, question);
      if (choice === "none" || latest.status === "cancelled") return { version: 1, query, results: [], instruction: "The user declined external providers for this service. Do not connect or ask again. Explain that access remains unavailable. Only if the user explicitly asks to reconsider, search again with retryProviderChoice true." };
      const selected = alternatives.find(item => item.service === choice);
      if (selected) return { version: 1, query, results: [selected], selectionInteractionId: latest.id,
        instruction: `The user selected ${selected.name}. Call connection_request with service ${selected.service} and selectionInteractionId ${latest.id}. Follow its returned instruction; underlying app access is not yet verified.` };
      if (choice) return { version: 1, query, results: [], instruction: "The chosen external provider is no longer available for this service. Explain the restriction or missing support. Do not switch providers automatically. The user may explicitly request a new provider choice." };
    }
    // An agent's query is not proof of human choice. Keep its named provider as
    // the sole confirmation option unless a saved user message proves consent.
    const offered = explicit ? alternatives.filter(item => item.aggregator?.provider === explicit.provider) : alternatives;
    if (!offered.length) return { version: 1, query, results: [], instruction: "The requested external provider is unavailable. Do not switch providers automatically." };
    const providerQuestion = aggregatorProviderQuestion(targetService, targetName, offered);
    return { version: 1, query, results: offered, providerQuestion, providerQuestionSet: aggregatorProviderQuestionSet(providerQuestion),
      instruction: "No matching built-in Paperclip connection was found. Ask the responsible user with providerQuestion exactly as returned (including its id, full prompt, and options). With native request_human_input, use interactionKind questions, continuationPolicy wake_assignee, and payload {version:1, questionSet:providerQuestionSet} exactly as returned. Otherwise use ask_user_questions with payload {version:1, questions:[providerQuestion]}. These are external services. Wait for the saved answer; then call connection_request with the selected service identifier and selectionInteractionId set to the answered question interaction ID. None for now means do not connect. Do not claim app access yet." };

    function discoverySuggestions(results: ConnectionSearchResultItem[]): ConnectionsSearchResult {
      const seen = new Set<string>();
      return { version: 1, query, results: results.filter(item => !seen.has(item.service) && Boolean(seen.add(item.service))).slice(0, 40),
        instruction: "These are possible connection matches. Choose the relevant service and method using descriptions and purposes. For available or needs_user_action results, tool methods and AgentMail use connection_request to show the inline setup card; other channel or AI methods use setupPath. Use ready tools as installed; ready AI authentication applies to the next execution without reconnection. For an aggregator result, search its aggregator.targetService to obtain the provider-choice question and follow that instruction before requesting a connection. Respect unavailable states. Do not treat a search match as provider consent or app authorization." };
    }
  }

  function directSearchResult(query: string, results: ConnectionSearchResultItem[], prefix: string, suggestions = false, setupRequested = false): ConnectionsSearchResult {
    const ownServer = `the person adds it as their own MCP server on [Connect your own MCP server](/${prefix}/apps/byo): they enter the URL and type any API key into that page's secure field themselves. `
      + "An agent cannot enter the key. Do not create the connection yourself, ask for the key in chat or search for another route; link that page and reply.";
    return { version: 1, query, results, instruction: !results.length
      ? `No verified connection route was found. If the person gave the service's own server URL, ${ownServer} Otherwise explain that support could not be verified; do not invent a provider route or request unsupported services.`
      : !suggestions && isRemoteMcpConnectorId(results[0]!.service) && results[0]!.state !== "unavailable"
        ? `${results[0]!.name} is an external service. When the user explicitly names this provider, disclose that it handles the connection and requests to the requested app; no additional provider-choice question is necessary. ${results[0]!.state === "ready" ? aggregatorContinuationInstruction(results[0]!.service, "The requested app") : "Call connection_request with the returned service identifier and follow its instruction. Provider setup does not yet verify underlying app access."}`
      : (!suggestions || results.length === 1) && results[0]!.state === "unavailable" ? "This connection is unavailable or administratively restricted. Explain the reason. Do not bypass it using another provider."
      : suggestions || results.length > 1 ? `These are ranked connection matches. Choose the relevant service and method using their descriptions and purposes; extra query words need not match.${results.some((item) => item.savedConnections?.length) ? ' For AI provider results that include savedConnections, check each entry\'s status: reuse an entry with status "connected" (connectionId and grantId) when hiring or configuring an agent, and follow the repair/reconnect flow at setupPath for "expired" or "needs_attention" entries instead of reusing them.' : ""} For user-requested configuration, inspect method.management and use search_api/call_api with nextApiOperation when allowed. Hand off only required authentication, consent, credentials, or decisions at the saved setupPath destination. Use connection_request when human setup or access is required for data or actions the person asked for. When the person asked how to connect an app or about its setup options, answer in plain words from these results, naming each method and any prerequisite, and, for a catalog app (a service without the connection: prefix), link its setup page as [Connect <app name>](/${prefix}/apps/connect?source=<service>) instead, because connection_request ends your turn before your answer is shown. A saved connection (service connection:<id>) has no catalog setup page: use connection_request for it. Do not create a connection or saved draft unless the person asked you to set it up. Use ready tools as installed; ready AI authentication is available for the agent's next execution and does not need reconnection. Respect unavailable states and recorded user choices. Clarify only if the intended service is still ambiguous; unrelated matches are not evidence of support. If none of these is the service the person named and they gave that service's own server URL, ${ownServer}`
      : results[0]!.state === "ready" && results[0]!.methods.every(method => method.purpose === "ai")
        ? "AI authentication is available for this agent's next execution. Do not create another connection request or ask the user to reconnect."
      : results[0]!.service === "agentmail"
        ? results[0]!.state === "ready"
          ? "An active AgentMail inbox is assigned to you. Use agentmail_inboxes to read its address. Do not request another connection."
          : "Call connection_request with service agentmail to show the inline API-key card. Do not send a setup link or ask for the key in chat. The card creates an inbox for this agent; wait for completion before claiming an email address."
      : results[0]!.methods.every(method => method.purpose && method.purpose !== "tool")
        ? results[0]!.savedConnections?.length
          ? 'Existing authorized AI connections are listed in savedConnections. Check each entry\'s status: reuse an entry with status "connected" (connectionId and grantId) when hiring or configuring an agent instead of asking the user to reconnect. Do not reuse entries with status "expired" or "needs_attention"; follow the repair/reconnect flow at setupPath or create a new connection through search_api/call_api using nextApiOperation if method.management.allowed. These methods do not use the tool connection_request card.'
          : "Choose the method relevant to the task using its purpose and label. If method.management.allowed, configure through search_api/call_api using nextApiOperation. Hand off only required human authentication or consent at the saved setupPath. These methods do not use the tool connection_request card. Do not claim tools or an inbox are ready before setup finishes."
      : results[0]!.state === "ready" ? "Use the installed connection. Do not create another connection request."
      : setupRequested
        ? "The person asked you to set up this connection. If method.management.allowed, use search_api/call_api with nextApiOperation to configure it. Reuse a saved draft. Use connection_request only for required human input or access. Do not ask a generic confirmation or silently change policy to bypass a failed tool call."
        : results[0]!.service.startsWith("connection:")
        ? `The person has not asked you to set up this connection. Do not create a connection or a saved draft yourself. Call connection_request with service ${results[0]!.service} to show the inline setup card, and until the connection is ready, do not claim access to ${results[0]!.name} or report its data.`
        : `The person has not asked you to set up this connection. Do not create a connection or a saved draft yourself. If they asked how to connect ${results[0]!.name} or about its setup options, answer in plain words from these results, naming each method and any prerequisite, and link its setup page as [Connect ${results[0]!.name}](/${prefix}/apps/connect?${new URLSearchParams({ source: results[0]!.service })}); do not call connection_request for that, because its card ends your turn before your answer is shown. If they need ${results[0]!.name} data for their request, call connection_request with service ${results[0]!.service} to show the inline setup card, which lets them connect or decline. Until the connection is ready, do not claim access to ${results[0]!.name} or report its data.` };
  }

  /** Conservative: a false negative only shows the setup card instead of configuring. */
  async function latestHumanMessageRequestsSetup(companyId: string, issueId: string, userId: string, target: Pick<ConnectionSearchResultItem, "service" | "name">) {
    // Use a persisted human-authored message, never the agent-supplied query.
    const [message] = await db.select({ body: issueComments.body }).from(issueComments).where(and(
      eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
      eq(issueComments.authorUserId, userId), isNull(issueComments.authorAgentId),
      isNull(issueComments.createdByRunId), isNull(issueComments.derivedAuthorAgentId), isNull(issueComments.deletedAt),
    )).orderBy(desc(issueComments.createdAt), desc(issueComments.id)).limit(1);
    if (!message) return false;
    // The setup verb must govern this app: "Connect Slack, then read my Notion"
    // asks to set up Slack, so a Notion result still gets the setup card.
    const clause = message.body.trim().split(/[,.;:!?\n]|\s+(?:then|and|but)\s+/i)[0] ?? "";
    if (!SETUP_REQUEST_PATTERN.test(clause)) return false;
    const words = ` ${normalizeConnectionQuery(clause)} `;
    return [target.name, target.service].some(name => {
      const normalized = normalizeConnectionQuery(name);
      return !!normalized && words.includes(` ${normalized} `);
    });
  }

  async function providerSelections(companyId: string, issueId: string, agentId: string, userId: string, questionId: string) {
    const rows = await db.select().from(issueThreadInteractions).where(and(
      eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, issueId),
      eq(issueThreadInteractions.kind, "ask_user_questions"), eq(issueThreadInteractions.createdByAgentId, agentId),
    )).orderBy(desc(issueThreadInteractions.createdAt));
    return rows.filter(row => (!row.addresseeUserId || row.addresseeUserId === userId)
      && (!row.resolvedByUserId || row.resolvedByUserId === userId)
      && askUserQuestionsPayloadSchema.safeParse(row.payload).success
      && (row.payload as { questions: Array<{ id: string }> }).questions.some(question => question.id === questionId));
  }

  async function hasExplicitProviderRequest(companyId: string, issueId: string, userId: string, target: string, provider: string, latest?: typeof issueThreadInteractions.$inferSelect) {
    if (latest?.status === "pending") return false;
    // Use a persisted human-authored message, never the agent-supplied query or
    // mutable task description. Conservative parsing falls back to confirmation.
    const [message] = await db.select().from(issueComments).where(and(
      eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
      eq(issueComments.authorUserId, userId), isNull(issueComments.authorAgentId),
      isNull(issueComments.createdByRunId), isNull(issueComments.derivedAuthorAgentId), isNull(issueComments.deletedAt),
    )).orderBy(desc(issueComments.createdAt), desc(issueComments.id)).limit(1);
    if (!message || !/^(?:please\s+)?(?:connect|use)\b/i.test(message.body.trim())) return false;
    if (latest && message.createdAt <= (latest.resolvedAt ?? latest.createdAt)) return false;
    const request = explicitAggregatorQuery(message.body);
    if (request?.provider !== provider) return false;
    const known = findAggregatorService(target);
    const requested = normalizeConnectionQuery(request.serviceQuery).replace(/^(?:please )?(?:connect|use) (?:to )?/, "");
    const names = known ? [known.slug, known.name, ...known.aliases] : [target];
    return names.some(name => requested === normalizeConnectionQuery(name));
  }

  function selectedProvider(row: typeof issueThreadInteractions.$inferSelect, expected: ReturnType<typeof aggregatorProviderQuestion>) {
    if (row.status !== "answered" || !row.resolvedByUserId || row.resolvedByAgentId) return null;
    const payload = askUserQuestionsPayloadSchema.safeParse(row.payload);
    const result = askUserQuestionsResultSchema.safeParse(row.result);
    if (!payload.success || !result.success) return null;
    const question = payload.data.questions.find(q => q.id === expected.id);
    const answer = result.data.answers.find(answer => answer.questionId === expected.id);
    if (!question || question.selectionMode !== "single" || !answer || answer.optionIds.length !== 1 || answer.otherText) return null;
    const selected = answer.optionIds[0]!;
    const option = question.options.find(option => option.id === selected);
    // A decline survives copy/catalog revisions; it can never authorize a call.
    if (selected === "none" && option?.label === "None for now") return selected;
    if (question.prompt !== expected.prompt || question.helpText !== expected.helpText) return null;
    const route = parseAggregatorRoute(selected);
    if (!route || expected.id !== `connection-provider:${route.targetService}`) return null;
    const providerName = AGGREGATOR_NAMES[route.provider];
    if (option?.label !== providerName && option?.label !== `${providerName} — Recommended`) return null;
    // Eligibility is checked separately. A changed recommendation order must not
    // erase the human's choice or silently replace it with another provider.
    return selected;
  }

  async function request(
    claims: ConnectionRunClaims,
    serviceSlug: string,
    options: { purpose?: "ai" | "channel"; selectionInteractionId?: string; targetService?: string; connectionId?: string; toolNames?: string[] } = {},
  ): Promise<ConnectionRequestResult> {
    const context = await loadRunContext(claims);
    return requestWithContext(context, serviceSlug, options);
  }

  async function requestWithContext(
    context: Awaited<ReturnType<typeof loadRunContext>>,
    serviceSlug: string,
    options: { agentSetup?: true; agentSetupOperationId?: string; purpose?: "ai" | "channel"; selectionInteractionId?: string; targetService?: string; connectionId?: string; toolNames?: string[] } = {},
  ): Promise<ConnectionRequestResult> {
    const claims = { sub: context.agent.id, company_id: context.run.companyId, run_id: context.run.id, responsible_user_id: context.run.responsibleUserId! };
    const route = parseAggregatorRoute(serviceSlug);
    let upstreamService: { slug: string; name: string; selectionInteractionId?: string } | undefined;
    if (options.targetService) {
      if (route || options.purpose || !isRemoteMcpConnectorId(serviceSlug)) throw unprocessable("An explicit target app requires a direct external-provider request");
      const found = await searchResults(claims, `${options.targetService} through ${serviceSlug}`, {}, new Map());
      const selected = found.results.find(item => item.aggregator?.provider === serviceSlug && (item.service === serviceSlug || Boolean(found.selectionInteractionId && !found.providerQuestion)));
      if (!selected?.aggregator) throw forbidden("The requested provider cannot connect this app without verified support and a recorded user choice or explicit user request");
      // Reuse the saved-answer validation below; a pending question also carries
      // an interaction ID, but is never permission to create the setup card.
      if (selected.service !== serviceSlug) return request(claims, selected.service, { ...options, targetService: undefined, selectionInteractionId: found.selectionInteractionId });
      upstreamService = { slug: selected.aggregator.targetService, name: selected.aggregator.targetName };
    }
    if (route) {
      if (options.purpose) throw unprocessable("Aggregator routes are tool connections only");
      const found = await searchResults(claims, route.targetService, {}, new Map());
      const selected = found.results.find(item => item.service === serviceSlug);
      if (!selected?.aggregator || !options.selectionInteractionId || found.selectionInteractionId !== options.selectionInteractionId) {
        throw forbidden("Choose an external provider using the returned provider question before requesting this connection");
      }
      const rows = await providerSelections(context.run.companyId, context.issue.id, context.agent.id, context.run.responsibleUserId!, `connection-provider:${route.targetService}`);
      const row = rows.find(row => row.id === options.selectionInteractionId);
      if (!row || row.status !== "answered" || row.resolvedByUserId !== context.run.responsibleUserId || row.resolvedByAgentId
        || found.results.length !== 1 || found.providerQuestion) throw forbidden("The provider choice is not a valid saved user answer");
      upstreamService = { slug: route.targetService, name: selected.aggregator.targetName, selectionInteractionId: options.selectionInteractionId };
      serviceSlug = route.provider;
    }
    // AgentMail has one channel method. Infer it from the server-owned catalog
    // identifier instead of asking the model to invent a new tool argument.
    if (serviceSlug === "agentmail" && !options.purpose) options = { ...options, purpose: "channel" };
    const app = await resolveService(serviceSlug, context.run.companyId, context.run.responsibleUserId!, context.agent.id, options.purpose);
    if (!app.available || app.methods.length === 0) {
      throw unprocessable(`Connection service ${serviceSlug} is not available`);
    }
    let accessRequest: ConnectionIntentInteraction["payload"]["accessRequest"];
    const lowTrustRequester = context.lowTrust;
    if (!options.purpose) {
      const inventory = await connectionInventory(context.run.companyId);
      const matching = inventory.connections.filter(connection =>
        sourceSlugForConnection(connection, inventory.applicationsById) === app.slug
        && (!options.connectionId || connection.id === options.connectionId)
        && connection.connectionPurpose !== "ai" && connection.status === "active" && connection.enabled
        && !isToolConnectionAttentionHealth(connection.healthStatus));
      const companyWideIds = lowTrustRequester
        ? await companyWideConnectionIds(db, context.run.companyId, matching.map(connection => connection.id))
        : new Set<string>();
      if (lowTrustRequester && options.connectionId && companyWideIds.has(options.connectionId)) {
        throw conflict(lowTrustCompanyWideConnectionMessage(app.name));
      }
      const eligible = (await Promise.all(matching
        .filter(connection => !companyWideIds.has(connection.id))
        .map(async connection => {
          const { grants } = await access.listConnectionGrants(connection.id, context.run.companyId);
          return grants.some(grant => grant.status === "active" && (
            grant.kind === "organization" || grant.subjectUserId === context.run.responsibleUserId
            || (grant.kind === "agent" && grant.subjectAgentId === context.agent.id))) ? connection : null;
        }))).filter((connection): connection is ToolConnection => Boolean(connection));
      if (options.connectionId && !eligible.length) throw notFound("The saved connection is not eligible for this request");
      if (eligible.length === 1) {
        const connection = eligible[0]!;
        const catalog = (await indexedCatalog(connection.id, context.run.companyId)).filter(tool => tool.entryKind === "tool");
        const names = options.toolNames ?? (app.slug === "composio" ? ["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_MANAGE_CONNECTIONS"] : catalog.map(tool => tool.toolName));
        const tools = names.map(name => catalog.find(tool => tool.toolName === name));
        if (options.toolNames && tools.some(tool => !tool)) {
          // Return discovery metadata only after validating this connection's
          // eligibility. Never substitute guessed names or grant access here.
          const availableNames = catalog.map(tool => tool.toolName).sort();
          throw unprocessable(`A requested tool is not in this connection's active catalog. Available indexed tool names (first ${Math.min(20, availableNames.length)} of ${availableNames.length}): ${JSON.stringify(availableNames.slice(0, 20))}. Request only the needed exact names with connection_request. No access was granted.`);
        }
        const effective = await access.getEffectiveToolAssignmentsForAgent(
          context.run.companyId,
          context.agent.id,
          lowTrustRequester ? { lowTrust: true } : undefined,
        );
        const installed = effective.installedConnections.some(item => item.id === connection.id);
        // Without toolNames the agent is asking whether it can use the service at all.
        // Existing scoped access answers that; only named tools can request more.
        const missing = !installed || (options.toolNames
          ? tools.some(tool => tool && !effective.allowedTools.some(allowed => allowed.id === tool.id))
          : !effective.allowedTools.some(allowed => allowed.connectionId === connection.id));
        if (missing && tools.length && tools.every(tool => Boolean(tool))) {
          // Larger catalogs exceed the access-card bound. Keep scoped discovery
          // actionable without granting access or creating an oversized card.
          if (tools.length > 500) throw unprocessable(`Specify the tools needed for this task (up to 20). ${scopedToolRequestGuidance(connection.id, catalog)}`);
          accessRequest = {
            connectionId: connection.id, connectionName: connection.name,
            tools: tools.map(tool => ({ catalogEntryId: tool!.id, toolName: tool!.toolName, versionHash: tool!.versionHash,
              permission: tool!.riskLevel === "read" ? "allowed" as const : "ask_first" as const }))
              .sort((a, b) => Number(a.permission === "ask_first") - Number(b.permission === "ask_first") || a.toolName.localeCompare(b.toolName)),
          };
        }
      }
    }
    const ready = await usableConnectionForAgent({
      companyId: context.run.companyId,
      agentId: context.agent.id,
      responsibleUserId: context.run.responsibleUserId!,
      serviceSlug: app.slug,
      purpose: options.purpose,
      sourceRunId: context.run.id,
      lowTrust: lowTrustRequester,
      ...(options.agentSetup ? { agentSetup: true as const, agentSetupOperationId: options.agentSetupOperationId } : {}),
    });
    if (ready && !accessRequest && (!options.connectionId || ready.id === options.connectionId)) {
      return {
        version: 1,
        service: app.slug,
        state: "ready",
        connectionId: ready.id,
        interactionId: null,
        instruction: isRemoteMcpConnectorId(app.slug) ? aggregatorContinuationInstruction(app.slug, upstreamService?.name ?? "The requested app") : options.purpose === "channel" ? "An active AgentMail inbox is assigned to you. Use agentmail_inboxes to read its address; do not request another connection." : options.purpose === "ai" ? `${app.name} authentication is available for the next execution.` : `${app.name} is connected. Use its installed tools; a native continuation will refresh tools if needed.`,
      };
    }
    // Missing profile entries can be reviewed in a scoped access card. Acceptance
    // still revalidates every tool and refuses explicit policy denials.
    if (!options.purpose && !accessRequest && await administrativeDenial(
      context.run.companyId,
      context.agent.id,
      app.slug,
      await connectionInventory(context.run.companyId),
      access.getEffectiveToolAssignmentsForAgent(
        context.run.companyId,
        context.agent.id,
        lowTrustRequester ? { lowTrust: true } : undefined,
      ),
    )) {
      throw forbidden("This agent has no permitted actions for this service. Ask an administrator to review tool permissions; reconnecting will not remove a denial.");
    }
    const outcomeId = context.run.contextSnapshot?.interactionId;
    if (typeof outcomeId === "string") {
      const [outcome] = await db.select().from(issueThreadInteractions).where(and(eq(issueThreadInteractions.id, outcomeId), eq(issueThreadInteractions.companyId, context.run.companyId), eq(issueThreadInteractions.issueId, context.issue.id)));
      const declined = outcome?.kind === "connection_intent" && outcome.status === "rejected" ? connectionIntentPayloadSchema.parse(outcome.payload) : null;
      if (declined && intentCatalogSlug(declined) === app.slug && declined.purpose === options.purpose) {
        throw conflict("The user declined this connection. Pursue alternatives; do not request it again in this continuation.");
      }
    }
    const interaction = await interactions.createConnectionIntent(
      context.issue,
      {
        payload: {
          version: 1,
          ...(options.agentSetup ? { agentSetup: true as const, agentSetupOperationId: options.agentSetupOperationId } : {}),
          ...(accessRequest ? { accessRequest } : {}),
          serviceSlug: app.slug,
          ...(options.purpose ? { purpose: options.purpose } : {}),
          serviceName: accessRequest ? app.name : upstreamService ? `${upstreamService.name} through ${app.name}` : app.name,
          ...(upstreamService ? { upstreamService } : {}),
          serviceLogoUrl: app.branding.logoUrl ?? null,
          serviceDarkLogoUrl: app.branding.darkLogoUrl ?? null,
          requestingAgentId: context.agent.id,
          requestingAgentName: context.agent.name,
          phase: "requested",
        },
        sourceRunId: context.run.id,
        sourceIdentityContextId: context.run.activeIdentityContextId,
        addresseeUserId: context.run.responsibleUserId!,
        idempotencyKey: `connection-intent:${context.run.id}:${context.run.responsibleUserId}:${app.slug}${upstreamService ? `:${upstreamService.slug}` : ""}${options.purpose ? `:${options.purpose}` : ""}${options.agentSetup ? `:setup:${options.agentSetupOperationId ?? "legacy"}` : ""}${accessRequest ? `:access:${createHash("sha256").update(JSON.stringify(accessRequest)).digest("hex")}` : ""}`,
      },
    );
    if (interaction.status !== "pending") throw conflict("This connection request has already been resolved. Follow its recorded outcome.");
    await logActivity(db, {
      companyId: context.run.companyId, actorType: "agent", actorId: context.agent.id,
      agentId: context.agent.id, runId: context.run.id,
      action: "issue.thread_interaction_created", entityType: "issue", entityId: context.issue.id,
      details: { interactionId: interaction.id, interactionKind: "connection_intent", purpose: options.purpose },
    });
    return {
      version: 1,
      service: app.slug,
      state: "needs_user_action",
      connectionId: null,
      interactionId: interaction.id,
      instruction: `A connection card was sent to the responsible user. Finish independent work, then yield and wait for continuation. Do not repeat this request.`,
    };
  }

  async function loadIntent(interactionId: string) {
    const row = await db
      .select({ interaction: issueThreadInteractions, issue: issues })
      .from(issueThreadInteractions)
      .innerJoin(issues, eq(issueThreadInteractions.issueId, issues.id))
      .where(eq(issueThreadInteractions.id, interactionId))
      .then((rows) => rows[0] ?? null);
    if (!row || row.interaction.kind !== "connection_intent") throw notFound("Connection intent not found");
    const interaction = await interactions.getForIssue(row.issue, interactionId) as ConnectionIntentInteraction;
    return { ...row, interaction };
  }

  async function requestChatHandoff(claims: ConnectionRunClaims, endpointId: string, options: { action?: SavedChatSetup["action"]; credentialFields?: string[] } = {}) {
    const context = await loadRunContext(claims);
    const [endpoint] = await db.select().from(chatEndpoints).where(and(eq(chatEndpoints.id, endpointId), eq(chatEndpoints.companyId, context.run.companyId)));
    if (!endpoint || endpoint.assignedAgentId !== context.agent.id) throw forbidden("This setup is not assigned to the requesting agent");
    await connectionManagementService(db).authorize({ type: "agent", companyId: context.run.companyId,
      agentId: context.agent.id, runId: context.run.id, onBehalfOfUserId: context.run.responsibleUserId,
    }, "connections:configure", { type: "connection_management", companyId: context.run.companyId,
      connectionId: endpoint.connectionId, provider: endpoint.provider, purpose: "chat", operation: "chat.authentication_handoff" });
    const credentialFields = CHAT_HUMAN_CREDENTIAL_FIELDS.filter(field => !options.credentialFields || options.credentialFields.includes(field));
    if (options.action === "enter_credentials" && !credentialFields.length) throw unprocessable("Credential entry requires a supported verification field");
    const generations = chatCredentialEntryGenerations(endpoint.setup);
    const interaction = await interactions.createConnectionIntent(context.issue, {
      payload: { version: 1, serviceSlug: endpoint.provider, serviceName: endpoint.provider === "github" ? "GitHub" : endpoint.provider === "slack" ? "Slack" : endpoint.provider === "microsoft-teams" ? "Microsoft Teams" : endpoint.provider,
        purpose: "channel", savedSetup: { endpointId: endpoint.id, connectionId: endpoint.connectionId,
          ...(options.action ? { action: options.action } : {}),
          ...(options.action === "enter_credentials" ? { credentialEntry: { previousGenerations: Object.fromEntries(credentialFields.map(field => [field, generations[field]])), requireAll: !!options.credentialFields } } : {}),
          ...(options.action === "rotate_credentials" ? { credentialRotation: { previousId: chatCredentialRotationId(endpoint.setup) } } : {}) },
        requestingAgentId: context.agent.id, requestingAgentName: context.agent.name, phase: "authorizing" },
      sourceRunId: context.run.id, sourceIdentityContextId: context.run.activeIdentityContextId,
      addresseeUserId: context.run.responsibleUserId!, idempotencyKey: `chat-${options.action ?? "authentication"}:${context.issue.id}:${context.run.responsibleUserId}:${endpoint.id}${options.action === "rotate_credentials" || options.action === "enter_credentials" ? `:${context.run.id}` : ""}${options.action === "enter_credentials" ? `:${options.credentialFields ? "all" : "any"}:${credentialFields.join(",")}` : ""}`,
    });
    if (interaction.status !== "pending") throw conflict("This setup request has already been resolved. Follow its recorded outcome.");
    return { interactionId: interaction.id, previousRotationId: connectionIntentPayloadSchema.parse(interaction.payload).savedSetup?.credentialRotation?.previousId ?? null };
  }

  async function setupOptions(interactionId: string, options: { canManageOrganizationGrant?: boolean; canUpdateAgentConfig?: boolean } = {}): Promise<ConnectionIntentSetupOptions> {
    const loaded = await loadIntent(interactionId);
    const payload = connectionIntentPayloadSchema.parse(loaded.interaction.payload);
    if (payload.savedSetup) {
      const [endpoint] = await db.select().from(chatEndpoints).where(and(eq(chatEndpoints.id, payload.savedSetup.endpointId), eq(chatEndpoints.companyId, loaded.issue.companyId), eq(chatEndpoints.connectionId, payload.savedSetup.connectionId)));
      if (!endpoint || endpoint.assignedAgentId !== payload.requestingAgentId) throw notFound("Saved chat setup not found");
      if (!loaded.interaction.addresseeUserId || endpoint.sponsorUserId !== loaded.interaction.addresseeUserId) throw notFound("Saved chat setup not found");
      await connectionManagementService(db).authorize({ type: "board", userId: loaded.interaction.addresseeUserId, source: "session", ignoreInstanceAdmin: true }, "connections:configure", {
        type: "connection_management", companyId: loaded.issue.companyId, connectionId: endpoint.connectionId,
        targetAgentId: endpoint.assignedAgentId, purpose: "chat", operation: "chat.authentication_handoff",
      });
      const [company] = await db.select({ prefix: companies.issuePrefix }).from(companies).where(eq(companies.id, loaded.issue.companyId));
      return { version: 1, interaction: loaded.interaction, requestedAgentId: payload.requestingAgentId, existingConnections: [],
        service: { service: payload.serviceSlug, name: payload.serviceName, description: null, logoUrl: null, methods: [], state: "needs_user_action", connectionId: endpoint.connectionId },
        chatSetup: { endpointId: endpoint.id, connectionId: endpoint.connectionId,
          path: savedChatSetupPath(company!.prefix, endpoint, payload.savedSetup.action, payload.savedSetup.credentialRotation?.previousId, {
            fields: payload.savedSetup.credentialEntry ? Object.keys(payload.savedSetup.credentialEntry.previousGenerations) : undefined,
            requireAll: payload.savedSetup.credentialEntry?.requireAll,
          }) },
      };
    }
    const app = await resolveService(payload.serviceSlug, loaded.issue.companyId, loaded.interaction.addresseeUserId!, payload.requestingAgentId, payload.purpose);
    if (payload.purpose === "channel") {
      const [[saved], inboxes] = await Promise.all([
        db.select().from(toolConnections).where(and(
          eq(toolConnections.companyId, loaded.issue.companyId),
          eq(toolConnections.uid, `agentmail-account-${interactionId}`),
        )),
        assignedAgentmailInboxes(db, loaded.issue.companyId, payload.requestingAgentId),
      ]);
      // A retry may recover only this card's account, after checking the
      // addressed person's current access. No arbitrary connection is selected.
      const credential = saved ? await emailConnectionService(db).get(loaded.issue.companyId, saved.id, { userId: loaded.interaction.addresseeUserId! }) : null;
      return {
        version: 1, interaction: loaded.interaction,
        service: { service: app.slug, name: app.name, description: app.description ?? null,
          logoUrl: app.branding.logoUrl ?? null, methods: app.methods, source: app.source,
          state: "needs_user_action", connectionId: null },
        existingConnections: [], requestedAgentId: payload.requestingAgentId,
        emailSetup: { credentialConnectionId: credential?.id ?? null,
          readyConnectionId: inboxes.find(inbox => inbox.id === interactionId)?.connectionId ?? null },
      };
    }
    const loadManagedAi = async () => {
      if (payload.purpose !== "ai") return null;
      let resolved = await managedAgent(loaded.issue.companyId, payload.requestingAgentId, app.slug, {
        sourceRunId: loaded.interaction.sourceRunId,
        agentSetup: payload.agentSetup,
        agentSetupOperationId: payload.agentSetupOperationId,
      });
      if (!resolved) {
        const [[source], [agent]] = await Promise.all([
          db.select().from(heartbeatRuns).where(and(
            eq(heartbeatRuns.id, loaded.interaction.sourceRunId!), eq(heartbeatRuns.companyId, loaded.issue.companyId),
            eq(heartbeatRuns.agentId, payload.requestingAgentId),
          )),
          db.select().from(agents).where(and(eq(agents.id, payload.requestingAgentId), eq(agents.companyId, loaded.issue.companyId))),
        ]);
        if (source?.status === "failed" && isAiAuthenticationRepairable(source) && !source.contextSnapshot?.aiConnection && agent && !agent.runtimeConfig.aiConnection) {
          resolved = await managedAgent(loaded.issue.companyId, agent.id, app.slug, {
            fallback: aiBindingForAuthRecovery(agent.adapterType, agent.adapterConfig, source),
          });
        }
      }
      return resolved;
    };
    const inventoryPromise = connectionInventory(loaded.issue.companyId);
    const aiAccountsPromise = payload.purpose === "ai"
      ? aiConnectionService(db).list(loaded.issue.companyId, loaded.interaction.addresseeUserId!)
      : Promise.resolve([]);
    const lowTrustPromise = payload.purpose === "ai"
      ? Promise.resolve(false)
      : resolveIntentLowTrust(db, {
          companyId: loaded.issue.companyId,
          agentId: payload.requestingAgentId,
          issue: loaded.issue,
          sourceRunId: loaded.interaction.sourceRunId,
        });
    // Attach no-op rejection handlers so throwing 409 on a missing managed AI
    // binding never leaks an unhandled rejection from the parallel reads.
    void inventoryPromise.catch(() => undefined);
    void aiAccountsPromise.catch(() => undefined);
    void lowTrustPromise.catch(() => undefined);

    const managed = await loadManagedAi();
    if (payload.purpose === "ai" && !managed) throw conflict("The agent’s AI configuration changed. Start a new execution.");
    const [inventory, aiAccounts, resolvedLowTrust] = await Promise.all([inventoryPromise, aiAccountsPromise, lowTrustPromise]);
    const requestedAgentLowTrust = !managed && resolvedLowTrust;
    const selectedAiAccount = managed ? aiAccounts.find((account) =>
      account.provider === managed.binding.provider && (managed.binding.mode === "responsible_user" || account.method === managed.binding.method)
      && (managed.binding.mode === "responsible_user" ? account.isDefault
        : account.id === managed.binding.connectionId && account.grantId === managed.binding.grantId)
    ) : undefined;
    const selectUsableAiConnection = async (): Promise<{
      connectionId: string | null;
      credentialNotShared: { connectionName?: string; hasRouting?: boolean } | null;
    }> => {
      if (!managed) return { connectionId: null, credentialNotShared: null };
      try {
        const selected = await aiConnectionService(db).select({
          companyId: loaded.issue.companyId,
          agentId: managed.agent.id,
          userId: loaded.interaction.addresseeUserId!,
          adapterType: managed.agent.adapterType,
          model: managed.adapterConfig.model,
          runnerProvider: managed.adapterConfig.provider,
          acpxAgent: managed.adapterConfig.acpxAgent,
          binding: managed.binding,
          allowPersonalDefaultFallback: true,
          ...(managed.requiresAdoption ? { allowUninstalledPersonal: true } : {}),
        });
        return { connectionId: selected.connection.id, credentialNotShared: null };
      } catch (error) {
        if (readAiConnectionConfigurationFailure(error) === "ai_connection_credential_not_shared") {
          const detail = readAiCredentialAccessFailure(error);
          return {
            connectionId: null,
            credentialNotShared: {
              connectionName: detail?.connectionName,
              hasRouting: detail?.hasRouting,
            },
          };
        }
        if ([403, 404, 422].includes((error as { status?: number }).status ?? 0)) {
          return { connectionId: null, credentialNotShared: null };
        }
        throw error;
      }
    };
    const [usableAiResult, selectedAiGrant] = await Promise.all([
      selectUsableAiConnection(),
      selectedAiAccount
        ? db
            .select({
              id: connectionGrants.id,
              createdByUserId: connectionGrants.createdByUserId,
            })
            .from(connectionGrants)
            .where(and(
              eq(connectionGrants.companyId, loaded.issue.companyId),
              eq(connectionGrants.connectionId, selectedAiAccount.id),
              eq(connectionGrants.id, selectedAiAccount.grantId),
            ))
            .then((rows) => rows[0])
        : Promise.resolve(undefined),
    ]);
    const usableAiConnectionId = usableAiResult.connectionId;
    const aiAccessMismatch =
      managed && !usableAiConnectionId && usableAiResult.credentialNotShared && !usableAiResult.credentialNotShared.hasRouting
        ? {
            ...(usableAiResult.credentialNotShared.connectionName
              ? { configuredConnectionName: usableAiResult.credentialNotShared.connectionName }
              : {}),
            availableConnections: aiAccounts
              .filter(
                (account) =>
                  account.provider === managed.binding.provider
                  && account.status === "connected"
                  && !account.routing
                  && isAiConnectionCompatible(
                    account,
                    managed.agent.adapterType,
                    managed.adapterConfig.model,
                    managed.adapterConfig.provider,
                    managed.adapterConfig.acpxAgent,
                  ),
              )
              .sort(
                (a, b) =>
                  Number(b.ownership === "personal" && b.isDefault) - Number(a.ownership === "personal" && a.isDefault)
                  || Number(b.ownership === "personal") - Number(a.ownership === "personal")
                  || a.name.localeCompare(b.name),
              ),
            canSwitchToResponsibleUserDefault: options.canUpdateAgentConfig === true,
          }
        : undefined;
    const matchingConnections = inventory.connections.filter((connection) =>
      sourceSlugForConnection(connection, inventory.applicationsById) === app.slug
      && connection.status === "active"
      && connection.enabled
    );
    let existingConnections: ToolConnection[];
    if (managed) {
      existingConnections = usableAiConnectionId
        ? matchingConnections.filter((connection) => connection.id === usableAiConnectionId)
        : [];
    } else {
      const candidateToolConnections = matchingConnections.filter((connection) => connection.connectionPurpose !== "ai");
      if (candidateToolConnections.length === 0) {
        existingConnections = [];
      } else {
        const grantMatchers = [
          eq(connectionGrants.kind, "organization"),
          ...(loaded.interaction.addresseeUserId
            ? [eq(connectionGrants.subjectUserId, loaded.interaction.addresseeUserId)]
            : []),
          and(eq(connectionGrants.kind, "agent"), eq(connectionGrants.subjectAgentId, payload.requestingAgentId)),
        ];
        const [eligibleGrantRows, companyWideIds] = await Promise.all([
          db
            .select({ connectionId: connectionGrants.connectionId })
            .from(connectionGrants)
            .where(and(
              eq(connectionGrants.companyId, loaded.issue.companyId),
              inArray(connectionGrants.connectionId, candidateToolConnections.map((connection) => connection.id)),
              eq(connectionGrants.status, "active"),
              or(...grantMatchers),
            )),
          requestedAgentLowTrust
            ? companyWideConnectionIds(db, loaded.issue.companyId, candidateToolConnections.map((connection) => connection.id))
            : Promise.resolve(new Set<string>()),
        ]);
        const eligibleConnectionIds = new Set(eligibleGrantRows.map((row) => row.connectionId));
        existingConnections = candidateToolConnections.filter((connection) =>
          eligibleConnectionIds.has(connection.id) && !companyWideIds.has(connection.id),
        );
      }
    }
    return {
      version: 1,
      interaction: loaded.interaction,
      service: {
        service: app.slug,
        name: app.name,
        description: app.description ?? null,
        logoUrl: app.branding.logoUrl ?? null,
        methods: app.methods,
        source: app.source,
        state: existingConnections.length > 0 ? "needs_user_action" : "available",
        connectionId: null,
      },
      existingConnections: existingConnections.map(({ id, applicationId, name, status, enabled }) => ({
        id, applicationId, name, status, enabled,
      })),
      requestedAgentId: payload.requestingAgentId,
      ...(requestedAgentLowTrust ? { requestedAgentLowTrust: true } : {}),
      canGrantAccess: payload.accessRequest ? options.canManageOrganizationGrant === true : undefined,
      aiConnection: managed?.binding,
      aiConnectionRequiresAdoption: managed?.requiresAdoption || undefined,
      aiRepair: selectedAiAccount ? {
        connection: selectedAiAccount,
        canReconnect: selectedAiGrant?.createdByUserId === loaded.interaction.addresseeUserId
          && (selectedAiAccount.ownership === "personal"
            ? selectedAiAccount.ownerUserId === loaded.interaction.addresseeUserId
            : options.canManageOrganizationGrant === true),
      } : undefined,
      ...(aiAccessMismatch ? { aiAccessMismatch } : {}),
    };
  }

  async function complete(
    interactionId: string,
    connectionId: string,
    userId: string,
    options: {
      canManageOrganizationGrant?: boolean;
      bypassCurrentMembershipCheck?: boolean;
      validatedAdoption?: { agentUpdatedAt: Date; binding: AiConnectionBinding };
      /** Only the verified OAuth callback applies a saved draft audience. */
      oauthCompletion?: boolean;
    } = {},
  ) {
    const loaded = await loadIntent(interactionId);
    if (loaded.interaction.status !== "pending") {
      if (loaded.interaction.status === "accepted" && loaded.interaction.result?.connectionId === connectionId && loaded.interaction.addresseeUserId === userId) return loaded.interaction;
      throw conflict("Connection intent is already resolved");
    }
    if (loaded.interaction.addresseeUserId !== userId) throw forbidden("Only the addressed user can connect this service");
    await assertCurrentUserWriteAccess(
      loaded.issue.companyId,
      userId,
      options.bypassCurrentMembershipCheck,
    );
    const payload = connectionIntentPayloadSchema.parse(loaded.interaction.payload);
    return db.transaction(async (tx) => {
      const [task] = await tx.select().from(issues).where(and(eq(issues.id, loaded.issue.id), eq(issues.companyId, loaded.issue.companyId))).for("update");
      if (!task || task.assigneeAgentId !== payload.requestingAgentId || ["done", "cancelled"].includes(task.status)) throw conflict("Connection request no longer belongs to an active task");
      const lowTrustRequester = await resolveIntentLowTrust(tx as unknown as Db, {
        companyId: loaded.issue.companyId,
        agentId: payload.requestingAgentId,
        issue: task,
        sourceRunId: loaded.interaction.sourceRunId,
      });
      // Membership downgrade/removal takes the same row lock. Whichever side
      // commits first is authoritative: a completed revocation makes this
      // revalidation fail, while completion holds authority through OAuth
      // finalization, every install/delegation, and intent resolution.
      await lockCurrentUserWriteAccess(
        tx,
        loaded.issue.companyId,
        userId,
        options.bypassCurrentMembershipCheck,
      );
      const txDb = tx as unknown as Db;
      const txAccess = toolAccessService(txDb);
      const txInteractions = issueThreadInteractionService(txDb);
      const current = await txInteractions.getForIssue(task, interactionId) as ConnectionIntentInteraction;
      if (current.status !== "pending") {
        if (current.status === "accepted" && current.result?.connectionId === connectionId) return current;
        throw conflict("Connection intent is already resolved");
      }
      const selectedSetup = connectionIntentPayloadSchema.parse(current.payload).setupAccess;
      const setupAccess = options.oauthCompletion && selectedSetup?.connectionId === connectionId ? selectedSetup.access : undefined;
      if (setupAccess && !options.canManageOrganizationGrant && (
        setupAccess === "all_agents" || setupAccess.agentIds.some(id => id !== payload.requestingAgentId)
      )) throw forbidden("Sharing a connection with other agents requires connection-management authority");
      if (lowTrustRequester && setupAccess === "all_agents") {
        throw conflict(lowTrustCompanyWideConnectionMessage(payload.serviceName));
      }
      if (setupAccess && setupAccess !== "all_agents" && !setupAccess.agentIds.includes(payload.requestingAgentId)) {
        throw conflict("Select the requesting agent or all agents to continue this task");
      }
      if (setupAccess && setupAccess !== "all_agents") await assertAgentConnectionInstallAccess(txDb,
        { type: "board", userId, source: options.bypassCurrentMembershipCheck ? "local_implicit" : "session" },
        loaded.issue.companyId, setupAccess.agentIds);
      if (payload.accessRequest && (payload.accessRequest.connectionId !== connectionId || !options.canManageOrganizationGrant)) {
        if (payload.accessRequest.connectionId !== connectionId) throw conflict("Use the connection named in this access request");
        throw forbidden("Granting agent tool access requires connection-management authority");
      }
      await tx.select({ id: connectionGrants.id }).from(connectionGrants)
        .where(and(eq(connectionGrants.connectionId, connectionId), eq(connectionGrants.companyId, loaded.issue.companyId)))
        .orderBy(connectionGrants.id).for("update");
      await lockToolConnectionRuntimeInputs(tx, loaded.issue.companyId, connectionId);
      let selectedConnection = await txAccess.getConnection(connectionId, loaded.issue.companyId);
      const selectedApplication = await txAccess.getApplication(
        selectedConnection.applicationId,
        loaded.issue.companyId,
      );
      if (sourceSlugForConnection(
        selectedConnection,
        new Map([[selectedApplication.id, selectedApplication]]),
      ) !== intentCatalogSlug(payload)) {
        throw notFound("Connection does not match this intent");
      }
      if (selectedConnection.status !== "active" || !selectedConnection.enabled || isToolConnectionAttentionHealth(selectedConnection.healthStatus)) {
        throw conflict("Finish and test this connection before using it for the task");
      }

      if (payload.purpose === "channel") {
        if (payload.serviceSlug !== "agentmail" || !options.canManageOrganizationGrant) {
          throw forbidden("AgentMail inbox setup requires connection-management authority");
        }
        const inboxes = await assignedAgentmailInboxes(txDb, loaded.issue.companyId, payload.requestingAgentId);
        const inbox = inboxes.find(inbox => inbox.connectionId === selectedConnection.id);
        if (!inbox?.address) throw conflict("Finish creating an active inbox for the requesting agent before continuing");
        const credentialId = selectedConnection.config?.credentialConnectionId;
        if (typeof credentialId !== "string") throw conflict("Use a saved AgentMail account for this inbox");
        await emailConnectionService(txDb).get(loaded.issue.companyId, credentialId, { userId });
        return txInteractions.resolveConnectionIntent(loaded.issue, interactionId, {
          version: 1, outcome: "connected", connectionId: selectedConnection.id,
          instruction: "Your AgentMail inbox is ready. Use agentmail_inboxes to read its verified address and continue the user's request.",
        }, { userId });
      }
      if (selectedConnection.connectionPurpose === "channel") throw conflict("An email inbox cannot satisfy a tool connection request");
      if (payload.purpose === "ai" && selectedConnection.connectionPurpose !== "ai") throw conflict("Select an AI account for this authentication request");
      if (selectedConnection.connectionPurpose === "ai") {
        if (payload.purpose !== "ai") throw conflict("AI authentication cannot satisfy a tool connection request");
        let managed;
        if (options.validatedAdoption) {
          await lockAgentRuntimeEvents(tx, loaded.issue.companyId, { allActive: true });
          const [agent] = await tx.select().from(agents).where(and(eq(agents.id, payload.requestingAgentId), eq(agents.companyId, loaded.issue.companyId))).for("no key update");
          if (!agent || agent.runtimeConfig.aiConnection || agent.updatedAt.getTime() !== options.validatedAdoption.agentUpdatedAt.getTime()) {
            throw conflict("The agent changed during validation. Reload the task and try again.");
          }
          const binding = options.validatedAdoption.binding;
          if (!aiBindingMatchesService(binding.provider, payload.serviceSlug) || binding.mode !== "responsible_user") throw conflict("Invalid legacy adoption binding");
          const updated = await updateAgentConfigurationInTransaction(txDb, agent.id, {
            runtimeConfig: { ...agent.runtimeConfig, aiConnection: binding },
          }, { recordRevision: { createdByUserId: userId, source: "patch" } });
          if (!updated) throw notFound("Agent not found");
          await logActivity(txDb, {
            companyId: loaded.issue.companyId, actorType: "user", actorId: userId,
            action: "agent.updated", entityType: "agent", entityId: agent.id,
            details: { connectionIntentId: interactionId, aiConnectionAdopted: true },
          });
          managed = { agent: updated, binding, adapterConfig: updated.adapterConfig, requiresAdoption: false };
        } else {
          managed = await managedAgent(loaded.issue.companyId, payload.requestingAgentId, payload.serviceSlug, { sourceRunId: loaded.interaction.sourceRunId, agentSetup: payload.agentSetup, agentSetupOperationId: payload.agentSetupOperationId }, txDb);
        }
        if (!managed) throw conflict("Configure the agent’s AI connection before using this account");
        const service = aiConnectionService(txDb);
        if (managed.binding.mode === "responsible_user") {
          const selected = await service.select({ companyId: loaded.issue.companyId, agentId: payload.requestingAgentId, userId, adapterType: managed.agent.adapterType, model: managed.adapterConfig.model, runnerProvider: managed.adapterConfig.provider, acpxAgent: managed.adapterConfig.acpxAgent, binding: managed.binding, allowUninstalledPersonal: true });
          if (selected.connection.id !== selectedConnection.id) throw conflict("Choose this account as your personal default in Connections first");
          const installs = await txAccess.listConnectionInstalls(selectedConnection.id, loaded.issue.companyId);
          await txAccess.putConnectionInstalls(selectedConnection.id, { installs: [...installs, { targetType: "agent", targetId: payload.requestingAgentId }] }, { actorType: "user", actorId: userId });
        } else {
          // When the agent's pinned connection isn't shared with the addressed
          // user, allow installing the requesting agent on their personal default
          // so runtime fallback can use it without mutating the agent's config.
          try {
            await service.select({ companyId: loaded.issue.companyId, agentId: payload.requestingAgentId, userId, adapterType: managed.agent.adapterType, model: managed.adapterConfig.model, runnerProvider: managed.adapterConfig.provider, acpxAgent: managed.adapterConfig.acpxAgent, binding: managed.binding, allowPersonalDefaultFallback: true });
          } catch (error) {
            if (readAiConnectionConfigurationFailure(error) === "ai_connection_credential_not_shared") {
              const fallbackSelected = await service.select({
                companyId: loaded.issue.companyId, agentId: payload.requestingAgentId, userId,
                adapterType: managed.agent.adapterType, model: managed.adapterConfig.model,
                runnerProvider: managed.adapterConfig.provider, acpxAgent: managed.adapterConfig.acpxAgent,
                binding: managed.binding, allowPersonalDefaultFallback: true, allowUninstalledPersonal: true,
              }).catch(() => null);
              if (fallbackSelected && fallbackSelected.attribution.mode === "responsible_user" && fallbackSelected.connection.id === selectedConnection.id) {
                const installs = await txAccess.listConnectionInstalls(selectedConnection.id, loaded.issue.companyId);
                await txAccess.putConnectionInstalls(selectedConnection.id, { installs: [...installs, { targetType: "agent", targetId: payload.requestingAgentId }] }, { actorType: "user", actorId: userId });
              }
            }
          }
        }
        const selected = await service.select({ companyId: loaded.issue.companyId, agentId: payload.requestingAgentId, userId, adapterType: managed.agent.adapterType, model: managed.adapterConfig.model, runnerProvider: managed.adapterConfig.provider, acpxAgent: managed.adapterConfig.acpxAgent, binding: managed.binding, allowPersonalDefaultFallback: true });
        if (selected.connection.id !== selectedConnection.id) throw conflict("This is not the account selected for the agent");
        return txInteractions.resolveConnectionIntent(loaded.issue, interactionId, { version: 1, outcome: "connected", connectionId: selected.connection.id }, { userId });
      }

      const assertLowTrustNotCompanyWide = async () => {
        if (!lowTrustRequester) return null;
        const currentInstalls = await txAccess.listConnectionInstalls(
          selectedConnection.id,
          loaded.issue.companyId,
        );
        const hasCompanyInstall = currentInstalls.some((install) =>
          install.targetType === "company" && install.targetId === loaded.issue.companyId,
        );
        const hasDirectAgentInstall = currentInstalls.some((install) =>
          install.targetType === "agent" && install.targetId === payload.requestingAgentId,
        );
        if (hasCompanyInstall && !hasDirectAgentInstall) {
          throw conflict(lowTrustCompanyWideConnectionMessage(payload.serviceName));
        }
        return currentInstalls;
      };
      // Refuse before OAuth finalization so a low-trust completion never mutates a company-wide connection.
      await assertLowTrustNotCompanyWide();

      let { grants } = await txAccess.listConnectionGrants(
        selectedConnection.id,
        loaded.issue.companyId,
      );
      const pendingPersonalGrant = grants.find((grant) =>
        grant.kind === "user" && grant.status === "active" && grant.subjectUserId === userId
      );
      const sharedSetup = Boolean(setupAccess && selectedConnection.credentialPolicy === "shared");
      if (!payload.accessRequest && selectedConnection.authKind === "oauth" && (pendingPersonalGrant || sharedSetup)) {
        // txAccess is bound to the outer transaction. Its internal transactions
        // become savepoints, so activation, credential bindings, and the
        // requesting agent's access roll back with any later failure.
        await txAccess.finalizeOAuthAccess(
          loaded.issue.companyId,
          selectedConnection.id,
          { grantKind: sharedSetup ? "organization" : "user" },
          { actorType: "user", actorId: userId },
          payload.requestingAgentId,
          setupAccess,
        );
        selectedConnection = await txAccess.getConnection(
          selectedConnection.id,
          loaded.issue.companyId,
        );
        ({ grants } = await txAccess.listConnectionGrants(
          selectedConnection.id,
          loaded.issue.companyId,
        ));
      }
      const personalGrant = grants.find((grant) =>
        grant.kind === "user" && grant.status === "active" && grant.subjectUserId === userId
      );
      const organizationGrant = grants.find((grant) =>
        grant.kind === "organization" && grant.status === "active"
      );
      const dedicatedGrant = grants.find((grant) => grant.kind === "agent" && grant.status === "active" && grant.subjectAgentId === payload.requestingAgentId);
      const hasTeamGrantCandidate = grants.some((grant) => grant.kind === "team" && grant.status === "active" && Boolean(grant.subjectTeamId));
      const teamGrant = hasTeamGrantCandidate
        ? await (async () => {
            const agentTeamIds = new Set(await getEffectiveAgentTeamIds(tx as unknown as Db, loaded.issue.companyId, userId, payload.requestingAgentId));
            return grants.find((grant) => grant.kind === "team" && grant.status === "active" && Boolean(grant.subjectTeamId) && agentTeamIds.has(grant.subjectTeamId!));
          })()
        : undefined;
      if (!personalGrant && !organizationGrant && !dedicatedGrant && !teamGrant) {
        throw conflict("This connection has no usable identity grant");
      }
      if (!personalGrant && !dedicatedGrant && !teamGrant && !options.canManageOrganizationGrant) {
        throw forbidden("Sharing a company connection requires connection-management authority");
      }

      if (personalGrant) {
        await txAccess.createConnectionGrantDelegation(
          selectedConnection.id,
          personalGrant.id,
          payload.requestingAgentId,
          userId,
        );
      }

      const installs = await assertLowTrustNotCompanyWide() ?? await txAccess.listConnectionInstalls(
        selectedConnection.id,
        loaded.issue.companyId,
      );
      const requestedInstall = { targetType: "agent" as const, targetId: payload.requestingAgentId };
      const additiveInstalls = installs.some((install) =>
        install.targetType === "company" || (install.targetType === requestedInstall.targetType && install.targetId === requestedInstall.targetId)
      ) ? installs : [...installs, requestedInstall];
      await txAccess.putConnectionInstalls(selectedConnection.id, { installs: additiveInstalls }, {
        actorType: "user",
        actorId: userId,
      });

      if (payload.accessRequest) {
        await grantConnectionAgentTools(txDb, {
          connection: selectedConnection, agentId: payload.requestingAgentId, userId,
          tools: payload.accessRequest.tools, interactionId,
          context: { issueId: task.id, projectId: task.projectId, heartbeatRunId: loaded.interaction.sourceRunId },
        });
      }

      const effective = await txAccess.getEffectiveToolAssignmentsForAgent(
        loaded.issue.companyId,
        payload.requestingAgentId,
        lowTrustRequester ? { lowTrust: true } : undefined,
      );
      if (!effective.allowedTools.some((tool) => tool.connectionId === selectedConnection.id)) throw conflict("This connection has no permitted tools. Review its action permissions before continuing.");

      const runtimeConnection = await connectionIntentService(txDb).usableConnectionForAgent({
        companyId: loaded.issue.companyId, agentId: payload.requestingAgentId,
        responsibleUserId: userId, serviceSlug: payload.serviceSlug,
        lowTrust: lowTrustRequester,
      });
      if (runtimeConnection?.id !== selectedConnection.id) throw conflict("This identity is not the connection this agent can execute. Resolve conflicting identities before continuing.");

      return txInteractions.resolveConnectionIntent(
        loaded.issue,
        interactionId,
        { version: 1, outcome: "connected", connectionId: selectedConnection.id,
          ...(isRemoteMcpConnectorId(payload.serviceSlug) ? { instruction: aggregatorContinuationInstruction(payload.serviceSlug, payload.upstreamService?.name ?? "The requested app") } : {}),
        },
        { userId },
      );
    });
  }

  async function decline(
    interactionId: string,
    userId: string,
    reason?: string,
    options: { bypassCurrentMembershipCheck?: boolean; mutationOptions?: InteractionResolutionMutationOptions } = {},
  ) {
    const loaded = await loadIntent(interactionId);
    if (loaded.interaction.addresseeUserId !== userId) throw forbidden("Only the addressed user can decline this request");
    await assertCurrentUserWriteAccess(
      loaded.issue.companyId,
      userId,
      options.bypassCurrentMembershipCheck,
    );
    return interactions.resolveConnectionIntent(
      loaded.issue,
      interactionId,
      { version: 1, outcome: "declined", reason: reason?.trim() || null },
      { userId },
      options.mutationOptions,
    );
  }

  // Controller entry point for accepted work that cannot yet reach run preparation.
  // Runtime tokens still require a running run. No credential is read or granted.
  async function requestForQueuedAgentSetup(companyId: string, agentId: string) {
    const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    if (!agent || !isAgentAwaitingSetup(agent)) return;
    const [company] = await db.select({ defaultResponsibleUserId: companies.defaultResponsibleUserId })
      .from(companies).where(eq(companies.id, companyId));
    // Match host verification's account owner. The queued task can have a
    // different responsible user; its execution identity must stay unchanged.
    const verificationUserId = agent.lifecycleOperation?.responsibleUserId ?? company?.defaultResponsibleUserId;
    if (!verificationUserId) return;
    await assertCurrentUserWriteAccess(companyId, verificationUserId);
    const managed = await queuedSetupManagedAgent(agent);
    if (!managed) return;
    const { binding, adapterConfig } = managed;
    const operationId = text(agent.lifecycleOperation?.id);
    const candidates = await db.select({ run: heartbeatRuns, issue: issues }).from(heartbeatRuns).innerJoin(issues, and(
      eq(issues.companyId, heartbeatRuns.companyId),
      sql`${issues.id}::text = coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId')`,
    )).where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId),
      eq(heartbeatRuns.status, "queued"), isNull(heartbeatRuns.startedAt), eq(heartbeatRuns.runtimeMode, "legacy"),
      isNull(heartbeatRuns.activeIdentityContextId), eq(issues.assigneeAgentId, agentId),
      notInArray(issues.status, ["done", "cancelled"]),
    )).orderBy(desc(heartbeatRuns.createdAt)).limit(100);
    const seen = new Set<string>();
    for (const { run, issue } of candidates) {
      const issueId = text(run.contextSnapshot?.issueId) ?? text(run.contextSnapshot?.taskId);
      if (!issueId || !run.responsibleUserId || seen.has(issueId)) continue;
      seen.add(issueId);
      const [pending] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
        eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, issueId),
        eq(issueThreadInteractions.createdByAgentId, agentId), eq(issueThreadInteractions.addresseeUserId, verificationUserId),
        eq(issueThreadInteractions.kind, "connection_intent"), eq(issueThreadInteractions.status, "pending"),
        eq(issueThreadInteractions.sourceRunId, run.id),
        operationId ? sql`${issueThreadInteractions.payload}->>'agentSetupOperationId' = ${operationId}` : undefined,
        sql`${issueThreadInteractions.payload}->>'agentSetup' = 'true'`,
        sql`${issueThreadInteractions.payload}->>'serviceSlug' in (${binding.provider}, ${aiConnectionCatalogSlug(binding.provider)})`,
      )).limit(1);
      if (pending) continue;
      if (!await canActorReadIssuePrivacy(db, { type: "board", userId: verificationUserId, ignoreInstanceAdmin: true }, issue)) continue;
      try {
        const context = await loadRunContext({ sub: agentId, company_id: companyId, run_id: run.id,
          responsible_user_id: run.responsibleUserId }, "queued_setup");
        try {
          await aiConnectionService(db).select({ companyId, agentId, userId: verificationUserId,
            adapterType: agent.adapterType, runnerProvider: adapterConfig.provider,
            acpxAgent: adapterConfig.acpxAgent, model: adapterConfig.model, binding,
            allowPersonalDefaultFallback: true });
        } catch (error) {
          if (!readAiConnectionConfigurationFailure(error)) throw error;
          // This context selects the card recipient only. Do not rewrite the
          // queued run, its task principal, or its saved execution input.
          const cardContext = { ...context, run: { ...context.run, responsibleUserId: verificationUserId } };
          await requestWithContext(cardContext, binding.provider, { purpose: "ai", agentSetup: true, agentSetupOperationId: operationId ?? undefined });
        }
      } catch (error) {
        // A task may stop or change owners during this bounded active-work pass.
        if (!(error instanceof HttpError) || ![403, 404, 409].includes(error.status)) throw error;
      }
    }
  }

  type FailedAuthRunReads = typeof runContextReads & {
    fullRun: (runId: string) => Promise<typeof heartbeatRuns.$inferSelect | undefined>;
    latestRunId: (companyId: string, issueId: string) => Promise<string | null>;
    fullAgent: (companyId: string, agentId: string) => Promise<typeof agents.$inferSelect | undefined>;
    routedRows?: (run: typeof heartbeatRuns.$inferSelect) => NonNullable<NonNullable<Parameters<typeof managedAgent>[3]>["routedRows"]>;
    markAuthenticationFailed: ReturnType<typeof aiConnectionService>["markAuthenticationFailed"];
  };

  const failedAuthRunReads: FailedAuthRunReads = {
    ...runContextReads,
    fullRun: async runId => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0],
    latestRunId: (companyId, issueId) => findLatestHeartbeatRunIdByContextOrNative(db, companyId, issueId),
    fullAgent: async (companyId, agentId) =>
      (await db.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.companyId, companyId))))[0],
    markAuthenticationFailed: input => aiConnectionService(db).markAuthenticationFailed(input),
  };

  // The failures a latch left without a card. One set of reads serves all of
  // them; only the card writes stay one task at a time. They come from one
  // account's failure scan, so they share a company.
  async function loadEarlierFailureReads(runIds: string[]): Promise<FailedAuthRunReads> {
    const runs = await db.select().from(heartbeatRuns).where(inUuidArray(heartbeatRuns.id, runIds));
    const companyId = runs[0]?.companyId;
    if (!companyId) return { ...failedAuthRunReads, fullRun: async () => undefined };
    const uuids = (values: unknown[]) => [...new Set(values.filter((value): value is string => typeof value === "string" && isCanonicalUuid(value)))];
    const issueIds = uuids(runs.map(run => text(run.contextSnapshot?.issueId) ?? text(run.contextSnapshot?.taskId) ?? run.nativeIssueId));
    const agentIds = uuids(runs.map(run => run.agentId));
    const userIds = [...new Set(runs.flatMap(run => run.responsibleUserId ? [run.responsibleUserId] : []))];
    const taskKeys = [...new Set(runs.flatMap(run => text(run.contextSnapshot?.aiRouterTaskKey) ?? []))];
    const grantIds = uuids(runs.map(run => record(run.contextSnapshot?.aiConnection)?.grantId));
    const [issueRows, agentRows, memberships, latestRunIds, pins, grants] = await Promise.all([
      db.select({ id: issues.id, companyId: issues.companyId, projectId: issues.projectId, status: issues.status,
        assigneeAgentId: issues.assigneeAgentId, executionPolicy: issues.executionPolicy })
        .from(issues).where(and(eq(issues.companyId, companyId), inUuidArray(issues.id, issueIds))),
      db.select().from(agents).where(and(eq(agents.companyId, companyId), inUuidArray(agents.id, agentIds))),
      db.select().from(companyMemberships).where(and(eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"), inTextArray(companyMemberships.principalId, userIds))),
      findLatestHeartbeatRunIdsByContextOrNative(db, companyId, issueIds),
      taskKeys.length ? db.select().from(aiConnectionTaskPins).where(and(eq(aiConnectionTaskPins.companyId, companyId),
        inUuidArray(aiConnectionTaskPins.agentId, agentIds), inTextArray(aiConnectionTaskPins.taskKey, taskKeys))) : [],
      db.select({ id: connectionGrants.id, status: connectionGrants.status }).from(connectionGrants)
        .where(and(eq(connectionGrants.companyId, companyId), inUuidArray(connectionGrants.id, grantIds))),
    ]);
    const projectIds = uuids(issueRows.map(issue => issue.projectId));
    const projectRows = projectIds.length
      ? await db.select({ id: projects.id, companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy })
        .from(projects).where(and(eq(projects.companyId, companyId), inUuidArray(projects.id, projectIds)))
      : [];
    const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map(row => [row.id, row]));
    const runsById = byId(runs), issuesById = byId(issueRows), agentsById = byId(agentRows), projectsById = byId(projectRows), grantsById = byId(grants);
    return {
      run: async runId => runsById.get(runId) ?? null,
      fullRun: async runId => runsById.get(runId),
      issue: async (_companyId, issueId) => issuesById.get(issueId) ?? null,
      agent: async (_companyId, agentId) => agentsById.get(agentId) ?? null,
      fullAgent: async (_companyId, agentId) => agentsById.get(agentId),
      membership: async (_companyId, userId) => memberships.find(row => row.principalId === userId) ?? null,
      project: async (_companyId, projectId) => projectsById.get(projectId) ?? null,
      latestRunId: async (_companyId, issueId) => latestRunIds.get(issueId) ?? null,
      routedRows: source => ({
        source,
        pin: (poolId, taskKey) => pins.find(pin => pin.poolId === poolId && pin.agentId === source.agentId && pin.taskKey === taskKey),
      }),
      // The latch already recorded these failures. A grant that is active
      // again was repaired since, so the failure no longer needs a card.
      markAuthenticationFailed: async ({ attribution }) =>
        grantsById.get(attribution.grantId)?.status === "active" ? "stale_generation" : "already_unhealthy",
    };
  }

  async function requestForFailedAuthRun(runId: string, reads: FailedAuthRunReads, earlierFailures?: string[], latchThreshold?: number) {
    const run = await reads.fullRun(runId);
    if (!run || run.status !== "failed" || !isAiAuthenticationRepairable(run) || !run.responsibleUserId) return null;
    const context = await loadRunContext({ sub: run.agentId, company_id: run.companyId, run_id: run.id, responsible_user_id: run.responsibleUserId }, "failed_auth", reads);
    const latestRunId = await reads.latestRunId(run.companyId, context.issue.id);
    if (latestRunId !== run.id) return null;
    const agent = await reads.fullAgent(run.companyId, run.agentId);
    if (!agent) return null;
    const saved = aiConnectionBindingSchema.safeParse(agent.runtimeConfig.aiConnection).data;
    const router = aiConnectionRouterBindingSchema.safeParse(agent.runtimeConfig.aiConnection).data;
    if (!saved && !router && isAgentUsingCloudTrialInference(agent.runtimeConfig)) return null;
    const selected = router ? record(run.contextSnapshot?.aiRouterSelection) : null;
    const managed = router && selected ? await managedAgent(run.companyId, run.agentId, String(record(selected.binding)?.provider), { sourceRunId: run.id,
      agentRow: async () => agent, routedRows: reads.routedRows?.(run) }) : null;
    const binding = router ? managed?.binding : saved ?? aiBindingForAuthRecovery(agent.adapterType, agent.adapterConfig, run);
    if (!binding) return null;
    const attribution = record(run.contextSnapshot?.aiConnection);
    // The recorded account is authoritative for routed/proxy connections:
    // a driver's provider name can identify the upstream protocol instead.
    if (!attribution && !isAiAuthenticationRepairable(run, binding.provider)) return null;
    if (attribution && attribution.provider !== binding.provider) return null;
    if ((saved || managed) && attribution && typeof attribution.identity === "string" && typeof attribution.connectionId === "string" && typeof attribution.grantId === "string") {
      let latchedRunIds: string[] = [];
      const outcome = await reads.markAuthenticationFailed({ companyId: run.companyId, runId: run.id, agentId: run.agentId,
        runStartedAt: run.startedAt ?? run.createdAt,
        attribution: attribution as unknown as AiConnectionAttribution & { identity: string }, latchThreshold,
        onLatched: earlierFailures ? ids => { latchedRunIds = ids; } : undefined });
      if (outcome === "latched") earlierFailures?.push(...latchedRunIds.filter(id => id !== run.id));
      if (outcome === "below_threshold" || outcome === "stale_generation" || outcome === "recovered") return null;
    }
    return requestWithContext(context, binding.provider, { purpose: "ai" });
  }

  return {
    validate: (claims: ConnectionRunClaims) => loadRunContext(claims),
    requestForQueuedAgentSetup,
    usableConnectionForAgent,
    // Historical AI requests cannot constrain an explicitly selected new provider.
    // A missing/invalid binding or a router still needs its normal readiness check.
    async aiRequestHasSupersededProvider(companyId: string, agentId: string, serviceSlug: string) {
      const [agent] = await db.select({ runtimeConfig: agents.runtimeConfig }).from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
      const saved = aiConnectionBindingSchema.safeParse(agent?.runtimeConfig.aiConnection).data;
      return !!saved && !aiBindingMatchesService(saved.provider, serviceSlug);
    },
    search,
    request,
    requestChatHandoff,
    // Controller-only entry point. Runtime tokens still require a running run.
    requestForRunAuthFailure: async (runId: string, options?: { latchThreshold?: number }) => {
      const earlierFailures: string[] = [];
      try {
        return await requestForFailedAuthRun(runId, failedAuthRunReads, earlierFailures, options?.latchThreshold);
      } finally {
        if (earlierFailures.length) {
          const warn = (error: unknown, runIds: string[]) =>
            logger.warn({ err: error, runIds }, "Could not request AI repair for an earlier failed run");
          const reads = await loadEarlierFailureReads(earlierFailures).catch(error => { warn(error, earlierFailures); return null; });
          for (const earlierRunId of reads ? earlierFailures : []) {
            await requestForFailedAuthRun(earlierRunId, reads!).catch(error => warn(error, [earlierRunId]));
          }
        }
      }
    },
    // Controller-only entry point. Runtime tokens still require a running run.
    requestForRunGitHubAuthFailure: async (runId: string, resultJsonOverride?: Record<string, unknown> | null) => {
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      if (!run || (run.status !== "failed" && run.status !== "succeeded") || !run.responsibleUserId) return null;
      if (record(run.contextSnapshot)?.githubAuthenticationMode === "host") return null;
      let detected = isGitHubWorkspaceCloneAuthFailure({
        resultJson: resultJsonOverride ?? run.resultJson,
        contextSnapshot: run.contextSnapshot,
      });
      if (!detected) {
        const recentEvents = await db
          .select({ eventType: heartbeatRunEvents.eventType, payload: heartbeatRunEvents.payload })
          .from(heartbeatRunEvents)
          .where(and(
            eq(heartbeatRunEvents.companyId, run.companyId),
            eq(heartbeatRunEvents.runId, run.id),
            inArray(heartbeatRunEvents.eventType, ["tool.execution.completed", "item.completed"]),
          ))
          .orderBy(desc(heartbeatRunEvents.seq))
          .limit(200);
        // Evaluate chronologically (oldest -> newest) so a later successful remote
        // git/gh command clears an earlier auth failure.
        detected = detectUnconfiguredGitHubAuthFailureInEvents(recentEvents.reverse());
      }
      if (!detected) return null;
      let context: Awaited<ReturnType<typeof loadRunContext>>;
      try {
        context = await loadRunContext(
          { sub: run.agentId, company_id: run.companyId, run_id: run.id, responsible_user_id: run.responsibleUserId },
          "completed_git_auth",
        );
      } catch (error) {
        if (error instanceof HttpError && [403, 404, 409, 422].includes(error.status)) return null;
        throw error;
      }
      const latestRunId = await findLatestHeartbeatRunIdByContextOrNative(db, run.companyId, context.issue.id);
      if (latestRunId !== run.id) return null;
      const [pendingGitHub] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
        eq(issueThreadInteractions.companyId, run.companyId),
        eq(issueThreadInteractions.issueId, context.issue.id),
        eq(issueThreadInteractions.kind, "connection_intent"),
        eq(issueThreadInteractions.status, "pending"),
        sql`${issueThreadInteractions.payload}->>'serviceSlug' = 'github'`,
      )).limit(1);
      if (pendingGitHub) {
        return {
          version: 1 as const,
          service: "github",
          state: "needs_user_action" as const,
          connectionId: null,
          interactionId: pendingGitHub.id,
          instruction: "A GitHub connection card is already pending for the responsible user.",
        };
      }
      const ready = await usableConnectionForAgent({
        companyId: run.companyId,
        agentId: run.agentId,
        responsibleUserId: context.run.responsibleUserId!,
        serviceSlug: "github",
      });
      if (ready) return null;
      const managedGitHub = await resolveManagedGitHubIdentitySelection(db, run.companyId, {
        agentId: run.agentId,
        responsibleUserId: context.run.responsibleUserId!,
      });
      if (managedGitHub.configured && managedGitHub.grant?.status === "active") {
        const [connection] = await db.select({
          status: toolConnections.status,
          enabled: toolConnections.enabled,
          healthStatus: toolConnections.healthStatus,
        }).from(toolConnections).where(and(
          eq(toolConnections.companyId, run.companyId),
          eq(toolConnections.id, managedGitHub.grant.connectionId),
        )).limit(1);
        if (connection && connection.status === "active" && connection.enabled && !isToolConnectionAttentionHealth(connection.healthStatus)) {
          return null;
        }
      }
      try {
        const created = await requestWithContext(context, "github");
        return created.interactionId ? created : null;
      } catch (error) {
        if (error instanceof HttpError && [403, 404, 409, 422].includes(error.status)) return null;
        throw error;
      }
    },
    loadIntent,
    setupOptions,
    complete,
    decline,
    updatePhase: async (
      interactionId: string,
      phase: "requested" | "authorizing" | "needs_retry",
      userId: string,
      options: {
        bypassCurrentMembershipCheck?: boolean;
        canManageOrganizationGrant?: boolean;
        setupAccess?: ConnectionIntentInteraction["payload"]["setupAccess"];
      } = {},
    ) => {
      const loaded = await loadIntent(interactionId);
      if (loaded.interaction.addresseeUserId !== userId) throw forbidden("Only the addressed user can update this request");
      await assertCurrentUserWriteAccess(
        loaded.issue.companyId,
        userId,
        options.bypassCurrentMembershipCheck,
      );
      const setupAccess = connectionIntentPayloadSchema.shape.setupAccess.parse(options.setupAccess);
      if (setupAccess) {
        if (loaded.interaction.payload.purpose || loaded.interaction.payload.accessRequest) {
          throw unprocessable("Only tool connection setup can select a new audience");
        }
        await access.getConnection(setupAccess.connectionId, loaded.issue.companyId);
        if (phase === "authorizing" && setupAccess.access !== "all_agents" && !setupAccess.access.agentIds.includes(loaded.interaction.payload.requestingAgentId)) {
          throw conflict("Select the requesting agent or all agents to continue this task");
        }
        if (setupAccess.access !== "all_agents") await assertAgentConnectionInstallAccess(db,
          { type: "board", userId, source: options.bypassCurrentMembershipCheck ? "local_implicit" : "session" },
          loaded.issue.companyId, setupAccess.access.agentIds);
        if (!options.canManageOrganizationGrant && (setupAccess.access === "all_agents"
          || setupAccess.access.agentIds.some(id => id !== loaded.interaction.payload.requestingAgentId))) {
          throw forbidden("Sharing a connection with other agents requires connection-management authority");
        }
        if (setupAccess.access === "all_agents") {
          if (await resolveIntentLowTrust(db, {
            companyId: loaded.issue.companyId,
            agentId: loaded.interaction.payload.requestingAgentId,
            issue: loaded.issue,
            sourceRunId: loaded.interaction.sourceRunId,
          })) {
            throw conflict(lowTrustCompanyWideConnectionMessage(loaded.interaction.payload.serviceName));
          }
        }
      }
      return interactions.updateConnectionIntentPhase(loaded.issue, interactionId, phase, { userId }, setupAccess);
    },
    searchResults,
  };
}

export function connectionIntentService(db: Db) {
  const { searchResults: _searchResults, ...service } = createConnectionIntentService(db);
  return service;
}
