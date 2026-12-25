import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { REBRANDLY_API_URL, rebrandlyOperations } from "./catalog.js";
export { REBRANDLY_API_URL, REBRANDLY_METHOD, REBRANDLY_TOOLS, isCurrentRebrandlyCatalogEntry, isRebrandlyConnection, rebrandlyRisk } from "./catalog.js";

export type RebrandlyRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));
const compact = (obj: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));

const linkFields = [
  "id", "title", "slashtag", "destination", "shortUrl", "status",
  "clicks", "isPublic", "favourite", "createdAt", "updatedAt", "domainName",
];
const domainFields = ["id", "fullName", "topLevelDomain", "type", "active", "createdAt", "updatedAt"];
const workspaceFields = ["id", "name", "links", "teammates", "domains", "createdAt", "updatedAt"];

function projectLink(raw: unknown): Record<string, unknown> {
  const item = record(raw);
  const domain = record(item.domain);
  return {
    ...pick(item, linkFields),
    domain: domain.id || domain.fullName ? pick(domain, ["id", "fullName"]) : undefined,
  };
}

export function rebrandlyClient(
  headers: Record<string, string>,
  request: RebrandlyRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const wireRequest: RebrandlyRequest = (url, init) => {
    const nextHeaders = new Headers(init.headers);
    const auth = nextHeaders.get("authorization");
    if (auth?.startsWith("Bearer ")) {
      nextHeaders.delete("authorization");
      nextHeaders.set("apikey", auth.slice(7));
    }
    return request(url, { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: REBRANDLY_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "rebrandly_credential_missing",
        message: "Reconnect Rebrandly to restore its API key.",
      },
      invalidEndpoint: { code: "rebrandly_invalid_endpoint", message: "Unexpected Rebrandly endpoint." },
      deadlineExceeded: { code: "rebrandly_deadline_exceeded", message: "The Rebrandly request timed out." },
      inputLimit: { code: "rebrandly_input_limit", message: "The Rebrandly request exceeds 4 MiB." },
      outputLimit: { code: "rebrandly_output_limit", message: "Rebrandly's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "rebrandly_outcome_unknown",
        transportMessage: () => "Rebrandly did not return a result. Inspect existing links before retrying to avoid duplicates.",
        serverErrorMessage: "Rebrandly reported an upstream error after this write. Inspect existing links before retrying.",
        interruptedMessage: "Rebrandly's response was interrupted. Inspect existing links before retrying.",
        unparseableWriteMessage: "Rebrandly returned an unreadable response after the write was submitted. Inspect existing links before retrying.",
      },
      invalidResponse: { code: "rebrandly_invalid_response", message: "Rebrandly returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "rebrandly_request_failed",
          status === 401 || status === 403
            ? "Rebrandly denied access. Check your API key and workspace permissions, then reconnect."
            : status === 429
              ? "Rebrandly rate limited this request. Wait before retrying."
              : status === 409
                ? "Rebrandly rejected the request because the slashtag or resource already exists."
                : "Rebrandly could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function sendWrite(path: string, jsonBody: Record<string, unknown>): Promise<Record<string, unknown>> {
    try {
      const response = await transport.send({ path, method: "POST", jsonBody });
      const body = record(response.body);
      if (typeof body.id !== "string" || !body.id.trim()) {
        throw failure(
          502,
          "rebrandly_outcome_unknown",
          "Rebrandly did not confirm the written link ID. Inspect existing links before retrying.",
        );
      }
      return body;
    } catch (err) {
      if (err instanceof HttpError && err.status === 504) {
        throw failure(
          504,
          "rebrandly_outcome_unknown",
          "The Rebrandly write request timed out before confirmation. Inspect existing links before retrying to avoid duplicates.",
        );
      }
      throw err;
    }
  }

  async function probe() {
    const response = await transport.send({ path: "/account", method: "GET" });
    const account = record(response.body);
    if (typeof account.id !== "string" || !account.id) {
      throw failure(502, "rebrandly_invalid_response", "Rebrandly did not return a valid account profile.");
    }
    const sub = record(account.subscription);
    return sanitize({
      ...pick(account, ["id", "username", "email", "fullName", "createdAt"]),
      subscription: sub.category || sub.status ? pick(sub, ["id", "category", "status"]) : undefined,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = rebrandlyOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "rebrandly_tool_not_found", "Rebrandly action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "rebrandly_arguments_invalid", "Invalid Rebrandly action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "rebrandly_get_account":
        return probe();
      case "rebrandly_list_links": {
        const query = compact({
          "domain.id": args.domainId,
          "domain.fullName": args.domainFullName,
          slashtag: args.slashtag,
          orderBy: args.orderBy,
          orderDir: args.orderDir,
          last: args.last,
          limit: args.limit,
        });
        const response = await transport.send({ path: "/links", method: "GET", query });
        if (!Array.isArray(response.body)) {
          throw failure(502, "rebrandly_invalid_response", "Rebrandly did not return a valid links array.");
        }
        result = { links: response.body.map(projectLink) };
        break;
      }
      case "rebrandly_get_link": {
        const response = await transport.send({ path: `/links/${encodeURIComponent(String(args.linkId))}`, method: "GET" });
        const link = record(response.body);
        if (typeof link.id !== "string" || !link.id) {
          throw failure(502, "rebrandly_invalid_response", "Rebrandly did not return a valid link object.");
        }
        result = projectLink(link);
        break;
      }
      case "rebrandly_count_links": {
        const query = compact({
          "domain.id": args.domainId,
          favourite: args.favourite,
        });
        const response = await transport.send({ path: "/links/count", method: "GET", query });
        const body = record(response.body);
        if (typeof body.count !== "number") {
          throw failure(502, "rebrandly_invalid_response", "Rebrandly did not return a valid link count.");
        }
        result = { count: body.count };
        break;
      }
      case "rebrandly_list_domains": {
        const query = compact({ active: args.active, last: args.last, limit: args.limit });
        const response = await transport.send({ path: "/domains", method: "GET", query });
        if (!Array.isArray(response.body)) {
          throw failure(502, "rebrandly_invalid_response", "Rebrandly did not return a valid domains array.");
        }
        result = { domains: response.body.map(item => pick(item, domainFields)) };
        break;
      }
      case "rebrandly_list_workspaces": {
        const query = compact({ last: args.last, limit: args.limit });
        const response = await transport.send({ path: "/workspaces", method: "GET", query });
        if (!Array.isArray(response.body)) {
          throw failure(502, "rebrandly_invalid_response", "Rebrandly did not return a valid workspaces array.");
        }
        result = { workspaces: response.body.map(item => pick(item, workspaceFields)) };
        break;
      }
      case "rebrandly_create_link": {
        const domain = compact({ id: args.domainId, fullName: args.domainFullName });
        const payload = compact({
          destination: args.destination,
          title: args.title,
          slashtag: args.slashtag,
          domain: Object.keys(domain).length > 0 ? domain : undefined,
        });
        const created = await sendWrite("/links", payload);
        result = projectLink(created);
        break;
      }
      case "rebrandly_update_link": {
        const payload = compact({
          title: args.title,
          destination: args.destination,
          favourite: args.favourite,
        });
        const updated = await sendWrite(`/links/${encodeURIComponent(String(args.linkId))}`, payload);
        result = projectLink(updated);
        break;
      }
      default:
        throw failure(404, "rebrandly_tool_not_found", "Rebrandly action not found.");
    }
    return sanitize(result);
  }

  return { probe, invoke };
}
