import { writeToolConnectionHealthChange } from "../../tool-connection-health-notifications.js";
import { connectorToolPolicy } from "../../connectors/tool-policy.js";
import { GITHUB_ORGANIZATION_ADVISORY_ACTION } from "@paperclipai/shared";

function pluginDeclaredRisk(descriptor: { annotations?: Record<string, unknown> | null }) {
  const declared = descriptor.annotations?.paperclipRisk;
  return declared === "read" || declared === "write" || declared === "destructive" ? declared : "write";
}
import { ADD_APP_URL, CREDENTIAL_DESTINATION_CHANGED } from "../../connection-credential-destination.js";
import { connectionSetupUrl, connectionReconnectUrl } from "../identifiers.js";
import { createToolRuntimeSlots } from "../runtime/slots.js";
import type { ActorInfo, DbTransaction, ToolAccessMutationDb } from "../types.js";
import { connectionMethodForConnection, remoteEndpointValue } from "../connection-methods.js";
import { stableHash, descriptorHash } from "../../tool-catalog-hash.js";
import { nativeProviderCatalogFor } from "../../native-provider-catalogs.js";
import { restConnectorFor } from "../../connectors/rest-registry.js";
import {
  paperclipAuthoredToolTitle,
  paperclipDefinedTool,
  shippedPaperclipSchemaHashes,
} from "../../connectors/paperclip-defined-tools.js";
import { GITHUB_REPOSITORY_ADVISORY_ACTION, gitHubToolsetHeader, googleWorkspaceToolTarget, googleWorkspaceGrantedScopes, isGoogleWorkspaceToolGranted, isGoogleWorkspaceUnifiedSlug, isHostedGitHubToolsetConnection, readGitHubToolsetSelection, type GitHubToolsetSelection } from "@paperclipai/shared";
import { retainMcpConnectionFailure } from "../../mcp-connection-failure.js";
import { isRemoteMcpConnectorMethod } from "@paperclipai/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { connectionGrants, toolApplications, toolCatalogEntries, toolConnections, toolRuntimeSlots } from "@paperclipai/db";
import type { ToolCatalogRefreshResult } from "@paperclipai/shared";
import { getConnectableAppDefinition, isGoogleWorkspaceConnectorProfileId } from "@paperclipai/shared";
import { isGoogleWorkspaceConnection } from "../connections/google-content-retention.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../delivery-work-notifications.js";
import { conflict, HttpError, unprocessable } from "../../../errors.js";
import { logger } from "../../../middleware/logger.js";
import { mcpSkillsService } from "../../mcp-skills.js";
import { isRailwayEndpoint, isRailwayToolBlocked } from "../../railway.js";

import type { ToolAccessAudit } from "../audit.js";
import type { ConnectionCredentialAccess } from "../credential-access.js";
import type { ConnectionSetupPolicy } from "../connections/setup-policy.js";
import type { CatalogDefaultAccess } from "./default-access.js";
import type { ConnectionHealth } from "./health.js";
import { isAgentMailConnection, type ToolCatalogDiscovery } from "./discovery.js";
import { classifyRisk, shouldQuarantineNewEntries, isGoogleWorkspaceToolAllowed, type McpToolDescriptor } from "./descriptors.js";
import { toConnection } from "../connections/projection.js";
import { toCatalogEntry } from "./projection.js";
import { healthFailureHttpStatus, isCallerAuthorizationFailure, sanitizeHttpFailure, unreachableServerRemediation } from "./failures.js";
function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
  return {};
}

type PublicationDependencies = {
  now: () => Date;
  audit: ToolAccessAudit;
  getConnectionRow(idOrUid: string, companyId?: string): Promise<typeof toolConnections.$inferSelect>;
  discoverTools: ToolCatalogDiscovery["discoverTools"];
  discoverSkills?: ToolCatalogDiscovery["discoverSkills"];
  assertConnectorConnectionSetupEnabled: ConnectionSetupPolicy["assertConnectorConnectionSetupEnabled"];
  updateConnectionHealth: ConnectionHealth["updateConnectionHealth"];
  vaultGrantForConnection: ConnectionCredentialAccess["vaultGrantForConnection"];
  ensureRuntimeSlot: ReturnType<typeof createToolRuntimeSlots>["ensureRuntimeSlot"];
  enableCatalogEntriesByDefault: CatalogDefaultAccess["enableCatalogEntriesByDefault"];
};

type CatalogRefreshOptions = {
  enableAllByDefault?: boolean;
  restoreDraftDefaults?: boolean;
  quarantineManagedOAuthDraft?: boolean;
  skipDefaultProfileSync?: boolean;
  credentialHeaders?: Record<string, string>;
  githubToolsets?: GitHubToolsetSelection;
};

export function createToolCatalogPublication(db: Db, { now, audit, getConnectionRow, discoverTools, discoverSkills, assertConnectorConnectionSetupEnabled, updateConnectionHealth, vaultGrantForConnection, ensureRuntimeSlot, enableCatalogEntriesByDefault }: PublicationDependencies) {
  /**
   * MCP Skills: list the skills a server publishes and reconcile them. A
   * skill problem never fails the tool catalog refresh it rides on.
   */
  async function refreshSkills(connection: typeof toolConnections.$inferSelect, actor?: ActorInfo) {
    if (!discoverSkills) return;
    try {
      const listed = await discoverSkills(connection, actor);
      if (!listed?.fresh) return;
      await mcpSkillsService(db).reconcileListing(connection, listed.entries, actor?.actorId
        ? { actorType: actor.actorType ?? "user", actorId: actor.actorId }
        : undefined);
    } catch (error) {
      logger.warn({ err: error, connectionId: connection.id }, "Could not refresh the skills this app publishes");
    }
  }

  async function refreshCatalog(
    connectionId: string,
    actor?: ActorInfo,
    refreshOptions: CatalogRefreshOptions = {},
  ): Promise<ToolCatalogRefreshResult> {
    await actor?.managementContext?.reauthorize();
    const connection = await getConnectionRow(connectionId);
    if (connection.connectionPurpose === "ai") throw unprocessable("AI connections do not have a tool catalog");
    await assertConnectorConnectionSetupEnabled(connection);
    const hostedGitHub = isHostedGitHubToolsetConnection(connection);
    if (refreshOptions.githubToolsets && (!hostedGitHub || connection.status !== "active" || !connection.enabled)) {
      throw unprocessable("Toolset selection is available on active GitHub connections");
    }
    const savedGitHubToolsets = hostedGitHub ? readGitHubToolsetSelection(connection.config.githubToolsets) : undefined;
    const savedGitHubEndpoint = hostedGitHub ? remoteEndpointValue(connection.config) : undefined;
    const selectedGitHubToolsets = refreshOptions.githubToolsets ?? savedGitHubToolsets;
    const refreshedAt = now();
    const unavailableServices: string[] = [];
    let descriptors: McpToolDescriptor[];
    try {
      descriptors = await discoverTools(
        connection,
        refreshOptions.credentialHeaders,
        actor,
        unavailableServices,
        { live: Boolean(refreshOptions.githubToolsets), githubToolsets: selectedGitHubToolsets },
      );
    } catch (error) {
      if (isCallerAuthorizationFailure(error, actor)) throw error;
      if (
        error instanceof HttpError &&
        asRecord(error.details).code === "github_access_changed"
      )
        throw error;
      const failure = sanitizeHttpFailure(error);
      if (!refreshOptions.githubToolsets) await updateConnectionHealth(connection, failure.status, failure.message);
      await audit({
        companyId: connection.companyId,
        connectionId: connection.id,
        action: "tool_connection.catalog_refresh",
        outcome: "failure",
        reasonCode: failure.code,
        details: { status: failure.status },
        actor,
      });
      throw retainMcpConnectionFailure(error, new HttpError(healthFailureHttpStatus(failure), failure.message, {
        code: failure.code,
        setupUrl: failure.code === CREDENTIAL_DESTINATION_CHANGED ? ADD_APP_URL : connectionSetupUrl(connection),
        reconnectUrl: connectionReconnectUrl(connection),
        ...unreachableServerRemediation(error, actor),
      }));
    }

    const commitCatalog = (database: Db | DbTransaction, storedConnection: typeof connection) =>
      publishDiscoveredCatalog(database, storedConnection, descriptors, unavailableServices, hostedGitHub ? now() : refreshedAt, refreshOptions, actor);
    const published = savedGitHubToolsets
      ? await db.transaction(async tx => {
          await actor?.managementContext?.reauthorize();
          await tx.select({ id: toolApplications.id }).from(toolApplications)
            .where(and(eq(toolApplications.id, connection.applicationId), eq(toolApplications.companyId, connection.companyId)))
            .for("update");
          const [current] = await tx.select().from(toolConnections)
            .where(and(eq(toolConnections.id, connection.id), eq(toolConnections.companyId, connection.companyId)))
            .for("update");
          if (!current || !isHostedGitHubToolsetConnection(current)
            || remoteEndpointValue(current.config) !== savedGitHubEndpoint
            || current.status !== connection.status || current.enabled !== connection.enabled
            || gitHubToolsetHeader(readGitHubToolsetSelection(current.config.githubToolsets)) !== gitHubToolsetHeader(savedGitHubToolsets)) {
            throw conflict("The GitHub connection changed while discovering actions. Refresh and try again.", {
              code: "github_toolsets_changed",
            });
          }
          return commitCatalog(tx, current);
        })
      : await commitCatalog(db, connection);
    await refreshSkills(published.updatedConnection, actor);
    await audit({
      companyId: connection.companyId,
      connectionId: connection.id,
      action: "tool_connection.catalog_refresh",
      outcome: "success",
      details: { discoveredCount: published.updatedEntries.length, quarantinedCount: published.quarantinedCount },
      actor,
    });

    return {
      connection: toConnection(published.updatedConnection),
      catalog: [...published.updatedEntries, ...published.disabledGitHubEntries],
      discoveredCount: published.updatedEntries.length,
      quarantinedCount: published.quarantinedCount,
    };
  }

  async function publishDiscoveredCatalog(
    db: Db | DbTransaction,
    connection: typeof toolConnections.$inferSelect,
    descriptors: McpToolDescriptor[],
    unavailableServices: string[],
    refreshedAt: Date,
    refreshOptions: CatalogRefreshOptions,
    actor?: ActorInfo,
  ) {
    const publish = <T>(write: (client: ToolAccessMutationDb) => Promise<T>): Promise<T> => db.transaction(async tx => {
      await tx.select({ id: toolApplications.id }).from(toolApplications)
        .where(and(eq(toolApplications.id, connection.applicationId), eq(toolApplications.companyId, connection.companyId)))
        .for("update");
      await tx.select({ id: toolConnections.id }).from(toolConnections)
        .where(and(eq(toolConnections.id, connection.id), eq(toolConnections.companyId, connection.companyId)))
        .for("update");
      return write(tx);
    });
    const hostedGitHub = isHostedGitHubToolsetConnection(connection);
    descriptors = [...new Map(descriptors.map(descriptor => [descriptor.name, descriptor])).values()]
      .filter(descriptor => !hostedGitHub || descriptor.name !== GITHUB_ORGANIZATION_ADVISORY_ACTION);
    const existingRows = await db
      .select()
      .from(toolCatalogEntries)
      .where(eq(toolCatalogEntries.connectionId, connection.id));
    const existingByName = new Map(
      existingRows.map((entry) => [entry.toolName, entry]),
    );
    const blockedGitHubEntries = hostedGitHub
      ? existingRows.filter(entry => entry.toolName === GITHUB_ORGANIZATION_ADVISORY_ACTION)
      : [];
    const blockedGitHubEntryIds = new Set(blockedGitHubEntries.map(entry => entry.id));
    const newlyBlockedGitHubEntryIds = blockedGitHubEntries.filter(entry => entry.status !== "disabled" || entry.quarantineReason !== null)
      .map(entry => entry.id);
    if (newlyBlockedGitHubEntryIds.length) await publish(tx => tx.update(toolCatalogEntries)
      .set({ status: "disabled", quarantineReason: null, quarantinedAt: null, updatedAt: refreshedAt })
      .where(and(eq(toolCatalogEntries.companyId, connection.companyId), eq(toolCatalogEntries.connectionId, connection.id),
        inArray(toolCatalogEntries.id, newlyBlockedGitHubEntryIds))));
    const reviewGitHubDiscoveries = hostedGitHub
      && (refreshOptions.githubToolsets !== undefined || connection.config.githubToolsets !== undefined);
    const nativeProvider = Boolean(nativeProviderCatalogFor(connection) || restConnectorFor(connection));
    if (isGoogleWorkspaceUnifiedSlug(connection.config.sourceTemplateKey) || connection.transport === "plugin"
      || nativeProvider || reviewGitHubDiscoveries || isRemoteMcpConnectorMethod(connection.config.sourceTemplateKey, connection.config.connectionMethodKey)) {
      const discoveredNames = new Set(descriptors.map((descriptor) => descriptor.name));
      // The catalog is shared, but discovery uses only the caller's grant. A
      // narrower personal consent must not remove actions another active grant
      // still supports. Never combine scopes from different grants into authority.
      let otherWorkspaceGrants: string[][] = [];
      let selectedWorkspaceScopes: string[] = [];
      if (isGoogleWorkspaceUnifiedSlug(connection.config.sourceTemplateKey)) {
        const selected = await vaultGrantForConnection(connection, actor);
        selectedWorkspaceScopes = googleWorkspaceGrantedScopes(selected);
        const grants = await db.select().from(connectionGrants).where(and(
          eq(connectionGrants.companyId, connection.companyId), eq(connectionGrants.connectionId, connection.id),
          eq(connectionGrants.status, "active"),
        ));
        otherWorkspaceGrants = grants.filter((grant) => grant.id !== selected?.id).map(googleWorkspaceGrantedScopes);
      }
      // Preserve only consent-filtered actions, not failed-service catalogs or
      // tools a successful, sufficiently authorized discovery actually removed.
      const removedStatus = nativeProvider ? "removed" : "disabled";
      const removedIds = existingRows.filter((entry) => !blockedGitHubEntryIds.has(entry.id)
        && !discoveredNames.has(entry.toolName) && entry.status !== removedStatus
        && !(otherWorkspaceGrants.some((scopes) => isGoogleWorkspaceToolGranted(entry.toolName, scopes))
          && !isGoogleWorkspaceToolGranted(entry.toolName, selectedWorkspaceScopes)
          && !unavailableServices.includes(googleWorkspaceToolTarget(entry.toolName)?.service ?? ""))).map((entry) => entry.id);
      if (removedIds.length) await publish(tx => tx.update(toolCatalogEntries)
        .set({ status: removedStatus, quarantineReason: nativeProvider ? "provider_tool_removed" : "mcp_tool_removed", updatedAt: refreshedAt })
        .where(and(eq(toolCatalogEntries.companyId, connection.companyId), eq(toolCatalogEntries.connectionId, connection.id), inArray(toolCatalogEntries.id, removedIds))));
    }
    // Retired native actions are absent from discovery, but old catalog rows
    // still need to show as disabled. Gateway denial also applies before refresh.
    const blockedRailwayEntryIds = isRailwayEndpoint(connection.config.url)
      ? existingRows.filter((entry) => isRailwayToolBlocked(entry.toolName)).map((entry) => entry.id)
      : [];
    if (blockedRailwayEntryIds.length > 0) {
      await publish(tx => tx.update(toolCatalogEntries).set({ status: "disabled", updatedAt: refreshedAt })
        .where(and(eq(toolCatalogEntries.connectionId, connection.id), inArray(toolCatalogEntries.id, blockedRailwayEntryIds))));
    }
    const catalogValues: Array<typeof toolCatalogEntries.$inferInsert> = [];
    let quarantinedCount = 0;
    const releasedNames = new Set<string>();
    const sourceTemplateKey =
      typeof asRecord(connection.config).sourceTemplateKey === "string"
        ? String(asRecord(connection.config).sourceTemplateKey)
        : null;
    const sourceApp = sourceTemplateKey
      ? getConnectableAppDefinition(sourceTemplateKey)
      : null;
    const sourceMethod = sourceApp
      ? connectionMethodForConnection(sourceApp, connection)
      : null;
    const sourceCapabilityKey = sourceMethod?.capabilityProfile?.key;
    const googleProfileValue =
      sourceMethod?.connectorProfile ??
      sourceApp?.methods.find(
        (candidate) =>
          candidate.connectorProfile &&
          candidate.capabilityProfile?.key === sourceCapabilityKey,
      )?.connectorProfile;
    const googleProfile =
      googleProfileValue &&
      isGoogleWorkspaceConnectorProfileId(googleProfileValue)
        ? googleProfileValue
        : null;
    const connectorPolicy = connectorToolPolicy(sourceTemplateKey, connection);
    const preserveReviewedCatalog =
      connectorPolicy.quarantineNewEntries &&
      (existingRows.length > 0 || connectorPolicy.quarantineInitialDiscovery);
    const quarantineOnRefresh = reviewGitHubDiscoveries || (
      (!refreshOptions.enableAllByDefault || preserveReviewedCatalog) &&
      (connectorPolicy.quarantineNewEntries || shouldQuarantineNewEntries(connection)) &&
      (connection.status === "active" ||
        preserveReviewedCatalog ||
        sourceTemplateKey === "posthog" ||
        refreshOptions.quarantineManagedOAuthDraft === true));
    const safeDefault = asRecord(connection.config).safeDefault === true;
    for (const descriptor of descriptors) {
      // A plugin-served connection's tools carry the risk its plugin declared
      // (statically, or per connection from its worker). Other transports keep
      // the reviewed classifier; a remote server cannot set this annotation's
      // effect because it is read only for plugin connections.
      const riskLevel = connection.transport === "plugin"
        ? pluginDeclaredRisk(descriptor)
        : classifyRisk(descriptor, connectorPolicy.sourceTemplateKey);
      const hash = descriptorHash(descriptor, riskLevel);
      const schemaHash = stableHash(descriptor.inputSchema ?? {});
      const existing = existingByName.get(descriptor.name);
      const paperclipTitle = paperclipAuthoredToolTitle(connection, descriptor.name);
      const paperclipTitleOnlyChange = Boolean(
        existing &&
        existing.schemaHash === schemaHash &&
        existing.versionHash !== hash &&
        paperclipTitle !== null &&
        paperclipTitle === descriptor.title &&
        [existing.title ?? null, descriptor.upstreamTitle ?? null].some(
          (priorTitle) => descriptorHash({ ...descriptor, title: priorTitle }, riskLevel) === existing.versionHash,
        ),
      );
      const previousRisk = connectorPolicy.previousRiskForRefresh?.(descriptor.name, riskLevel);
      const reviewedRiskOnlyChange = previousRisk !== undefined
        && existing?.riskLevel === previousRisk
        && existing.schemaHash === schemaHash
        && existing.versionHash === descriptorHash(descriptor, previousRisk);
      const changed =
        existing &&
        (existing.versionHash !== hash || existing.schemaHash !== schemaHash) &&
        !paperclipTitleOnlyChange &&
        !reviewedRiskOnlyChange;
      const paperclipDefined = paperclipDefinedTool(connection, descriptor.name) !== null;
      if (paperclipDefined && existing?.status === "quarantined") releasedNames.add(descriptor.name);
      const leavingPaperclipDefinition = Boolean(!paperclipDefined && existing?.schemaHash
        && shippedPaperclipSchemaHashes(connection, descriptor.name).includes(existing.schemaHash));
      const restrictedGitHubAdvisory = hostedGitHub && descriptor.name === GITHUB_REPOSITORY_ADVISORY_ACTION;
      const returningGitHubAction = (reviewGitHubDiscoveries || restrictedGitHubAdvisory)
        && existing?.quarantineReason === "mcp_tool_removed";
      const returningUnreviewed = returningGitHubAction && existing.quarantinedAt !== null;
      const shouldQuarantine =
        (quarantineOnRefresh || restrictedGitHubAdvisory) &&
        !paperclipDefined &&
        !leavingPaperclipDefinition &&
        (!existing || changed || returningUnreviewed) &&
        (existing?.status !== "disabled" || returningGitHubAction) &&
        (!safeDefault || riskLevel !== "read" || nativeProvider || reviewGitHubDiscoveries || restrictedGitHubAdvisory);
      const providerPermanentlyBlocked = Boolean(
        googleProfile &&
        !isGoogleWorkspaceToolAllowed(googleProfile, descriptor),
      ) || (isRailwayEndpoint(connection.config.url) && isRailwayToolBlocked(descriptor.name));
      const status = providerPermanentlyBlocked
        ? "disabled"
        : shouldQuarantine
          ? "quarantined"
          : existing?.status === "disabled" && existing.quarantineReason !== "mcp_tool_removed"
            ? "disabled"
            : (quarantineOnRefresh || restrictedGitHubAdvisory) && existing?.status === "quarantined" && !paperclipDefined
              ? "quarantined"
              : "active";
      if (shouldQuarantine && !providerPermanentlyBlocked) quarantinedCount += 1;

      catalogValues.push({
        id: existing?.id, companyId: connection.companyId, applicationId: connection.applicationId,
        connectionId: connection.id, name: existing?.name ?? descriptor.name, toolName: descriptor.name, entryKind: "tool",
        title: descriptor.title ?? null, description: descriptor.description ?? null,
        inputSchema: descriptor.inputSchema ?? {}, annotations: descriptor.annotations ?? {}, uiMeta: descriptor.ui ?? null, icons: descriptor.icons ?? null, riskLevel,
        isReadOnly: riskLevel === "read", isWrite: riskLevel === "write", isDestructive: riskLevel === "destructive",
        status, versionHash: hash, schemaHash, firstSeenAt: existing?.firstSeenAt ?? refreshedAt, lastSeenAt: refreshedAt,
        quarantinedAt: existing
          ? status === "quarantined" ? shouldQuarantine ? refreshedAt : existing.quarantinedAt : null
          : shouldQuarantine ? refreshedAt : null,
        quarantineReason: existing
          ? status === "quarantined" ? shouldQuarantine ? "pending_review" : existing.quarantineReason : null
          : shouldQuarantine ? "pending_review" : null,
        updatedAt: existing ? refreshedAt : new Date(),
      });
    }
    const catalogRows: Array<typeof toolCatalogEntries.$inferSelect> = [];
    const newCatalogEntryIds = new Set<string>();
    for (let index = 0; index < catalogValues.length; index += 500) {
      const chunk = catalogValues.slice(index, index + 500);
      catalogRows.push(...await publish(async tx => {
        const current = await tx.select({ name: toolCatalogEntries.name, status: toolCatalogEntries.status })
          .from(toolCatalogEntries).where(and(eq(toolCatalogEntries.connectionId, connection.id), inArray(toolCatalogEntries.name, chunk.map(entry => entry.name))));
        const existingNonQuarantinedNames = new Set(current.filter(entry => entry.status !== "quarantined").map(entry => entry.name));
        const rows = await tx.insert(toolCatalogEntries).values(chunk)
          .onConflictDoUpdate({ target: [toolCatalogEntries.connectionId, toolCatalogEntries.name], set: {
            title: sql`excluded.title`, description: sql`excluded.description`, inputSchema: sql`excluded.input_schema`,
            annotations: sql`excluded.annotations`, uiMeta: sql`excluded.ui_meta`, icons: sql`excluded.icons`, riskLevel: sql`excluded.risk_level`, isReadOnly: sql`excluded.is_read_only`,
            isWrite: sql`excluded.is_write`, isDestructive: sql`excluded.is_destructive`,
            status: sql`CASE WHEN ${toolCatalogEntries.status} = 'disabled' AND ${toolCatalogEntries.quarantineReason} IS DISTINCT FROM 'mcp_tool_removed' THEN 'disabled' ELSE excluded.status END`,
            versionHash: sql`excluded.version_hash`, schemaHash: sql`excluded.schema_hash`, lastSeenAt: sql`excluded.last_seen_at`,
            quarantinedAt: sql`excluded.quarantined_at`, quarantineReason: sql`excluded.quarantine_reason`, updatedAt: sql`excluded.updated_at`,
          } }).returning();
        for (const row of rows) if (!existingNonQuarantinedNames.has(row.name) && !releasedNames.has(row.name)) newCatalogEntryIds.add(row.id);
        return rows;
      }));
    }
    const catalogByName = new Map(catalogRows.map(row => [row.toolName, row]));
    const updatedEntries = descriptors.map(descriptor => toCatalogEntry(catalogByName.get(descriptor.name)!));

    const desiredQuarantine = connectorPolicy.quarantineNewEntries
      ? true
      : refreshOptions.enableAllByDefault
      ? false
      : undefined;
    const [updatedConnection] = await writeToolConnectionHealthChange(db, connection, async tx => {
      if (await isGoogleWorkspaceConnection(tx, connection)) await notifyDeliveryWork(tx, DELIVERY_QUEUES.googleTechnicalInformation);
      const [current] = await tx
        .select({
          healthStatus: toolConnections.healthStatus,
          config: toolConnections.config,
          transportConfig: toolConnections.transportConfig,
        })
        .from(toolConnections)
        .where(eq(toolConnections.id, connection.id))
        .for("update")
        .limit(1);
      const healthStatusChanged = !current || current.healthStatus !== "ok";
      const currentConfig = current?.config ?? connection.config;
      const currentTransportConfig = current?.transportConfig ?? connection.transportConfig;
      const configPatch = {
        ...(desiredQuarantine !== undefined ? { quarantineNewEntries: desiredQuarantine } : {}),
        ...(refreshOptions.githubToolsets ? { githubToolsets: refreshOptions.githubToolsets } : {}),
      };
      const configChanged = refreshOptions.githubToolsets !== undefined
        || (desiredQuarantine !== undefined && currentConfig.quarantineNewEntries !== desiredQuarantine);
      const transportConfigChanged = refreshOptions.githubToolsets !== undefined
        || (desiredQuarantine !== undefined && currentTransportConfig.quarantineNewEntries !== desiredQuarantine);
      return tx
      .update(toolConnections)
      .set({
        ...(configChanged ? { config: { ...currentConfig, ...configPatch } } : {}),
        ...(transportConfigChanged ? { transportConfig: { ...currentTransportConfig, ...configPatch } } : {}),
        ...(healthStatusChanged ? { healthStatus: "ok" } : {}),
        healthMessage: unavailableServices.length > 0
          ? `Actions refreshed. Google services unavailable: ${unavailableServices.join(", ")}. Other services remain available; retry refreshing actions.`
          : isAgentMailConnection(connection)
          ? "AgentMail API key is connected."
          : "Tool catalog refreshed.",
        healthCheckedAt: refreshedAt,
        lastHealthAt: refreshedAt,
        lastCatalogRefreshAt: refreshedAt,
        lastError: null,
        updatedAt: refreshedAt,
      })
      .where(eq(toolConnections.id, connection.id))
      .returning();
    });

    if (connection.transport === "local_stdio") {
      await ensureRuntimeSlot(updatedConnection);
      await db
        .update(toolRuntimeSlots)
        .set({
          healthStatus: "ok",
          healthMessage: "Approved stdio template is ready.",
          lastHealthCheckAt: refreshedAt,
          updatedAt: refreshedAt,
        })
        .where(eq(toolRuntimeSlots.connectionId, connection.id));
    }

    const activeEntries = updatedEntries.filter(
      (entry) => entry.status === "active" &&
        (!hostedGitHub || entry.toolName !== GITHUB_REPOSITORY_ADVISORY_ACTION),
    );
    const preserveMcpAccess = connection.config.mcpPreserveAccess === true
      && (
        isRemoteMcpConnectorMethod(connection.config.sourceTemplateKey, connection.config.connectionMethodKey)
        || (connection.transport === "mcp_remote" && !connection.config.sourceTemplateKey)
      );
    if (!reviewGitHubDiscoveries && (!refreshOptions.skipDefaultProfileSync || preserveMcpAccess)) {
      await publish(tx => enableCatalogEntriesByDefault({
        connection: updatedConnection,
        // Discovery must not re-enable actions the operator turned Off,
        // including curated MCP connections during API-key replacement.
        newCatalogEntryIds: activeEntries
          .filter((entry) => newCatalogEntryIds.has(entry.id))
          .map((entry) => entry.id),
        activeCatalogEntryIds: activeEntries.map((entry) => entry.id),
        restoreDraftDefaults: refreshOptions.restoreDraftDefaults || preserveMcpAccess,
        actor,
      }, tx));
    }
    const disabledGitHubEntries = refreshOptions.githubToolsets
      ? blockedGitHubEntries.map(entry => toCatalogEntry({ ...entry, status: "disabled", quarantineReason: null, quarantinedAt: null }))
      : [];
    return { updatedConnection, updatedEntries, quarantinedCount, disabledGitHubEntries };
  }
  return refreshCatalog;
}
