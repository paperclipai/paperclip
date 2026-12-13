import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { OPEN_LIBRARY_API_URL, openLibraryOperations } from "./catalog.js";

export {
  OPEN_LIBRARY_API_URL,
  OPEN_LIBRARY_METHOD,
  OPEN_LIBRARY_TOOLS,
  isCurrentOpenLibraryCatalogEntry,
  isOpenLibraryConnection,
  openLibraryRisk,
} from "./catalog.js";

export type OpenLibraryRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function textValue(value: unknown): string | null {
  if (typeof value === "string") return value;
  const obj = record(value);
  return typeof obj?.value === "string" ? obj.value : null;
}

function requireRecordList(items: unknown[], key: string, message: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const item of items) {
    const obj = record(item);
    if (!obj || typeof obj[key] !== "string" || !obj[key]) {
      throw failure(502, "open_library_invalid_response", message);
    }
    out.push(obj);
  }
  return out;
}

function summarizeSearchDoc(row: Record<string, unknown>): Record<string, unknown> {
  return {
    key: typeof row.key === "string" ? row.key : null,
    title: typeof row.title === "string" ? row.title : null,
    authorNames: Array.isArray(row.author_name) ? row.author_name : [],
    authorKeys: Array.isArray(row.author_key) ? row.author_key : [],
    firstPublishYear: typeof row.first_publish_year === "number" ? row.first_publish_year : null,
    editionCount: typeof row.edition_count === "number" ? row.edition_count : null,
    coverEditionKey: typeof row.cover_edition_key === "string" ? row.cover_edition_key : null,
    ebookAccess: typeof row.ebook_access === "string" ? row.ebook_access : null,
  };
}

function summarizeAuthorSearch(row: Record<string, unknown>): Record<string, unknown> {
  return {
    key: typeof row.key === "string" ? row.key : null,
    name: typeof row.name === "string" ? row.name : null,
    birthDate: typeof row.birth_date === "string" ? row.birth_date : null,
    deathDate: typeof row.death_date === "string" ? row.death_date : null,
    topWork: typeof row.top_work === "string" ? row.top_work : null,
    workCount: typeof row.work_count === "number" ? row.work_count : null,
    topSubjects: Array.isArray(row.top_subjects) ? row.top_subjects.slice(0, 10) : [],
  };
}

function summarizeWork(row: Record<string, unknown>): Record<string, unknown> {
  return {
    key: typeof row.key === "string" ? row.key : null,
    title: typeof row.title === "string" ? row.title : null,
    description: textValue(row.description),
    firstPublishDate: typeof row.first_publish_date === "string" ? row.first_publish_date : null,
    subjects: Array.isArray(row.subjects) ? row.subjects.slice(0, 20) : [],
  };
}

function summarizeAuthor(row: Record<string, unknown>): Record<string, unknown> {
  const links = Array.isArray(row.links)
    ? row.links.slice(0, 10).map((entry) => {
      const item = record(entry) ?? {};
      return {
        title: typeof item.title === "string" ? item.title : null,
        url: typeof item.url === "string" ? item.url : null,
      };
    })
    : [];
  return {
    key: typeof row.key === "string" ? row.key : null,
    name: typeof row.name === "string" ? row.name : null,
    personalName: typeof row.personal_name === "string" ? row.personal_name : null,
    birthDate: typeof row.birth_date === "string" ? row.birth_date : null,
    deathDate: typeof row.death_date === "string" ? row.death_date : null,
    bio: textValue(row.bio),
    links,
  };
}

function summarizeSubjectWork(row: Record<string, unknown>): Record<string, unknown> {
  const authors = Array.isArray(row.authors)
    ? row.authors.map((entry) => {
      const item = record(entry) ?? {};
      return {
        key: typeof item.key === "string" ? item.key : null,
        name: typeof item.name === "string" ? item.name : null,
      };
    })
    : [];
  return {
    key: typeof row.key === "string" ? row.key : null,
    title: typeof row.title === "string" ? row.title : null,
    editionCount: typeof row.edition_count === "number" ? row.edition_count : null,
    firstPublishYear: typeof row.first_publish_year === "number" ? row.first_publish_year : null,
    authors,
  };
}

export function openLibraryClient(
  _headers: Record<string, string>,
  request: OpenLibraryRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const wireRequest: OpenLibraryRequest = (url, init) => {
    const nextHeaders = new Headers(init.headers);
    nextHeaders.delete("Authorization");
    return request(url, { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: "Bearer open-library-public" },
    request: wireRequest,
    baseUrl: OPEN_LIBRARY_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: {
      Accept: "application/json",
      "User-Agent": "Paperclip/1.0 (https://paperclip.ing)",
    },
    errors: {
      credentialMissing: {
        code: "open_library_credential_missing",
        message: "Open Library configuration is missing.",
      },
      invalidEndpoint: {
        code: "open_library_invalid_endpoint",
        message: "Unexpected Open Library endpoint.",
      },
      deadlineExceeded: {
        code: "open_library_deadline_exceeded",
        message: "The Open Library request timed out.",
      },
      inputLimit: {
        code: "open_library_input_limit",
        message: "The Open Library request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "open_library_output_limit",
        message: "Open Library returned more than 4 MiB.",
      },
      outcomeUnknown: {
        code: "open_library_outcome_unknown",
        transportMessage: () => "Open Library did not return a result. Retry later.",
        serverErrorMessage: "Open Library reported an error. Retry later.",
        interruptedMessage: "Open Library's response was interrupted.",
        unparseableWriteMessage: "Open Library returned an unreadable response.",
      },
      invalidResponse: {
        code: "open_library_invalid_response",
        message: "Open Library returned an unexpected response.",
      },
      httpError: (responseStatus) => {
        const status = [400, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        if (status === 404) {
          return failure(404, "open_library_not_found", "Requested Open Library resource was not found.");
        }
        if (status === 429) {
          return failure(429, "open_library_rate_limited", "Open Library rate limit exceeded. Wait before retrying.");
        }
        return failure(status, "open_library_request_failed", "Open Library could not complete this request.");
      },
    },
  });

  async function getJson(path: string): Promise<unknown> {
    const response = await transport.send({ path, method: "GET" });
    return response.body;
  }

  async function probe() {
    const data = record(await getJson("/search.json?q=dune&limit=1"));
    if (!data || typeof data.numFound !== "number" || !Array.isArray(data.docs)) {
      throw failure(502, "open_library_invalid_response", "Open Library returned an unexpected search payload.");
    }
    return { ok: true, sampleNumFound: data.numFound };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = openLibraryOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "open_library_tool_not_found", `Unknown Open Library tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "open_library_arguments_invalid", "Invalid Open Library action arguments.");
    const args = record(parsed.data) ?? {};

    switch (name) {
      case "open_library_search_books": {
        const search = new URLSearchParams();
        if (args.query) search.set("q", String(args.query));
        if (args.title) search.set("title", String(args.title));
        if (args.author) search.set("author", String(args.author));
        if (args.subject) search.set("subject", String(args.subject));
        if (args.page !== undefined) search.set("page", String(args.page));
        if (args.limit !== undefined) search.set("limit", String(args.limit));
        if (args.sort) search.set("sort", String(args.sort));
        const data = record(await getJson(`/search.json?${search.toString()}`));
        if (!data || typeof data.numFound !== "number" || !Array.isArray(data.docs)) {
          throw failure(502, "open_library_invalid_response", "Open Library returned an unexpected book search payload.");
        }
        return {
          numFound: data.numFound,
          start: typeof data.start === "number" ? data.start : 0,
          docs: requireRecordList(data.docs, "key", "Open Library returned an invalid book search entry.").map(summarizeSearchDoc),
        };
      }

      case "open_library_search_authors": {
        const search = new URLSearchParams();
        search.set("q", String(args.query));
        if (args.offset !== undefined) search.set("offset", String(args.offset));
        if (args.limit !== undefined) search.set("limit", String(args.limit));
        const data = record(await getJson(`/search/authors.json?${search.toString()}`));
        if (!data || typeof data.numFound !== "number" || !Array.isArray(data.docs)) {
          throw failure(502, "open_library_invalid_response", "Open Library returned an unexpected author search payload.");
        }
        return {
          numFound: data.numFound,
          start: typeof data.start === "number" ? data.start : 0,
          docs: requireRecordList(data.docs, "key", "Open Library returned an invalid author search entry.").map(summarizeAuthorSearch),
        };
      }

      case "open_library_get_work": {
        const workId = encodeURIComponent(args.workId as string);
        const data = record(await getJson(`/works/${workId}.json`));
        if (!data || typeof data.key !== "string" || typeof data.title !== "string") {
          throw failure(502, "open_library_invalid_response", "Open Library returned an unexpected work payload.");
        }
        return summarizeWork(data);
      }

      case "open_library_get_author": {
        const authorId = encodeURIComponent(args.authorId as string);
        const data = record(await getJson(`/authors/${authorId}.json`));
        if (!data || typeof data.key !== "string" || typeof data.name !== "string") {
          throw failure(502, "open_library_invalid_response", "Open Library returned an unexpected author payload.");
        }
        return summarizeAuthor(data);
      }

      case "open_library_list_author_works": {
        const authorId = encodeURIComponent(args.authorId as string);
        const search = new URLSearchParams();
        if (args.limit !== undefined) search.set("limit", String(args.limit));
        if (args.offset !== undefined) search.set("offset", String(args.offset));
        const qs = search.toString();
        const data = record(await getJson(`/authors/${authorId}/works.json${qs ? `?${qs}` : ""}`));
        if (!data || !Array.isArray(data.entries)) {
          throw failure(502, "open_library_invalid_response", "Open Library returned an unexpected author works payload.");
        }
        return {
          size: typeof data.size === "number" ? data.size : data.entries.length,
          entries: requireRecordList(data.entries, "key", "Open Library returned an invalid author work entry.").map(summarizeWork),
        };
      }

      case "open_library_lookup_isbn": {
        const isbn = args.isbn as string;
        const bibkey = `ISBN:${isbn}`;
        const qs = new URLSearchParams({ bibkeys: bibkey, format: "json", jscmd: "data" }).toString();
        const data = record(await getJson(`/api/books?${qs}`));
        if (!data) {
          throw failure(502, "open_library_invalid_response", "Open Library returned an unexpected ISBN lookup payload.");
        }
        const entry = record(data[bibkey]);
        if (!entry) {
          throw failure(404, "open_library_not_found", `No Open Library book found for ISBN ${isbn}.`);
        }
        if (typeof entry.title !== "string" || !entry.title) {
          throw failure(502, "open_library_invalid_response", "Open Library returned an incomplete ISBN record.");
        }
        const authors = Array.isArray(entry.authors)
          ? entry.authors.map((a) => {
            const obj = record(a) ?? {};
            return typeof obj.name === "string" ? obj.name : null;
          }).filter(Boolean)
          : [];
        const publishers = Array.isArray(entry.publishers)
          ? entry.publishers.map((p) => {
            const obj = record(p) ?? {};
            return typeof obj.name === "string" ? obj.name : null;
          }).filter(Boolean)
          : [];
        return {
          isbn,
          key: typeof entry.key === "string" ? entry.key : null,
          title: entry.title,
          url: typeof entry.url === "string" ? entry.url : null,
          authors,
          publishers,
          publishDate: typeof entry.publish_date === "string" ? entry.publish_date : null,
          numberOfPages: typeof entry.number_of_pages === "number" ? entry.number_of_pages : null,
        };
      }

      case "open_library_get_subject": {
        const subject = encodeURIComponent(args.subject as string);
        const search = new URLSearchParams();
        if (args.limit !== undefined) search.set("limit", String(args.limit));
        if (args.offset !== undefined) search.set("offset", String(args.offset));
        const qs = search.toString();
        const data = record(await getJson(`/subjects/${subject}.json${qs ? `?${qs}` : ""}`));
        if (!data || typeof data.name !== "string" || !Array.isArray(data.works)) {
          throw failure(502, "open_library_invalid_response", "Open Library returned an unexpected subject payload.");
        }
        return {
          key: typeof data.key === "string" ? data.key : null,
          name: data.name,
          workCount: typeof data.work_count === "number" ? data.work_count : data.works.length,
          works: requireRecordList(data.works, "key", "Open Library returned an invalid subject work entry.").map(summarizeSubjectWork),
        };
      }

      default:
        throw failure(404, "open_library_tool_not_found", `Unknown Open Library tool: ${name}`);
    }
  }

  return { probe, invoke };
}
