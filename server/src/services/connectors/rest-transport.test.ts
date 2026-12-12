import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, redactorFor, type GovernedRestRequest } from "./rest-transport.js";

function makeTransport(
  request: (url: string, init: RequestInit) => Promise<Response>,
  overrides: {
    baseUrl?: string;
    headers?: Record<string, string>;
    maxBytes?: number;
    signal?: AbortSignal;
    deadlineAt?: number;
  } = {},
) {
  return createGovernedRestTransport({
    headers: overrides.headers ?? { Authorization: "Bearer test-secret-token" },
    request,
    baseUrl: overrides.baseUrl ?? "https://api.example.test",
    maxBytes: overrides.maxBytes ?? 1024,
    signal: overrides.signal,
    deadlineAt: overrides.deadlineAt,
    defaultHeaders: { "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: { code: "test_credential_missing", message: "Missing bearer credential." },
      invalidEndpoint: { code: "test_invalid_endpoint", message: "Unexpected endpoint." },
      deadlineExceeded: { code: "test_deadline_exceeded", message: "Timed out; inspect before retrying." },
      inputLimit: { code: "test_input_limit", message: "Request too large." },
      outputLimit: { code: "test_output_limit", message: "Response too large." },
      outcomeUnknown: {
        code: "test_outcome_unknown",
        transportMessage: (isWrite) => (isWrite ? "Write transport failed." : "Read transport failed."),
        serverErrorMessage: "Uncertain server error after write.",
        interruptedMessage: "Response interrupted.",
        unparseableWriteMessage: "Unreadable response after write.",
      },
      invalidResponse: { code: "test_invalid_response", message: "Invalid JSON response." },
      httpError: (status) => new HttpError(status >= 500 ? 502 : status, `HTTP ${status}`, { code: "test_http_error" }),
    },
  });
}

describe("governed REST transport", () => {
  it("validates Bearer authorization without echoing rejected credentials", () => {
    const secret = "super-secret-value";
    expect(() =>
      extractBearerAuthorization(
        { authorization: `Bearer ${secret}\r\nX-Injected: 1` },
        { code: "cred_missing", message: "Reconnect to restore token." },
      ),
    ).toThrow("Reconnect to restore token.");
    expect(
      extractBearerAuthorization(
        { authorization: `Bearer ${secret}` },
        { code: "cred_missing", message: "Reconnect to restore token." },
      ),
    ).toEqual({ authorization: `Bearer ${secret}`, token: secret });
  });

  it("redacts exact tokens in nested strings and object keys", () => {
    const token = "tok-canary-9876";
    const sanitize = redactorFor(token);
    expect(sanitize({ [token]: [`prefix ${token}`, { nested: token }] })).toEqual({
      "[REDACTED]": ["prefix [REDACTED]", { nested: "[REDACTED]" }],
    });
  });

  it("preserves strictly validated signed transfer URLs while redacting connector tokens and unrelated secrets", () => {
    const token = "tok-canary-9876";
    const sanitize = redactorFor(token);
    const gcsSignedUrl =
      "https://storage.googleapis.com/bucket/upload.png?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=svc%40proj.iam.gserviceaccount.com%2F20261205%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20261205T140000Z&X-Goog-Expires=900&X-Goog-SignedHeaders=host&X-Goog-Signature=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const result = sanitize({
      uploadUrl: gcsSignedUrl,
      leakedConnector: `Bearer ${token}`,
      leakedApiKey: "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890",
    }) as Record<string, unknown>;
    expect(result.uploadUrl).toBe(gcsSignedUrl);
    expect(result.leakedConnector).not.toContain(token);
    expect(result.leakedApiKey).not.toContain("sk-proj-");
  });

  it("pins requests to the configured origin and base path prefix", async () => {
    const request = vi.fn<GovernedRestRequest>(async () => Response.json({ ok: true }));
    const transport = makeTransport(request, { baseUrl: "https://api.example.test/v1/projects/abc" });

    await expect(transport.send({ path: "/items", method: "GET" })).resolves.toMatchObject({ body: { ok: true } });
    expect(request.mock.calls[0]?.[0]).toBe("https://api.example.test/v1/projects/abc/items");
    expect(request.mock.calls[0]?.[1]?.redirect).toBe("error");

    for (const badPath of [
      "https://evil.example.test/v1/projects/abc/items",
      "//evil.example.test/items",
      "/../other-project/items",
    ]) {
      await expect(transport.send({ path: badPath, method: "GET" })).rejects.toMatchObject({
        status: 400,
        details: { code: "test_invalid_endpoint" },
      });
    }
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("maps write 408/5xx and unparseable 2xx write bodies to outcome_unknown while reads fail as invalid_response", async () => {
    const request408 = vi.fn(async () => new Response("timeout", { status: 408 }));
    const transport408 = makeTransport(request408);
    await expect(transport408.send({ path: "/posts", method: "POST", jsonBody: { a: 1 } })).rejects.toMatchObject({
      status: 502,
      details: { code: "test_outcome_unknown" },
    });
    await expect(transport408.send({ path: "/posts/1", method: "DELETE" })).rejects.toMatchObject({
      status: 502,
      details: { code: "test_outcome_unknown" },
    });

    const requestBadJson = vi.fn(async () => new Response("not-json", { status: 201 }));
    const transportBadJson = makeTransport(requestBadJson);
    await expect(transportBadJson.send({ path: "/posts", method: "POST", jsonBody: { a: 1 } })).rejects.toMatchObject({
      status: 502,
      details: { code: "test_outcome_unknown" },
    });
    await expect(transportBadJson.send({ path: "/posts", method: "GET" })).rejects.toMatchObject({
      status: 502,
      details: { code: "test_invalid_response" },
    });
  });

  it("never confuses an untrusted 504 HttpError with the local deadline and enforces output byte caps", async () => {
    const forged = new HttpError(504, "forged leak", { code: "test_deadline_exceeded" });
    const transportForged = makeTransport(async () => {
      throw forged;
    });
    await expect(transportForged.send({ path: "/items", method: "POST", jsonBody: {} })).rejects.toMatchObject({
      status: 502,
      details: { code: "test_outcome_unknown" },
    });

    const cancel = vi.fn(async () => {});
    const transportBig = makeTransport(
      async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader: () => ({
              read: async () => ({ done: false, value: new Uint8Array(2048) }),
              cancel,
            }),
          } as unknown as ReadableStream<Uint8Array>,
        }) as unknown as Response,
      { maxBytes: 1024 },
    );
    await expect(transportBig.send({ path: "/items", method: "GET" })).rejects.toMatchObject({
      status: 502,
      details: { code: "test_output_limit" },
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("maps oversized or stalled 2xx write bodies to outcome_unknown instead of retryable errors", async () => {
    const cancelOversized = vi.fn(async () => {});
    const transportOversized = makeTransport(
      async () =>
        ({
          ok: true,
          status: 201,
          headers: new Headers(),
          body: {
            getReader: () => ({
              read: async () => ({ done: false, value: new Uint8Array(2048) }),
              cancel: cancelOversized,
            }),
          } as unknown as ReadableStream<Uint8Array>,
        }) as unknown as Response,
      { maxBytes: 1024 },
    );
    await expect(
      transportOversized.send({ path: "/posts", method: "POST", jsonBody: { text: "hello" } }),
    ).rejects.toMatchObject({
      status: 502,
      message: "Response interrupted.",
      details: { code: "test_outcome_unknown" },
    });
    expect(cancelOversized).toHaveBeenCalledTimes(1);

    const cancelStalled = vi.fn(async () => {});
    const transportStalled = makeTransport(
      async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader: () => ({
              read: () => new Promise<ReadableStreamReadResult<Uint8Array>>(() => {}),
              cancel: cancelStalled,
            }),
          } as unknown as ReadableStream<Uint8Array>,
        }) as unknown as Response,
      { deadlineAt: Date.now() + 25 },
    );
    await expect(transportStalled.send({ path: "/posts/1", method: "DELETE" })).rejects.toMatchObject({
      status: 502,
      message: "Response interrupted.",
      details: { code: "test_outcome_unknown" },
    });
    expect(cancelStalled).toHaveBeenCalledTimes(1);
  });

  it("supports custom credentialHeader and binary buffer responses with per-request byte limits", async () => {
    const audioBytes = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x01]);
    const request = vi.fn<GovernedRestRequest>(async () => new Response(audioBytes, { status: 200 }));
    const transport = createGovernedRestTransport({
      headers: { "xi-api-key": "sk_custom_secret_key" },
      request,
      baseUrl: "https://api.example.test/v1",
      maxBytes: 4,
      defaultHeaders: { "User-Agent": "Paperclip" },
      credentialHeader: { name: "xi-api-key", prefix: "" },
      errors: {
        credentialMissing: { code: "test_credential_missing", message: "Missing API key." },
        invalidEndpoint: { code: "test_invalid_endpoint", message: "Unexpected endpoint." },
        deadlineExceeded: { code: "test_deadline_exceeded", message: "Timed out." },
        inputLimit: { code: "test_input_limit", message: "Request too large." },
        outputLimit: { code: "test_output_limit", message: "Response too large." },
        outcomeUnknown: {
          code: "test_outcome_unknown",
          transportMessage: () => "Transport failed.",
          serverErrorMessage: "Server error.",
          interruptedMessage: "Interrupted.",
          unparseableWriteMessage: "Unreadable.",
        },
        invalidResponse: { code: "test_invalid_response", message: "Invalid JSON." },
        httpError: (status) => new HttpError(status, `HTTP ${status}`, { code: "test_http_error" }),
      },
    });

    const result = await transport.send({
      path: "/audio",
      method: "GET",
      maxBytes: 16,
      responseType: "buffer",
    });
    expect(Buffer.isBuffer(result.body)).toBe(true);
    expect(result.body).toEqual(audioBytes);
    expect((request.mock.calls[0]?.[1]?.headers as Record<string, string>)["xi-api-key"]).toBe("sk_custom_secret_key");
    expect((request.mock.calls[0]?.[1]?.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(transport.sanitize({ leak: "sk_custom_secret_key" })).toEqual({ leak: "[REDACTED]" });
  });
});
