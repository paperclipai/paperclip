import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { SHIPPO_API_URL } from "./catalog.js";

export {
  SHIPPO_API_URL,
  SHIPPO_METHOD,
  SHIPPO_TOOLS,
  SHIPPO_CATALOG_TOOLS,
  shippoRisk,
  isShippoConnection,
  isCurrentShippoCatalogEntry,
} from "./catalog.js";

export type ShippoRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const OBJECT_ID_RE = /^[a-fA-F0-9]{32}$/;
const CARRIER_RE = /^[a-z0-9_-]{2,64}$/;
const TRACKING_RE = /^[A-Za-z0-9_-]{3,128}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const DISTANCE_UNITS = new Set(["cm", "in", "ft", "mm", "m", "yd"]);
const MASS_UNITS = new Set(["g", "oz", "lb", "kg"]);

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function assertPlainObject(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw failure(422, "shippo_invalid_input", "Tool parameters must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw failure(422, "shippo_invalid_input", `Unknown parameter '${key}'.`);
    }
  }
  return obj;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw failure(422, "shippo_invalid_input", `${field} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requireNonEmptyString(value, field);
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw failure(422, "shippo_invalid_input", `${field} must be a string.`);
  }
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw failure(422, "shippo_invalid_input", `${field} must be a boolean.`);
  }
  return value;
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw failure(422, "shippo_invalid_input", `${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function requireObjectId(value: unknown, field: string): string {
  const s = requireNonEmptyString(value, field);
  if (!OBJECT_ID_RE.test(s)) {
    throw failure(422, "shippo_invalid_input", `${field} must be a 32-character hexadecimal Shippo object_id.`);
  }
  return s;
}

function requireCarrier(value: unknown, field: string): string {
  const s = requireNonEmptyString(value, field);
  if (!CARRIER_RE.test(s)) {
    throw failure(422, "shippo_invalid_input", `${field} must be a valid Shippo carrier token (lowercase letters, digits, underscores, or hyphens).`);
  }
  return s;
}

function requirePositiveNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw failure(422, "shippo_invalid_input", `${field} must be a positive number.`);
  }
  return value;
}

function parseParcels(value: unknown): Array<string | Record<string, string>> {
  if (!Array.isArray(value) || value.length < 1 || value.length > 25) {
    throw failure(422, "shippo_invalid_input", "parcels must be a non-empty array of 1 to 25 parcel IDs or parcel objects.");
  }
  return value.map((item, idx) => {
    if (typeof item === "string") {
      return requireObjectId(item, `parcels[${idx}]`);
    }
    const obj = assertPlainObject(item, ["length", "width", "height", "distanceUnit", "weight", "massUnit"]);
    const length = requirePositiveNumber(obj.length, `parcels[${idx}].length`);
    const width = requirePositiveNumber(obj.width, `parcels[${idx}].width`);
    const height = requirePositiveNumber(obj.height, `parcels[${idx}].height`);
    const weight = requirePositiveNumber(obj.weight, `parcels[${idx}].weight`);
    const distanceUnit = requireNonEmptyString(obj.distanceUnit, `parcels[${idx}].distanceUnit`);
    if (!DISTANCE_UNITS.has(distanceUnit)) {
      throw failure(422, "shippo_invalid_input", `parcels[${idx}].distanceUnit must be one of cm, in, ft, mm, m, yd.`);
    }
    const massUnit = requireNonEmptyString(obj.massUnit, `parcels[${idx}].massUnit`);
    if (!MASS_UNITS.has(massUnit)) {
      throw failure(422, "shippo_invalid_input", `parcels[${idx}].massUnit must be one of g, oz, lb, kg.`);
    }
    return {
      length: String(length),
      width: String(width),
      height: String(height),
      distance_unit: distanceUnit,
      weight: String(weight),
      mass_unit: massUnit,
    };
  });
}

function extractApiToken(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "authorization" && v.trim()) {
      return v.trim().replace(/^(?:Bearer|ShippoToken)\s+/i, "").trim();
    }
    if ((lower === "x-api-key" || lower === "x-shippo-token") && v.trim()) {
      return v.trim();
    }
  }
  return "";
}

function summarizeAddress(raw: unknown) {
  const a = record(raw);
  return {
    objectId: typeof a.object_id === "string" ? a.object_id : null,
    name: typeof a.name === "string" ? a.name : null,
    company: typeof a.company === "string" ? a.company : null,
    street1: typeof a.street1 === "string" ? a.street1 : null,
    street2: typeof a.street2 === "string" ? a.street2 : null,
    city: typeof a.city === "string" ? a.city : null,
    state: typeof a.state === "string" ? a.state : null,
    zip: typeof a.zip === "string" ? a.zip : null,
    country: typeof a.country === "string" ? a.country : null,
    phone: typeof a.phone === "string" ? a.phone : null,
    email: typeof a.email === "string" ? a.email : null,
    isComplete: typeof a.is_complete === "boolean" ? a.is_complete : null,
    isResidential: typeof a.is_residential === "boolean" ? a.is_residential : null,
    test: typeof a.test === "boolean" ? a.test : null,
    createdAt: typeof a.object_created === "string" ? a.object_created : null,
    updatedAt: typeof a.object_updated === "string" ? a.object_updated : null,
  };
}

function summarizeRate(raw: unknown) {
  const r = record(raw);
  const servicelevel = record(r.servicelevel);
  return {
    objectId: typeof r.object_id === "string" ? r.object_id : null,
    provider: typeof r.provider === "string" ? r.provider : null,
    serviceLevel: typeof servicelevel.name === "string" ? servicelevel.name : null,
    amount: typeof r.amount === "string" ? r.amount : null,
    currency: typeof r.currency === "string" ? r.currency : null,
    estimatedDays: typeof r.estimated_days === "number" ? r.estimated_days : null,
  };
}

function summarizeShipment(raw: unknown) {
  const s = record(raw);
  const rates = Array.isArray(s.rates) ? s.rates.map(summarizeRate) : [];
  return {
    objectId: typeof s.object_id === "string" ? s.object_id : null,
    status: typeof s.status === "string" ? s.status : null,
    addressFrom: summarizeAddress(s.address_from),
    addressTo: summarizeAddress(s.address_to),
    rateCount: rates.length,
    rates: rates.slice(0, 10),
    test: typeof s.test === "boolean" ? s.test : null,
    metadata: typeof s.metadata === "string" ? s.metadata : null,
    createdAt: typeof s.object_created === "string" ? s.object_created : null,
  };
}

function summarizeTransaction(raw: unknown) {
  const t = record(raw);
  return {
    objectId: typeof t.object_id === "string" ? t.object_id : null,
    status: typeof t.status === "string" ? t.status : null,
    trackingNumber: typeof t.tracking_number === "string" ? t.tracking_number : null,
    trackingStatus: typeof t.tracking_status === "string" ? t.tracking_status : null,
    trackingUrlProvider: typeof t.tracking_url_provider === "string" ? t.tracking_url_provider : null,
    labelUrl: typeof t.label_url === "string" ? t.label_url : null,
    rate: typeof t.rate === "string" ? t.rate : null,
    test: typeof t.test === "boolean" ? t.test : null,
    createdAt: typeof t.object_created === "string" ? t.object_created : null,
  };
}

function summarizeCarrierAccount(raw: unknown) {
  const c = record(raw);
  return {
    objectId: typeof c.object_id === "string" ? c.object_id : null,
    carrier: typeof c.carrier === "string" ? c.carrier : null,
    carrierName: typeof c.carrier_name === "string" ? c.carrier_name : null,
    accountId: typeof c.account_id === "string" ? c.account_id : null,
    active: typeof c.active === "boolean" ? c.active : null,
    isShippoAccount: typeof c.is_shippo_account === "boolean" ? c.is_shippo_account : null,
    test: typeof c.test === "boolean" ? c.test : null,
  };
}

function summarizeTracking(raw: unknown) {
  const t = record(raw);
  const status = record(t.tracking_status);
  const history = Array.isArray(t.tracking_history)
    ? t.tracking_history.slice(0, 10).map((ev) => {
        const e = record(ev);
        const loc = record(e.location);
        return {
          status: typeof e.status === "string" ? e.status : null,
          statusDetails: typeof e.status_details === "string" ? e.status_details : null,
          statusDate: typeof e.status_date === "string" ? e.status_date : null,
          city: typeof loc.city === "string" ? loc.city : null,
          state: typeof loc.state === "string" ? loc.state : null,
          country: typeof loc.country === "string" ? loc.country : null,
        };
      })
    : [];
  return {
    carrier: typeof t.carrier === "string" ? t.carrier : null,
    trackingNumber: typeof t.tracking_number === "string" ? t.tracking_number : null,
    eta: typeof t.eta === "string" ? t.eta : null,
    status: typeof status.status === "string" ? status.status : null,
    statusDetails: typeof status.status_details === "string" ? status.status_details : null,
    statusDate: typeof status.status_date === "string" ? status.status_date : null,
    historyCount: Array.isArray(t.tracking_history) ? t.tracking_history.length : 0,
    recentEvents: history,
  };
}

export function shippoClient(
  headers: Record<string, string>,
  request: ShippoRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const token = extractApiToken(headers);

  // Shippo API requires `Authorization: ShippoToken <token>`.
  // Pass `Bearer <token>` into createGovernedRestTransport for secret redaction,
  // then rewrite the wire header to `ShippoToken <token>`.
  const shippoRequest: ShippoRequest = (url, init) => {
    const outgoing: Record<string, string> = {};
    if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (k.toLowerCase() !== "authorization") outgoing[k] = v;
      }
    }
    outgoing.Authorization = `ShippoToken ${token}`;
    return request(url, { ...init, headers: outgoing });
  };

  const transport = createGovernedRestTransport({
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    request: shippoRequest,
    baseUrl: SHIPPO_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "shippo_credential_missing",
        message: "Shippo API token is missing. Reconnect Shippo with a valid API token.",
      },
      invalidEndpoint: {
        code: "shippo_invalid_endpoint",
        message: "Unexpected Shippo API endpoint.",
      },
      deadlineExceeded: {
        code: "shippo_deadline_exceeded",
        message: "The Shippo request timed out.",
      },
      inputLimit: {
        code: "shippo_input_limit",
        message: "The Shippo request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "shippo_output_limit",
        message: "Shippo response exceeded 4 MiB. Pass a smaller results page size.",
      },
      outcomeUnknown: {
        code: "shippo_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Shippo did not confirm the write. Call shippo_list_addresses or shippo_list_shipments before retrying."
            : "Shippo did not return a result.",
        serverErrorMessage:
          "Shippo reported a server error during a write. Call shippo_list_addresses or shippo_list_shipments before retrying.",
        interruptedMessage:
          "Shippo response was interrupted. Inspect existing resources before retrying writes.",
        unparseableWriteMessage:
          "Shippo returned an unreadable write response. Inspect existing resources before retrying.",
      },
      invalidResponse: {
        code: "shippo_invalid_response",
        message: "Shippo returned an unreadable JSON response.",
      },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(status, "shippo_unauthorized", "Shippo rejected the API token.");
        }
        if (status === 404) return failure(404, "shippo_not_found", "Shippo resource was not found.");
        if (status === 429) return failure(429, "shippo_rate_limited", "Shippo rate limit exceeded.");
        if (status === 400 || status === 422) {
          return failure(status, "shippo_bad_request", "Shippo rejected the request parameters.");
        }
        return failure(status >= 500 ? 502 : status, "shippo_http_error", `Shippo returned HTTP ${status}.`);
      },
    },
  });

  async function probe() {
    const res = await transport.send({ path: "/addresses/", method: "GET", query: { results: 1 } });
    const results = record(res.body).results;
    if (!Array.isArray(results)) {
      throw failure(502, "shippo_invalid_response", "Invalid Shippo addresses probe response.");
    }
    return transport.sanitize({
      connected: true,
      sampleAddressCount: results.length,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    let result: unknown;

    switch (name) {
      case "shippo_list_addresses": {
        const args = assertPlainObject(parameters, ["page", "results"]);
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const results = optionalInt(args.results, "results", 1, 100) ?? 25;
        const res = await transport.send({ path: "/addresses/", method: "GET", query: { page, results } });
        const body = record(res.body);
        if (!Array.isArray(body.results)) {
          throw failure(502, "shippo_invalid_response", "Invalid Shippo addresses list.");
        }
        result = {
          page,
          results,
          hasNext: typeof body.next === "string" && body.next.length > 0,
          count: body.results.length,
          addresses: body.results.map(summarizeAddress),
        };
        break;
      }

      case "shippo_get_address": {
        const args = assertPlainObject(parameters, ["addressId"]);
        const addressId = requireObjectId(args.addressId, "addressId");
        const res = await transport.send({ path: `/addresses/${addressId}`, method: "GET" });
        const address = record(res.body);
        if (typeof address.object_id !== "string" || !address.object_id) {
          throw failure(502, "shippo_invalid_response", "Invalid Shippo address payload.");
        }
        result = {
          ...summarizeAddress(address),
          validationResults: address.validation_results && typeof address.validation_results === "object"
            ? address.validation_results
            : null,
        };
        break;
      }

      case "shippo_list_shipments": {
        const args = assertPlainObject(parameters, ["page", "results"]);
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const results = optionalInt(args.results, "results", 1, 100) ?? 25;
        const res = await transport.send({ path: "/shipments/", method: "GET", query: { page, results } });
        const body = record(res.body);
        if (!Array.isArray(body.results)) {
          throw failure(502, "shippo_invalid_response", "Invalid Shippo shipments list.");
        }
        result = {
          page,
          results,
          hasNext: typeof body.next === "string" && body.next.length > 0,
          count: body.results.length,
          shipments: body.results.map(summarizeShipment),
        };
        break;
      }

      case "shippo_list_transactions": {
        const args = assertPlainObject(parameters, ["page", "results"]);
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const results = optionalInt(args.results, "results", 1, 100) ?? 25;
        const res = await transport.send({ path: "/transactions/", method: "GET", query: { page, results } });
        const body = record(res.body);
        if (!Array.isArray(body.results)) {
          throw failure(502, "shippo_invalid_response", "Invalid Shippo transactions list.");
        }
        result = {
          page,
          results,
          hasNext: typeof body.next === "string" && body.next.length > 0,
          count: body.results.length,
          transactions: body.results.map(summarizeTransaction),
        };
        break;
      }

      case "shippo_list_carrier_accounts": {
        const args = assertPlainObject(parameters, ["carrier", "page", "results"]);
        const carrier = args.carrier !== undefined ? requireCarrier(args.carrier, "carrier") : undefined;
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const results = optionalInt(args.results, "results", 1, 100) ?? 25;
        const res = await transport.send({
          path: "/carrier_accounts/",
          method: "GET",
          query: { carrier, page, results },
        });
        const body = record(res.body);
        if (!Array.isArray(body.results)) {
          throw failure(502, "shippo_invalid_response", "Invalid Shippo carrier accounts list.");
        }
        result = {
          page,
          results,
          hasNext: typeof body.next === "string" && body.next.length > 0,
          count: body.results.length,
          carrierAccounts: body.results.map(summarizeCarrierAccount),
        };
        break;
      }

      case "shippo_get_tracking_status": {
        const args = assertPlainObject(parameters, ["carrier", "trackingNumber"]);
        const carrier = requireCarrier(args.carrier, "carrier");
        const trackingNumber = requireNonEmptyString(args.trackingNumber, "trackingNumber");
        if (!TRACKING_RE.test(trackingNumber)) {
          throw failure(422, "shippo_invalid_input", "trackingNumber must contain only letters, digits, underscores, or hyphens.");
        }
        const res = await transport.send({
          path: `/tracks/${encodeURIComponent(carrier)}/${encodeURIComponent(trackingNumber)}`,
          method: "GET",
        });
        const body = record(res.body);
        if (typeof body.tracking_number !== "string") {
          throw failure(502, "shippo_invalid_response", "Invalid Shippo tracking response.");
        }
        result = summarizeTracking(body);
        break;
      }

      case "shippo_create_address": {
        const args = assertPlainObject(parameters, [
          "name",
          "company",
          "street1",
          "street2",
          "city",
          "state",
          "zip",
          "country",
          "phone",
          "email",
          "isResidential",
          "validate",
          "metadata",
        ]);
        const name = requireNonEmptyString(args.name, "name");
        const street1 = requireNonEmptyString(args.street1, "street1");
        const city = requireNonEmptyString(args.city, "city");
        const state = requireNonEmptyString(args.state, "state");
        const zip = requireNonEmptyString(args.zip, "zip");
        const country = requireNonEmptyString(args.country, "country");
        if (!COUNTRY_RE.test(country)) {
          throw failure(422, "shippo_invalid_input", "country must be an uppercase ISO-3166-1 alpha-2 code (e.g. US).");
        }
        const company = optionalNonEmptyString(args.company, "company");
        const street2 = optionalNonEmptyString(args.street2, "street2");
        const phone = optionalNonEmptyString(args.phone, "phone");
        const email = optionalNonEmptyString(args.email, "email");
        const isResidential = optionalBoolean(args.isResidential, "isResidential");
        const validate = optionalBoolean(args.validate, "validate");
        const metadata = optionalString(args.metadata, "metadata");

        const body: Record<string, unknown> = { name, street1, city, state, zip, country };
        if (company !== undefined) body.company = company;
        if (street2 !== undefined) body.street2 = street2;
        if (phone !== undefined) body.phone = phone;
        if (email !== undefined) body.email = email;
        if (isResidential !== undefined) body.is_residential = isResidential;
        if (validate !== undefined) body.validate = validate;
        if (metadata !== undefined) body.metadata = metadata;

        const res = await transport.send({ path: "/addresses/", method: "POST", jsonBody: body });
        const created = record(res.body);
        if (typeof created.object_id !== "string" || !created.object_id) {
          throw failure(
            502,
            "shippo_outcome_unknown",
            "Shippo returned an incomplete create_address response without object_id. Call shippo_list_addresses before retrying.",
          );
        }
        result = summarizeAddress(created);
        break;
      }

      case "shippo_create_shipment": {
        const args = assertPlainObject(parameters, ["addressFrom", "addressTo", "parcels", "async", "metadata"]);
        const addressFrom = requireObjectId(args.addressFrom, "addressFrom");
        const addressTo = requireObjectId(args.addressTo, "addressTo");
        const parcels = parseParcels(args.parcels);
        const asyncFlag = optionalBoolean(args.async, "async") ?? false;
        const metadata = optionalString(args.metadata, "metadata");

        const body: Record<string, unknown> = {
          address_from: addressFrom,
          address_to: addressTo,
          parcels,
          async: asyncFlag,
        };
        if (metadata !== undefined) body.metadata = metadata;

        const res = await transport.send({ path: "/shipments/", method: "POST", jsonBody: body });
        const created = record(res.body);
        if (typeof created.object_id !== "string" || !created.object_id) {
          throw failure(
            502,
            "shippo_outcome_unknown",
            "Shippo returned an incomplete create_shipment response without object_id. Call shippo_list_shipments before retrying.",
          );
        }
        result = summarizeShipment(created);
        break;
      }

      default:
        throw failure(404, "shippo_unknown_tool", `Unknown Shippo tool '${name}'.`);
    }

    return transport.sanitize(result);
  }

  return { probe, invoke };
}
