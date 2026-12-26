import { isIP } from "node:net";
import { z } from "zod";
import { HttpError } from "../../../errors.js";
import { isPublicIpAddress } from "../../../lib/ip-address.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { IMGBB_OPERATIONS, IMGBB_TOOLS, imgBbRisk } from "./catalog.js";

export { IMGBB_TOOLS, imgBbRisk };

export const IMGBB_API_BASE_URL = "https://api.imgbb.com/1";
export const IMGBB_METHOD = "imgbb-api-key";
export const IMGBB_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const IMGBB_MAX_BASE64_CHARS = 1_300_000;
const PROBE_MAX_BYTES = 16 * 1024;

type RequestFn = (url: string, init: RequestInit) => Promise<Response>;

const imageNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(
    (v) => v !== "." && v !== ".." && !/[/?#\\\u0000-\u001f\u007f]/.test(v),
    { message: "Invalid image name" },
  );

const expirationSchema = z.number().int().min(60).max(15552000);

function normalizeBase64(raw: string): string | null {
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").replace(/\s+/g, "");
  if (stripped.length < 8 || stripped.length > IMGBB_MAX_BASE64_CHARS) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)) return null;
  return stripped;
}

export function isSafePublicImageUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  if (parsed.username || parsed.password) return false;
  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost) return false;
  const unbracketed = (
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost
  ).replace(/\.+$/, "");
  if (!unbracketed) return false;
  if (
    unbracketed === "localhost" ||
    unbracketed.endsWith(".localhost") ||
    unbracketed.endsWith(".local") ||
    unbracketed.endsWith(".internal")
  ) {
    return false;
  }
  if (isIP(unbracketed) !== 0) {
    return isPublicIpAddress(unbracketed);
  }
  return unbracketed.includes(".");
}

const uploadBase64InputSchema = z
  .object({
    imageBase64: z
      .string()
      .min(8)
      .max(IMGBB_MAX_BASE64_CHARS + 128)
      .transform((v) => normalizeBase64(v))
      .refine((v): v is string => v !== null, { message: "Invalid base64 image payload" }),
    name: imageNameSchema.optional(),
    expiration: expirationSchema.optional(),
  })
  .strict();

const uploadUrlInputSchema = z
  .object({
    imageUrl: z
      .string()
      .trim()
      .min(8)
      .max(2048)
      .refine(isSafePublicImageUrl, {
        message: "imageUrl must be a public HTTP(S) URL without embedded credentials or private/reserved IPs",
      }),
    name: imageNameSchema.optional(),
    expiration: expirationSchema.optional(),
  })
  .strict();

const EXPECTED_CATALOG = new Map(
  IMGBB_OPERATIONS.map((op) => [
    op.tool.name,
    {
      versionHash: descriptorHash(op.tool, op.risk),
      schemaHash: stableHash(op.tool.inputSchema),
      riskLevel: op.risk,
    },
  ]),
);

export function isImgBbConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const cfg = connection.config ?? {};
  const url =
    typeof cfg.url === "string"
      ? cfg.url
      : typeof cfg.serverUrl === "string"
        ? cfg.serverUrl
        : "";
  const methodKey =
    typeof cfg.connectionMethodKey === "string"
      ? cfg.connectionMethodKey
      : typeof cfg.methodKey === "string"
        ? cfg.methodKey
        : "";
  const normalizedUrl = url.replace(/\/+$/, "").toLowerCase();
  return (
    cfg.sourceTemplateKey === "imgbb" &&
    methodKey === IMGBB_METHOD &&
    normalizedUrl === IMGBB_API_BASE_URL
  );
}

export function isCurrentImgBbCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = EXPECTED_CATALOG.get(entry.toolName);
  return (
    expected !== undefined &&
    entry.versionHash === expected.versionHash &&
    entry.schemaHash === expected.schemaHash &&
    entry.riskLevel === expected.riskLevel
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function extractApiKey(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && typeof v === "string") {
      const stripped = v.replace(/^bearer\s+/i, "").trim();
      if (stripped.length > 0 && !/[\r\n]/.test(stripped)) {
        return stripped;
      }
    }
  }
  throw new HttpError(401, "Missing ImgBB API key.", {
    code: "imgbb_auth_failed",
  });
}

function redactSecretStrings(value: unknown, secrets: readonly string[]): unknown {
  const needles = secrets.filter((s) => s.length >= 4);
  if (needles.length === 0) return value;

  const replaceInString = (input: string): string => {
    let out = input;
    for (const needle of needles) {
      if (out.includes(needle)) {
        out = out.split(needle).join("[redacted]");
      }
    }
    return out;
  };

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return replaceInString(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === "object") {
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        Object.defineProperty(result, k, {
          value: walk(v),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return result;
    }
    return node;
  };

  return walk(value);
}

function summarizeUploadData(raw: unknown): Record<string, unknown> | null {
  const root = asRecord(raw);
  if (!root || root.success !== true) return null;
  const data = asRecord(root.data);
  if (!data) return null;
  const id = asString(data.id);
  const url = asString(data.url);
  if (!id || !url) return null;

  const image = asRecord(data.image);
  const thumb = asRecord(data.thumb);
  return {
    id,
    title: asString(data.title),
    url,
    displayUrl: asString(data.display_url),
    urlViewer: asString(data.url_viewer),
    width: asNumber(data.width),
    height: asNumber(data.height),
    size: asNumber(data.size),
    time: asNumber(data.time),
    expiration: asNumber(data.expiration),
    image: image
      ? {
          filename: asString(image.filename),
          name: asString(image.name),
          mime: asString(image.mime),
          extension: asString(image.extension),
          url: asString(image.url),
        }
      : null,
    thumb: thumb ? { url: asString(thumb.url) } : null,
  };
}

function parseInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new HttpError(422, "Invalid ImgBB tool arguments.", {
      code: "imgbb_invalid_arguments",
      issues: parsed.error.issues.map((i) => ({
        path: i.path.join("."),
        message: i.message,
      })),
    });
  }
  return parsed.data;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new HttpError(502, "ImgBB probe response exceeded safety limit.", {
          code: "imgbb_response_too_large",
        });
      }
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function imgBbClient(
  headers: Record<string, string>,
  request: RequestFn,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const apiKey = extractApiKey(headers);
  const secretNeedles = Array.from(
    new Set([apiKey, encodeURIComponent(apiKey)].filter((s) => s.length >= 4)),
  );
  let activeWriteDispatched = false;

  const redactAndSanitize = (value: unknown) =>
    transport.sanitize(redactSecretStrings(value, secretNeedles));

  const redactError = (err: unknown): never => {
    if (err instanceof HttpError) {
      const redactedMsg = redactSecretStrings(err.message, secretNeedles);
      const redactedDetails = redactSecretStrings(err.details, secretNeedles);
      throw new HttpError(
        err.status,
        typeof redactedMsg === "string" ? redactedMsg : err.message,
        redactedDetails,
      );
    }
    throw err;
  };

  const wrappedRequest: RequestFn = async (url, init) => {
    const outgoingHeaders = new Headers(init.headers);
    outgoingHeaders.delete("Authorization");
    outgoingHeaders.set("Accept", "application/json");
    const parsedUrl = new URL(url);
    parsedUrl.searchParams.set("key", apiKey);
    return request(parsedUrl.toString(), { ...init, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: IMGBB_API_BASE_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    request: wrappedRequest,
    signal,
    deadlineAt,
    maxBytes: IMGBB_MAX_RESPONSE_BYTES,
    errors: {
      credentialMissing: {
        code: "imgbb_auth_failed",
        message: "Missing ImgBB API key.",
      },
      invalidEndpoint: {
        code: "imgbb_invalid_endpoint",
        message: "ImgBB request targeted an invalid endpoint.",
      },
      deadlineExceeded: {
        code: "imgbb_deadline_exceeded",
        message: "ImgBB API request timed out.",
      },
      inputLimit: {
        code: "imgbb_invalid_arguments",
        message: "ImgBB request payload exceeded the safety limit.",
      },
      outputLimit: {
        code: "imgbb_response_too_large",
        message: "ImgBB response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "imgbb_outcome_unknown",
        transportMessage: (isWrite: boolean) =>
          isWrite
            ? "ImgBB upload failed after dispatch; verify upload state before retrying."
            : "ImgBB API request failed due to a network error.",
        serverErrorMessage:
          "ImgBB upload returned a server error; verify upload state before retrying.",
        interruptedMessage:
          "ImgBB upload response was interrupted; verify upload state before retrying.",
        unparseableWriteMessage:
          "ImgBB upload returned an unparseable response; verify upload state before retrying.",
      },
      invalidResponse: {
        code: "imgbb_invalid_response",
        message: "ImgBB returned an unexpected response payload.",
      },
      httpError: (status: number) => {
        if (status === 401) {
          return new HttpError(401, "ImgBB authentication failed. Check your API key.", {
            code: "imgbb_auth_failed",
          });
        }
        if (status === 403) {
          return new HttpError(403, "ImgBB API key does not have permission for this operation.", {
            code: "imgbb_permission_denied",
          });
        }
        if (status === 404) {
          return new HttpError(404, "Requested ImgBB resource was not found.", {
            code: "imgbb_not_found",
          });
        }
        if (status === 429) {
          return new HttpError(429, "ImgBB API rate limit exceeded. Retry later.", {
            code: "imgbb_rate_limited",
          });
        }
        return new HttpError(502, `ImgBB API request failed with HTTP ${status}.`, {
          code: "imgbb_upstream_failed",
        });
      },
    },
  });

  async function runWrite<T>(fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) {
      throw new HttpError(504, "ImgBB upload timed out before dispatch.", {
        code: "imgbb_deadline_exceeded",
      });
    }
    if (typeof deadlineAt === "number" && Date.now() >= deadlineAt) {
      throw new HttpError(504, "ImgBB upload timed out before dispatch.", {
        code: "imgbb_deadline_exceeded",
      });
    }
    activeWriteDispatched = true;
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HttpError && err.status === 504 && activeWriteDispatched) {
        throw new HttpError(
          504,
          "ImgBB upload timed out after dispatch; verify upload state before retrying.",
          { code: "imgbb_outcome_unknown" },
        );
      }
      return redactError(err);
    } finally {
      activeWriteDispatched = false;
    }
  }

  async function uploadImage(imageValue: string, name?: string, expiration?: number) {
    const form = new URLSearchParams();
    form.set("image", imageValue);
    if (name !== undefined) form.set("name", name);
    return runWrite(async () => {
      const { body } = await transport.send({
        path: "/upload",
        method: "POST",
        query: expiration !== undefined ? { expiration } : undefined,
        rawBody: form.toString(),
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });
      const summary = summarizeUploadData(body);
      if (!summary) {
        throw new HttpError(
          502,
          "ImgBB upload returned an unexpected response; verify upload state before retrying.",
          { code: "imgbb_outcome_unknown" },
        );
      }
      return redactAndSanitize({ upload: summary });
    });
  }

  return {
    async probe() {
      try {
        const probeSignal = signal ?? AbortSignal.timeout(30_000);
        const response = await transport.withinDeadline(() =>
          wrappedRequest(`${IMGBB_API_BASE_URL}/upload`, {
            method: "POST",
            signal: probeSignal,
          }),
        );
        const text = await transport.withinDeadline(() =>
          readBoundedText(response, PROBE_MAX_BYTES),
        );
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = asRecord(JSON.parse(text));
        } catch {
          parsed = null;
        }
        const errObj = asRecord(parsed?.error);
        const errCode = asNumber(errObj?.code);
        const errMessage = asString(errObj?.message);

        if (response.status === 400 && errCode === 130) {
          return redactAndSanitize({
            ok: true,
            workspaceLabel: "ImgBB",
          });
        }
        if (response.status === 401 || errCode === 100) {
          throw new HttpError(
            401,
            errMessage ?? "ImgBB authentication failed. Check your API key.",
            { code: "imgbb_auth_failed" },
          );
        }
        if (response.status === 403) {
          throw new HttpError(403, "ImgBB API key does not have permission.", {
            code: "imgbb_permission_denied",
          });
        }
        if (response.status === 429) {
          throw new HttpError(429, "ImgBB API rate limit exceeded. Retry later.", {
            code: "imgbb_rate_limited",
          });
        }
        throw new HttpError(502, "ImgBB probe returned an unexpected response.", {
          code: "imgbb_invalid_response",
        });
      } catch (err) {
        return redactError(err);
      }
    },

    async invoke(name: string, parameters: unknown) {
      switch (name) {
        case "imgbb_upload_image_base64": {
          const input = parseInput(uploadBase64InputSchema, parameters);
          return uploadImage(input.imageBase64, input.name, input.expiration);
        }

        case "imgbb_upload_image_url": {
          const input = parseInput(uploadUrlInputSchema, parameters);
          return uploadImage(input.imageUrl, input.name, input.expiration);
        }

        default:
          throw new HttpError(404, `Unknown ImgBB tool: ${name}`, {
            code: "imgbb_unknown_tool",
          });
      }
    },
  };
}
