import { and, eq } from "drizzle-orm";
import { connectionGrants, toolConnections, type Db } from "@paperclipai/db";
import {
  buildMicrosoftFoundryPortalUrl,
  microsoftFoundryConnectionConfigSchema,
  microsoftFoundryDiscoveredAgentSchema,
  parseMicrosoftFoundryProjectEndpoint,
  type MicrosoftFoundryConnectionConfig,
  type MicrosoftFoundryDiscoveredAgent,
} from "@paperclipai/shared";
import { notFound, unprocessable } from "../../errors.js";
import { aiConnectionService } from "../ai-connections.js";
import { secretService } from "../secrets.js";

export interface ResolvedMicrosoftFoundryConnection {
  id: string;
  companyId: string;
  name: string;
  uid: string;
  enabled: boolean;
  status: string;
  config: MicrosoftFoundryConnectionConfig;
  projectEndpoint: string;
  projectName: string;
  accountName: string;
  portalUrl: string;
  credentialSecretId: string | null;
  grantRow?: {
    connection: typeof toolConnections.$inferSelect;
    grant: typeof connectionGrants.$inferSelect;
  } | null;
}

export interface MicrosoftFoundryConnectionSummary {
  id: string;
  name: string;
  projectEndpoint: string;
  projectName: string;
  accountName: string;
  authMode: MicrosoftFoundryConnectionConfig["authMode"];
  portalUrl: string;
  status: string;
  enabled: boolean;
}

export interface AcquiredFoundryCredential {
  authMode: "bearer" | "api_key";
  token: string;
  expiresAtMs: number | null;
}

interface CachedEntraToken {
  accessToken: string;
  expiresAtMs: number;
}

// Proactive token refresh margin so warm turns pay 0ms Entra exchange overhead.
const ENTRA_REFRESH_BUFFER_MS = 120_000;
const ENTRA_TOKEN_CACHE = new Map<string, CachedEntraToken>();

export function clearAzureFoundryTokenCacheForTest(): void {
  ENTRA_TOKEN_CACHE.clear();
}

function allowLoopbackFoundryEndpoint(): boolean {
  const value = process.env.PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT;
  return value === "1" || value === "true" || process.env.NODE_ENV === "test";
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function extractCredentialSecretId(row: {
  config: Record<string, unknown>;
  credentialSecretRefs: unknown;
  credentialRefs: unknown;
}): string | null {
  const secretRefs = Array.isArray(row.credentialSecretRefs)
    ? row.credentialSecretRefs
    : [];
  const preferredKeys = new Set([
    "clientSecret",
    "client_secret",
    "apiKey",
    "api_key",
    "secret",
    "token",
  ]);
  for (const entry of secretRefs) {
    const rec = asRecord(entry);
    const key = typeof rec.key === "string" ? rec.key : typeof rec.name === "string" ? rec.name : "";
    const secretId = typeof rec.secretId === "string" ? rec.secretId.trim() : "";
    if (secretId && preferredKeys.has(key)) return secretId;
  }
  for (const entry of secretRefs) {
    const rec = asRecord(entry);
    const secretId = typeof rec.secretId === "string" ? rec.secretId.trim() : "";
    if (secretId) return secretId;
  }
  const credRefs = Array.isArray(row.credentialRefs) ? row.credentialRefs : [];
  for (const entry of credRefs) {
    const rec = asRecord(entry);
    const secretId = typeof rec.secretId === "string" ? rec.secretId.trim() : "";
    if (secretId) return secretId;
  }
  const cfg = asRecord(row.config);
  for (const key of ["clientSecretSecretId", "apiKeySecretId", "secretId"]) {
    const value = cfg[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

function parseConnectionRow(
  row: typeof toolConnections.$inferSelect,
  grantSecretId: string | null = null,
): ResolvedMicrosoftFoundryConnection | null {
  const topCfg = asRecord(row.config);
  const aiRouting = asRecord(asRecord(topCfg.ai).routing);
  const cfg =
    aiRouting.kind === "microsoft-foundry" &&
    typeof aiRouting.foundry === "object" &&
    aiRouting.foundry !== null
      ? asRecord(aiRouting.foundry)
      : topCfg;
  const rawEndpoint = typeof cfg.projectEndpoint === "string" ? cfg.projectEndpoint.trim() : "";
  if (!rawEndpoint) return null;

  const parsedEndpoint = parseMicrosoftFoundryProjectEndpoint(rawEndpoint, {
    allowLoopbackHttpForTest: allowLoopbackFoundryEndpoint(),
  });
  if (!parsedEndpoint) return null;

  const candidateConfig: Record<string, unknown> = {
    projectEndpoint: parsedEndpoint.projectEndpoint,
    authMode: cfg.authMode ?? "entra_service_principal",
    ...(typeof cfg.tenantId === "string" && cfg.tenantId.trim() ? { tenantId: cfg.tenantId.trim() } : {}),
    ...(typeof cfg.clientId === "string" && cfg.clientId.trim() ? { clientId: cfg.clientId.trim() } : {}),
    ...(typeof cfg.acrLoginServer === "string" && cfg.acrLoginServer.trim() ? { acrLoginServer: cfg.acrLoginServer.trim() } : {}),
    ...(typeof cfg.blobAccountUrl === "string" && cfg.blobAccountUrl.trim() ? { blobAccountUrl: cfg.blobAccountUrl.trim() } : {}),
    ...(typeof cfg.blobContainer === "string" && cfg.blobContainer.trim() ? { blobContainer: cfg.blobContainer.trim() } : {}),
    ...(typeof cfg.aksResourceId === "string" && cfg.aksResourceId.trim() ? { aksResourceId: cfg.aksResourceId.trim() } : {}),
    ...(typeof cfg.defaultModel === "string" && cfg.defaultModel.trim() ? { defaultModel: cfg.defaultModel.trim() } : {}),
  };

  const validated = microsoftFoundryConnectionConfigSchema.safeParse(candidateConfig);
  if (!validated.success) return null;

  return {
    id: row.id,
    companyId: row.companyId,
    name: row.name,
    uid: row.uid,
    enabled: row.enabled,
    status: row.status,
    config: validated.data,
    projectEndpoint: parsedEndpoint.projectEndpoint,
    projectName: parsedEndpoint.projectName,
    accountName: parsedEndpoint.accountName,
    portalUrl: buildMicrosoftFoundryPortalUrl({ projectEndpoint: parsedEndpoint.projectEndpoint }),
    credentialSecretId: extractCredentialSecretId(row) ?? grantSecretId,
  };
}

export async function listMicrosoftFoundryConnections(
  db: Db,
  companyId: string,
): Promise<MicrosoftFoundryConnectionSummary[]> {
  const rows = await db
    .select()
    .from(toolConnections)
    .where(eq(toolConnections.companyId, companyId));

  const results: MicrosoftFoundryConnectionSummary[] = [];
  for (const row of rows) {
    if (String(row.status) === "revoked" || String(row.status) === "archived") continue;
    const parsed = parseConnectionRow(row);
    if (!parsed) continue;
    results.push({
      id: parsed.id,
      name: parsed.name,
      projectEndpoint: parsed.projectEndpoint,
      projectName: parsed.projectName,
      accountName: parsed.accountName,
      authMode: parsed.config.authMode,
      portalUrl: parsed.portalUrl,
      status: parsed.status,
      enabled: parsed.enabled,
    });
  }
  return results.sort((a, b) => a.name.localeCompare(b.name));
}

export async function resolveMicrosoftFoundryConnection(
  db: Db,
  companyId: string,
  connectionId: string,
): Promise<ResolvedMicrosoftFoundryConnection> {
  const [row] = await db
    .select()
    .from(toolConnections)
    .where(
      and(
        eq(toolConnections.id, connectionId),
        eq(toolConnections.companyId, companyId),
      ),
    );
  if (!row) {
    throw notFound("Microsoft Foundry connection not found for this company");
  }
  if (String(row.status) === "revoked" || String(row.status) === "archived") {
    throw unprocessable("Microsoft Foundry connection has been revoked", {
      code: "microsoft_foundry_connection_revoked",
    });
  }
  let grantSecretId: string | null = null;
  let activeGrant: typeof connectionGrants.$inferSelect | null = null;
  if (!extractCredentialSecretId(row)) {
    const grants = await db
      .select()
      .from(connectionGrants)
      .where(
        and(
          eq(connectionGrants.companyId, companyId),
          eq(connectionGrants.connectionId, connectionId),
        ),
      );
    activeGrant = (grants.find((g) => g.status === "active") ?? grants[0]) ?? null;
    if (activeGrant && Array.isArray(activeGrant.credentialSecretRefs)) {
      const aiRef =
        activeGrant.credentialSecretRefs.find((r) => r?.configPath === "ai.credential") ??
        activeGrant.credentialSecretRefs.find((r) => typeof r?.secretId === "string");
      grantSecretId = aiRef?.secretId ?? null;
    }
  }
  const parsed = parseConnectionRow(row, grantSecretId);
  if (!parsed) {
    throw unprocessable("Connection is not a valid Microsoft Foundry project connection", {
      code: "microsoft_foundry_connection_invalid",
    });
  }
  parsed.grantRow = activeGrant ? { connection: row, grant: activeGrant } : null;
  return parsed;
}

export async function acquireMicrosoftFoundryCredential(
  db: Db,
  connection: ResolvedMicrosoftFoundryConnection,
  options: { fetcher?: typeof fetch; nowMs?: () => number } = {},
): Promise<AcquiredFoundryCredential> {
  const fetcher = options.fetcher ?? fetch;
  const nowMs = options.nowMs ?? (() => Date.now());

  if (!connection.credentialSecretId) {
    throw unprocessable(
      "Microsoft Foundry connection is missing its credential secret binding",
      { code: "microsoft_foundry_credential_missing" },
    );
  }

  const resolveStoredSecret = async (): Promise<string> => {
    if (connection.grantRow) {
      return await aiConnectionService(db).credential(connection.grantRow);
    }
    return await secretService(db).resolveSecretValue(
      connection.companyId,
      connection.credentialSecretId!,
      "latest",
    );
  };

  if (connection.config.authMode === "api_key") {
    const apiKey = await resolveStoredSecret();
    return { authMode: "api_key", token: apiKey.trim(), expiresAtMs: null };
  }

  const tenantId = connection.config.tenantId!;
  const clientId = connection.config.clientId!;
  const cacheKey = `${connection.companyId}:${connection.id}:${tenantId}:${clientId}`;
  const cached = ENTRA_TOKEN_CACHE.get(cacheKey);
  if (cached && cached.expiresAtMs - nowMs() > ENTRA_REFRESH_BUFFER_MS) {
    return {
      authMode: "bearer",
      token: cached.accessToken,
      expiresAtMs: cached.expiresAtMs,
    };
  }

  const clientSecret = await resolveStoredSecret();
  const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;
  const form = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret.trim(),
    scope: "https://ai.azure.com/.default",
  });
  const response = await fetcher(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (!response.ok) {
    throw unprocessable(
      `Failed to acquire Microsoft Entra token for Foundry (HTTP ${response.status})`,
      { code: "microsoft_foundry_entra_token_failed" },
    );
  }
  const payload = (await response.json()) as {
    access_token?: unknown;
    expires_in?: unknown;
  };
  if (typeof payload.access_token !== "string" || !payload.access_token.trim()) {
    throw unprocessable(
      "Microsoft Entra token response omitted access_token",
      { code: "microsoft_foundry_entra_token_invalid" },
    );
  }
  const expiresInSec =
    typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) && payload.expires_in > 0
      ? payload.expires_in
      : 3600;
  const expiresAtMs = nowMs() + expiresInSec * 1000;
  ENTRA_TOKEN_CACHE.set(cacheKey, {
    accessToken: payload.access_token,
    expiresAtMs,
  });
  return {
    authMode: "bearer",
    token: payload.access_token,
    expiresAtMs,
  };
}

function normalizeDiscoveredAgent(
  raw: unknown,
  projectEndpoint: string,
): MicrosoftFoundryDiscoveredAgent | null {
  const item = asRecord(raw);
  const name =
    typeof item.name === "string" && item.name.trim()
      ? item.name.trim()
      : typeof item.id === "string" && item.id.trim()
        ? item.id.trim()
        : null;
  if (!name) return null;

  const latestVersion = asRecord(asRecord(item.versions).latest ?? item.latestVersion ?? item.version);
  const definition = asRecord(latestVersion.definition ?? item.definition);
  const displayName =
    (typeof item.displayName === "string" && item.displayName.trim()) ||
    (typeof item.display_name === "string" && item.display_name.trim()) ||
    name;
  const description =
    (typeof item.description === "string" && item.description.trim()) ||
    (typeof definition.description === "string" && definition.description.trim()) ||
    "";
  const rawKind = String(
    definition.kind ?? item.kind ?? latestVersion.kind ?? "hosted",
  ).toLowerCase();
  const kind =
    rawKind === "prompt"
      ? "prompt"
      : rawKind === "workflow"
        ? "workflow"
        : rawKind === "hosted" || rawKind === "container" || rawKind === "hosted_agent"
          ? "hosted"
          : "unknown";
  const activeVersion =
    typeof latestVersion.version === "string" && latestVersion.version.trim()
      ? latestVersion.version.trim()
      : typeof item.activeVersion === "string" && item.activeVersion.trim()
        ? item.activeVersion.trim()
        : typeof item.version === "string" && item.version.trim()
          ? item.version.trim()
          : null;

  const rawProtocols = Array.isArray(definition.container_protocol_versions)
    ? definition.container_protocol_versions
    : Array.isArray(asRecord(item.agent_endpoint).protocols)
      ? (asRecord(item.agent_endpoint).protocols as unknown[])
      : Array.isArray(item.protocols)
        ? item.protocols
        : [];
  const protocols = new Set<"responses" | "a2a">();
  let sawInvocations = false;
  for (const entry of rawProtocols) {
    const label =
      typeof entry === "string"
        ? entry.toLowerCase()
        : typeof asRecord(entry).protocol === "string"
          ? String(asRecord(entry).protocol).toLowerCase()
          : "";
    if (label.includes("a2a")) protocols.add("a2a");
    if (label.includes("response")) protocols.add("responses");
    if (label.includes("invocation")) sawInvocations = true;
  }
  if (protocols.size === 0 && sawInvocations) return null;
  if (protocols.size === 0) protocols.add("responses");

  const skills = Array.isArray(item.skills)
    ? item.skills
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s) => s.trim())
        .slice(0, 64)
    : [];

  const parsed = microsoftFoundryDiscoveredAgentSchema.safeParse({
    name,
    displayName,
    description,
    kind,
    activeVersion,
    protocols: Array.from(protocols),
    portalUrl: buildMicrosoftFoundryPortalUrl({
      projectEndpoint,
      agentName: name,
    }),
    skills,
  });
  return parsed.success ? parsed.data : null;
}

export async function discoverMicrosoftFoundryAgents(
  db: Db,
  companyId: string,
  connectionId: string,
  options: { fetcher?: typeof fetch } = {},
): Promise<{
  connection: MicrosoftFoundryConnectionSummary;
  agents: MicrosoftFoundryDiscoveredAgent[];
}> {
  const fetcher = options.fetcher ?? fetch;
  const connection = await resolveMicrosoftFoundryConnection(db, companyId, connectionId);
  const credential = await acquireMicrosoftFoundryCredential(db, connection, { fetcher });

  const listUrl = `${connection.projectEndpoint.replace(/\/+$/, "")}/agents?api-version=v1`;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (credential.authMode === "api_key") {
    headers["api-key"] = credential.token;
  } else {
    headers.Authorization = `Bearer ${credential.token}`;
  }

  const response = await fetcher(listUrl, { method: "GET", headers });
  if (!response.ok) {
    throw unprocessable(
      `Failed to list Microsoft Foundry agents (HTTP ${response.status})`,
      { code: "microsoft_foundry_agent_discovery_failed" },
    );
  }
  const payload = asRecord(await response.json().catch(() => ({})));
  const rawList = Array.isArray(payload.data)
    ? payload.data
    : Array.isArray(payload.value)
      ? payload.value
      : Array.isArray(payload.agents)
        ? payload.agents
        : [];

  const agents: MicrosoftFoundryDiscoveredAgent[] = [];
  for (const entry of rawList) {
    const normalized = normalizeDiscoveredAgent(entry, connection.projectEndpoint);
    if (normalized) agents.push(normalized);
  }

  return {
    connection: {
      id: connection.id,
      name: connection.name,
      projectEndpoint: connection.projectEndpoint,
      projectName: connection.projectName,
      accountName: connection.accountName,
      authMode: connection.config.authMode,
      portalUrl: connection.portalUrl,
      status: connection.status,
      enabled: connection.enabled,
    },
    agents,
  };
}
