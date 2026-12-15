import type { GenericMcpProbeResult } from "@paperclipai/shared";
import { unprocessable } from "../../../errors.js";
import {
  McpHttpInitializationError,
  MCP_PROTOCOL_VERSION,
  isModernMcpProtocolVersion,
  mcpHttpRequestInit,
  negotiateMcpProtocolVersion,
  readMcpHttpResponse,
  readMcpModernErrorResponse,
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
  const normalized = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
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
  /** Hard deadline for reading a failed response body; defaults to the reader's own. */
  errorBodyTimeoutMs?: number;
};

export function createGenericMcpProbe({
  assertRemoteEndpointAllowed,
  requestRemoteHttpEndpoint,
  discoverOAuthEndpoints,
  remoteHttpEndpointLookup,
  errorBodyTimeoutMs,
}: ProbeDependencies) {
  return async function probeGenericMcpEndpoint(
    companyId: string,
    input: {
      link: string;
      redirectUri?: string | null;
      clientIdMetadataDocumentUrl?: string | null;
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
      protocolVersion: string = MCP_PROTOCOL_VERSION,
    ) =>
      withMcpConnectionFailure(() =>
        requestRemoteHttpEndpoint(
          parsedEndpoint,
          mcpHttpRequestInit(
            { "MCP-Protocol-Version": protocolVersion, ...extraHeaders },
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
              input.clientIdMetadataDocumentUrl,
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

    const parseMcpJsonRpcResult = async (
      response: Response,
      requestId: string,
    ): Promise<
      | { ok: true; result: Record<string, unknown> }
      | { ok: false; errorMessage: string | null }
    > => {
      try {
        const payload = asRecord(
          await readMcpHttpResponse(response, requestId, { maxBytes: 256 * 1024 }),
        );
        if (payload.error !== undefined) {
          const errObj = asRecord(payload.error);
          const msg = typeof errObj.message === "string" && errObj.message.trim()
            ? errObj.message.trim()
            : null;
          return { ok: false, errorMessage: msg };
        }
        if (
          payload.result === undefined
          || payload.result === null
          || typeof payload.result !== "object"
          || Array.isArray(payload.result)
        ) {
          return { ok: false, errorMessage: null };
        }
        return { ok: true, result: payload.result as Record<string, unknown> };
      } catch (error) {
        return {
          ok: false,
          errorMessage: error instanceof Error && error.message.trim() ? error.message.trim() : null,
        };
      }
    };

    const invalidMcpEndpointError = (detail?: string | null) =>
      unprocessable(
        detail
          ? `This URL did not return a valid MCP response (${detail}). Check the endpoint URL and try again.`
          : "This URL did not return a valid MCP response. Check the endpoint URL and try again.",
        { code: "mcp_endpoint_invalid" },
      );

    // A plain HTTP 400 to a standard MCP request means the URL is not an MCP
    // endpoint Paperclip can use as entered: a web or REST URL, a legacy SSE
    // message path that needs its own session, or a server that refuses new
    // clients. That is the same answer as a non-MCP 200, so the person sees a
    // URL problem rather than a Paperclip gateway failure. A 400 that carries
    // a modern MCP protocol error says Paperclip's own request was wrong, so it
    // stays a reportable remote failure. Other statuses keep their existing
    // classification.
    const failedListResponseError = async (response: Response): Promise<Error> => {
      if (response.status !== 400) {
        await response.body?.cancel().catch(() => undefined);
        return mcpDiscoveryHttpFailure(response, `Remote app returned HTTP ${response.status}`);
      }
      if (await readMcpModernErrorResponse(response, { timeoutMs: errorBodyTimeoutMs })) {
        return mcpDiscoveryHttpFailure(response, `Remote app returned HTTP ${response.status}`);
      }
      return invalidMcpEndpointError(`HTTP ${response.status}`);
    };

    let negotiatedVersion: string = MCP_PROTOCOL_VERSION;
    try {
      negotiatedVersion = await negotiateMcpProtocolVersion({
        requestId: "paperclip-mcp-probe",
        headers: {},
        send: (init) =>
          withMcpConnectionFailure(() =>
            requestRemoteHttpEndpoint(parsedEndpoint, init),
          ),
      });
    } catch (error) {
      if (
        error instanceof McpHttpInitializationError
        && (error.status === 401 || error.status === 403)
        && error.response
      ) {
        return classifyAuthChallenge(error.response);
      }
      throw error;
    }

    if (isModernMcpProtocolVersion(negotiatedVersion)) {
      const listId = "paperclip-catalog-refresh";
      const listResponse = await sendProbe(
        listId,
        "tools/list",
        {},
        {},
        negotiatedVersion,
      );
      if (listResponse.status === 401 || listResponse.status === 403) {
        return classifyAuthChallenge(listResponse);
      }
      if (listResponse.ok) {
        const listParsed = await parseMcpJsonRpcResult(listResponse, listId);
        if (!listParsed.ok || !Array.isArray(listParsed.result.tools)) {
          throw invalidMcpEndpointError(listParsed.ok ? null : listParsed.errorMessage);
        }
        return {
          endpointUrl,
          detectedAuth: "none",
          registrationMethod: null,
          authorizationHost: null,
          issuer: null,
          suggestedName: null,
          toolCount: listParsed.result.tools.length,
          oauthCallbackUrl,
        };
      }
      throw await failedListResponseError(listResponse);
    }

    const initId = "paperclip-mcp-probe-init";
    const initResponse = await sendProbe(
      initId,
      "initialize",
      {
        protocolVersion: negotiatedVersion,
        capabilities: {},
        clientInfo: { name: "Paperclip", version: "1.0.0" },
      },
      {},
      negotiatedVersion,
    );

    if (initResponse.status === 401 || initResponse.status === 403) {
      return classifyAuthChallenge(initResponse);
    }

    if (initResponse.ok) {
      const sessionId = initResponse.headers.get("mcp-session-id");
      let suggestedName: string | null = null;
      let toolCount: number | null = null;
      let initConfirmed = false;
      let initError: string | null = null;

      const initParsed = await parseMcpJsonRpcResult(initResponse, initId);
      if (initParsed.ok) {
        initConfirmed = true;
        const serverInfo = asRecord(initParsed.result.serverInfo);
        suggestedName = sanitizeSuggestedServerName(serverInfo.name);
        if (Array.isArray(initParsed.result.tools)) {
          toolCount = initParsed.result.tools.length;
        }
      } else {
        initError = initParsed.errorMessage;
      }

      let listConfirmed = false;
      let listError: string | null = null;
      let listFailure: Error | null = null;

      if (toolCount === null) {
        const listId = "paperclip-catalog-refresh";
        const sessionHeaders: Record<string, string> = sessionId
          ? { "Mcp-Session-Id": sessionId }
          : {};
        const listResponse = await sendProbe(
          listId,
          "tools/list",
          {},
          sessionHeaders,
          negotiatedVersion,
        ).catch(() => null);
        if (listResponse) {
          if (listResponse.status === 401 || listResponse.status === 403) {
            return classifyAuthChallenge(listResponse);
          }
          if (listResponse.ok) {
            const listParsed = await parseMcpJsonRpcResult(listResponse, listId);
            if (listParsed.ok && Array.isArray(listParsed.result.tools)) {
              listConfirmed = true;
              toolCount = listParsed.result.tools.length;
            } else {
              listError = listParsed.ok ? null : listParsed.errorMessage;
            }
          } else {
            listFailure = await failedListResponseError(listResponse);
          }
        }
      }

      if (!initConfirmed && !listConfirmed) {
        if (listFailure) throw listFailure;
        throw invalidMcpEndpointError(listError ?? initError);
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

    // Some stateless legacy MCP endpoints reject `initialize` with 400/405.
    // Probe `tools/list` directly before failing.
    if (initResponse.status === 400 || initResponse.status === 405) {
      await initResponse.body?.cancel().catch(() => undefined);
      const listId = "paperclip-catalog-refresh";
      const listResponse = await sendProbe(
        listId,
        "tools/list",
        {},
        {},
        negotiatedVersion,
      );
      if (listResponse.status === 401 || listResponse.status === 403) {
        return classifyAuthChallenge(listResponse);
      }
      if (listResponse.ok) {
        const listParsed = await parseMcpJsonRpcResult(listResponse, listId);
        if (!listParsed.ok || !Array.isArray(listParsed.result.tools)) {
          throw invalidMcpEndpointError(listParsed.ok ? null : listParsed.errorMessage);
        }
        return {
          endpointUrl,
          detectedAuth: "none",
          registrationMethod: null,
          authorizationHost: null,
          issuer: null,
          suggestedName: null,
          toolCount: listParsed.result.tools.length,
          oauthCallbackUrl,
        };
      }
      throw await failedListResponseError(listResponse);
    }

    await initResponse.body?.cancel().catch(() => undefined);
    throw mcpDiscoveryHttpFailure(
      initResponse,
      `Remote app returned HTTP ${initResponse.status}`,
    );
  };
}
