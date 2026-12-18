import { HttpError } from "../../../errors.js";
import { redactConnectorResponseValue } from "../../../redaction.js";
import type { GovernedRestRequest } from "../rest-transport.js";
import { ZENODO_API_URL, zenodoOperations } from "./catalog.js";

export {
  ZENODO_API_KEY_METHOD,
  ZENODO_API_URL,
  ZENODO_METHODS,
  ZENODO_PUBLIC_METHOD,
  ZENODO_TOOLS,
  isCurrentZenodoCatalogEntry,
  isZenodoConnection,
  zenodoRisk,
} from "./catalog.js";

export type ZenodoRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function extractOptionalBearer(headers: Record<string, string>): { authorization?: string; token?: string } {
  const raw = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1]?.trim();
  if (!raw) return {};
  if (!/^Bearer [^\r\n]+$/.test(raw)) {
    throw failure(422, "zenodo_credential_invalid", "Zenodo personal access token must use a valid Bearer Authorization header.");
  }
  return { authorization: raw, token: raw.slice(7) };
}

export function zenodoClient(
  headers: Record<string, string>,
  request: ZenodoRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const { authorization, token } = extractOptionalBearer(headers);
  const sanitize = (value: unknown): unknown =>
    token
      ? redactConnectorResponseValue(value, token, { stripSecretFromKeys: true, redactKeys: true })
      : value;

  const deadlineError = failure(504, "zenodo_deadline_exceeded", "The Zenodo request timed out.");
  const outputLimitError = failure(502, "zenodo_output_limit", "Zenodo's response exceeded 4 MiB.");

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
    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    if (bodySignal.aborted) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      throw deadlineError;
    }
    bodySignal.addEventListener("abort", onAbort, { once: true });
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (bodySignal.aborted || signal.aborted || Date.now() >= deadlineAt) {
          await reader.cancel().catch(() => {});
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
      throw failure(502, "zenodo_response_interrupted", "Zenodo's response stream was interrupted.");
    } finally {
      bodySignal.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }

  function buildUrl(path: string, query?: Record<string, string | number | boolean | undefined>): string {
    const base = new URL(ZENODO_API_URL);
    const basePrefix = base.pathname.replace(/\/$/, "");
    const target = new URL(`${basePrefix}${path.startsWith("/") ? path : `/${path}`}`, base.origin);
    if (target.origin !== base.origin || !target.pathname.startsWith(`${basePrefix}/`)) {
      throw failure(422, "zenodo_invalid_endpoint", "Unexpected Zenodo endpoint.");
    }
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        target.searchParams.set(key, String(value));
      }
    }
    return target.toString();
  }

  async function getJson(path: string, query?: Record<string, string | number | boolean | undefined>): Promise<unknown> {
    const url = buildUrl(path, query);
    const requestHeaders: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": "Paperclip",
    };
    if (authorization) requestHeaders.Authorization = authorization;

    let response: Response;
    try {
      response = await withinDeadline((controller) =>
        request(url, { method: "GET", headers: requestHeaders, signal: controller.signal }),
      );
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (signal.aborted || Date.now() >= deadlineAt) throw deadlineError;
      throw failure(502, "zenodo_request_failed", "Zenodo could not be reached.");
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const status = [400, 401, 403, 404, 422, 429].includes(response.status) ? response.status : 502;
      throw failure(
        status,
        "zenodo_request_failed",
        status === 401 || status === 403
          ? "Zenodo rejected the access token. Check your token or reconnect with the public method."
          : status === 404
            ? "Zenodo could not find the requested record or community."
            : status === 429
              ? "Zenodo rate limited this request. Wait briefly or configure a personal access token."
              : "Zenodo could not complete this request.",
      );
    }

    let text: string;
    try {
      text = await withinDeadline((controller) => readBoundedText(response, controller.signal));
    } finally {
      await response.body?.cancel().catch(() => {});
    }
    try {
      return JSON.parse(text);
    } catch {
      throw failure(502, "zenodo_invalid_response", "Zenodo returned invalid JSON.");
    }
  }

  async function probe() {
    const body = record(await getJson("/records", { size: 1 }));
    const hits = record(body.hits);
    if (!Array.isArray(hits.hits)) {
      throw failure(502, "zenodo_invalid_response", "Zenodo did not return a valid records list.");
    }
    return sanitize({
      status: "ok",
      authenticated: Boolean(token),
      sampleCount: hits.hits.length,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = zenodoOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "zenodo_tool_not_found", "Zenodo action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) {
      throw failure(422, "zenodo_arguments_invalid", "Invalid Zenodo action arguments.");
    }
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "zenodo_search_records": {
        const body = record(await getJson("/records", {
          q: args.q as string | undefined,
          size: (args.size as number | undefined) ?? 10,
          page: (args.page as number | undefined) ?? 1,
          sort: args.sort as string | undefined,
          type: args.type as string | undefined,
          access_right: args.accessRight as string | undefined,
          communities: args.communities as string | undefined,
          all_versions: args.allVersions === true ? "1" : undefined,
        }));
        const hits = record(body.hits);
        if (!Array.isArray(hits.hits)) {
          throw failure(502, "zenodo_invalid_response", "Zenodo records search did not return a list.");
        }
        result = {
          total: typeof hits.total === "number" ? hits.total : hits.hits.length,
          records: hits.hits,
        };
        break;
      }
      case "zenodo_get_record": {
        const recordId = encodeURIComponent(args.recordId as string);
        const body = record(await getJson(`/records/${recordId}`));
        if (body.id === undefined || body.id === null) {
          throw failure(502, "zenodo_invalid_response", "Zenodo did not return a valid record.");
        }
        result = body;
        break;
      }
      case "zenodo_search_communities": {
        const body = record(await getJson("/communities", {
          q: args.q as string | undefined,
          size: (args.size as number | undefined) ?? 10,
          page: (args.page as number | undefined) ?? 1,
          sort: args.sort as string | undefined,
        }));
        const hits = record(body.hits);
        if (!Array.isArray(hits.hits)) {
          throw failure(502, "zenodo_invalid_response", "Zenodo communities search did not return a list.");
        }
        result = {
          total: typeof hits.total === "number" ? hits.total : hits.hits.length,
          communities: hits.hits,
        };
        break;
      }
      case "zenodo_get_community": {
        const communityId = encodeURIComponent(args.communityId as string);
        const body = record(await getJson(`/communities/${communityId}`));
        if (typeof body.id !== "string" || !body.id) {
          throw failure(502, "zenodo_invalid_response", "Zenodo did not return a valid community.");
        }
        result = body;
        break;
      }
      case "zenodo_list_community_records": {
        const communityId = encodeURIComponent(args.communityId as string);
        const body = record(await getJson(`/communities/${communityId}/records`, {
          q: args.q as string | undefined,
          size: (args.size as number | undefined) ?? 10,
          page: (args.page as number | undefined) ?? 1,
          sort: args.sort as string | undefined,
        }));
        const hits = record(body.hits);
        if (!Array.isArray(hits.hits)) {
          throw failure(502, "zenodo_invalid_response", "Zenodo community records endpoint did not return a list.");
        }
        result = {
          total: typeof hits.total === "number" ? hits.total : hits.hits.length,
          records: hits.hits,
        };
        break;
      }
      case "zenodo_search_licenses": {
        const body = record(await getJson("/vocabularies/licenses", {
          q: args.q as string | undefined,
          size: (args.size as number | undefined) ?? 20,
          page: (args.page as number | undefined) ?? 1,
        }));
        const hits = record(body.hits);
        if (!Array.isArray(hits.hits)) {
          throw failure(502, "zenodo_invalid_response", "Zenodo licenses endpoint did not return a list.");
        }
        result = {
          total: typeof hits.total === "number" ? hits.total : hits.hits.length,
          licenses: hits.hits,
        };
        break;
      }
      default:
        throw failure(404, "zenodo_tool_not_found", "Zenodo action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
