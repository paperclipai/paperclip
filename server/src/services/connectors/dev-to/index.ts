import { HttpError } from "../../../errors.js";
import { redactConnectorResponseValue } from "../../../redaction.js";
import type { GovernedRestRequest } from "../rest-transport.js";
import { DEV_TO_API_URL, devToOperations } from "./catalog.js";

export {
  DEV_TO_API_KEY_METHOD,
  DEV_TO_API_URL,
  DEV_TO_METHODS,
  DEV_TO_PUBLIC_METHOD,
  DEV_TO_TOOLS,
  devToRisk,
  isCurrentDevToCatalogEntry,
  isDevToConnection,
} from "./catalog.js";

export type DevToRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const USER_AGENT = "Paperclip-Connector/1.0 (+https://paperclip.ing)";
const failure = (status: number, code: string, message: string) =>
  new HttpError(status, message, { code });

function extractOptionalApiKey(headers: Record<string, string>): { apiKey?: string } {
  const raw = Object.entries(headers).find(([key]) => key.toLowerCase() === "api-key")?.[1]?.trim();
  if (!raw) return {};
  if (/[\r\n]/.test(raw)) {
    throw failure(422, "dev_to_credential_invalid", "DEV.to API key header contains invalid characters.");
  }
  return { apiKey: raw };
}

export function devToClient(
  headers: Record<string, string>,
  request: DevToRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const { apiKey } = extractOptionalApiKey(headers);
  const sanitize = (value: unknown): unknown =>
    apiKey
      ? redactConnectorResponseValue(value, apiKey, { stripSecretFromKeys: true, redactKeys: true })
      : value;

  const deadlineError = failure(504, "dev_to_deadline_exceeded", "The DEV.to request timed out.");
  const outputLimitError = failure(502, "dev_to_output_limit", "DEV.to's response exceeded 4 MiB.");

  async function withinDeadline<T>(work: (controller: AbortController) => Promise<T>): Promise<T> {
    const remaining = deadlineAt - Date.now();
    if (signal.aborted || remaining <= 0) throw deadlineError;
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work(controller),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort(deadlineError);
            reject(deadlineError);
          }, remaining);
        }),
      ]);
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (timer) clearTimeout(timer);
    }
  }

  async function readBoundedText(response: Response, bodySignal: AbortSignal): Promise<string> {
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw outputLimitError;
    }
    if (!response.body) {
      if (bodySignal.aborted || signal.aborted || Date.now() >= deadlineAt) throw deadlineError;
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_BYTES) throw outputLimitError;
      return text;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    if (bodySignal.aborted) {
      onAbort();
    } else {
      bodySignal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      while (true) {
        if (bodySignal.aborted || signal.aborted || Date.now() >= deadlineAt) {
          await reader.cancel().catch(() => {});
          throw deadlineError;
        }
        const { done, value } = await reader.read();
        if (bodySignal.aborted || signal.aborted || Date.now() >= deadlineAt) {
          throw deadlineError;
        }
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_BYTES) {
          await reader.cancel().catch(() => {});
          throw outputLimitError;
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (bodySignal.aborted || signal.aborted || Date.now() >= deadlineAt) throw deadlineError;
      throw failure(502, "dev_to_upstream_error", "DEV.to response stream was interrupted.");
    } finally {
      bodySignal.removeEventListener("abort", onAbort);
      await reader.cancel().catch(() => {});
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }

  async function getJson(
    path: string,
    query?: Record<string, string | number | undefined>,
  ): Promise<unknown> {
    const url = new URL(`${DEV_TO_API_URL}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
    }
    const reqHeaders: Record<string, string> = {
      Accept: "application/vnd.forem.api-v1+json, application/json",
      "User-Agent": USER_AGENT,
    };
    if (apiKey) reqHeaders["api-key"] = apiKey;

    return withinDeadline(async (controller) => {
      let response: Response;
      try {
        response = await request(url.toString(), {
          method: "GET",
          headers: reqHeaders,
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted || signal.aborted || Date.now() >= deadlineAt) {
          throw deadlineError;
        }
        const message = error instanceof Error ? error.message : String(error);
        throw failure(502, "dev_to_network_error", String(sanitize(`DEV.to request failed: ${message}`)));
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 401 || response.status === 403) {
          throw failure(response.status, "dev_to_auth_failed", `DEV.to rejected authentication (HTTP ${response.status}).`);
        }
        if (response.status === 404) {
          throw failure(404, "dev_to_not_found", "DEV.to resource not found.");
        }
        if (response.status === 429) {
          throw failure(429, "dev_to_rate_limited", "DEV.to rate limit exceeded. Retry shortly.");
        }
        throw failure(
          response.status >= 500 ? 502 : response.status,
          "dev_to_upstream_error",
          `DEV.to API returned HTTP ${response.status}.`,
        );
      }

      const raw = await readBoundedText(response, controller.signal);
      try {
        return sanitize(JSON.parse(raw));
      } catch {
        throw failure(502, "dev_to_invalid_response", "DEV.to returned invalid JSON.");
      }
    });
  }

  function expectArray(data: unknown, toolName: string): unknown[] {
    if (!Array.isArray(data)) {
      throw failure(502, "dev_to_invalid_response", `${toolName} expected an array response from DEV.to.`);
    }
    return data;
  }

  function expectObject(data: unknown, toolName: string): Record<string, unknown> {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw failure(502, "dev_to_invalid_response", `${toolName} expected an object response from DEV.to.`);
    }
    return data as Record<string, unknown>;
  }

  return {
    async probe(): Promise<unknown> {
      const tags = expectArray(await getJson("/tags", { page: 1, per_page: 1 }), "dev_to_probe");
      return { ok: true, sampleTags: tags.length };
    },

    async invoke(name: string, parameters: unknown): Promise<unknown> {
      const op = devToOperations.find((candidate) => candidate.name === name);
      if (!op) {
        throw failure(404, "dev_to_unknown_tool", `Unknown DEV.to tool '${name}'.`);
      }
      const parsed = op.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        throw failure(400, "dev_to_invalid_input", parsed.error.issues.map((i) => i.message).join("; "));
      }
      const args = parsed.data as Record<string, unknown>;

      switch (name) {
        case "dev_to_list_articles": {
          const page = (args.page as number | undefined) ?? 1;
          const perPage = (args.perPage as number | undefined) ?? 10;
          const articles = expectArray(
            await getJson("/articles", {
              tag: typeof args.tag === "string" ? args.tag.toLowerCase() : undefined,
              username: args.username as string | undefined,
              state: args.state as string | undefined,
              top: args.top as number | undefined,
              page,
              per_page: perPage,
            }),
            name,
          );
          return { articles, count: articles.length, page, perPage };
        }
        case "dev_to_get_article": {
          const articleId = args.articleId as string;
          return expectObject(await getJson(`/articles/${articleId}`), name);
        }
        case "dev_to_list_tags": {
          const page = (args.page as number | undefined) ?? 1;
          const perPage = (args.perPage as number | undefined) ?? 10;
          const tags = expectArray(
            await getJson("/tags", { page, per_page: perPage }),
            name,
          );
          return { tags, count: tags.length, page, perPage };
        }
        case "dev_to_get_user": {
          const username = args.username as string;
          return expectObject(await getJson("/users/by_username", { url: username }), name);
        }
        case "dev_to_list_article_comments": {
          const articleId = args.articleId as string;
          const comments = expectArray(await getJson("/comments", { a_id: articleId }), name);
          return { articleId, comments, count: comments.length };
        }
        case "dev_to_list_podcast_episodes": {
          const page = (args.page as number | undefined) ?? 1;
          const perPage = (args.perPage as number | undefined) ?? 10;
          const episodes = expectArray(
            await getJson("/podcast_episodes", {
              username: args.username as string | undefined,
              page,
              per_page: perPage,
            }),
            name,
          );
          return { episodes, count: episodes.length, page, perPage };
        }
        default:
          throw failure(404, "dev_to_unknown_tool", `Unknown DEV.to tool '${name}'.`);
      }
    },
  };
}
