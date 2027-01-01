import { chatEndpointResources, type Db } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import {
  batchPersistDiscoveredTeamsChannels,
  batchResolveSeedTeamsServiceUrls,
} from "./microsoft-teams-channel-state.js";
import {
  badRequest,
  forbidden,
  tooManyRequests,
  unprocessable,
} from "../../errors.js";
import { createChatSdkStatePersistence } from "../chat-channels/sdk-state.js";
import { PaperclipChatSdkStateAdapter } from "../chat-sdk-state.js";

export type TeamsObject = Record<string, unknown>;

export const teamsObject = (value: unknown): TeamsObject =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as TeamsObject)
    : {};

export const teamsObjects = (value: unknown): TeamsObject[] =>
  Array.isArray(value) ? value.map(teamsObject) : [];

export const DEFAULT_TEAMS_CONNECTOR_SERVICE_URL =
  "https://smba.trafficmanager.net/teams";

const OFFICIAL_TEAMS_CONNECTOR_HOST_SUFFIXES = [
  "botframework.com",
  "smba.trafficmanager.net",
  "teams.microsoft.com",
  "teams.microsoft.us",
] as const;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;

function isOfficialTeamsConnectorHost(hostname: string): boolean {
  return OFFICIAL_TEAMS_CONNECTOR_HOST_SUFFIXES.some(
    (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`),
  );
}

function isCanonicalTeamsConnectorPath(pathname: string): boolean {
  return (
    pathname === "/" || /^\/[a-z0-9][a-z0-9._-]{0,127}\/?$/i.test(pathname)
  );
}

export function normalizeBaseTeamsConversationId(conversationId: string): string {
  return conversationId.replace(/;messageid=[^;]+/i, "").trim();
}

export function teamsConversationRouteStateKey(conversationId: string): string {
  const baseConversationId = normalizeBaseTeamsConversationId(conversationId);
  return `teams:serviceUrl:conversation:${Buffer.from(baseConversationId).toString("base64url")}`;
}

export function validateTrustedTeamsServiceUrl(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    throw forbidden("Teams destination is missing its verified service URL", {
      code: "teams_untrusted_service_url",
    });
  }
  if (value !== value.trim() || /%[0-9a-f]{2}/i.test(value)) {
    throw forbidden("Teams destination contains an untrusted service URL", {
      code: "teams_untrusted_service_url",
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw forbidden("Teams destination contains an invalid service URL", {
      code: "teams_untrusted_service_url",
    });
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.port !== "" ||
    parsed.search ||
    parsed.hash ||
    !isOfficialTeamsConnectorHost(parsed.hostname) ||
    !isCanonicalTeamsConnectorPath(parsed.pathname)
  ) {
    throw forbidden("Teams destination contains an untrusted service URL", {
      code: "teams_untrusted_service_url",
    });
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function parseRetryAfterSeconds(
  headerValue: string | null | undefined,
  nowMs = Date.now(),
): number {
  if (!headerValue) return 60;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Math.max(1, Math.min(3600, seconds || 60));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const deltaSeconds = Math.ceil((dateMs - nowMs) / 1000);
    return Math.max(1, Math.min(3600, deltaSeconds > 0 ? deltaSeconds : 1));
  }
  return 60;
}

async function readBoundedJsonResponse(
  response: Response,
  providerLabel: string,
): Promise<TeamsObject> {
  if (response.status === 204) {
    await response.body?.cancel();
    return {};
  }
  const reader = response.body?.getReader();
  if (!reader) return {};
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        throw unprocessable(
          `${providerLabel} response too large; request a smaller page`,
          { code: "teams_response_too_large" },
        );
      }
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (size === 0) return {};
  try {
    return teamsObject(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    throw unprocessable(`${providerLabel} returned an invalid JSON response`, {
      code: "teams_invalid_response",
    });
  }
}

function validateGraphCursorUrl(
  cursor: string,
  expectedPathname: string,
): URL {
  if (cursor.startsWith("https://")) {
    let parsed: URL;
    try {
      parsed = new URL(cursor);
    } catch {
      throw badRequest("Invalid Microsoft Graph pagination cursor");
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname !== "graph.microsoft.com" ||
      parsed.port !== "" ||
      parsed.username ||
      parsed.password ||
      parsed.hash !== "" ||
      parsed.pathname !== expectedPathname
    ) {
      throw forbidden(
        "Microsoft Graph pagination cursor does not match the authorized resource",
        { code: "teams_invalid_pagination_cursor" },
      );
    }
    return parsed;
  }
  const url = new URL(`https://graph.microsoft.com${expectedPathname}`);
  url.searchParams.set("$skiptoken", cursor);
  return url;
}

export interface MicrosoftTeamsClientCredentials {
  companyId: string;
  endpointId: string;
  tenantId: string;
  clientId: string;
  clientSecret: string;
}

export interface TeamsChannelContext {
  teamId: string;
  channelId: string;
}

export interface DiscoveredTeamsSiblingChannel {
  channelId: string;
  botTeamId: string;
  aadGroupId: string | null;
  name: string | null;
  serviceUrl: string | null;
}

export function createMicrosoftTeamsClient(
  db: Db,
  credentials: MicrosoftTeamsClientCredentials,
  fetchImpl: typeof fetch = fetch,
) {
  const sdkState = new PaperclipChatSdkStateAdapter({
    companyId: credentials.companyId,
    endpointId: credentials.endpointId,
    persistence: createChatSdkStatePersistence(db),
  });
  let sdkStateConnected: Promise<PaperclipChatSdkStateAdapter> | null = null;
  const getConnectedSdkState = (): Promise<PaperclipChatSdkStateAdapter> => {
    if (!sdkStateConnected) {
      sdkStateConnected = sdkState
        .connect()
        .then(() => sdkState)
        .catch((error) => {
          sdkStateConnected = null;
          throw error;
        });
    }
    return sdkStateConnected;
  };

  const tokenCache = new Map<"bot" | "graph", Promise<string>>();

  const mintAccessToken = (kind: "bot" | "graph"): Promise<string> => {
    const existing = tokenCache.get(kind);
    if (existing) return existing;
    const scope =
      kind === "bot"
        ? "https://api.botframework.com/.default"
        : "https://graph.microsoft.com/.default";
    const pending = (async () => {
      let response: Response;
      try {
        response = await fetchImpl(
          `https://login.microsoftonline.com/${encodeURIComponent(credentials.tenantId)}/oauth2/v2.0/token`,
          {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            headers: {
              "content-type": "application/x-www-form-urlencoded; charset=utf-8",
            },
            body: new URLSearchParams({
              client_id: credentials.clientId,
              client_secret: credentials.clientSecret,
              grant_type: "client_credentials",
              scope,
            }).toString(),
          },
        );
      } catch {
        throw unprocessable(
          "Microsoft Entra token request did not complete",
          { code: "teams_auth_unavailable" },
        );
      }
      if (response.status === 429) {
        const retryAfterSeconds = parseRetryAfterSeconds(
          response.headers.get("retry-after"),
        );
        await response.body?.cancel();
        throw tooManyRequests(
          "Microsoft Entra rate limit reached. Retry after the indicated delay.",
          { code: "teams_rate_limited", retryAfterSeconds },
        );
      }
      const body = await readBoundedJsonResponse(response, "Microsoft Entra");
      if (!response.ok || typeof body.access_token !== "string" || !body.access_token) {
        throw forbidden("Microsoft Teams app credentials were rejected", {
          code: "teams_credentials_rejected",
          status: response.status,
        });
      }
      return body.access_token;
    })().catch((error) => {
      if (tokenCache.get(kind) === pending) tokenCache.delete(kind);
      throw error;
    });
    tokenCache.set(kind, pending);
    return pending;
  };

  async function resolveServiceUrl(conversationId?: string | null, providerUserId?: string | null): Promise<string> {
    const state = await getConnectedSdkState().catch(() => null);
    if (conversationId) {
      const baseId = normalizeBaseTeamsConversationId(conversationId);
      const cached = await state?.get<string>(teamsConversationRouteStateKey(baseId)).catch(() => null);
      if (typeof cached === "string" && cached.length > 0) return validateTrustedTeamsServiceUrl(cached);
      const [resource] = await db
        .select({ metadata: chatEndpointResources.metadata })
        .from(chatEndpointResources)
        .where(and(eq(chatEndpointResources.companyId, credentials.companyId), eq(chatEndpointResources.endpointId, credentials.endpointId), eq(chatEndpointResources.providerResourceId, baseId)))
        .limit(1);
      const resourceUrl = resource?.metadata?.serviceUrl;
      if (typeof resourceUrl === "string" && resourceUrl.length > 0) return validateTrustedTeamsServiceUrl(resourceUrl);
    }
    if (providerUserId) {
      const userRoute = await state?.get<string>(`teams:serviceUrl:${providerUserId}`).catch(() => null);
      if (typeof userRoute === "string" && userRoute.length > 0) return validateTrustedTeamsServiceUrl(userRoute);
    }
    const endpointRoute = await state?.get<string>("teams:serviceUrl:default").catch(() => null);
    if (typeof endpointRoute === "string" && endpointRoute.length > 0) return validateTrustedTeamsServiceUrl(endpointRoute);
    return DEFAULT_TEAMS_CONNECTOR_SERVICE_URL;
  }

  async function recordConversationServiceUrl(
    conversationId: string,
    serviceUrl: string,
  ): Promise<void> {
    const trusted = validateTrustedTeamsServiceUrl(serviceUrl);
    const baseId = normalizeBaseTeamsConversationId(conversationId);
    const state = await getConnectedSdkState().catch(() => null);
    await state
      ?.set(
        teamsConversationRouteStateKey(baseId),
        trusted,
        30 * 24 * 60 * 60 * 1000,
      )
      .catch(() => {});
  }

  async function recordChannelContext(
    conversationId: string,
    context: TeamsChannelContext,
  ): Promise<void> {
    const baseId = normalizeBaseTeamsConversationId(conversationId);
    if (!baseId || !context.teamId) return;
    const state = await getConnectedSdkState().catch(() => null);
    await state
      ?.set(
        `teams:channelContext:${baseId}`,
        JSON.stringify({ teamId: context.teamId, channelId: baseId }),
        30 * 24 * 60 * 60 * 1000,
      )
      .catch(() => {});
  }

  async function resolveTeamAadGroupId(
    botTeamId: string,
    seedConversationId?: string,
    knownAadGroupId?: string | null,
    serviceUrl?: string | null,
  ): Promise<string | null> {
    if (knownAadGroupId && knownAadGroupId.length > 0) return knownAadGroupId;
    if (
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        botTeamId,
      )
    ) {
      return botTeamId.toLowerCase();
    }
    const details = await getTeam({
      teamId: botTeamId,
      conversationId: seedConversationId ?? botTeamId,
      serviceUrl,
    }).catch(() => null);
    return details && typeof details.aadGroupId === "string" && details.aadGroupId
      ? details.aadGroupId
      : null;
  }

  const batchPersistDiscoveredChannels = (
    channels: readonly DiscoveredTeamsSiblingChannel[],
  ) =>
    batchPersistDiscoveredTeamsChannels(
      db,
      {
        companyId: credentials.companyId,
        endpointId: credentials.endpointId,
      },
      channels,
    );

  async function discoverTeamChannelsFromResources(
    resources: readonly Pick<
      typeof chatEndpointResources.$inferSelect,
      "type" | "providerResourceId" | "parentProviderResourceId" | "metadata"
    >[],
    options: { persist?: boolean } = {},
  ): Promise<Map<string, DiscoveredTeamsSiblingChannel>> {
    const teamSeeds = new Map<
      string,
      {
        seedConversationId: string;
        aadGroupId: string | null;
        serviceUrl: string | null;
      }
    >();
    for (const resource of resources) {
      if (resource.type === "direct_message") continue;
      const baseId = normalizeBaseTeamsConversationId(
        resource.providerResourceId,
      );
      const meta = teamsObject(resource.metadata);
      const botTeamId =
        typeof meta.teamId === "string" && meta.teamId.length > 0
          ? meta.teamId
          : resource.parentProviderResourceId &&
              resource.parentProviderResourceId.startsWith("19:")
            ? resource.parentProviderResourceId
            : null;
      if (!botTeamId) continue;
      const aadGroupId =
        typeof meta.aadGroupId === "string" && meta.aadGroupId.length > 0
          ? meta.aadGroupId
          : typeof meta.teamAadGroupId === "string" &&
              meta.teamAadGroupId.length > 0
            ? meta.teamAadGroupId
            : null;
      let serviceUrl: string | null = null;
      if (typeof meta.serviceUrl === "string" && meta.serviceUrl.length > 0) {
        try {
          serviceUrl = validateTrustedTeamsServiceUrl(meta.serviceUrl);
        } catch {
          serviceUrl = null;
        }
      }
      const existingSeed = teamSeeds.get(botTeamId);
      if (existingSeed) {
        if (!existingSeed.aadGroupId && aadGroupId) existingSeed.aadGroupId = aadGroupId;
        if (!existingSeed.serviceUrl && serviceUrl) existingSeed.serviceUrl = serviceUrl;
        continue;
      }
      teamSeeds.set(botTeamId, {
        seedConversationId: baseId || botTeamId,
        aadGroupId,
        serviceUrl,
      });
    }

    const resolvedSeedUrls = await batchResolveSeedTeamsServiceUrls(
      db,
      {
        companyId: credentials.companyId,
        endpointId: credentials.endpointId,
      },
      [...teamSeeds.values()],
    );
    for (const seed of teamSeeds.values()) {
      if (!seed.serviceUrl) {
        seed.serviceUrl =
          resolvedSeedUrls.get(seed.seedConversationId) ?? null;
      }
    }

    const discovered = new Map<string, DiscoveredTeamsSiblingChannel>();
    for (const [botTeamId, seed] of teamSeeds) {
      const preloadedServiceUrl =
        seed.serviceUrl ?? DEFAULT_TEAMS_CONNECTOR_SERVICE_URL;
      const channels = await listTeamChannels({
        teamId: botTeamId,
        conversationId: seed.seedConversationId,
        serviceUrl: preloadedServiceUrl,
      }).catch(() => []);
      if (channels.length === 0) continue;
      const aadGroupId = await resolveTeamAadGroupId(
        botTeamId,
        seed.seedConversationId,
        seed.aadGroupId,
        preloadedServiceUrl,
      );
      for (const ch of channels) {
        if (typeof ch.id !== "string") continue;
        const channelId = normalizeBaseTeamsConversationId(ch.id);
        if (!channelId || discovered.has(channelId)) continue;
        const name =
          typeof ch.name === "string" && ch.name.trim() ? ch.name.trim() : null;
        discovered.set(channelId, {
          channelId,
          botTeamId,
          aadGroupId,
          name,
          serviceUrl: seed.serviceUrl,
        });
      }
    }
    if (options.persist !== false && discovered.size > 0) {
      await batchPersistDiscoveredChannels([...discovered.values()]);
    }
    return discovered;
  }

  async function resolveChannelContext(
    conversationId: string,
  ): Promise<TeamsChannelContext | null> {
    const baseId = normalizeBaseTeamsConversationId(conversationId);
    const state = await getConnectedSdkState().catch(() => null);
    const raw = await state
      ?.get<string>(`teams:channelContext:${baseId}`)
      .catch(() => null);
    if (typeof raw === "string" && raw.length > 0) {
      try {
        const parsed = teamsObject(JSON.parse(raw));
        if (
          typeof parsed.teamId === "string" &&
          parsed.teamId.length > 0 &&
          typeof parsed.channelId === "string" &&
          parsed.channelId.length > 0
        ) {
          return { teamId: parsed.teamId, channelId: parsed.channelId };
        }
      } catch {
        // Ignore malformed cache entry and check resource metadata below.
      }
    }
    const [resource] = await db
      .select({
        parentProviderResourceId:
          chatEndpointResources.parentProviderResourceId,
        metadata: chatEndpointResources.metadata,
      })
      .from(chatEndpointResources)
      .where(
        and(
          eq(chatEndpointResources.companyId, credentials.companyId),
          eq(chatEndpointResources.endpointId, credentials.endpointId),
          eq(chatEndpointResources.providerResourceId, baseId),
        ),
      )
      .limit(1);
    const meta = teamsObject(resource?.metadata);
    const aadGroupId =
      typeof meta.aadGroupId === "string" && meta.aadGroupId.length > 0
        ? meta.aadGroupId
        : typeof meta.teamAadGroupId === "string" &&
            meta.teamAadGroupId.length > 0
          ? meta.teamAadGroupId
          : null;
    if (aadGroupId) {
      return { teamId: aadGroupId, channelId: baseId };
    }
    const botTeamId =
      typeof meta.teamId === "string" && meta.teamId.length > 0
        ? meta.teamId
        : typeof resource?.parentProviderResourceId === "string" &&
            resource.parentProviderResourceId.length > 0
          ? resource.parentProviderResourceId
          : null;
    if (botTeamId) {
      const resolvedAadGroupId = await resolveTeamAadGroupId(botTeamId, baseId);
      if (resolvedAadGroupId) {
        await recordChannelContext(baseId, {
          teamId: resolvedAadGroupId,
          channelId: baseId,
        });
        return { teamId: resolvedAadGroupId, channelId: baseId };
      }
    }
    if (baseId.endsWith("@thread.tacv2") || baseId.endsWith("@thread.skype")) {
      const knownResources = await db
        .select({
          type: chatEndpointResources.type,
          providerResourceId: chatEndpointResources.providerResourceId,
          parentProviderResourceId:
            chatEndpointResources.parentProviderResourceId,
          metadata: chatEndpointResources.metadata,
        })
        .from(chatEndpointResources)
        .where(
          and(
            eq(chatEndpointResources.companyId, credentials.companyId),
            eq(chatEndpointResources.endpointId, credentials.endpointId),
          ),
        )
        .limit(100);
      const siblingMap = await discoverTeamChannelsFromResources(
        Array.isArray(knownResources) ? knownResources : [],
        { persist: false },
      );
      const matched = siblingMap.get(baseId);
      if (matched?.aadGroupId) {
        await batchPersistDiscoveredChannels([matched]);
        return { teamId: matched.aadGroupId, channelId: baseId };
      }
    }
    return null;
  }

  async function botRequest(input: {
    method: "GET" | "POST" | "PUT" | "DELETE";
    path: string;
    query?: Record<string, string | number | undefined>;
    body?: TeamsObject;
    conversationId?: string | null;
    providerUserId?: string | null;
    serviceUrl?: string | null;
    definitePreWrite?: boolean;
  }): Promise<TeamsObject> {
    if (!input.path.startsWith("/v3/")) {
      throw forbidden("Unsupported Bot Framework Connector path");
    }
    const token = await mintAccessToken("bot");
    const serviceUrl =
      typeof input.serviceUrl === "string" && input.serviceUrl.length > 0
        ? validateTrustedTeamsServiceUrl(input.serviceUrl)
        : await resolveServiceUrl(input.conversationId, input.providerUserId);
    const url = new URL(`${serviceUrl}${input.path}`);
    if (input.query) {
      for (const [key, val] of Object.entries(input.query)) {
        if (val !== undefined && val !== "") {
          url.searchParams.set(key, String(val));
        }
      }
    }
    let response: Response;
    try {
      response = await fetchImpl(url.toString(), {
        method: input.method,
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          ...(input.body
            ? { "content-type": "application/json; charset=utf-8" }
            : {}),
        },
        ...(input.body ? { body: JSON.stringify(input.body) } : {}),
      });
    } catch {
      throw unprocessable(
        "Microsoft Teams Connector request did not complete; delivery may be uncertain",
        {
          code: input.definitePreWrite
            ? "teams_connector_unavailable"
            : "teams_transport_uncertain",
        },
      );
    }
    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(
        response.headers.get("retry-after"),
      );
      await response.body?.cancel();
      throw tooManyRequests(
        "Microsoft Teams rate limit reached. Retry after the indicated delay.",
        { code: "teams_rate_limited", retryAfterSeconds },
      );
    }
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      await response.body?.cancel();
      if (input.method === "GET" || input.definitePreWrite) {
        throw forbidden(
          response.status === 404
            ? "This Microsoft Teams conversation or member is not accessible to the bot"
            : "Microsoft Teams denied access to this conversation",
          {
            code:
              response.status === 404
                ? "teams_conversation_not_accessible"
                : "teams_bot_not_in_conversation",
            status: response.status,
          },
        );
      }
      throw forbidden("Microsoft Teams rejected this write operation", {
        code: "teams_write_forbidden",
        status: response.status,
      });
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw unprocessable("Microsoft Teams Connector request failed", {
        code:
          response.status >= 400 && response.status < 500 && response.status !== 408
            ? "teams_bad_request"
            : "teams_http_error",
        status: response.status,
      });
    }
    return readBoundedJsonResponse(response, "Microsoft Teams Connector");
  }

  async function graphGet(input: {
    pathname: string;
    query?: Record<string, string | number | undefined>;
    cursor?: string;
    surface: "channel" | "groupChat";
    requiredPermission: string;
  }): Promise<TeamsObject> {
    if (!input.pathname.startsWith("/v1.0/")) {
      throw forbidden("Unsupported Microsoft Graph path");
    }
    const token = await mintAccessToken("graph");
    const url = input.cursor
      ? validateGraphCursorUrl(input.cursor, input.pathname)
      : new URL(`https://graph.microsoft.com${input.pathname}`);
    if (!input.cursor && input.query) {
      for (const [key, val] of Object.entries(input.query)) {
        if (val !== undefined && val !== "") {
          url.searchParams.set(key, String(val));
        }
      }
    }
    let response: Response;
    try {
      response = await fetchImpl(url.toString(), {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
      });
    } catch {
      throw unprocessable("Microsoft Graph request did not complete", {
        code: "teams_graph_unavailable",
      });
    }
    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(
        response.headers.get("retry-after"),
      );
      await response.body?.cancel();
      throw tooManyRequests(
        "Microsoft Graph rate limit reached. Retry after the indicated delay.",
        { code: "teams_rate_limited", retryAfterSeconds },
      );
    }
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      await response.body?.cancel();
      throw forbidden(
        `Microsoft Graph could not read this ${input.surface === "channel" ? "channel" : "group chat"} (${response.status}). Ensure the Teams app manifest includes Resource-Specific Consent permission ${input.requiredPermission} and re-upload/update the Teams app package (.zip) in the target ${input.surface === "channel" ? "team" : "group chat"}.`,
        {
          code: "teams_rsc_permission_missing",
          missingPermissions: [input.requiredPermission],
          surface: input.surface,
          status: response.status,
        },
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw unprocessable("Microsoft Graph read failed", {
        code: "teams_graph_http_error",
        status: response.status,
      });
    }
    return readBoundedJsonResponse(response, "Microsoft Graph");
  }

  async function getTeam(input: { teamId: string; conversationId?: string; serviceUrl?: string | null }): Promise<TeamsObject> {
    return botRequest({ method: "GET", path: `/v3/teams/${encodeURIComponent(input.teamId)}`, conversationId: input.conversationId ?? input.teamId, serviceUrl: input.serviceUrl, definitePreWrite: true });
  }

  async function listTeamChannels(input: { teamId: string; conversationId?: string; serviceUrl?: string | null }): Promise<TeamsObject[]> {
    const res = await botRequest({ method: "GET", path: `/v3/teams/${encodeURIComponent(input.teamId)}/conversations`, conversationId: input.conversationId ?? input.teamId, serviceUrl: input.serviceUrl, definitePreWrite: true });
    return teamsObjects(res.conversations);
  }

  async function getPagedMembers(input: { conversationId: string; pageSize?: number; continuationToken?: string; serviceUrl?: string | null }): Promise<{ members: TeamsObject[]; continuationToken: string }> {
    const baseId = normalizeBaseTeamsConversationId(input.conversationId);
    const res = await botRequest({
      method: "GET",
      path: `/v3/conversations/${encodeURIComponent(baseId)}/pagedmembers`,
      query: { pageSize: input.pageSize ?? 200, continuationToken: input.continuationToken },
      conversationId: baseId,
      serviceUrl: input.serviceUrl,
      definitePreWrite: true,
    });
    return { members: teamsObjects(res.members), continuationToken: typeof res.continuationToken === "string" ? res.continuationToken : "" };
  }

  async function getMember(input: { conversationId: string; memberId: string }): Promise<TeamsObject> {
    const baseId = normalizeBaseTeamsConversationId(input.conversationId);
    return botRequest({
      method: "GET",
      path: `/v3/conversations/${encodeURIComponent(baseId)}/members/${encodeURIComponent(input.memberId)}`,
      conversationId: baseId,
      definitePreWrite: true,
    });
  }

  async function openDm(input: { providerUserId: string; tenantId: string; fallbackConversationId?: string | null }): Promise<TeamsObject> {
    const res = await botRequest({
      method: "POST",
      path: "/v3/conversations",
      conversationId: input.fallbackConversationId ?? null,
      providerUserId: input.providerUserId,
      body: {
        bot: { id: `28:${credentials.clientId}` },
        isGroup: false,
        members: [{ id: input.providerUserId }],
        tenantId: input.tenantId,
        channelData: { tenant: { id: input.tenantId } },
      },
    });
    if (typeof res.id === "string" && res.id.length > 0) {
      const usedServiceUrl = await resolveServiceUrl(
        input.fallbackConversationId,
        input.providerUserId,
      );
      const returnedServiceUrl =
        typeof res.serviceUrl === "string" && res.serviceUrl.length > 0
          ? validateTrustedTeamsServiceUrl(res.serviceUrl)
          : usedServiceUrl;
      await recordConversationServiceUrl(res.id, returnedServiceUrl);
    }
    return res;
  }

  async function postActivity(input: {
    conversationId: string;
    replyToId?: string;
    activity: TeamsObject;
  }): Promise<TeamsObject> {
    const baseId = normalizeBaseTeamsConversationId(input.conversationId);
    const targetConversation =
      input.replyToId && baseId.endsWith("@thread.tacv2")
        ? `${baseId};messageid=${input.replyToId}`
        : baseId;
    const path = input.replyToId
      ? `/v3/conversations/${encodeURIComponent(targetConversation)}/activities/${encodeURIComponent(input.replyToId)}`
      : `/v3/conversations/${encodeURIComponent(targetConversation)}/activities`;
    return botRequest({
      method: "POST",
      path,
      conversationId: baseId,
      body: {
        type: "message",
        ...(input.replyToId ? { replyToId: input.replyToId } : {}),
        ...input.activity,
      },
    });
  }

  async function updateActivity(input: {
    conversationId: string;
    replyToId?: string;
    activityId: string;
    activity: TeamsObject;
  }): Promise<TeamsObject> {
    const baseId = normalizeBaseTeamsConversationId(input.conversationId);
    const target = input.replyToId && baseId.endsWith("@thread.tacv2") ? `${baseId};messageid=${input.replyToId}` : baseId;
    return botRequest({
      method: "PUT",
      path: `/v3/conversations/${encodeURIComponent(target)}/activities/${encodeURIComponent(input.activityId)}`,
      conversationId: baseId,
      body: { type: "message", id: input.activityId, ...input.activity },
    });
  }

  async function deleteActivity(input: { conversationId: string; replyToId?: string; activityId: string }): Promise<TeamsObject> {
    const baseId = normalizeBaseTeamsConversationId(input.conversationId);
    const target = input.replyToId && baseId.endsWith("@thread.tacv2") ? `${baseId};messageid=${input.replyToId}` : baseId;
    return botRequest({
      method: "DELETE",
      path: `/v3/conversations/${encodeURIComponent(target)}/activities/${encodeURIComponent(input.activityId)}`,
      conversationId: baseId,
    });
  }

  async function getGraphChannel(input: { aadGroupId: string; channelId: string }): Promise<TeamsObject> {
    return graphGet({
      pathname: `/v1.0/teams/${encodeURIComponent(input.aadGroupId)}/channels/${encodeURIComponent(input.channelId)}`,
      surface: "channel",
      requiredPermission: "ChannelSettings.Read.Group",
    });
  }

  async function listGraphChannelMessages(input: {
    aadGroupId: string;
    channelId: string;
    top?: number;
    cursor?: string;
  }): Promise<{ messages: TeamsObject[]; nextCursor: string }> {
    const res = await graphGet({
      pathname: `/v1.0/teams/${encodeURIComponent(input.aadGroupId)}/channels/${encodeURIComponent(input.channelId)}/messages`,
      query: { $top: input.top ?? 50 },
      cursor: input.cursor,
      surface: "channel",
      requiredPermission: "ChannelMessage.Read.Group",
    });
    return { messages: teamsObjects(res.value), nextCursor: typeof res["@odata.nextLink"] === "string" ? res["@odata.nextLink"] : "" };
  }

  async function getGraphChannelMessage(input: { aadGroupId: string; channelId: string; messageId: string }): Promise<TeamsObject> {
    return graphGet({
      pathname: `/v1.0/teams/${encodeURIComponent(input.aadGroupId)}/channels/${encodeURIComponent(input.channelId)}/messages/${encodeURIComponent(input.messageId)}`,
      surface: "channel",
      requiredPermission: "ChannelMessage.Read.Group",
    });
  }

  async function listGraphChannelReplies(input: {
    aadGroupId: string;
    channelId: string;
    messageId: string;
    top?: number;
    cursor?: string;
  }): Promise<{ messages: TeamsObject[]; nextCursor: string }> {
    const res = await graphGet({
      pathname: `/v1.0/teams/${encodeURIComponent(input.aadGroupId)}/channels/${encodeURIComponent(input.channelId)}/messages/${encodeURIComponent(input.messageId)}/replies`,
      query: { $top: input.top ?? 50 },
      cursor: input.cursor,
      surface: "channel",
      requiredPermission: "ChannelMessage.Read.Group",
    });
    return { messages: teamsObjects(res.value), nextCursor: typeof res["@odata.nextLink"] === "string" ? res["@odata.nextLink"] : "" };
  }

  async function getGraphChannelReply(input: { aadGroupId: string; channelId: string; messageId: string; replyId: string }): Promise<TeamsObject> {
    return graphGet({
      pathname: `/v1.0/teams/${encodeURIComponent(input.aadGroupId)}/channels/${encodeURIComponent(input.channelId)}/messages/${encodeURIComponent(input.messageId)}/replies/${encodeURIComponent(input.replyId)}`,
      surface: "channel",
      requiredPermission: "ChannelMessage.Read.Group",
    });
  }

  async function listGraphChatMessages(input: { chatId: string; top?: number; cursor?: string }): Promise<{ messages: TeamsObject[]; nextCursor: string }> {
    const res = await graphGet({
      pathname: `/v1.0/chats/${encodeURIComponent(input.chatId)}/messages`,
      query: { $top: input.top ?? 50 },
      cursor: input.cursor,
      surface: "groupChat",
      requiredPermission: "ChatMessage.Read.Chat",
    });
    return { messages: teamsObjects(res.value), nextCursor: typeof res["@odata.nextLink"] === "string" ? res["@odata.nextLink"] : "" };
  }

  async function getGraphChatMessage(input: {
    chatId: string;
    messageId: string;
  }): Promise<TeamsObject> {
    return graphGet({
      pathname: `/v1.0/chats/${encodeURIComponent(input.chatId)}/messages/${encodeURIComponent(input.messageId)}`,
      surface: "groupChat",
      requiredPermission: "ChatMessage.Read.Chat",
    });
  }

  return {
    mintAccessToken,
    resolveServiceUrl,
    recordConversationServiceUrl,
    recordChannelContext,
    batchPersistDiscoveredChannels,
    discoverTeamChannelsFromResources,
    resolveTeamAadGroupId,
    resolveChannelContext,
    getTeam,
    listTeamChannels,
    getPagedMembers,
    getMember,
    openDm,
    postActivity,
    updateActivity,
    deleteActivity,
    getGraphChannel,
    listGraphChannelMessages,
    getGraphChannelMessage,
    listGraphChannelReplies,
    getGraphChannelReply,
    listGraphChatMessages,
    getGraphChatMessage,
  };
}

export type MicrosoftTeamsClient = ReturnType<typeof createMicrosoftTeamsClient>;
