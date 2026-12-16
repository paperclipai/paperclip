import { randomUUID } from "node:crypto";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { SERPER_API_URL, serperOperations } from "./catalog.js";
export { SERPER_API_URL, SERPER_METHOD, SERPER_TOOLS, isCurrentSerperCatalogEntry, isSerperConnection, serperRisk } from "./catalog.js";

export type SerperRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));
const listOf = (value: unknown, fields: string[]): Array<Record<string, unknown>> =>
  Array.isArray(value) ? value.map(item => pick(item, fields)) : [];

const compactBody = (args: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));

const WIRE_POST_ID_HEADER = "x-paperclip-wire-post-id";

export function serperClient(
  headers: Record<string, string>,
  request: SerperRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const pendingPostBodies = new Map<string, string>();

  const wireRequest: SerperRequest = (url, init) => {
    const nextHeaders = new Headers(init.headers);
    const auth = nextHeaders.get("authorization");
    if (auth?.startsWith("Bearer ")) {
      nextHeaders.delete("authorization");
      nextHeaders.set("X-API-KEY", auth.slice(7));
    }
    const postId = nextHeaders.get(WIRE_POST_ID_HEADER);
    if (postId) {
      nextHeaders.delete(WIRE_POST_ID_HEADER);
      const rawBody = pendingPostBodies.get(postId);
      if (rawBody !== undefined) {
        nextHeaders.set("Content-Type", "application/json");
        return request(url, { ...init, method: "POST", headers: nextHeaders, body: rawBody });
      }
    }
    return request(url, { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: SERPER_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "serper_credential_missing",
        message: "Reconnect Serper to restore its API key.",
      },
      invalidEndpoint: { code: "serper_invalid_endpoint", message: "Unexpected Serper endpoint." },
      deadlineExceeded: { code: "serper_deadline_exceeded", message: "The Serper request timed out." },
      inputLimit: { code: "serper_input_limit", message: "The Serper request exceeds 4 MiB." },
      outputLimit: { code: "serper_output_limit", message: "Serper's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "serper_outcome_unknown",
        transportMessage: () => "Serper did not return a result. Retry or inspect your query balance.",
        serverErrorMessage: "Serper reported an upstream error while processing the query.",
        interruptedMessage: "Serper's response was interrupted.",
        unparseableWriteMessage: "Serper returned an unreadable response.",
      },
      invalidResponse: { code: "serper_invalid_response", message: "Serper returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "serper_request_failed",
          status === 401 || status === 403
            ? "Serper denied access. Check your API key and credit balance, then reconnect."
            : status === 429
              ? "Serper rate limited this request. Wait before retrying."
              : "Serper could not complete this search. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function probe() {
    const response = await transport.send({ path: "/account", method: "GET" });
    const account = record(response.body);
    if (typeof account.balance !== "number") {
      throw failure(502, "serper_invalid_response", "Serper did not return a valid account balance.");
    }
    return sanitize(pick(account, ["balance", "rateLimit"]));
  }

  async function searchPost(
    path: string,
    args: Record<string, unknown>,
    expectedKey: "organic" | "news" | "images" | "places" | "shopping",
  ): Promise<Record<string, unknown>> {
    const rawBody = JSON.stringify(compactBody(args));
    if (Buffer.byteLength(rawBody, "utf8") > MAX_BYTES) {
      throw failure(413, "serper_input_limit", "The Serper request exceeds 4 MiB.");
    }
    const postId = randomUUID();
    pendingPostBodies.set(postId, rawBody);
    try {
      const response = await transport.send({
        path,
        method: "GET",
        headers: { [WIRE_POST_ID_HEADER]: postId },
      });
      const body = record(response.body);
      const hasSearchParams = Boolean(body.searchParameters && typeof body.searchParameters === "object" && !Array.isArray(body.searchParameters));
      const hasValidResults = body[expectedKey] === undefined ? hasSearchParams : Array.isArray(body[expectedKey]);
      if (!hasValidResults || (!hasSearchParams && !Array.isArray(body[expectedKey]))) {
        throw failure(502, "serper_invalid_response", "Serper returned an unexpected search payload.");
      }
      return body;
    } finally {
      pendingPostBodies.delete(postId);
    }
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = serperOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "serper_tool_not_found", "Serper action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "serper_arguments_invalid", "Invalid Serper action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "serper_get_account":
        return probe();
      case "serper_search": {
        const body = await searchPost("/search", args, "organic");
        result = {
          searchParameters: pick(body.searchParameters, ["q", "gl", "hl", "location", "num", "page", "tbs", "type", "engine"]),
          credits: typeof body.credits === "number" ? body.credits : undefined,
          answerBox: body.answerBox ? pick(body.answerBox, ["title", "answer", "snippet", "link"]) : undefined,
          knowledgeGraph: body.knowledgeGraph ? pick(body.knowledgeGraph, ["title", "type", "website", "description", "descriptionSource", "descriptionLink"]) : undefined,
          organic: listOf(body.organic, ["title", "link", "displayedLink", "snippet", "date", "position", "sitelinks"]),
          peopleAlsoAsk: listOf(body.peopleAlsoAsk, ["question", "snippet", "title", "link"]),
          relatedSearches: listOf(body.relatedSearches, ["query"]),
        };
        break;
      }
      case "serper_news": {
        const body = await searchPost("/news", args, "news");
        result = {
          searchParameters: pick(body.searchParameters, ["q", "gl", "hl", "location", "num", "page", "tbs", "type", "engine"]),
          credits: typeof body.credits === "number" ? body.credits : undefined,
          news: listOf(body.news, ["title", "link", "snippet", "date", "source", "imageUrl", "position"]),
        };
        break;
      }
      case "serper_images": {
        const body = await searchPost("/images", args, "images");
        result = {
          searchParameters: pick(body.searchParameters, ["q", "gl", "hl", "location", "num", "page", "tbs", "type", "engine"]),
          credits: typeof body.credits === "number" ? body.credits : undefined,
          images: listOf(body.images, ["title", "imageUrl", "imageWidth", "imageHeight", "thumbnailUrl", "source", "domain", "link", "position"]),
        };
        break;
      }
      case "serper_places": {
        const body = await searchPost("/places", args, "places");
        result = {
          searchParameters: pick(body.searchParameters, ["q", "gl", "hl", "location", "num", "page", "type", "engine"]),
          credits: typeof body.credits === "number" ? body.credits : undefined,
          places: listOf(body.places, ["position", "title", "address", "latitude", "longitude", "rating", "ratingCount", "category", "phoneNumber", "website", "cid"]),
        };
        break;
      }
      case "serper_scholar": {
        const body = await searchPost("/scholar", args, "organic");
        result = {
          searchParameters: pick(body.searchParameters, ["q", "gl", "hl", "num", "page", "type", "engine"]),
          credits: typeof body.credits === "number" ? body.credits : undefined,
          organic: listOf(body.organic, ["title", "link", "publicationInfo", "snippet", "year", "citedBy", "pdfUrl", "id"]),
        };
        break;
      }
      case "serper_shopping": {
        const body = await searchPost("/shopping", args, "shopping");
        result = {
          searchParameters: pick(body.searchParameters, ["q", "gl", "hl", "location", "num", "page", "type", "engine"]),
          credits: typeof body.credits === "number" ? body.credits : undefined,
          shopping: listOf(body.shopping, ["title", "source", "link", "price", "delivery", "imageUrl", "rating", "ratingCount", "productId", "position"]),
        };
        break;
      }
      default:
        throw failure(404, "serper_tool_not_found", "Serper action not found.");
    }
    return sanitize(result);
  }

  return { probe, invoke };
}
