import { randomUUID } from "node:crypto";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { IPINFO_API_URL, ipinfoOperations } from "./catalog.js";
export {
  IPINFO_API_URL,
  IPINFO_METHOD,
  IPINFO_TOOLS,
  ipinfoRisk,
  isCurrentIpinfoCatalogEntry,
  isIpinfoConnection,
} from "./catalog.js";

export type IpinfoRequest = GovernedRestRequest;
const MAX_BYTES = 4 * 1024 * 1024;
const READ_POST_HEADER = "x-paperclip-ipinfo-post-id";
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const record = (value: unknown): Record<string, unknown> => (isPlainObject(value) ? value : {});
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const optionalString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;
const optionalNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const optionalBoolean = (value: unknown): boolean | null =>
  typeof value === "boolean" ? value : null;

function expectObject(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw failure(502, "ipinfo_invalid_response", "IPinfo returned an invalid response.");
  }
  return value;
}

function summarizeAccount(raw: unknown): Record<string, unknown> {
  const item = expectObject(raw);
  const reqs = record(item.requests);
  if (optionalNumber(reqs.limit) === null && optionalNumber(reqs.remaining) === null && !isPlainObject(item.features)) {
    throw failure(502, "ipinfo_invalid_response", "IPinfo returned an invalid account response.");
  }
  return {
    requests: {
      day: optionalNumber(reqs.day),
      month: optionalNumber(reqs.month),
      limit: optionalNumber(reqs.limit),
      remaining: optionalNumber(reqs.remaining),
    },
    features: isPlainObject(item.features) ? item.features : {},
  };
}

function summarizeIpRecord(raw: unknown): Record<string, unknown> {
  const item = expectObject(raw);
  const ip = optionalString(item.ip);
  if (!ip) {
    throw failure(502, "ipinfo_invalid_response", "IPinfo returned an IP record missing the ip field.");
  }
  return {
    ip,
    hostname: optionalString(item.hostname),
    city: optionalString(item.city),
    region: optionalString(item.region),
    country: optionalString(item.country),
    loc: optionalString(item.loc),
    org: optionalString(item.org),
    postal: optionalString(item.postal),
    timezone: optionalString(item.timezone),
    anycast: optionalBoolean(item.anycast),
    bogon: optionalBoolean(item.bogon),
  };
}

export function ipinfoClient(
  headers: Record<string, string>,
  request: IpinfoRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const pendingReadPosts = new Map<string, string>();
  const wrappedRequest: IpinfoRequest = async (url, init) => {
    const reqHeaders = new Headers(init.headers);
    const postId = reqHeaders.get(READ_POST_HEADER);
    if (postId) {
      reqHeaders.delete(READ_POST_HEADER);
      const serialized = pendingReadPosts.get(postId);
      pendingReadPosts.delete(postId);
      reqHeaders.set("Content-Type", "application/json");
      return request(url, {
        ...init,
        method: "POST",
        headers: reqHeaders,
        body: serialized,
      });
    }
    return request(url, init);
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wrappedRequest,
    baseUrl: IPINFO_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: {
      Accept: "application/json",
      "User-Agent": "Paperclip",
    },
    errors: {
      credentialMissing: {
        code: "ipinfo_credential_missing",
        message: "Reconnect IPinfo to restore its API token.",
      },
      invalidEndpoint: {
        code: "ipinfo_invalid_endpoint",
        message: "Unexpected IPinfo endpoint.",
      },
      deadlineExceeded: {
        code: "ipinfo_deadline_exceeded",
        message: "The IPinfo request timed out. Retry when ready.",
      },
      inputLimit: {
        code: "ipinfo_input_limit",
        message: "The IPinfo request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "ipinfo_output_limit",
        message: "IPinfo's response exceeded 4 MiB. Request fewer IP addresses.",
      },
      outcomeUnknown: {
        code: "ipinfo_outcome_unknown",
        transportMessage: () => "IPinfo did not return a result. Retry when ready.",
        serverErrorMessage: "IPinfo reported a server error. Retry when ready.",
        interruptedMessage: "IPinfo's response was interrupted. Retry when ready.",
        unparseableWriteMessage: "IPinfo returned an unreadable response.",
      },
      invalidResponse: {
        code: "ipinfo_invalid_response",
        message: "IPinfo returned an invalid response.",
      },
      httpError: (responseStatus) => {
        const status = [400, 401, 402, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "ipinfo_request_failed",
          status === 401 || status === 403
            ? "IPinfo denied access. Check the API token and reconnect."
            : status === 429
              ? "IPinfo rate limited this request. Wait before retrying."
              : status === 404
                ? "IPinfo could not find the requested record."
                : "IPinfo could not complete this lookup. Check the arguments and retry.",
        );
      },
    },
  });

  return {
    async probe() {
      const res = await transport.send({ method: "GET", path: "/me" });
      const account = summarizeAccount(transport.sanitize(res.body));
      const reqs = record(account.requests);
      return {
        ok: true,
        remaining: optionalNumber(reqs.remaining),
        limit: optionalNumber(reqs.limit),
      };
    },

    async invoke(name: string, parameters: unknown) {
      const op = ipinfoOperations.find((entry) => entry.name === name);
      if (!op) throw failure(404, "ipinfo_unknown_tool", `Unknown IPinfo tool: ${name}`);
      const parsed = op.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        throw failure(400, "ipinfo_invalid_arguments", parsed.error.issues[0]?.message ?? "Invalid arguments.");
      }
      const args = parsed.data as Record<string, unknown>;

      switch (name) {
        case "ipinfo_get_account": {
          const res = await transport.send({ method: "GET", path: "/me" });
          return transport.sanitize(summarizeAccount(res.body));
        }

        case "ipinfo_lookup_ip": {
          const ip = args.ip as string;
          const res = await transport.send({ method: "GET", path: `/${encodeURIComponent(ip)}/json` });
          return transport.sanitize(summarizeIpRecord(res.body));
        }

        case "ipinfo_get_current_ip": {
          const res = await transport.send({ method: "GET", path: "/json" });
          return transport.sanitize(summarizeIpRecord(res.body));
        }

        case "ipinfo_batch_lookup": {
          const ips = args.ips as string[];
          const serialized = JSON.stringify(ips);
          if (Buffer.byteLength(serialized, "utf8") > MAX_BYTES) {
            throw failure(413, "ipinfo_input_limit", "The IPinfo request exceeds 4 MiB.");
          }
          const postId = randomUUID();
          pendingReadPosts.set(postId, serialized);
          try {
            const res = await transport.send({
              method: "GET",
              path: "/batch",
              headers: { [READ_POST_HEADER]: postId },
            });
            const body = expectObject(res.body);
            const results: Record<string, Record<string, unknown>> = {};
            let matchedCount = 0;
            for (const ip of ips) {
              if (ip in body && isPlainObject(body[ip])) {
                results[ip] = summarizeIpRecord(body[ip]);
                matchedCount += 1;
              }
            }
            if (matchedCount === 0) {
              throw failure(502, "ipinfo_invalid_response", "IPinfo batch response did not contain any requested IP records.");
            }
            return transport.sanitize({ count: matchedCount, results });
          } finally {
            pendingReadPosts.delete(postId);
          }
        }

        default:
          throw failure(404, "ipinfo_unknown_tool", `Unknown IPinfo tool: ${name}`);
      }
    },
  };
}
