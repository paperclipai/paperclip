import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { TMDB_API_URL, tmdbOperations } from "./catalog.js";
export {
  TMDB_API_URL,
  TMDB_METHOD,
  TMDB_TOOLS,
  isCurrentTmdbCatalogEntry,
  isTmdbConnection,
  tmdbRisk,
} from "./catalog.js";

export type TmdbRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));
const compact = (obj: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));

const movieSummaryFields = ["id", "title", "original_title", "release_date", "overview", "vote_average", "vote_count", "popularity", "poster_path", "genre_ids", "original_language"];
const tvSummaryFields = ["id", "name", "original_name", "first_air_date", "overview", "vote_average", "vote_count", "popularity", "poster_path", "genre_ids", "origin_country"];
const personSummaryFields = ["id", "name", "known_for_department", "popularity", "profile_path"];
const trendingSummaryFields = ["id", "media_type", "title", "name", "release_date", "first_air_date", "overview", "vote_average", "vote_count", "popularity", "poster_path", "known_for_department"];

function expectPagedResults(body: unknown, fields: string[]) {
  const data = record(body);
  if (!Array.isArray(data.results)) {
    throw failure(502, "tmdb_invalid_response", "TMDB did not return a valid results list.");
  }
  const results = data.results.map((item) => {
    const obj = record(item);
    if (typeof obj.id !== "number") {
      throw failure(502, "tmdb_invalid_response", "TMDB returned a result entry without a numeric id.");
    }
    return pick(obj, fields);
  });
  return {
    page: typeof data.page === "number" ? data.page : 1,
    totalPages: typeof data.total_pages === "number" ? data.total_pages : undefined,
    totalResults: typeof data.total_results === "number" ? data.total_results : results.length,
    results,
  };
}

export function tmdbClient(
  headers: Record<string, string>,
  request: TmdbRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: TMDB_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "tmdb_credential_missing",
        message: "Reconnect TMDB to restore its Read Access Token.",
      },
      invalidEndpoint: { code: "tmdb_invalid_endpoint", message: "Unexpected TMDB endpoint." },
      deadlineExceeded: { code: "tmdb_deadline_exceeded", message: "The TMDB request timed out." },
      inputLimit: { code: "tmdb_input_limit", message: "The TMDB request exceeds 4 MiB." },
      outputLimit: { code: "tmdb_output_limit", message: "TMDB's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "tmdb_outcome_unknown",
        transportMessage: () => "TMDB did not return a result. Retry the request.",
        serverErrorMessage: "TMDB reported an upstream error while processing the request.",
        interruptedMessage: "TMDB's response was interrupted.",
        unparseableWriteMessage: "TMDB returned an unreadable response.",
      },
      invalidResponse: { code: "tmdb_invalid_response", message: "TMDB returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "tmdb_request_failed",
          status === 401 || status === 403
            ? "TMDB denied access. Check your API Read Access Token, then reconnect."
            : status === 429
              ? "TMDB rate limited this request. Wait before retrying."
              : status === 404
                ? "The requested TMDB movie, TV show, or person was not found."
                : "TMDB could not complete this request. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function probe() {
    const response = await transport.send({ path: "/authentication", method: "GET" });
    const data = record(response.body);
    if (data.success !== true) {
      throw failure(502, "tmdb_invalid_response", "TMDB did not confirm authentication.");
    }
    return sanitize({ authenticated: true });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = tmdbOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "tmdb_tool_not_found", "TMDB action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "tmdb_arguments_invalid", "Invalid TMDB action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "tmdb_search_movies": {
        const query = compact({
          query: args.query,
          year: args.year,
          language: args.language ?? "en-US",
          include_adult: args.includeAdult ?? false,
          page: args.page ?? 1,
        });
        const response = await transport.send({ path: "/search/movie", method: "GET", query });
        result = expectPagedResults(response.body, movieSummaryFields);
        break;
      }
      case "tmdb_search_tv": {
        const query = compact({
          query: args.query,
          first_air_date_year: args.firstAirDateYear,
          language: args.language ?? "en-US",
          include_adult: args.includeAdult ?? false,
          page: args.page ?? 1,
        });
        const response = await transport.send({ path: "/search/tv", method: "GET", query });
        result = expectPagedResults(response.body, tvSummaryFields);
        break;
      }
      case "tmdb_search_people": {
        const query = compact({
          query: args.query,
          language: args.language ?? "en-US",
          include_adult: args.includeAdult ?? false,
          page: args.page ?? 1,
        });
        const response = await transport.send({ path: "/search/person", method: "GET", query });
        result = expectPagedResults(response.body, personSummaryFields);
        break;
      }
      case "tmdb_get_movie": {
        const response = await transport.send({
          path: `/movie/${Number(args.movieId)}`,
          method: "GET",
          query: { language: args.language ?? "en-US" },
        });
        const movie = record(response.body);
        if (typeof movie.id !== "number") {
          throw failure(502, "tmdb_invalid_response", "TMDB did not return a valid movie object.");
        }
        result = {
          ...pick(movie, [
            "id", "imdb_id", "title", "original_title", "tagline", "overview",
            "status", "release_date", "runtime", "budget", "revenue",
            "vote_average", "vote_count", "popularity", "homepage", "poster_path",
          ]),
          genres: Array.isArray(movie.genres) ? movie.genres.map(g => pick(g, ["id", "name"])) : undefined,
        };
        break;
      }
      case "tmdb_get_tv_show": {
        const response = await transport.send({
          path: `/tv/${Number(args.tvId)}`,
          method: "GET",
          query: { language: args.language ?? "en-US" },
        });
        const show = record(response.body);
        if (typeof show.id !== "number") {
          throw failure(502, "tmdb_invalid_response", "TMDB did not return a valid TV show object.");
        }
        result = {
          ...pick(show, [
            "id", "name", "original_name", "tagline", "overview", "status",
            "first_air_date", "last_air_date", "number_of_seasons",
            "number_of_episodes", "vote_average", "vote_count", "popularity",
            "homepage", "poster_path",
          ]),
          genres: Array.isArray(show.genres) ? show.genres.map(g => pick(g, ["id", "name"])) : undefined,
          networks: Array.isArray(show.networks) ? show.networks.map(n => pick(n, ["id", "name"])) : undefined,
        };
        break;
      }
      case "tmdb_get_person": {
        const response = await transport.send({
          path: `/person/${Number(args.personId)}`,
          method: "GET",
          query: { language: args.language ?? "en-US" },
        });
        const person = record(response.body);
        if (typeof person.id !== "number") {
          throw failure(502, "tmdb_invalid_response", "TMDB did not return a valid person object.");
        }
        result = pick(person, [
          "id", "imdb_id", "name", "known_for_department", "biography",
          "birthday", "deathday", "place_of_birth", "popularity", "homepage", "profile_path",
        ]);
        break;
      }
      case "tmdb_get_trending": {
        const response = await transport.send({
          path: `/trending/${String(args.mediaType)}/${String(args.timeWindow)}`,
          method: "GET",
          query: { language: args.language ?? "en-US", page: args.page ?? 1 },
        });
        result = expectPagedResults(response.body, trendingSummaryFields);
        break;
      }
      default:
        throw failure(404, "tmdb_tool_not_found", "TMDB action not found.");
    }
    return sanitize(result);
  }

  return { probe, invoke };
}
