import { HttpError, notFound, unprocessable } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import { WISTIA_API_URL, WISTIA_METHOD, wistiaOperations } from "./catalog.js";

export {
  WISTIA_API_URL,
  WISTIA_METHOD,
  WISTIA_TOOLS,
  wistiaRisk,
  isCurrentWistiaCatalogEntry,
} from "./catalog.js";

export type WistiaRequest = (url: string, init: RequestInit) => Promise<Response>;

const MAX_BYTES = 4 * 1024 * 1024;

export function isWistiaConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "wistia" &&
    connection.config.connectionMethodKey === WISTIA_METHOD &&
    (connection.config.url === WISTIA_API_URL || connection.config.url === `${WISTIA_API_URL}/`)
  );
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `Wistia returned an unexpected ${label} response.`, {
      code: "wistia_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new HttpError(502, `Wistia returned an unexpected ${label} list response.`, {
      code: "wistia_invalid_response",
    });
  }
  return value.filter((item): item is Record<string, unknown> =>
    Boolean(item && typeof item === "object" && !Array.isArray(item)),
  );
}

function requireWriteObject(body: unknown, action: string, idKey: "hashedId" | "hashed_id"): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(
      502,
      `Wistia ${action} returned an empty or malformed 2xx response; inspect existing Wistia projects/medias before retrying.`,
      { code: "wistia_outcome_unknown" },
    );
  }
  const obj = body as Record<string, unknown>;
  const idVal = obj[idKey];
  if (typeof idVal !== "string" || idVal.trim().length === 0) {
    throw new HttpError(
      502,
      `Wistia ${action} returned an incomplete 2xx response without ${idKey}; inspect existing Wistia projects/medias before retrying.`,
      { code: "wistia_outcome_unknown" },
    );
  }
  return obj;
}

function wistiaHttpError(status: number): HttpError {
  if (status === 401) {
    return new HttpError(401, "Wistia rejected the API token. Reconnect Wistia with a valid API token.", {
      code: "wistia_unauthorized",
    });
  }
  if (status === 403) {
    return new HttpError(403, "Wistia denied access to this resource. Check API token permissions.", {
      code: "wistia_forbidden",
    });
  }
  if (status === 404) {
    return new HttpError(404, "The requested Wistia resource was not found.", { code: "wistia_not_found" });
  }
  if (status === 429) {
    return new HttpError(429, "Wistia rate-limited this request. Retry shortly.", { code: "wistia_rate_limited" });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `Wistia rejected the request (HTTP ${status}).`, { code: "wistia_bad_request" });
  }
  return new HttpError(502, `Wistia API failed with HTTP ${status}.`, { code: "wistia_upstream_error" });
}

export function wistiaClient(
  headers: Record<string, string>,
  request: WistiaRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: WISTIA_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json" },
    errors: {
      credentialMissing: {
        code: "wistia_credential_missing",
        message: "Reconnect Wistia with a valid API token.",
        pattern: /^Bearer [^\s\r\n]+$/,
      },
      invalidEndpoint: {
        code: "wistia_invalid_endpoint",
        message: "Wistia request resolved outside the allowed Wistia API origin.",
      },
      deadlineExceeded: {
        code: "wistia_deadline_exceeded",
        message: "Wistia request exceeded the execution deadline.",
      },
      inputLimit: {
        code: "wistia_input_limit",
        message: "Wistia request body exceeded the maximum allowed size.",
      },
      outputLimit: {
        code: "wistia_output_limit",
        message: "Wistia response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "wistia_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Wistia write failed over the network; inspect existing Wistia projects/medias before retrying."
            : "Wistia read failed over the network.",
        serverErrorMessage:
          "Wistia returned a server error during a write; inspect existing Wistia projects/medias before retrying.",
        interruptedMessage:
          "Wistia write was interrupted; inspect existing Wistia projects/medias before retrying.",
        unparseableWriteMessage:
          "Wistia write returned an unparseable response; inspect existing Wistia projects/medias before retrying.",
      },
      invalidResponse: {
        code: "wistia_invalid_response",
        message: "Wistia returned an invalid JSON response.",
      },
      httpError: wistiaHttpError,
    },
  });

  async function sendSanitized(options: Parameters<typeof transport.send>[0]): Promise<unknown> {
    const response = await transport.send(options);
    return transport.sanitize(response.body);
  }

  async function probe() {
    const body = await sendSanitized({ method: "GET", path: "/account.json" });
    const account = asObject(body, "account");
    return {
      ok: true,
      account: {
        id: account.id ?? null,
        name: account.name ?? null,
        url: account.url ?? null,
        mediaCount: account.mediaCount ?? null,
        projectCount: account.projectCount ?? null,
      },
    };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const op = wistiaOperations.find((entry) => entry.name === name);
    if (!op) throw notFound(`Unknown Wistia tool: ${name}`);

    const parsed = op.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw unprocessable(
        issue ? `${issue.path.join(".") || "arguments"}: ${issue.message}` : "Invalid Wistia arguments.",
      );
    }
    const args = parsed.data as Record<string, unknown>;

    switch (name) {
      case "wistia_get_account": {
        return probe();
      }
      case "wistia_list_projects": {
        const query: Record<string, string | number> = {};
        if (typeof args.sortBy === "string") query.sort_by = args.sortBy;
        if (typeof args.sortDirection === "number") query.sort_direction = args.sortDirection;
        if (typeof args.page === "number") query.page = args.page;
        if (typeof args.perPage === "number") query.per_page = args.perPage;
        const body = await sendSanitized({
          method: "GET",
          path: "/projects.json",
          query: Object.keys(query).length > 0 ? query : undefined,
        });
        const projects = asArray(body, "projects");
        return { count: projects.length, projects };
      }
      case "wistia_get_project": {
        const projectId = encodeURIComponent(args.projectId as string);
        const body = await sendSanitized({ method: "GET", path: `/projects/${projectId}.json` });
        return { project: asObject(body, "project") };
      }
      case "wistia_list_medias": {
        const query: Record<string, string | number> = {};
        if (typeof args.projectId === "string") query.project_id = args.projectId;
        if (typeof args.name === "string") query.name = args.name;
        if (typeof args.type === "string") query.type = args.type;
        if (typeof args.sortBy === "string") query.sort_by = args.sortBy;
        if (typeof args.sortDirection === "number") query.sort_direction = args.sortDirection;
        if (typeof args.page === "number") query.page = args.page;
        if (typeof args.perPage === "number") query.per_page = args.perPage;
        const body = await sendSanitized({
          method: "GET",
          path: "/medias.json",
          query: Object.keys(query).length > 0 ? query : undefined,
        });
        const medias = asArray(body, "medias");
        return { count: medias.length, medias };
      }
      case "wistia_get_media": {
        const hashedId = encodeURIComponent(args.hashedId as string);
        const body = await sendSanitized({ method: "GET", path: `/medias/${hashedId}.json` });
        return { media: asObject(body, "media") };
      }
      case "wistia_get_account_stats": {
        const body = await sendSanitized({ method: "GET", path: "/stats/account.json" });
        return { stats: asObject(body, "account stats") };
      }
      case "wistia_create_project": {
        const jsonBody: Record<string, unknown> = { name: args.name };
        if (typeof args.public === "boolean") jsonBody.public = args.public;
        if (typeof args.anonymousCanUpload === "boolean") jsonBody.anonymousCanUpload = args.anonymousCanUpload;
        if (typeof args.anonymousCanDownload === "boolean") jsonBody.anonymousCanDownload = args.anonymousCanDownload;
        const body = await sendSanitized({ method: "POST", path: "/projects.json", jsonBody });
        return { project: requireWriteObject(body, "create_project", "hashedId") };
      }
      case "wistia_update_media": {
        const hashedId = encodeURIComponent(args.hashedId as string);
        const jsonBody: Record<string, unknown> = {};
        if (typeof args.name === "string") jsonBody.name = args.name;
        if (typeof args.description === "string") jsonBody.description = args.description;
        const body = await sendSanitized({ method: "PUT", path: `/medias/${hashedId}.json`, jsonBody });
        return { media: requireWriteObject(body, "update_media", "hashed_id") };
      }
      default:
        throw notFound(`Unknown Wistia tool: ${name}`);
    }
  }

  return { probe, invoke };
}
