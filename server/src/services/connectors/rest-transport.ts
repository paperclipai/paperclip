import { HttpError } from "../../errors.js";
import { redactConnectorResponseValue } from "../../redaction.js";

export type GovernedRestRequest = (url: string, init: RequestInit) => Promise<Response>;

export interface GovernedRestErrors {
  credentialMissing: { code: string; message: string; pattern?: RegExp };
  invalidEndpoint: { code: string; message: string };
  deadlineExceeded: { code: string; message: string };
  inputLimit: { code: string; message: string };
  outputLimit: { code: string; message: string };
  outcomeUnknown: {
    code: string;
    transportMessage: (isWrite: boolean) => string;
    serverErrorMessage: string;
    interruptedMessage: string;
    unparseableWriteMessage: string;
  };
  invalidResponse: { code: string; message: string };
  httpError: (status: number) => HttpError;
}

export interface GovernedRestCredentialHeader {
  name: string;
  prefix?: string;
}

export interface GovernedRestTransportOptions {
  headers: Record<string, string>;
  request: GovernedRestRequest;
  baseUrl: string;
  maxBytes: number;
  signal?: AbortSignal;
  deadlineAt?: number;
  defaultHeaders?: Record<string, string>;
  credentialHeader?: GovernedRestCredentialHeader;
  errors: GovernedRestErrors;
}

export interface GovernedSendOptions {
  path: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  query?: Record<string, unknown>;
  jsonBody?: unknown;
  rawBody?: BodyInit;
  headers?: Record<string, string>;
  maxBytes?: number;
  responseType?: "json" | "buffer";
}

export interface GovernedRestResponse {
  body: unknown;
  headers: Headers;
  status: number;
}

export function extractBearerAuthorization(
  headers: Record<string, string>,
  error: { code: string; message: string; pattern?: RegExp },
): { authorization: string; token: string } {
  // Validate Authorization before constructing Headers so rejected tokens cannot echo in exceptions.
  const authorization = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1];
  const pattern = error.pattern ?? /^Bearer [^\r\n]+$/;
  if (!authorization || !pattern.test(authorization)) {
    throw new HttpError(422, error.message, { code: error.code });
  }
  return { authorization, token: authorization.slice(7) };
}

export function extractCredentialHeader(
  headers: Record<string, string>,
  error: { code: string; message: string; pattern?: RegExp },
  credentialHeader?: GovernedRestCredentialHeader,
): { headerName: string; headerValue: string; token: string } {
  if (!credentialHeader) {
    const { authorization, token } = extractBearerAuthorization(headers, error);
    return { headerName: "Authorization", headerValue: authorization, token };
  }
  const expectedName = credentialHeader.name;
  const prefix = credentialHeader.prefix ?? "";
  const raw = Object.entries(headers).find(([key]) => key.toLowerCase() === expectedName.toLowerCase())?.[1];
  if (!raw || /[\r\n]/.test(raw)) {
    throw new HttpError(422, error.message, { code: error.code });
  }
  if (error.pattern && !error.pattern.test(raw)) {
    throw new HttpError(422, error.message, { code: error.code });
  }
  if (prefix && !raw.startsWith(prefix)) {
    throw new HttpError(422, error.message, { code: error.code });
  }
  const token = prefix ? raw.slice(prefix.length) : raw;
  if (!token || /^[\s]*$/.test(token)) {
    throw new HttpError(422, error.message, { code: error.code });
  }
  return { headerName: expectedName, headerValue: raw, token };
}

export function redactorFor(token: string) {
  return function sanitize(value: unknown): unknown {
    return redactConnectorResponseValue(value, token, {
      stripSecretFromKeys: true,
      redactKeys: true,
    });
  };
}

export function createGovernedRestTransport(options: GovernedRestTransportOptions) {
  const {
    headers,
    request,
    baseUrl,
    maxBytes,
    signal = AbortSignal.timeout(30_000),
    deadlineAt = Date.now() + 30_000,
    defaultHeaders = {},
    credentialHeader,
    errors,
  } = options;

  const { headerName, headerValue, token } = extractCredentialHeader(
    headers,
    errors.credentialMissing,
    credentialHeader,
  );
  const sanitize = redactorFor(token);
  const base = new URL(baseUrl);
  const basePrefix = base.pathname.replace(/\/$/, "");

  const deadlineError = new HttpError(504, errors.deadlineExceeded.message, {
    code: errors.deadlineExceeded.code,
  });
  const outputLimitError = new HttpError(502, errors.outputLimit.message, {
    code: errors.outputLimit.code,
  });

  async function withinDeadline<T>(work: () => Promise<T>): Promise<T> {
    const remaining = deadlineAt - Date.now();
    if (signal.aborted || remaining <= 0) throw deadlineError;
    let abort!: () => void;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(() => {
          if (signal.aborted || Date.now() >= deadlineAt) throw deadlineError;
          return work();
        }),
        new Promise<never>((_resolve, reject) => {
          abort = () => reject(deadlineError);
          signal.addEventListener("abort", abort, { once: true });
          timer = setTimeout(abort, remaining);
        }),
      ]);
    } finally {
      signal.removeEventListener("abort", abort);
      if (timer) clearTimeout(timer);
    }
  }

  async function send(sendOptions: GovernedSendOptions): Promise<GovernedRestResponse> {
    const method = sendOptions.method ?? "GET";
    const isWrite = method !== "GET";

    let url: URL;
    try {
      if (sendOptions.path.startsWith("//")) {
        throw new HttpError(400, errors.invalidEndpoint.message, { code: errors.invalidEndpoint.code });
      }
      if (sendOptions.path.startsWith("http://") || sendOptions.path.startsWith("https://")) {
        url = new URL(sendOptions.path);
      } else {
        const suffix =
          sendOptions.path === "" || sendOptions.path.startsWith("/") || sendOptions.path.startsWith("?")
            ? sendOptions.path
            : `/${sendOptions.path}`;
        url = new URL(`${basePrefix}${suffix}`, base.origin);
      }
    } catch {
      throw new HttpError(400, errors.invalidEndpoint.message, { code: errors.invalidEndpoint.code });
    }

    if (
      url.origin !== base.origin
      || (basePrefix && url.pathname !== basePrefix && !url.pathname.startsWith(`${basePrefix}/`))
    ) {
      throw new HttpError(400, errors.invalidEndpoint.message, { code: errors.invalidEndpoint.code });
    }

    if (sendOptions.query) {
      for (const [key, value] of Object.entries(sendOptions.query)) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
    }

    let body: BodyInit | undefined;
    let hasJsonBody = false;
    if (sendOptions.jsonBody !== undefined) {
      const serialized = JSON.stringify(sendOptions.jsonBody);
      if (Buffer.byteLength(serialized) > maxBytes) {
        throw new HttpError(422, errors.inputLimit.message, { code: errors.inputLimit.code });
      }
      body = serialized;
      hasJsonBody = true;
    } else if (sendOptions.rawBody !== undefined) {
      if (typeof sendOptions.rawBody === "string" && Buffer.byteLength(sendOptions.rawBody) > maxBytes) {
        throw new HttpError(422, errors.inputLimit.message, { code: errors.inputLimit.code });
      }
      if (Buffer.isBuffer(sendOptions.rawBody) && sendOptions.rawBody.byteLength > maxBytes) {
        throw new HttpError(422, errors.inputLimit.message, { code: errors.inputLimit.code });
      }
      body = sendOptions.rawBody;
    }

    const requestHeaders: Record<string, string> = {
      ...defaultHeaders,
      ...(hasJsonBody ? { "Content-Type": "application/json" } : {}),
      ...sendOptions.headers,
      [headerName]: headerValue,
    };

    const responseType = sendOptions.responseType ?? "json";
    const effectiveMaxBytes = sendOptions.maxBytes ?? maxBytes;

    let response: Response;
    try {
      response = await withinDeadline(() =>
        request(url.href, {
          method,
          headers: requestHeaders,
          redirect: "error",
          signal,
          ...(body === undefined ? {} : { body }),
        }),
      );
    } catch (error) {
      // The local timer is authoritative even if wall-clock time moved back or
      // the timer fired just before Date.now() reaches the absolute deadline.
      if (error === deadlineError || signal.aborted || Date.now() >= deadlineAt) throw deadlineError;
      throw new HttpError(502, errors.outcomeUnknown.transportMessage(isWrite), {
        code: errors.outcomeUnknown.code,
      });
    }

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if (isWrite && (response.status >= 500 || response.status === 408)) {
        throw new HttpError(502, errors.outcomeUnknown.serverErrorMessage, {
          code: errors.outcomeUnknown.code,
        });
      }
      throw errors.httpError(response.status);
    }

    if (response.status === 204 || !response.body) {
      return {
        body: responseType === "buffer" ? Buffer.alloc(0) : null,
        headers: response.headers,
        status: response.status,
      };
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const part = await withinDeadline(() => reader.read());
        if (part.done) break;
        length += part.value.byteLength;
        if (length > effectiveMaxBytes) throw outputLimitError;
        chunks.push(part.value);
      }
    } catch (error) {
      if (!isWrite && (error === deadlineError || error === outputLimitError)) throw error;
      throw new HttpError(502, errors.outcomeUnknown.interruptedMessage, {
        code: errors.outcomeUnknown.code,
      });
    } finally {
      void reader.cancel().catch(() => {});
    }

    if (responseType === "buffer") {
      return {
        body: length ? Buffer.concat(chunks) : Buffer.alloc(0),
        headers: response.headers,
        status: response.status,
      };
    }

    if (!length) {
      return { body: null, headers: response.headers, status: response.status };
    }

    try {
      return {
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        headers: response.headers,
        status: response.status,
      };
    } catch {
      if (isWrite) {
        throw new HttpError(502, errors.outcomeUnknown.unparseableWriteMessage, {
          code: errors.outcomeUnknown.code,
        });
      }
      throw new HttpError(502, errors.invalidResponse.message, {
        code: errors.invalidResponse.code,
      });
    }
  }

  return { withinDeadline, sanitize, send };
}
