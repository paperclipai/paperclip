import { z } from "zod";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  GUMROAD_API_URL,
  GUMROAD_METHOD,
  GUMROAD_TOOLS,
  gumroadOperations,
  gumroadRisk,
  isCurrentGumroadCatalogEntry,
} from "./catalog.js";

export { GUMROAD_API_URL, GUMROAD_METHOD, GUMROAD_TOOLS, gumroadRisk, isCurrentGumroadCatalogEntry };

export type GumroadRequest = GovernedRestRequest;

const GUMROAD_BY_NAME = new Map(gumroadOperations.map((op) => [op.name, op]));

export function isGumroadConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  const cfg = connection.config ?? {};
  return (
    connection.transport === "rest_api" &&
    cfg.sourceTemplateKey === "gumroad" &&
    cfg.connectionMethodKey === GUMROAD_METHOD &&
    (cfg.url === undefined || cfg.url === GUMROAD_API_URL || cfg.url === `${GUMROAD_API_URL}/`)
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function gumroadHttpError(status: number): HttpError {
  if (status === 401) {
    return new HttpError(401, "Gumroad rejected the access token. Reconnect Gumroad with a valid token.", {
      code: "gumroad_unauthorized",
    });
  }
  if (status === 403) {
    return new HttpError(403, "Gumroad denied access to this resource.", { code: "gumroad_forbidden" });
  }
  if (status === 404) {
    return new HttpError(404, "Gumroad resource not found.", { code: "gumroad_not_found" });
  }
  if (status === 429) {
    return new HttpError(429, "Gumroad rate limit exceeded; retry shortly.", { code: "gumroad_rate_limited" });
  }
  return new HttpError(502, `Gumroad API request failed with HTTP ${status}.`, { code: "gumroad_upstream_error" });
}

export function gumroadClient(
  headers: Record<string, string>,
  request: GumroadRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const rawAuth = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1] ?? "";
  const token = rawAuth.replace(/^Bearer\s+/i, "").trim();
  const normalizedHeaders: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};

  const transport = createGovernedRestTransport({
    headers: normalizedHeaders,
    request,
    baseUrl: GUMROAD_API_URL,
    maxBytes: 4 * 1024 * 1024,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json" },
    errors: {
      credentialMissing: {
        code: "gumroad_unauthorized",
        message: "Missing Gumroad access token. Reconnect Gumroad with a valid token.",
      },
      invalidEndpoint: {
        code: "gumroad_invalid_endpoint",
        message: "Gumroad request URL must stay on https://api.gumroad.com/v2.",
      },
      deadlineExceeded: {
        code: "gumroad_deadline_exceeded",
        message: "Gumroad request exceeded deadline.",
      },
      inputLimit: {
        code: "gumroad_input_limit",
        message: "Gumroad request body exceeded size limit.",
      },
      outputLimit: {
        code: "gumroad_output_limit",
        message: "Gumroad response exceeded the 4 MiB output limit.",
      },
      outcomeUnknown: {
        code: "gumroad_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Gumroad write request failed in transit; inspect the target product before retrying."
            : "Gumroad request failed in transit.",
        serverErrorMessage: "Gumroad returned a server error during a write; inspect the target product before retrying.",
        interruptedMessage: "Gumroad write response was interrupted; inspect the target product before retrying.",
        unparseableWriteMessage:
          "Gumroad returned an unparseable write response; inspect the target product before retrying.",
      },
      invalidResponse: {
        code: "gumroad_bad_response",
        message: "Gumroad returned an invalid JSON response.",
      },
      httpError: gumroadHttpError,
    },
  });

  async function sendEnvelope(
    method: "GET" | "PUT",
    path: string,
    query?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const res = await transport.send({
      method,
      path,
      ...(query !== undefined ? { query } : {}),
    });
    const sanitized = transport.sanitize(res.body);
    const rec = asRecord(sanitized);
    if (!rec) {
      if (method !== "GET") {
        throw new HttpError(
          502,
          "Gumroad returned an incomplete write response; inspect the target product before retrying.",
          { code: "gumroad_outcome_unknown" },
        );
      }
      throw new HttpError(502, "Gumroad returned an unexpected response envelope.", {
        code: "gumroad_bad_response",
      });
    }
    if (rec.success !== true) {
      const msg = typeof rec.message === "string" && rec.message.trim().length > 0 ? rec.message : "Gumroad request failed.";
      if (method !== "GET") {
        throw new HttpError(
          502,
          `Gumroad did not confirm write success (${msg}); inspect the target product before retrying.`,
          { code: "gumroad_outcome_unknown" },
        );
      }
      throw new HttpError(502, msg, { code: "gumroad_bad_response" });
    }
    return rec;
  }

  function expectArray(value: unknown, label: string): unknown[] {
    if (!Array.isArray(value)) {
      throw new HttpError(502, `Gumroad returned an unexpected ${label} payload.`, {
        code: "gumroad_bad_response",
      });
    }
    return value;
  }

  function expectConfirmedProductWrite(rec: Record<string, unknown>, action: string): Record<string, unknown> {
    const product = asRecord(rec.product);
    if (!product || typeof product.id !== "string" || product.id.trim().length === 0) {
      throw new HttpError(
        502,
        `Gumroad returned an incomplete ${action} response; inspect the target product before retrying.`,
        { code: "gumroad_outcome_unknown" },
      );
    }
    return product;
  }

  return {
    async probe() {
      const rec = await sendEnvelope("GET", "/user");
      const user = asRecord(rec.user);
      if (!user) {
        throw new HttpError(502, "Gumroad returned an unexpected user payload.", {
          code: "gumroad_bad_response",
        });
      }
      return {
        ok: true,
        user: { id: user.id, name: user.name, display_name: user.display_name, url: user.url },
      };
    },

    async invoke(toolName: string, rawArgs: unknown) {
      const op = GUMROAD_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown Gumroad tool: ${toolName}`, { code: "gumroad_unknown_tool" });
      }
      const parsed = (op.schema as z.ZodType).safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new HttpError(422, `Invalid Gumroad arguments (${path}${issue?.message ?? "validation failed"}).`, {
          code: "gumroad_invalid_arguments",
        });
      }
      const args = parsed.data;

      switch (toolName) {
        case "gumroad_get_user": {
          const rec = await sendEnvelope("GET", "/user");
          const user = asRecord(rec.user);
          if (!user) {
            throw new HttpError(502, "Gumroad returned an unexpected user payload.", {
              code: "gumroad_bad_response",
            });
          }
          return { user };
        }
        case "gumroad_list_products": {
          const rec = await sendEnvelope("GET", "/products");
          const products = expectArray(rec.products, "products");
          return { count: products.length, products };
        }
        case "gumroad_get_product": {
          const a = args as { productId: string };
          const rec = await sendEnvelope("GET", `/products/${encodeURIComponent(a.productId)}`);
          const product = asRecord(rec.product);
          if (!product) {
            throw new HttpError(502, "Gumroad returned an unexpected product payload.", {
              code: "gumroad_bad_response",
            });
          }
          return { product };
        }
        case "gumroad_list_offer_codes": {
          const a = args as { productId: string };
          const rec = await sendEnvelope("GET", `/products/${encodeURIComponent(a.productId)}/offer_codes`);
          const offerCodes = expectArray(rec.offer_codes, "offer_codes");
          return { count: offerCodes.length, offerCodes };
        }
        case "gumroad_list_subscribers": {
          const a = args as { productId: string; email?: string };
          const rec = await sendEnvelope(
            "GET",
            `/products/${encodeURIComponent(a.productId)}/subscribers`,
            a.email !== undefined ? { email: a.email } : undefined,
          );
          const subscribers = expectArray(rec.subscribers, "subscribers");
          return { count: subscribers.length, subscribers };
        }
        case "gumroad_list_sales": {
          const a = args as {
            after?: string;
            before?: string;
            productId?: string;
            email?: string;
            pageKey?: string;
          };
          const rec = await sendEnvelope("GET", "/sales", {
            after: a.after,
            before: a.before,
            product_id: a.productId,
            email: a.email,
            page_key: a.pageKey,
          });
          const sales = expectArray(rec.sales, "sales");
          return {
            count: sales.length,
            sales,
            ...(typeof rec.next_page_key === "string" ? { nextPageKey: rec.next_page_key } : {}),
          };
        }
        case "gumroad_enable_product": {
          const a = args as { productId: string };
          const rec = await sendEnvelope("PUT", `/products/${encodeURIComponent(a.productId)}/enable`);
          return { product: expectConfirmedProductWrite(rec, "enable_product") };
        }
        case "gumroad_disable_product": {
          const a = args as { productId: string };
          const rec = await sendEnvelope("PUT", `/products/${encodeURIComponent(a.productId)}/disable`);
          return { product: expectConfirmedProductWrite(rec, "disable_product") };
        }
        default:
          throw new HttpError(404, `Unknown Gumroad tool: ${toolName}`, { code: "gumroad_unknown_tool" });
      }
    },
  };
}
