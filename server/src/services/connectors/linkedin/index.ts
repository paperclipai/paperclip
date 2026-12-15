import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  LINKEDIN_API_URL,
  LINKEDIN_API_VERSION,
  linkedInOperations,
} from "./catalog.js";

export {
  LINKEDIN_API_URL,
  LINKEDIN_API_VERSION,
  LINKEDIN_METHODS,
  LINKEDIN_TOOLS,
  linkedInRisk,
  isCurrentLinkedInCatalogEntry,
  isLinkedInConnection,
} from "./catalog.js";

export type LinkedInRequest = GovernedRestRequest;

const MAX_BYTES = 2 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) =>
  new HttpError(status, message, { code });

/**
 * Reviewed LinkedIn REST adapter (v1: personal OIDC profile + Share on LinkedIn Posts API).
 * Credentials come from the connection grant; the gateway owns company, run, policy, approval,
 * and audit enforcement.
 */
export function linkedInClient(
  headers: Record<string, string>,
  request: LinkedInRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: LINKEDIN_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "linkedin_credential_missing",
        message: "Reconnect LinkedIn to restore its access token.",
      },
      invalidEndpoint: {
        code: "linkedin_invalid_endpoint",
        message: "Unexpected LinkedIn endpoint.",
      },
      deadlineExceeded: {
        code: "linkedin_deadline_exceeded",
        message:
          "The LinkedIn request timed out. A submitted post or deletion may still complete; inspect LinkedIn before retrying.",
      },
      inputLimit: {
        code: "linkedin_input_limit",
        message: "The LinkedIn request exceeds 2 MiB.",
      },
      outputLimit: {
        code: "linkedin_output_limit",
        message: "LinkedIn's response exceeded 2 MiB.",
      },
      outcomeUnknown: {
        code: "linkedin_outcome_unknown",
        transportMessage: () =>
          "LinkedIn did not return a result. A submitted operation may still complete; inspect LinkedIn before retrying.",
        serverErrorMessage:
          "LinkedIn returned an uncertain server error after the request was sent. A submitted post or deletion may still have completed; inspect LinkedIn before retrying.",
        interruptedMessage:
          "LinkedIn's response was interrupted. Inspect LinkedIn before retrying.",
        unparseableWriteMessage:
          "LinkedIn returned an unreadable response after the write was submitted. Inspect LinkedIn before retrying.",
      },
      invalidResponse: {
        code: "linkedin_invalid_response",
        message: "LinkedIn returned an invalid response.",
      },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          status === 401 || status === 403 ? "linkedin_auth_failed" : "linkedin_request_failed",
          status === 401
            ? "LinkedIn rejected the access token. Standard self-serve LinkedIn tokens expire after 60 days; reconnect LinkedIn."
            : status === 403
              ? "LinkedIn denied access. Confirm the connected app has Sign In with LinkedIn (OIDC) and Share on LinkedIn enabled, then reconnect."
              : status === 429
                ? "LinkedIn rate limited this request. Wait before retrying."
                : status === 404
                  ? "LinkedIn could not find that post."
                  : "LinkedIn could not complete this operation. Check the arguments and post state before retrying.",
        );
      },
    },
  });

  function send(
    path: string,
    method: "GET" | "POST" | "DELETE",
    options: { body?: unknown; restApi?: boolean } = {},
  ) {
    return transport.send({
      path,
      method,
      jsonBody: options.body,
      headers: options.restApi
        ? {
            "X-Restli-Protocol-Version": "2.0.0",
            "LinkedIn-Version": LINKEDIN_API_VERSION,
          }
        : undefined,
    });
  }

  async function fetchProfile() {
    const { body } = await send("/v2/userinfo", "GET");
    const info = record(body);
    const sub = typeof info.sub === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(info.sub) ? info.sub : null;
    if (!sub) {
      throw failure(502, "linkedin_invalid_response", "LinkedIn did not return a valid member identifier.");
    }
    return transport.sanitize({
      sub,
      personUrn: `urn:li:person:${sub}`,
      name: typeof info.name === "string" ? info.name : undefined,
      givenName: typeof info.given_name === "string" ? info.given_name : undefined,
      familyName: typeof info.family_name === "string" ? info.family_name : undefined,
      email: typeof info.email === "string" ? info.email : undefined,
      picture: typeof info.picture === "string" ? info.picture : undefined,
    }) as {
      sub: string;
      personUrn: string;
      name?: string;
      givenName?: string;
      familyName?: string;
      email?: string;
      picture?: string;
    };
  }

  async function probe() {
    const profile = await fetchProfile();
    return { personUrn: profile.personUrn, name: profile.name };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = linkedInOperations.find((candidate) => candidate.name === name);
    if (!operation) {
      throw failure(404, "linkedin_unknown_tool", `Unknown LinkedIn tool: ${name}`);
    }
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(422, "linkedin_invalid_arguments", parsed.error.issues[0]?.message ?? "Invalid LinkedIn arguments.");
    }

    if (operation.name === "linkedin_get_profile") {
      return fetchProfile();
    }

    if (operation.name === "linkedin_create_post") {
      const input = parsed.data as {
        text: string;
        visibility?: "PUBLIC" | "CONNECTIONS";
        article?: { source: string; title: string; description?: string };
      };
      // Always derive the author URN from the authenticated grant — never accept caller-supplied author URNs.
      const profile = await fetchProfile();
      const visibility = input.visibility ?? "PUBLIC";
      const payload: Record<string, unknown> = {
        author: profile.personUrn,
        commentary: input.text,
        visibility,
        distribution: {
          feedDistribution: "MAIN_FEED",
          targetEntities: [],
          thirdPartyDistributionChannels: [],
        },
        lifecycleState: "PUBLISHED",
        isReshareDisabledByAuthor: false,
      };
      if (input.article) {
        payload.content = {
          article: {
            source: input.article.source,
            title: input.article.title,
            ...(input.article.description ? { description: input.article.description } : {}),
          },
        };
      }
      const response = await send("/rest/posts", "POST", { body: payload, restApi: true });
      const postUrn = response.headers.get("x-restli-id") ?? record(response.body).id ?? null;
      return transport.sanitize({
        created: true,
        author: profile.personUrn,
        visibility,
        postUrn: typeof postUrn === "string" ? postUrn : null,
      });
    }

    if (operation.name === "linkedin_delete_post") {
      const { postUrn } = parsed.data as { postUrn: string };
      await send(`/rest/posts/${encodeURIComponent(postUrn)}`, "DELETE", { restApi: true });
      return transport.sanitize({ deleted: true, postUrn });
    }

    throw failure(404, "linkedin_unknown_tool", `Unknown LinkedIn tool: ${name}`);
  }

  return { probe, invoke };
}
