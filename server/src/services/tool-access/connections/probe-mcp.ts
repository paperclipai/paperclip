import type { GenericMcpProbeResult } from "@paperclipai/shared";
import {
  MCP_PROTOCOL_VERSION,
  mcpHttpRequestInit,
  readMcpHttpResponse,
} from "../../mcp-http.js";
import {
  mcpDiscoveryHttpFailure,
  withMcpConnectionFailure,
} from "../../mcp-connection-failure.js";
import type { RemoteHttpEndpointLookup } from "../../remote-http-endpoint-guard.js";
import { isOAuthEndpointRejection } from "../catalog/failures.js";
import { resolveOAuthClientIdMetadataDocumentUrl } from "../oauth/client-metadata.js";
import type { OAuthConnectionSettings, OAuthProviderEndpoints } from "../oauth/types.js";

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

/**
 * Only adopt a plain, single-line, short display name from an unverified remote
 * MCP server — reject URLs, markup, control characters, or instruction-like strings.
 */
function sanitizeSuggestedServerName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (normalized.length < 2 || normalized.length > 60) return null;
  if (/https?:\/\//i.test(normalized)) return null;
  if (/[<>`[\]{}]/.test(normalized)) return null;
  return normalized;
}

type ProbeDependencies = {
  assertRemoteEndpointAllowed: (config: Record<string, unknown>) => Promise<string>;
  requestRemoteHttpEndpoint: (url: URL, init: RequestInit) => Promise<Response>;
  discoverOAuthEndpoints: (
    connection: OAuthConnectionSettings,
    challenge?: string | null,
    firstPartyOrigin?: string | null,
  ) => Promise<OAuthProviderEndpoints | null>;
  remoteHttpEndpointLookup?: RemoteHttpEndpointLookup;
};

export function createGenericMcpProbe({
  assertRemoteEndpointAllowed,
  requestRemoteHttpEndpoint,
  discoverOAuthEndpoints,
  remoteHttpEndpointLookup,
}: ProbeDependencies) {
  return async function probeGenericMcpEndpoint(
    companyId: string,
    input: {
      link: string;
      redirectUri?: string | null;
    },
  ): Promise<GenericMcpProbeResult> {
    const endpointUrl = await assertRemoteEndpointAllowed({ url: input.link });
    const parsedEndpoint = new URL(endpointUrl);
    const oauthCallbackUrl = input.redirectUri ?? null;

    const syntheticConnection: OAuthConnectionSettings = {
      companyId,
      transport: "mcp_remote",
      ownership: "customer",
      config: { url: endpointUrl },
    };

    const sendProbe = (
      id: string,
      method: string,
      params: Record<string, unknown>,
      extraHeaders: Record<string, string> = {},
    ) =>
      withMcpConnectionFailure(() =>
        requestRemoteHttpEndpoint(
          parsedEndpoint,
          mcpHttpRequestInit(
            { "MCP-Protocol-Version": MCP_PROTOCOL_VERSION, ...extraHeaders },
            { id, method, params },
          ),
        ),
      );

    const classifyAuthChallenge = async (
      response: Response,
    ): Promise<GenericMcpProbeResult> => {
      const authenticate = response.headers.get("www-authenticate") ?? "";
      await response.body?.cancel().catch(() => undefined);
      const endpoints = await discoverOAuthEndpoints(
        syntheticConnection,
        authenticate,
      ).catch((error: unknown) => {
        if (isOAuthEndpointRejection(error)) throw error;
        return null;
      });
      if (!endpoints) {
        return {
          endpointUrl,
          detectedAuth: "bearer",
          registrationMethod: null,
          authorizationHost: null,
          issuer: null,
          suggestedName: null,
          toolCount: null,
          oauthCallbackUrl,
        };
      }
      const cimdUrl =
        endpoints.clientIdMetadataDocumentSupported && oauthCallbackUrl
          ? await resolveOAuthClientIdMetadataDocumentUrl(
              oauthCallbackUrl,
              remoteHttpEndpointLookup,
            )
          : null;
      const registrationMethod = cimdUrl
        ? "cimd"
        : endpoints.registrationUrl
          ? "dcr"
          : null;
      let authorizationHost: string | null = null;
      try {
        authorizationHost = new URL(endpoints.authorizationUrl).host;
      } catch {
        authorizationHost = null;
      }
      return {
        endpointUrl,
        detectedAuth: registrationMethod ? "oauth_auto" : "oauth_manual",
        registrationMethod,
        authorizationHost,
        issuer: endpoints.issuer ?? null,
        suggestedName: sanitizeSuggestedServerName(endpoints.resourceName),
        toolCount: null,
        oauthCallbackUrl,
      };
    };

    const readToolCountFromResponse = async (
      response: Response,
      requestId: string,
    ): Promise<number | null> => {
      try {
        const payload = asRecord(
          await readMcpHttpResponse(response, requestId, { maxBytes: 256 * 1024 }),
        );
        const result = asRecord(payload.result);
        return Array.isArray(result.tools) ? result.tools.length : null;
      } catch {
        return null;
      }
    };

    const initId = "paperclip-mcp-probe-init";
    const initResponse = await sendProbe(initId, "initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "Paperclip", version: "1.0.0" },
    });

    if (initResponse.status === 401 || initResponse.status === 403) {
      return classifyAuthChallenge(initResponse);
    }

    if (initResponse.ok) {
      const sessionId = initResponse.headers.get("mcp-session-id");
      let suggestedName: string | null = null;
      let toolCount: number | null = null;
      try {
        const payload = asRecord(
          await readMcpHttpResponse(initResponse, initId, { maxBytes: 256 * 1024 }),
        );
        const result = asRecord(payload.result);
        const serverInfo = asRecord(result.serverInfo);
        suggestedName = sanitizeSuggestedServerName(serverInfo.name);
        if (Array.isArray(result.tools)) {
          toolCount = result.tools.length;
        }
      } catch {
        // A stateless server may reply with a different JSON-RPC id or stream format;
        // follow up with tools/list below to confirm openness and count tools.
      }

      if (toolCount === null) {
        const listId = "paperclip-catalog-refresh";
        const sessionHeaders: Record<string, string> = sessionId
          ? { "Mcp-Session-Id": sessionId }
          : {};
        const listResponse = await sendProbe(listId, "tools/list", {}, sessionHeaders).catch(
          () => null,
        );
        if (listResponse) {
          if (listResponse.status === 401 || listResponse.status === 403) {
            return classifyAuthChallenge(listResponse);
          }
          if (listResponse.ok) {
            toolCount = await readToolCountFromResponse(listResponse, listId);
          } else {
            await listResponse.body?.cancel().catch(() => undefined);
          }
        }
      }

      return {
        endpointUrl,
        detectedAuth: "none",
        registrationMethod: null,
        authorizationHost: null,
        issuer: null,
        suggestedName,
        toolCount,
        oauthCallbackUrl,
      };
    }

    // Some stateless or modern MCP endpoints reject `initialize` with 400/405.
    // Probe `tools/list` (and `server/discover` on 400) before failing.
    if (initResponse.status === 400 || initResponse.status === 405) {
      await initResponse.body?.cancel().catch(() => undefined);
      const listId = "paperclip-catalog-refresh";
      const listResponse = await sendProbe(listId, "tools/list", {});
      if (listResponse.status === 401 || listResponse.status === 403) {
        return classifyAuthChallenge(listResponse);
      }
      if (listResponse.ok) {
        const toolCount = await readToolCountFromResponse(listResponse, listId);
        return {
          endpointUrl,
          detectedAuth: "none",
          registrationMethod: null,
          authorizationHost: null,
          issuer: null,
          suggestedName: null,
          toolCount,
          oauthCallbackUrl,
        };
      }
      if (listResponse.status === 400) {
        await listResponse.body?.cancel().catch(() => undefined);
        const discoverResponse = await sendProbe(
          "paperclip-mcp-probe-discover",
          "server/discover",
          {},
        );
        if (discoverResponse.status === 401 || discoverResponse.status === 403) {
          return classifyAuthChallenge(discoverResponse);
        }
        if (discoverResponse.ok) {
          await discoverResponse.body?.cancel().catch(() => undefined);
          return {
            endpointUrl,
            detectedAuth: "none",
            registrationMethod: null,
            authorizationHost: null,
            issuer: null,
            suggestedName: null,
            toolCount: null,
            oauthCallbackUrl,
          };
        }
        await discoverResponse.body?.cancel().catch(() => undefined);
        throw mcpDiscoveryHttpFailure(
          discoverResponse,
          `Remote app returned HTTP ${discoverResponse.status}`,
        );
      }
      await listResponse.body?.cancel().catch(() => undefined);
      throw mcpDiscoveryHttpFailure(
        listResponse,
        `Remote app returned HTTP ${listResponse.status}`,
      );
    }

    await initResponse.body?.cancel().catch(() => undefined);
    throw mcpDiscoveryHttpFailure(
      initResponse,
      `Remote app returned HTTP ${initResponse.status}`,
    );
  };
}
