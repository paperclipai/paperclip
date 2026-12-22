import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { PRINTIFY_API_URL, PRINTIFY_TOOL_BY_NAME } from "./catalog.js";
export {
  PRINTIFY_API_URL,
  PRINTIFY_METHOD,
  PRINTIFY_TOOLS,
  isCurrentPrintifyCatalogEntry,
  isPrintifyConnection,
  printifyRisk,
} from "./catalog.js";

export type PrintifyRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function printifyHttpError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(status, "Printify rejected the connected Personal Access Token.", {
      code: "printify_auth_failed",
    });
  }
  if (status === 404) {
    return new HttpError(404, "The requested Printify resource was not found.", {
      code: "printify_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Printify rate limit exceeded. Retry after backing off.", {
      code: "printify_rate_limited",
    });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `Printify rejected the request (HTTP ${status}).`, {
      code: "printify_bad_request",
    });
  }
  return new HttpError(502, `Printify returned an upstream server error (HTTP ${status}).`, {
    code: "printify_upstream_error",
  });
}

function assertObject(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `Printify returned an unexpected non-object payload for ${context}.`, {
      code: "printify_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function assertArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new HttpError(502, `Printify returned an unexpected non-array payload for ${context}.`, {
      code: "printify_invalid_response",
    });
  }
  return value;
}

function assertPaged(value: unknown, context: string): Record<string, unknown> {
  const obj = assertObject(value, context);
  if (!Array.isArray(obj.data)) {
    throw new HttpError(502, `Printify returned an unexpected non-array data field for ${context}.`, {
      code: "printify_invalid_response",
    });
  }
  return obj;
}

export function printifyClient(
  headers: Record<string, string>,
  request: PrintifyRequest,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  deadlineAt: number = Date.now() + DEFAULT_TIMEOUT_MS,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: PRINTIFY_API_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "printify_credential_missing",
        message: "Printify connection is missing a valid Bearer Personal Access Token.",
      },
      invalidEndpoint: {
        code: "printify_invalid_endpoint",
        message: "Printify request path escaped the pinned api.printify.com/v1 endpoint.",
      },
      deadlineExceeded: {
        code: "printify_deadline_exceeded",
        message: "Printify request exceeded the 30-second deadline.",
      },
      inputLimit: {
        code: "printify_input_limit",
        message: "Printify request body exceeded the allowed size limit.",
      },
      outputLimit: {
        code: "printify_output_limit",
        message: "Printify response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "printify_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Printify write outcome is unknown after a transport error. Inspect printify_list_products before retrying."
            : "Printify request failed due to a network transport error.",
        serverErrorMessage:
          "Printify returned a 5xx response during a write. Inspect printify_list_products before retrying.",
        interruptedMessage:
          "Printify write was interrupted before completion. Inspect printify_list_products before retrying.",
        unparseableWriteMessage:
          "Printify write returned an unparseable response. Inspect printify_list_products before retrying.",
      },
      invalidResponse: {
        code: "printify_invalid_response",
        message: "Printify returned an invalid JSON response.",
      },
      httpError: printifyHttpError,
    },
  });

  return {
    async probe() {
      const res = await transport.send({ path: "/shops.json", method: "GET" });
      const shops = assertArray(res.body, "shops");
      return { ok: true, shopCount: shops.length };
    },
    async invoke(toolName: string, args: unknown) {
      const op = PRINTIFY_TOOL_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown Printify tool: ${toolName}`, {
          code: "printify_unknown_tool",
        });
      }
      const parsed = op.schema.safeParse(args ?? {});
      if (!parsed.success) {
        throw new HttpError(400, `Invalid arguments for ${toolName}: ${parsed.error.message}`, {
          code: "printify_invalid_arguments",
        });
      }
      const input = parsed.data as Record<string, unknown>;

      switch (toolName) {
        case "printify_list_shops": {
          const res = await transport.send({ path: "/shops.json", method: "GET" });
          const shops = assertArray(res.body, "list_shops");
          return transport.sanitize({ shops, count: shops.length });
        }
        case "printify_list_products": {
          const query: Record<string, unknown> = {};
          if (input.limit !== undefined) query.limit = input.limit;
          if (input.page !== undefined) query.page = input.page;
          const res = await transport.send({
            path: `/shops/${input.shopId}/products.json`,
            method: "GET",
            query,
          });
          const paged = assertPaged(res.body, "list_products");
          return transport.sanitize({
            products: paged.data,
            total: paged.total ?? (paged.data as unknown[]).length,
            currentPage: paged.current_page ?? 1,
            lastPage: paged.last_page ?? 1,
          });
        }
        case "printify_get_product": {
          const productId = encodeURIComponent(String(input.productId));
          const res = await transport.send({
            path: `/shops/${input.shopId}/products/${productId}.json`,
            method: "GET",
          });
          return transport.sanitize(assertObject(res.body, "get_product"));
        }
        case "printify_list_orders": {
          const query: Record<string, unknown> = {};
          if (input.limit !== undefined) query.limit = input.limit;
          if (input.page !== undefined) query.page = input.page;
          if (input.status !== undefined) query.status = input.status;
          const res = await transport.send({
            path: `/shops/${input.shopId}/orders.json`,
            method: "GET",
            query,
          });
          const paged = assertPaged(res.body, "list_orders");
          return transport.sanitize({
            orders: paged.data,
            total: paged.total ?? (paged.data as unknown[]).length,
            currentPage: paged.current_page ?? 1,
            lastPage: paged.last_page ?? 1,
          });
        }
        case "printify_get_order": {
          const orderId = encodeURIComponent(String(input.orderId));
          const res = await transport.send({
            path: `/shops/${input.shopId}/orders/${orderId}.json`,
            method: "GET",
          });
          return transport.sanitize(assertObject(res.body, "get_order"));
        }
        case "printify_list_print_providers": {
          const res = await transport.send({ path: "/catalog/print_providers.json", method: "GET" });
          const providers = assertArray(res.body, "list_print_providers");
          return transport.sanitize({ printProviders: providers, count: providers.length });
        }
        case "printify_get_blueprint": {
          const res = await transport.send({
            path: `/catalog/blueprints/${input.blueprintId}.json`,
            method: "GET",
          });
          return transport.sanitize(assertObject(res.body, "get_blueprint"));
        }
        case "printify_create_product": {
          const variants = (input.variants as Array<{ id: number; price: number; isEnabled?: boolean }>).map(
            (v) => ({
              id: v.id,
              price: v.price,
              ...(v.isEnabled !== undefined ? { is_enabled: v.isEnabled } : {}),
            }),
          );
          const res = await transport.send({
            path: `/shops/${input.shopId}/products.json`,
            method: "POST",
            jsonBody: {
              title: input.title,
              description: input.description,
              blueprint_id: input.blueprintId,
              print_provider_id: input.printProviderId,
              variants,
              print_areas: input.printAreas,
            },
          });
          const created =
            res.body && typeof res.body === "object" && !Array.isArray(res.body)
              ? (res.body as Record<string, unknown>)
              : null;
          if (!created || typeof created.id !== "string" || created.id.length === 0) {
            throw new HttpError(
              502,
              "Printify create_product succeeded without returning a product id; inspect printify_list_products before retrying.",
              { code: "printify_outcome_unknown" },
            );
          }
          return transport.sanitize(created);
        }
        case "printify_publish_product": {
          const productId = encodeURIComponent(String(input.productId));
          const res = await transport.send({
            path: `/shops/${input.shopId}/products/${productId}/publish.json`,
            method: "POST",
            jsonBody: {
              title: input.title ?? true,
              description: input.description ?? true,
              images: input.images ?? true,
              variants: input.variants ?? true,
              tags: input.tags ?? true,
            },
          });
          return transport.sanitize({
            published: true,
            productId: String(input.productId),
            response: res.body ?? null,
          });
        }
        default:
          throw new HttpError(404, `Unknown Printify tool: ${toolName}`, {
            code: "printify_unknown_tool",
          });
      }
    },
  };
}
