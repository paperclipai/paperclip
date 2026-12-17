import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import { CHARTMOGUL_API_URL, chartmogulOperations } from "./catalog.js";

export {
  CHARTMOGUL_API_URL,
  CHARTMOGUL_METHOD,
  CHARTMOGUL_TOOLS,
  chartmogulRisk,
  isChartMogulConnection,
  isCurrentChartMogulCatalogEntry,
} from "./catalog.js";

export type ChartMogulRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function redactSecrets(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") {
    let out = value;
    for (const secret of secrets) {
      if (secret) out = out.split(secret).join("[REDACTED]");
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactSecrets(v, secrets)]),
    );
  }
  return value;
}

function requireRecordList(items: unknown[], key: string, message: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const item of items) {
    const obj = record(item);
    if (!obj || typeof obj[key] !== "string" || !obj[key]) {
      throw failure(502, "chartmogul_invalid_response", message);
    }
    out.push(obj);
  }
  return out;
}

function summarizeDataSource(raw: Record<string, unknown>): Record<string, unknown> {
  const row = record(raw) ?? {};
  return {
    uuid: typeof row.uuid === "string" ? row.uuid : null,
    name: typeof row.name === "string" ? row.name : null,
    system: typeof row.system === "string" ? row.system : null,
    status: typeof row.status === "string" ? row.status : null,
    createdAt: typeof row.created_at === "string" ? row.created_at : null,
  };
}

function summarizeCustomer(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  const attrs = record(row.attributes);
  return {
    uuid: typeof row.uuid === "string" ? row.uuid : null,
    externalId: typeof row.external_id === "string" ? row.external_id : null,
    name: typeof row.name === "string" ? row.name : null,
    email: typeof row.email === "string" ? row.email : null,
    company: typeof row.company === "string" ? row.company : null,
    status: typeof row.status === "string" ? row.status : null,
    dataSourceUuid: typeof row.data_source_uuid === "string" ? row.data_source_uuid : null,
    country: typeof row.country === "string" ? row.country : null,
    city: typeof row.city === "string" ? row.city : null,
    mrr: typeof row.mrr === "number" ? row.mrr : null,
    arr: typeof row.arr === "number" ? row.arr : null,
    currency: typeof row.currency === "string" ? row.currency : null,
    tags: Array.isArray(attrs?.tags) ? attrs.tags : [],
  };
}

function summarizePlan(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  return {
    uuid: typeof row.uuid === "string" ? row.uuid : null,
    name: typeof row.name === "string" ? row.name : null,
    intervalCount: typeof row.interval_count === "number" ? row.interval_count : null,
    intervalUnit: typeof row.interval_unit === "string" ? row.interval_unit : null,
    externalId: typeof row.external_id === "string" ? row.external_id : null,
    dataSourceUuid: typeof row.data_source_uuid === "string" ? row.data_source_uuid : null,
  };
}

function summarizeMetricEntry(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  return {
    date: typeof row.date === "string" ? row.date : null,
    mrr: typeof row.mrr === "number" ? row.mrr : null,
    arr: typeof row.arr === "number" ? row.arr : null,
    customers: typeof row.customers === "number" ? row.customers : null,
    customerChurnRate: typeof row["customer-churn-rate"] === "number" ? row["customer-churn-rate"] : null,
    mrrChurnRate: typeof row["mrr-churn-rate"] === "number" ? row["mrr-churn-rate"] : null,
    ltv: typeof row.ltv === "number" ? row.ltv : null,
    arpa: typeof row.arpa === "number" ? row.arpa : null,
    asp: typeof row.asp === "number" ? row.asp : null,
  };
}

export function chartmogulClient(
  headers: Record<string, string>,
  request: ChartMogulRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const { token } = extractBearerAuthorization(headers, {
    code: "chartmogul_credential_missing",
    message: "Reconnect ChartMogul to restore its API key.",
  });
  const basicEncoded = Buffer.from(`${token}:`).toString("base64");
  const secrets = [token, basicEncoded];

  const wireRequest: ChartMogulRequest = (url, init) => {
    const nextHeaders = new Headers(init.headers);
    nextHeaders.set("Authorization", `Basic ${basicEncoded}`);
    return request(url, { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: CHARTMOGUL_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "chartmogul_credential_missing",
        message: "Reconnect ChartMogul to restore its API key.",
      },
      invalidEndpoint: {
        code: "chartmogul_invalid_endpoint",
        message: "Unexpected ChartMogul endpoint.",
      },
      deadlineExceeded: {
        code: "chartmogul_deadline_exceeded",
        message: "The ChartMogul request timed out.",
      },
      inputLimit: {
        code: "chartmogul_input_limit",
        message: "The ChartMogul request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "chartmogul_output_limit",
        message: "ChartMogul returned more than 4 MiB.",
      },
      outcomeUnknown: {
        code: "chartmogul_outcome_unknown",
        transportMessage: () => "ChartMogul did not return a result. Inspect its state before retrying.",
        serverErrorMessage: "ChartMogul reported an error after this write. Inspect its state before retrying.",
        interruptedMessage: "ChartMogul's response was interrupted.",
        unparseableWriteMessage: "ChartMogul returned an unreadable response after the write was submitted.",
      },
      invalidResponse: {
        code: "chartmogul_invalid_response",
        message: "ChartMogul returned an unexpected response.",
      },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        if (status === 401 || status === 403) {
          return failure(status, "chartmogul_unauthorized", "ChartMogul rejected the API key. Check your key permissions and reconnect.");
        }
        if (status === 404) {
          return failure(404, "chartmogul_not_found", "Requested ChartMogul resource was not found.");
        }
        if (status === 429) {
          return failure(429, "chartmogul_rate_limited", "ChartMogul rate limit exceeded. Wait before retrying.");
        }
        return failure(status, "chartmogul_request_failed", "ChartMogul could not complete this operation. Check the arguments and retry.");
      },
    },
  });

  function sanitizeAll<T>(value: T): T {
    return transport.sanitize(redactSecrets(value, secrets)) as T;
  }

  async function getJson(path: string): Promise<unknown> {
    const response = await transport.send({ path, method: "GET" });
    return response.body;
  }

  async function sendWrite(path: string, jsonBody: Record<string, unknown>): Promise<unknown> {
    try {
      const response = await transport.send({ path, method: "POST", jsonBody });
      return response.body;
    } catch (error) {
      if (error instanceof HttpError && error.status === 504) {
        throw failure(
          504,
          "chartmogul_outcome_unknown",
          "ChartMogul timed out after the write was sent. Inspect ChartMogul state before retrying.",
        );
      }
      throw error;
    }
  }

  function queryString(params: Record<string, string | number | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) search.set(key, String(value));
    }
    const encoded = search.toString();
    return encoded ? `?${encoded}` : "";
  }

  async function probe() {
    const data = record(await getJson("/ping"));
    if (!data || data.data !== "pong!") {
      throw failure(502, "chartmogul_invalid_response", "ChartMogul ping did not return pong!");
    }
    return sanitizeAll({
      ok: true,
      keyType: typeof data.key_type === "string" ? data.key_type : null,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = chartmogulOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "chartmogul_tool_not_found", `Unknown ChartMogul tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "chartmogul_arguments_invalid", "Invalid ChartMogul action arguments.");
    const args = record(parsed.data) ?? {};

    let result: unknown;
    switch (name) {
      case "chartmogul_list_data_sources": {
        const data = record(await getJson("/data_sources"));
        if (!data || !Array.isArray(data.data_sources)) {
          throw failure(502, "chartmogul_invalid_response", "ChartMogul returned an unexpected data sources payload.");
        }
        result = {
          dataSources: requireRecordList(
            data.data_sources,
            "uuid",
            "ChartMogul returned an invalid data source entry.",
          ).map(summarizeDataSource),
        };
        break;
      }

      case "chartmogul_list_customers": {
        const qs = queryString({
          data_source_uuid: args.dataSourceUuid as string | undefined,
          status: args.status as string | undefined,
          cursor: args.cursor as string | undefined,
          per_page: args.perPage as number | undefined,
        });
        const data = record(await getJson(`/customers${qs}`));
        if (!data || !Array.isArray(data.entries)) {
          throw failure(502, "chartmogul_invalid_response", "ChartMogul returned an unexpected customers payload.");
        }
        result = {
          customers: requireRecordList(
            data.entries,
            "uuid",
            "ChartMogul returned an invalid customer entry.",
          ).map(summarizeCustomer),
          hasMore: Boolean(data.has_more),
          cursor: typeof data.cursor === "string" ? data.cursor : null,
        };
        break;
      }

      case "chartmogul_get_customer": {
        const uuid = encodeURIComponent(args.uuid as string);
        const data = record(await getJson(`/customers/${uuid}`));
        if (!data || typeof data.uuid !== "string" || !data.uuid) {
          throw failure(502, "chartmogul_invalid_response", "ChartMogul returned an unexpected customer payload.");
        }
        result = summarizeCustomer(data);
        break;
      }

      case "chartmogul_search_customers": {
        const qs = queryString({
          email: args.email as string,
          cursor: args.cursor as string | undefined,
          per_page: args.perPage as number | undefined,
        });
        const data = record(await getJson(`/customers/search${qs}`));
        if (!data || !Array.isArray(data.entries)) {
          throw failure(502, "chartmogul_invalid_response", "ChartMogul returned an unexpected customer search payload.");
        }
        result = {
          customers: requireRecordList(
            data.entries,
            "uuid",
            "ChartMogul returned an invalid customer search entry.",
          ).map(summarizeCustomer),
          hasMore: Boolean(data.has_more),
          cursor: typeof data.cursor === "string" ? data.cursor : null,
        };
        break;
      }

      case "chartmogul_list_plans": {
        const qs = queryString({
          data_source_uuid: args.dataSourceUuid as string | undefined,
          cursor: args.cursor as string | undefined,
          per_page: args.perPage as number | undefined,
        });
        const data = record(await getJson(`/plans${qs}`));
        if (!data || !Array.isArray(data.plans)) {
          throw failure(502, "chartmogul_invalid_response", "ChartMogul returned an unexpected plans payload.");
        }
        result = {
          plans: requireRecordList(
            data.plans,
            "uuid",
            "ChartMogul returned an invalid plan entry.",
          ).map(summarizePlan),
          hasMore: Boolean(data.has_more),
          cursor: typeof data.cursor === "string" ? data.cursor : null,
        };
        break;
      }

      case "chartmogul_get_all_metrics": {
        const qs = queryString({
          "start-date": args.startDate as string,
          "end-date": args.endDate as string,
          interval: (args.interval as string | undefined) ?? "month",
          geo: args.geo as string | undefined,
          plans: args.plans as string | undefined,
        });
        const data = record(await getJson(`/metrics/all${qs}`));
        if (!data || !Array.isArray(data.entries)) {
          throw failure(502, "chartmogul_invalid_response", "ChartMogul returned an unexpected metrics payload.");
        }
        result = {
          entries: requireRecordList(
            data.entries,
            "date",
            "ChartMogul returned an invalid metrics entry.",
          ).map(summarizeMetricEntry),
        };
        break;
      }

      case "chartmogul_create_customer": {
        const payload: Record<string, unknown> = {
          data_source_uuid: args.dataSourceUuid,
          external_id: args.externalId,
          name: args.name,
        };
        if (args.email !== undefined) payload.email = args.email;
        if (args.company !== undefined) payload.company = args.company;
        if (args.country !== undefined) payload.country = args.country;
        if (args.city !== undefined) payload.city = args.city;
        const data = record(await sendWrite("/customers", payload));
        if (!data || typeof data.uuid !== "string" || !data.uuid) {
          throw failure(
            502,
            "chartmogul_outcome_unknown",
            "ChartMogul returned an incomplete customer creation response. Inspect customers before retrying.",
          );
        }
        result = summarizeCustomer(data);
        break;
      }

      case "chartmogul_add_customer_tags": {
        const uuid = encodeURIComponent(args.uuid as string);
        const data = record(await sendWrite(`/customers/${uuid}/attributes/tags`, { tags: args.tags }));
        if (!data || !Array.isArray(data.tags)) {
          throw failure(
            502,
            "chartmogul_outcome_unknown",
            "ChartMogul returned an incomplete tag update response. Inspect customer tags before retrying.",
          );
        }
        result = { uuid: args.uuid, tags: data.tags };
        break;
      }

      default:
        throw failure(404, "chartmogul_tool_not_found", `Unknown ChartMogul tool: ${name}`);
    }

    return sanitizeAll(result);
  }

  return { probe, invoke };
}
