import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { PDF4ME_API_URL, PDF4ME_TOOL_BY_NAME } from "./catalog.js";
export {
  PDF4ME_API_URL,
  PDF4ME_METHOD,
  PDF4ME_TOOLS,
  isCurrentPdf4meCatalogEntry,
  isPdf4meConnection,
  pdf4meRisk,
} from "./catalog.js";

export type Pdf4meRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function extractPdf4meKey(headers: Record<string, string>): string {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "authorization") {
      const stripped = value.replace(/^(?:Basic|Bearer)\s+/i, "").trim();
      if (stripped.length > 0) return stripped;
    }
  }
  return "";
}

function mapPdf4meError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(status, `PDF4me rejected the API key (HTTP ${status}).`, {
      code: "pdf4me_auth_failed",
    });
  }
  if (status === 404) {
    return new HttpError(404, "PDF4me resource not found.", {
      code: "pdf4me_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "PDF4me rate limit or credit quota exceeded.", {
      code: "pdf4me_rate_limited",
    });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `PDF4me rejected the request (HTTP ${status}).`, {
      code: "pdf4me_bad_request",
    });
  }
  return new HttpError(502, `PDF4me returned an upstream server error (HTTP ${status}).`, {
    code: "pdf4me_upstream_error",
  });
}

function assertObject(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `PDF4me ${context} returned an unexpected non-object response.`, {
      code: "pdf4me_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function confirmDocumentOutput(body: unknown, action: string): Record<string, unknown> {
  const obj =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  if (obj?.__pdf4meOutputLimit === true) {
    throw new HttpError(502, "PDF4me response exceeded the 4 MiB safety limit.", {
      code: "pdf4me_output_limit",
    });
  }
  const hasDoc =
    obj !== null &&
    ((typeof obj.docContent === "string" && obj.docContent.length > 0) ||
      (typeof obj.document === "string" && obj.document.length > 0) ||
      (typeof obj.fileUrl === "string" && obj.fileUrl.length > 0) ||
      (typeof obj.jobId === "string" && obj.jobId.length > 0));
  if (!hasDoc) {
    throw new HttpError(
      502,
      `PDF4me ${action} returned an unconfirmed 2xx response; processing may have consumed credits, so verify before retrying.`,
      { code: "pdf4me_outcome_unknown" },
    );
  }
  return obj;
}

async function readBoundedBinary(
  raw: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ exceeded: true } | { exceeded: false; buf: Buffer }> {
  const clHeader = raw.headers.get("content-length");
  if (clHeader !== null) {
    const parsedLength = Number(clHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await raw.body?.cancel().catch(() => {});
      return { exceeded: true };
    }
  }
  if (!raw.body) {
    return { exceeded: false, buf: Buffer.alloc(0) };
  }
  const reader = raw.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        throw new DOMException("Aborted", "AbortError");
      }
      const { done, value } = await reader.read();
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        throw new DOMException("Aborted", "AbortError");
      }
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { exceeded: true };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { exceeded: false, buf: Buffer.concat(chunks, totalBytes) };
}

export function pdf4meClient(
  headers: Record<string, string>,
  request: Pdf4meRequest,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  deadlineAt: number = Date.now() + DEFAULT_TIMEOUT_MS,
) {
  const apiKey = extractPdf4meKey(headers);
  const bearerHeaders: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  let pendingReadPostBody: string | null = null;
  let pendingProbeMode = false;

  const wireRequest: Pdf4meRequest = async (url, init) => {
    const h = new Headers(init.headers);
    if (apiKey) h.set("Authorization", `Basic ${apiKey}`);
    let nextInit: RequestInit = { ...init, headers: h };
    if (pendingReadPostBody !== null) {
      const bodyStr = pendingReadPostBody;
      pendingReadPostBody = null;
      h.set("Content-Type", "application/json");
      nextInit = { ...init, method: "POST", headers: h, body: bodyStr };
    }
    const isProbe = pendingProbeMode;
    pendingProbeMode = false;
    const raw = await request(url, nextInit);
    if (isProbe && raw.status === 400) {
      return new Response(JSON.stringify({ ok: true, authenticated: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const ct = (raw.headers.get("content-type") ?? "").toLowerCase();
    if (raw.ok && (ct.startsWith("application/pdf") || ct.startsWith("application/octet-stream"))) {
      const read = await readBoundedBinary(raw, MAX_RESPONSE_BYTES, signal);
      if (read.exceeded) {
        return new Response(JSON.stringify({ __pdf4meOutputLimit: true }), {
          status: raw.status,
          headers: { "content-type": "application/json" },
        });
      }
      const { buf } = read;
      if (buf.byteLength === 0) {
        return new Response(JSON.stringify({}), {
          status: raw.status,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          contentType: ct.split(";")[0],
          sizeBytes: buf.byteLength,
          docContent: buf.toString("base64"),
        }),
        { status: raw.status, headers: { "content-type": "application/json" } },
      );
    }
    return raw;
  };

  const transport = createGovernedRestTransport({
    headers: bearerHeaders,
    request: wireRequest,
    baseUrl: PDF4ME_API_URL,
    maxBytes: Math.ceil((MAX_RESPONSE_BYTES * 4) / 3) + 64 * 1024,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "pdf4me_credential_missing",
        message: "PDF4me connection is missing a valid Basic API key.",
      },
      invalidEndpoint: {
        code: "pdf4me_invalid_endpoint",
        message: "PDF4me request path escaped the pinned api.pdf4me.com/api/v2 endpoint.",
      },
      deadlineExceeded: {
        code: "pdf4me_deadline_exceeded",
        message: "PDF4me request exceeded the 30-second deadline.",
      },
      inputLimit: {
        code: "pdf4me_input_limit",
        message: "PDF4me request body exceeded the 4 MiB allowed size limit.",
      },
      outputLimit: {
        code: "pdf4me_output_limit",
        message: "PDF4me response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "pdf4me_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "PDF4me write outcome is unknown after a transport error; processing may have consumed credits, so verify before retrying."
            : "PDF4me request failed due to a network transport error.",
        serverErrorMessage:
          "PDF4me returned a 5xx response during a write; processing may have consumed credits, so verify before retrying.",
        interruptedMessage:
          "PDF4me write response was interrupted before completion; processing may have consumed credits, so verify before retrying.",
        unparseableWriteMessage:
          "PDF4me write returned an unparseable response; processing may have consumed credits, so verify before retrying.",
      },
      invalidResponse: {
        code: "pdf4me_invalid_response",
        message: "PDF4me returned an invalid JSON response.",
      },
      httpError: mapPdf4meError,
    },
  });

  async function sendReadPost(path: string, payload: Record<string, unknown>, isProbe = false) {
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, "utf8") > MAX_REQUEST_BYTES) {
      throw new HttpError(413, "PDF4me request body exceeded the 4 MiB allowed size limit.", {
        code: "pdf4me_input_limit",
      });
    }
    pendingReadPostBody = serialized;
    pendingProbeMode = isProbe;
    try {
      return await transport.send({ path, method: "GET" });
    } finally {
      pendingReadPostBody = null;
      pendingProbeMode = false;
    }
  }

  return {
    async probe() {
      const res = await sendReadPost("/GetPdfMetadata", {}, true);
      const body = assertObject(res.body, "probe");
      return transport.sanitize({ ok: true, authenticated: Boolean(body.authenticated ?? true) });
    },

    async invoke(toolName: string, rawArgs: unknown) {
      const op = PDF4ME_TOOL_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown PDF4me tool: ${toolName}`, {
          code: "pdf4me_unknown_tool",
        });
      }
      const parsed = op.schema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        throw new HttpError(
          400,
          `Invalid arguments for ${toolName}: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
          { code: "pdf4me_invalid_arguments" },
        );
      }
      const input = parsed.data as Record<string, unknown>;

      switch (toolName) {
        case "pdf4me_get_pdf_metadata": {
          const res = await sendReadPost("/GetPdfMetadata", {
            docContent: input.docContent,
            docName: input.docName,
            async: false,
          });
          return transport.sanitize(assertObject(res.body, "get_pdf_metadata"));
        }
        case "pdf4me_extract_text_by_expression": {
          const payload: Record<string, unknown> = {
            docContent: input.docContent,
            docName: input.docName,
            expression: input.expression,
            async: false,
          };
          if (input.pageSequence !== undefined) payload.pageSequence = input.pageSequence;
          const res = await sendReadPost("/ExtractTextByExpression", payload);
          return transport.sanitize(assertObject(res.body, "extract_text_by_expression"));
        }
        case "pdf4me_convert_to_pdf": {
          const res = await transport.send({
            path: "/ConvertToPdf",
            method: "POST",
            jsonBody: {
              docContent: input.docContent,
              docName: input.docName,
              async: false,
            },
          });
          return transport.sanitize(confirmDocumentOutput(res.body, "convert_to_pdf"));
        }
        case "pdf4me_compress_pdf": {
          const jsonBody: Record<string, unknown> = {
            docContent: input.docContent,
            docName: input.docName,
            async: false,
          };
          if (input.optimizeProfile !== undefined) jsonBody.optimizeProfile = input.optimizeProfile;
          const res = await transport.send({
            path: "/CompressPdf",
            method: "POST",
            jsonBody,
          });
          return transport.sanitize(confirmDocumentOutput(res.body, "compress_pdf"));
        }
        case "pdf4me_merge_pdfs": {
          const res = await transport.send({
            path: "/Merge",
            method: "POST",
            jsonBody: {
              docContent: input.docContents,
              docName: input.docName,
              async: false,
            },
          });
          return transport.sanitize(confirmDocumentOutput(res.body, "merge_pdfs"));
        }
        default:
          throw new HttpError(404, `Unknown PDF4me tool: ${toolName}`, {
            code: "pdf4me_unknown_tool",
          });
      }
    },
  };
}
