import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { GIPHY_API_URL, giphyOperations } from "./catalog.js";
export {
  GIPHY_API_URL,
  GIPHY_METHOD,
  GIPHY_TOOLS,
  giphyRisk,
  isCurrentGiphyCatalogEntry,
  isGiphyConnection,
} from "./catalog.js";

export type GiphyRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function summarizeMedia(value: unknown): Record<string, unknown> {
  const item = record(value);
  const images = record(item.images);
  const original = record(images.original);
  const fixedHeight = record(images.fixed_height);
  return {
    id: item.id,
    type: item.type,
    title: item.title,
    slug: item.slug,
    url: item.url,
    embedUrl: item.embed_url,
    rating: item.rating,
    username: item.username,
    importDatetime: item.import_datetime,
    originalUrl: original.url,
    fixedHeightUrl: fixedHeight.url,
  };
}

function asArrayData(raw: Record<string, unknown>, label: string): unknown[] {
  if (!Array.isArray(raw.data)) {
    throw failure(502, "giphy_invalid_response", `GIPHY returned an invalid ${label} response.`);
  }
  return raw.data;
}

function paginationSummary(raw: Record<string, unknown>) {
  const pag = record(raw.pagination);
  return {
    totalCount: typeof pag.total_count === "number" ? pag.total_count : undefined,
    count: typeof pag.count === "number" ? pag.count : undefined,
    offset: typeof pag.offset === "number" ? pag.offset : undefined,
  };
}

export function giphyClient(
  headers: Record<string, string>,
  request: GiphyRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const rawAuth = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1];
  const tokenMatch = typeof rawAuth === "string" ? /^Bearer ([^\r\n]+)$/.exec(rawAuth) : null;
  const apiKey = tokenMatch?.[1]?.trim() ?? "";
  if (!apiKey) {
    throw failure(422, "giphy_credential_missing", "Reconnect GIPHY to restore its API key.");
  }

  const wireRequest: GiphyRequest = async (url, init) => {
    const outgoingHeaders = new Headers(init.headers);
    outgoingHeaders.delete("authorization");
    const parsedUrl = new URL(url);
    parsedUrl.searchParams.set("api_key", apiKey);
    return await request(parsedUrl.toString(), { ...init, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${apiKey}` },
    request: wireRequest,
    baseUrl: GIPHY_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "giphy_credential_missing",
        message: "Reconnect GIPHY to restore its API key.",
      },
      invalidEndpoint: { code: "giphy_invalid_endpoint", message: "Unexpected GIPHY endpoint." },
      deadlineExceeded: {
        code: "giphy_deadline_exceeded",
        message: "The GIPHY request timed out. Retry if needed.",
      },
      inputLimit: { code: "giphy_input_limit", message: "The GIPHY request exceeds 4 MiB." },
      outputLimit: { code: "giphy_output_limit", message: "GIPHY's response exceeded 4 MiB. Request a smaller limit." },
      outcomeUnknown: {
        code: "giphy_outcome_unknown",
        transportMessage: () => "GIPHY did not return a result.",
        serverErrorMessage: "GIPHY reported a server error.",
        interruptedMessage: "GIPHY's response was interrupted.",
        unparseableWriteMessage: "GIPHY returned an unreadable response.",
      },
      invalidResponse: { code: "giphy_invalid_response", message: "GIPHY returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 414, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "giphy_request_failed",
          status === 401 || status === 403
            ? "GIPHY rejected this API key. Reconnect GIPHY with a valid API key."
            : status === 404
              ? "GIPHY could not find the requested GIF."
              : status === 429
                ? "GIPHY rate-limited this request. Retry later."
                : status === 400 || status === 414
                  ? "GIPHY rejected the request parameters."
                  : `GIPHY returned HTTP ${responseStatus}.`,
        );
      },
    },
  });

  async function send(path: string, query: Record<string, unknown> = {}): Promise<unknown> {
    const response = await transport.send({ path, method: "GET", query });
    return response.body;
  }

  const probe = async () => {
    const raw = record(await send("/trending/searches"));
    const terms = asArrayData(raw, "trending searches");
    return transport.sanitize({ ok: true, trendingTermCount: terms.length });
  };

  async function invoke(name: string, parameters: unknown) {
    const operation = giphyOperations.find(entry => entry.name === name);
    if (!operation) throw failure(404, "giphy_unknown_tool", `Unknown GIPHY tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(422, "giphy_invalid_arguments", parsed.error.issues[0]?.message ?? "Invalid GIPHY arguments.");
    }
    const args = parsed.data as Record<string, unknown>;

    if (name === "giphy_search_gifs") {
      const raw = record(await send("/gifs/search", {
        q: args.q,
        limit: args.limit,
        offset: args.offset,
        rating: args.rating,
        lang: args.lang,
      }));
      const gifs = asArrayData(raw, "GIF search").map(summarizeMedia);
      return transport.sanitize({ pagination: paginationSummary(raw), gifs });
    }

    if (name === "giphy_trending_gifs") {
      const raw = record(await send("/gifs/trending", {
        limit: args.limit,
        offset: args.offset,
        rating: args.rating,
      }));
      const gifs = asArrayData(raw, "trending GIFs").map(summarizeMedia);
      return transport.sanitize({ pagination: paginationSummary(raw), gifs });
    }

    if (name === "giphy_get_gif") {
      const gifId = encodeURIComponent(String(args.gifId));
      const raw = record(await send(`/gifs/${gifId}`));
      const data = record(raw.data);
      if (typeof data.id !== "string" || data.id.length === 0) {
        throw failure(502, "giphy_invalid_response", "GIPHY returned an invalid GIF detail response.");
      }
      return transport.sanitize({ gif: summarizeMedia(data) });
    }

    if (name === "giphy_search_stickers") {
      const raw = record(await send("/stickers/search", {
        q: args.q,
        limit: args.limit,
        offset: args.offset,
        rating: args.rating,
        lang: args.lang,
      }));
      const stickers = asArrayData(raw, "sticker search").map(summarizeMedia);
      return transport.sanitize({ pagination: paginationSummary(raw), stickers });
    }

    if (name === "giphy_trending_stickers") {
      const raw = record(await send("/stickers/trending", {
        limit: args.limit,
        offset: args.offset,
        rating: args.rating,
      }));
      const stickers = asArrayData(raw, "trending stickers").map(summarizeMedia);
      return transport.sanitize({ pagination: paginationSummary(raw), stickers });
    }

    if (name === "giphy_trending_searches") {
      const raw = record(await send("/trending/searches"));
      const terms = asArrayData(raw, "trending searches").filter((t): t is string => typeof t === "string");
      return transport.sanitize({ count: terms.length, terms });
    }

    if (name === "giphy_list_categories") {
      const raw = record(await send("/gifs/categories"));
      const categories = asArrayData(raw, "categories").map((entry) => {
        const cat = record(entry);
        const subs = Array.isArray(cat.subcategories)
          ? cat.subcategories.map((sub) => {
              const s = record(sub);
              return { name: s.name, nameEncoded: s.name_encoded };
            })
          : [];
        return {
          name: cat.name,
          nameEncoded: cat.name_encoded,
          subcategories: subs,
        };
      });
      return transport.sanitize({ count: categories.length, categories });
    }

    throw failure(404, "giphy_unknown_tool", `Unknown GIPHY tool: ${name}`);
  }

  return { probe, invoke };
}
