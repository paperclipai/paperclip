import { HttpError } from "../../../errors.js";
import { redactSensitiveText } from "../../../redaction.js";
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

export type LinkedInRequest = (url: string, init: RequestInit) => Promise<Response>;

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
  // Validate Authorization before constructing Headers so rejected tokens cannot echo in exceptions.
  const authorization = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1];
  if (!authorization || !/^Bearer [^\r\n]+$/.test(authorization)) {
    throw failure(422, "linkedin_credential_missing", "Reconnect LinkedIn to restore its access token.");
  }
  const token = authorization.slice(7);
  const deadlineError = failure(
    504,
    "linkedin_deadline_exceeded",
    "The LinkedIn request timed out. A submitted post or deletion may still complete; inspect LinkedIn before retrying.",
  );

  async function withinDeadline<T>(work: () => Promise<T>): Promise<T> {
    if (signal.aborted || Date.now() >= deadlineAt) throw deadlineError;
    let abort!: () => void;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(() => {
          if (signal.aborted || Date.now() >= deadlineAt) throw deadlineError;
          return work();
        }),
        new Promise<never>((_resolve, reject) => {
          abort = () => reject(deadlineError);
          signal.addEventListener("abort", abort, { once: true });
          timer = setTimeout(abort, Math.max(0, deadlineAt - Date.now()));
        }),
      ]);
    } finally {
      signal.removeEventListener("abort", abort);
      if (timer) clearTimeout(timer);
    }
  }

  function sanitize(value: unknown): unknown {
    if (typeof value === "string") return redactSensitiveText(value.split(token).join("[REDACTED]"));
    if (Array.isArray(value)) return value.map(sanitize);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key.split(token).join("[REDACTED]"), sanitize(item)]),
      );
    }
    return value;
  }

  async function send(
    path: string,
    method: "GET" | "POST" | "DELETE",
    options: { body?: unknown; restApi?: boolean } = {},
  ): Promise<{ body: unknown; headers: Headers; status: number }> {
    const url = new URL(path, LINKEDIN_API_URL);
    if (url.origin !== LINKEDIN_API_URL) {
      throw failure(400, "linkedin_invalid_endpoint", "Unexpected LinkedIn endpoint.");
    }
    const serialized = options.body === undefined ? undefined : JSON.stringify(options.body);
    if (serialized && Buffer.byteLength(serialized) > MAX_BYTES) {
      throw failure(422, "linkedin_input_limit", "The LinkedIn request exceeds 2 MiB.");
    }
    const requestHeaders: Record<string, string> = {
      Authorization: authorization!,
      "User-Agent": "Paperclip",
      ...(options.restApi
        ? {
            "X-Restli-Protocol-Version": "2.0.0",
            "LinkedIn-Version": LINKEDIN_API_VERSION,
          }
        : {}),
      ...(serialized === undefined ? {} : { "Content-Type": "application/json" }),
    };

    let response: Response;
    try {
      response = await withinDeadline(() =>
        request(url.href, {
          method,
          headers: requestHeaders,
          redirect: "error",
          signal,
          ...(serialized === undefined ? {} : { body: serialized }),
        }),
      );
    } catch (error) {
      if (error === deadlineError || signal.aborted || Date.now() >= deadlineAt) throw deadlineError;
      throw failure(
        502,
        "linkedin_outcome_unknown",
        "LinkedIn did not return a result. A submitted operation may still complete; inspect LinkedIn before retrying.",
      );
    }

    const isWrite = method === "POST" || method === "DELETE";

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if (isWrite && (response.status >= 500 || response.status === 408)) {
        throw failure(
          502,
          "linkedin_outcome_unknown",
          "LinkedIn returned an uncertain server error after the request was sent. A submitted post or deletion may still have completed; inspect LinkedIn before retrying.",
        );
      }
      const status = [400, 401, 403, 404, 409, 422, 429].includes(response.status) ? response.status : 502;
      throw failure(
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
    }

    if (response.status === 204 || !response.body) {
      return { body: null, headers: response.headers, status: response.status };
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    const outputLimitError = failure(502, "linkedin_output_limit", "LinkedIn's response exceeded 2 MiB.");
    try {
      for (;;) {
        const part = await withinDeadline(() => reader.read());
        if (part.done) break;
        length += part.value.byteLength;
        if (length > MAX_BYTES) throw outputLimitError;
        chunks.push(part.value);
      }
    } catch (error) {
      if (error === deadlineError || error === outputLimitError) throw error;
      throw failure(
        502,
        "linkedin_outcome_unknown",
        "LinkedIn's response was interrupted. Inspect LinkedIn before retrying.",
      );
    } finally {
      void reader.cancel().catch(() => {});
    }

    if (!length) return { body: null, headers: response.headers, status: response.status };
    try {
      return {
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        headers: response.headers,
        status: response.status,
      };
    } catch {
      if (isWrite) {
        throw failure(
          502,
          "linkedin_outcome_unknown",
          "LinkedIn returned an unreadable response after the write was submitted. Inspect LinkedIn before retrying.",
        );
      }
      throw failure(502, "linkedin_invalid_response", "LinkedIn returned an invalid response.");
    }
  }

  async function fetchProfile() {
    const { body } = await send("/v2/userinfo", "GET");
    const info = record(body);
    const sub = typeof info.sub === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(info.sub) ? info.sub : null;
    if (!sub) {
      throw failure(502, "linkedin_invalid_response", "LinkedIn did not return a valid member identifier.");
    }
    return sanitize({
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
      return sanitize({
        created: true,
        author: profile.personUrn,
        visibility,
        postUrn: typeof postUrn === "string" ? postUrn : null,
      });
    }

    if (operation.name === "linkedin_delete_post") {
      const { postUrn } = parsed.data as { postUrn: string };
      await send(`/rest/posts/${encodeURIComponent(postUrn)}`, "DELETE", { restApi: true });
      return sanitize({ deleted: true, postUrn });
    }

    throw failure(404, "linkedin_unknown_tool", `Unknown LinkedIn tool: ${name}`);
  }

  return { probe, invoke };
}
